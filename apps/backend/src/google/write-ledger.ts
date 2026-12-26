import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import type { InternalSettingGuard, SettingsStore } from '../core/settings.js';
import { ToolFailure } from '../core/tool-registry.js';
import { safeErrorFields } from '../logging.js';
import { GoogleApiError } from './api-client.js';

export interface GoogleWrite {
  /** Dan's message that asked for the write. A retry keeps it; a new request has its own. */
  readonly messageId: string;
  /** What must not happen twice for that message, such as a mail's recipients or an event's start. */
  readonly effect: string;
  readonly content: string;
  /** Every content this call writes to the same effect, so two events at one time can be asked for together. */
  readonly together?: readonly string[];
  readonly batchToken?: string;
  /** Only the uninterrupted original dispatch can add separate actions to the same target. */
  readonly turn: object;
  readonly subject: string;
}

/** The authenticated interactive grant, never a provider id or a model argument. */
export const googleWriteTurn = new AsyncLocalStorage<object>();

export type GoogleWriteOutcome =
  | { readonly kind: 'written'; readonly result: Record<string, unknown> }
  /** The same write was asked before. No result means nobody knows whether Google did it. */
  | { readonly kind: 'earlier'; readonly result?: Record<string, unknown> }
  /** The message already wrote something else with this effect, so this may be the same action in other words. */
  | { readonly kind: 'conflict'; readonly completed: boolean; readonly blockedBatch?: boolean };

interface Entry { readonly content: string; readonly result?: Record<string, unknown> }

// Keep only the evidence needed to answer a replay. Drop old labels, free text and other fields
// even on read, without ever discarding an unsettled claim or upgrading its certainty.
function compact(entry: Entry): Entry {
  if (!entry || !/^[a-f0-9]{64}$/u.test(entry.content)) throw new TypeError('Invalid Google write claim');
  const { content, result } = entry;
  if (result?.status !== 'completed') return { content };
  return { content, result: {
    status: 'completed',
    ...(typeof result.eventId === 'string' ? { eventId: result.eventId } : {}),
    ...(result.workCalendarMirrored === true ? { workCalendarMirrored: true } : {}),
    ...(result.workCalendarOptedOut === true ? { workCalendarOptedOut: true } : {}),
  } };
}

export class GoogleWriteNotRecorded extends ToolFailure {
  constructor() {
    super('I could not check the record. I did not send or create anything on this attempt. Check for any earlier attempt before retrying.');
    // Marks a failure that reached Google with nothing, so the same call may be tried again.
    this.cause = new GoogleApiError('unavailable');
  }
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const keyOf = (write: GoogleWrite) => `google.write.${digest(JSON.stringify([write.messageId, write.effect]))}`;
type BatchStatus = 'completed' | 'unverified' | 'failed' | 'not_attempted';
const targetsKey = (messageId: string) => `google.targets.${digest(messageId)}`;
interface Reservation { token: string; key: string; targets: string[] }

function reservations(raw?: string): Reservation[] {
  const rows: Reservation[] = JSON.parse(raw ?? '[]');
  if (!Array.isArray(rows) || rows.some(row => !Array.isArray(row.targets) || !row.token || !row.key)) {
    throw new TypeError('Invalid Google batch reservation');
  }
  return rows;
}

/**
 * One SQL row per message and effect, claimed before Google is called. A claim without a result stays after a crash,
 * a lost answer or a failed save, and blocks the write from being sent again. Only a known refusal releases it.
 */
export function googleWriteLedger(store?: SettingsStore) {
  const local = new Map<string, string>();
  const durable = store?.readInternal && store.compareAndWriteInternal ? store : undefined;
  const read = async (key: string) => durable ? durable.readInternal!(key) : local.get(key);
  const swap = async (key: string, expected: string | undefined, value: string, guard?: InternalSettingGuard) => {
    if (durable) return durable.compareAndWriteInternal!(key, expected, value, guard ? [guard] : []);
    if (local.get(key) !== expected || (guard && local.get(guard.key) !== guard.expected)) {
      return { ok: false as const, current: local.get(key) };
    }
    local.set(key, value);
    return { ok: true as const };
  };

  async function update<T>(key: string, change: (entries: Entry[], blocked?: Reservation) => { entries?: Entry[]; value: T },
    admission?: GoogleWrite): Promise<T> {
    let raw = await read(key);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const entries: unknown = raw === undefined ? [] : JSON.parse(raw);
      if (!Array.isArray(entries)) throw new TypeError('Invalid Google write record');
      const clean = entries.map(compact);
      // Check admission again in the same SQL transaction as the event claim. A batch
      // may have reserved this time since we read it, even if the event row is unchanged.
      const registry = admission && targetsKey(admission.messageId);
      const guard = registry ? { key: registry, expected: await read(registry) } : undefined;
      const owner = guard && reservations(guard.expected).find(row => row.targets.includes(key));
      if (admission?.batchToken && owner?.token !== admission.batchToken) throw new Error('Missing Google batch reservation');
      const next = change(clean, admission?.batchToken ? undefined : owner);
      const value = JSON.stringify(next.entries ?? clean);
      if (value === raw || (!next.entries && raw === undefined)) return next.value;
      // Cleaning a legacy label is best effort. If that CAS fails, the evidence we just read
      // still answers the replay. Only a successful claim can authorize a new write.
      if (!next.entries) {
        await swap(key, raw, value).catch(() => undefined);
        return next.value;
      }
      const written = await swap(key, raw, value, guard);
      if (written.ok) return next.value;
      raw = written.current;
    }
    throw new Error('Google write record is contended');
  }

  const queues = new Map<string, Promise<unknown>>();
  function inTurn<T>(key: string, run: () => Promise<T>): Promise<T> {
    const next = (queues.get(key) ?? Promise.resolve()).then(run, run);
    queues.set(key, next);
    void next.finally(() => { if (queues.get(key) === next) queues.delete(key); }).catch(() => {});
    return next;
  }

  // Only successes returned in this live turn can precede a distinct action. A concurrent call,
  // another grant, an interrupted write or a replay after restart cannot establish that ordering.
  const completed = new WeakMap<object, Map<string, string>>();

  // Reserve every target in one compare-and-write. Release only this worker's token,
  // preserving disjoint batches that may have started while this one was running.
  async function changeReservation(registry: string, own: Reservation, action: 'reserve' | 'release') {
    let raw = await read(registry);
    for (let attempt = 0; attempt < 8; attempt++) {
      const rows = reservations(raw);
      if (action === 'reserve') {
        const overlaps = rows.filter(row => row.targets.some(target => own.targets.includes(target)));
        if (overlaps.length) return overlaps;
      }
      const next = action === 'release' ? rows.filter(row => row.token !== own.token) : [...rows, own];
      if (next.length === rows.length) return [];
      const written = await swap(registry, raw, JSON.stringify(next));
      if (written.ok) return [];
      raw = written.current;
    }
    throw new Error('Google batch reservations are contended');
  }

  async function beginBatch(writes: readonly GoogleWrite[], log?: FastifyBaseLogger) {
    const ids = writes.map(write => digest(write.content));
    const key = `google.batch.${digest(JSON.stringify([writes[0]!.messageId, [...ids].sort()]))}`;
    const registry = targetsKey(writes[0]!.messageId);
    const own = { token: randomUUID(), key, targets: [...new Set(writes.map(keyOf))] };
    const warn = (error: unknown) => log?.warn?.(safeErrorFields(error), 'google.batch_record_failed');
    const release = () => changeReservation(registry, own, 'release').catch(warn);
    let reserved = false;
    try {
      const overlaps = await changeReservation(registry, own, 'reserve');
      reserved = !overlaps.length;
      // Check every target first. Otherwise a rewritten or reordered batch could post a later
      // item before discovering an earlier unresolved write. The claim in once() closes races.
      const targets = new Map<string, Promise<Entry[]>>();
      for (const write of writes) {
        const target = keyOf(write);
        if (!targets.has(target)) targets.set(target, update(target, entries => ({ value: entries })));
      }
      const rows = await Promise.all(writes.map(write => targets.get(keyOf(write))!));
      // Read the original receipts, including legacy content-keyed batches. Install
      // the exact marker only after preflight so a failed read leaves no stale marker.
      const receipts = await Promise.all((reserved ? [own] : overlaps).map(row => read(row.key)));
      const current = receipts[0];
      const previous = !reserved || (current !== undefined && current !== '[]');
      const prior: Record<string, BatchStatus> = Object.assign({}, ...receipts.map(raw => JSON.parse(raw ?? '{}')));
      const evidence = rows.map((entries, index) => entries.find(entry => entry.content === ids[index]));
      const statuses = rows.map((entries, index): BatchStatus => {
        const id = ids[index]!;
        const exact = evidence[index];
        if (exact) return exact.result ? 'completed' : 'unverified';
        if (entries.some(entry => !entry.result && !ids.includes(entry.content))) return 'unverified';
        if (prior[id] === 'unverified' || prior[id] === 'completed') return 'unverified';
        if (prior[id] === 'failed') return 'failed';
        return 'not_attempted';
      });
      if (previous || statuses.includes('unverified')) {
        // A competing worker may have claimed the batch but not reached its first item.
        if (previous && !statuses.includes('unverified') && receipts.some(raw => !raw || raw === '{}')) {
          const pending = statuses.findIndex((status, index) => status === 'not_attempted' &&
            (reserved || overlaps.some(row => row.targets.includes(keyOf(writes[index]!)))));
          if (pending >= 0) statuses[pending] = 'unverified';
        }
        if (reserved && (!previous || statuses.every(status => status === 'completed'))) await release();
        return {
          replay: statuses,
          mirrored: evidence.some(entry => entry?.result?.workCalendarMirrored === true),
          optedOut: evidence.some(entry => entry?.result?.workCalendarOptedOut === true),
        };
      }
      if (!(await swap(key, current, '{}')).ok) throw new Error('Google batch changed during preflight');
      return { token: own.token, finish: async (items: readonly { status: string }[]) => {
        const retryable = items.every(item => item.status === 'failed' || item.status === 'not_attempted');
        const value = retryable ? '[]' : JSON.stringify(Object.fromEntries(items.map((item, index) => [ids[index], item.status])));
        // A lost settlement leaves the batch claimed. Never resume its tail automatically.
        const written = await swap(key, '{}', value).catch(warn);
        if (written?.ok && (retryable || items.every(item => item.status === 'completed'))) await release();
      } };
    } catch (error) {
      // No provider dispatch is possible until beginBatch returns.
      if (reserved) await release();
      warn(error);
      throw new GoogleWriteNotRecorded();
    }
  }

  function once(
    write: GoogleWrite,
    perform: () => Promise<Record<string, unknown>>,
    signal: AbortSignal,
    log?: FastifyBaseLogger,
  ): Promise<GoogleWriteOutcome> {
    const key = keyOf(write);
    const content = digest(write.content);
    const together = new Set([write.content, ...write.together ?? []].map(digest));
    const subject = digest(write.subject.normalize('NFC').trim().toLowerCase());
    const prior = new Map(completed.get(write.turn));
    return inTurn(key, async () => {
      signal.throwIfAborted();
      let claimed: GoogleWriteOutcome | undefined;
      try {
        claimed = await update<GoogleWriteOutcome | undefined>(key, (entries, blocked) => {
          const same = entries.find((entry) => entry.content === content);
          if (same) return { value: { kind: 'earlier', ...(same.result ? { result: same.result } : {}) } };
          const conflicts = entries.filter(entry => !entry.result || (!together.has(entry.content) &&
            (!prior.has(entry.content) || prior.get(entry.content) === subject)));
          if (conflicts.length) return { value: { kind: 'conflict', completed: conflicts.every(entry => !!entry.result) } };
          if (blocked) return { value: { kind: 'conflict', completed: false, blockedBatch: true } };
          return { entries: [...entries, { content }], value: undefined };
        }, write.effect.startsWith('event:') ? write : undefined);
      } catch (error) {
        log?.warn?.(safeErrorFields(error), 'google.write_record_failed');
        throw new GoogleWriteNotRecorded();
      }
      if (claimed) return claimed;
      // A record that cannot be saved keeps the claim, which reads as unknown.
      const settle = (change: (entries: Entry[]) => Entry[]) => update(key, (entries) => ({ entries: change(entries), value: undefined }))
        .catch((error) => { log?.warn?.(safeErrorFields(error), 'google.write_record_failed'); });
      const release = () => settle((entries) => entries.filter((entry) => entry.content !== content));
      if (signal.aborted) {
        await release();
        signal.throwIfAborted();
      }
      let result: Record<string, unknown>;
      try {
        result = await perform();
      } catch (error) {
        if (error instanceof GoogleApiError && error.kind !== 'uncertain') await release();
        throw error;
      }
      await settle((entries) => entries.map((entry) => entry.content === content ? compact({ content, result }) : entry));
      if (result.status === 'completed') {
        const seen = completed.get(write.turn) ?? new Map<string, string>();
        seen.set(content, subject);
        completed.set(write.turn, seen);
      }
      return { kind: 'written', result };
    });
  }
  return { once, beginBatch };
}
