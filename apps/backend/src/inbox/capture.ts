import type { ApprovalModelPort } from '../core/approval-interpreter.js';
import { SlidingWindowRateLimiter } from '../auth/session/rate-limit.js';
import type { InboxIndex } from './item-index.js';
import { InboxError, cleanText, captureNoteId, inboxDate, MAX_INBOX_QUOTE_BYTES, type InboxScope } from './note.js';
import { shouldRedact } from '../vault/index.js';
import type { InboxStore } from './store.js';
import { maxTriagedNotes, triageCapture } from './triage.js';

export const captureSources = ['watch', 'shortcut', 'app', 'other'] as const;
export type CaptureSource = typeof captureSources[number];

export interface RawCapture {
  /** Client-generated unique key (a UUID, or 16-64 letters, digits, dots, hyphens or underscores); a retry with the same key never makes a second note. */
  readonly captureId: string;
  readonly text: string;
  readonly source?: CaptureSource;
  /** Explicit optional classification; no inference is made when omitted. */
  readonly scope?: InboxScope;
}

export interface CaptureResult {
  readonly items: ReadonlyArray<{ readonly id: string; readonly title: string }>;
  /** False when the model was not used (busy, over the daily allowance, or unusable) and the raw text became the note. */
  readonly triaged: boolean;
  /** True when an earlier attempt with the same capture id had already saved it. */
  readonly repeated: boolean;
}

export const MAX_RAW_CAPTURE_CHARACTERS = 4_000;
const captureKey = /^[A-Za-z0-9._-]{16,64}$/u;
const sourceLabels: Record<CaptureSource, string> = { watch: 'Watch', shortcut: 'Shortcut', app: 'app', other: 'API' };
const maxConcurrentTriage = 4;
const maxTriageCallsPerMinute = 20;
/** About 0.9 DKK at the design's estimate of 0.015 DKK a call, inside the 1 DKK/day inbox ceiling. Per replica until step 8 measures. */
const maxTriageCallsPerDay = 60;
/** Triage is optional: it gets its own deadline so a stalled model can never keep the raw capture from being saved. */
const triageTimeoutMs = 12_000;
/** A reservation without a location younger than this is another attempt still running; older means its outcome is unknown. */
const inFlightMs = 45_000;

export function validRawCapture(value: unknown): value is RawCapture {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const body = value as Record<string, unknown>;
  return Object.keys(body).every((key) => ['captureId', 'text', 'source', 'scope'].includes(key)) &&
    typeof body.captureId === 'string' && captureKey.test(body.captureId) &&
    typeof body.text === 'string' && body.text.trim().length > 0 && Array.from(body.text).length <= MAX_RAW_CAPTURE_CHARACTERS &&
    (body.source === undefined || captureSources.includes(body.source as CaptureSource)) &&
    (body.scope === undefined || body.scope === 'work' || body.scope === 'personal');
}

/**
 * Raw text in, structured notes out, for clients with no model of their own (Watch, Shortcut). A triage model that is
 * missing, busy, over its daily allowance or wrong only costs structure: the capture is never refused for cost and
 * always keeps the owner's own words.
 */
export function createInboxCapture(options: {
  readonly store: InboxStore;
  readonly index?: InboxIndex | undefined;
  readonly model?: ApprovalModelPort | undefined;
  readonly now?: () => Date;
  readonly triageTimeoutMs?: number;
  readonly log?: (event: 'inbox.index_unavailable' | 'inbox.triage', fields: { readonly outcome: string }) => void;
}) {
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});
  const triageDeadline = options.triageTimeoutMs ?? triageTimeoutMs;
  const minute = new SlidingWindowRateLimiter([{ windowMs: 60_000, max: maxTriageCallsPerMinute }], now);
  let triaging = 0;
  // One attempt at a time per capture key in this replica; the reservation row guards across replicas.
  const inFlight = new Map<string, Promise<unknown>>();
  async function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
    const run = (inFlight.get(key) ?? Promise.resolve()).catch(() => undefined).then(work);
    inFlight.set(key, run);
    try { return await run; } finally { if (inFlight.get(key) === run) inFlight.delete(key); }
  }
  let day = '';
  let dayCalls = 0;

  function allowTriage(at: Date): boolean {
    const today = inboxDate(at);
    if (today !== day) { day = today; dayCalls = 0; }
    if (!options.model || triaging >= maxConcurrentTriage || dayCalls >= maxTriageCallsPerDay ||
        !minute.consume('owner').allowed) return false;
    dayCalls += 1;
    return true;
  }

  async function bestEffort<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T | undefined> {
    try { return await work(); } catch (error) {
      if (signal.aborted) throw error;
      log('inbox.index_unavailable', { outcome: 'error' });
      return undefined;
    }
  }

  return async function capture(value: unknown, signal: AbortSignal): Promise<CaptureResult> {
    if (!validRawCapture(value)) {
      throw new InboxError('invalid', 'Send a unique captureId (16-64 letters, digits, dots, hyphens or underscores) and up to 4000 characters of text.');
    }
    return serialized(value.captureId.toLowerCase(), () => captureOnce(value, signal));
  };

  async function captureOnce(value: RawCapture, signal: AbortSignal): Promise<CaptureResult> {
    const text = cleanText(value.text, 'text', MAX_INBOX_QUOTE_BYTES);
    if (!text) throw new InboxError('invalid', 'There is nothing to capture.');
    if (shouldRedact(text)) {
      throw new InboxError('refused', 'Secrets and credentials cannot be saved to the Inbox.');
    }
    const at = now();
    const ids = Array.from({ length: maxTriagedNotes }, (_value, position) => captureNoteId(value.captureId, position));
    const firstId = ids[0]!;
    const reserved = options.index ? await bestEffort(() => options.index!.reserve(firstId, signal), signal) : undefined;
    const busy = reserved !== undefined && !reserved.inserted && !reserved.row.path &&
      at.getTime() - reserved.row.createdAt.getTime() < inFlightMs;
    // Drops the reservation this attempt made, only while it is still empty.
    const release = async () => {
      if (!reserved?.inserted) return;
      await options.index!.release(firstId, reserved.row.createdAt, AbortSignal.timeout(5_000))
        .catch(() => log('inbox.index_unavailable', { outcome: 'error' }));
    };
    const items: Array<{ id: string; title: string }> = [];
    try {
      // The store says what landed; index rows can be missing. It is read before the model is asked again.
      const found = (await options.store.findMany(ids, signal))
        .sort((left, right) => ids.indexOf(left.id) - ids.indexOf(right.id));
      // Position 0 is written last, so its presence means the whole capture landed.
      if (found[0]?.id === firstId) {
        for (const item of found) {
          // A closed note is still part of the saved set, but must not return to the live index.
          if (options.index && !item.closed) await bestEffort(() => options.index!.complete(item.id, item.path, item.sha, signal), signal);
        }
        // A closed note is not completed above, so its placeholder would otherwise stay.
        await release();
        return { items: found.map(({ id, title }) => ({ id, title })), triaged: false, repeated: true };
      }
      if (busy) {
        throw new InboxError('conflict', 'An earlier attempt with this captureId is not confirmed yet. Retry in a minute with the same captureId.');
      }
      items.push(...found.map(({ id, title }) => ({ id, title })));

      let triaged = false;
      let notes = (await triageCapture(text, undefined, signal)).notes;
      // A new triage may split differently and reuse a position for another idea, so an interrupted capture is
      // finished with the raw words alone at position 0.
      if (found.length === 0 && allowTriage(at)) {
        triaging += 1;
        try {
          const result = await triageCapture(text, options.model, AbortSignal.any([signal, AbortSignal.timeout(triageDeadline)]));
          notes = result.notes;
          triaged = result.triaged;
        } catch (error) {
          // Only the overall deadline or a disconnect stops the capture; a slow or failing model falls back to the raw text.
          if (signal.aborted) throw error;
        } finally { triaging -= 1; }
      }
      log('inbox.triage', { outcome: triaged ? 'model' : 'raw' });

      let writes = 0;
      const source = value.source === undefined ? undefined : sourceLabels[value.source];
      for (const position of [...notes.keys()].reverse()) {
        const draft = notes[position]!;
        const { item, created } = await options.store.create({
          title: draft.title,
          ...(draft.note ? { note: draft.note } : {}),
          quote: text,
          ...(source === undefined ? {} : { source }),
          ...(value.scope === undefined ? {} : { scope: value.scope }),
          id: ids[position]!,
          at,
        }, signal);
        if (created) writes += 1;
        if (options.index) await bestEffort(() => options.index!.complete(item.id, item.path, item.sha, signal), signal);
        items.unshift({ id: item.id, title: item.title });
      }
      return { items, triaged, repeated: writes === 0 };
    } catch (error) {
      // An immediate retry must not be told this attempt is still running.
      await release();
      // Once a note exists, a later note's refusal or conflict must not read as "nothing was written".
      if (items.length === 0) throw error;
      throw new InboxError('unavailable', 'Only part of this capture is confirmed as saved.', { cause: error });
    }
  }
}

export type InboxCapture = ReturnType<typeof createInboxCapture>;
