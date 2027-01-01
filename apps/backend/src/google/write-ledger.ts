import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import type { InternalSettingGuard, SettingsStore } from '../core/settings.js';
import { ToolFailure } from '../core/tool-registry.js';
import { safeErrorFields } from '../logging.js';
import { GoogleApiError, GoogleWriteNotStarted } from './api-client.js';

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
export const googleWriteTurn = new AsyncLocalStorage<{
  /** The grant itself remains the write identity. No event content crosses this boundary. */
  readonly onIncompleteCalendarBatch?: () => void;
  /** Called once per dispatched batch. The returned observer ends the pending interval at the provider outcome. */
  readonly onCalendarBatchDispatch?: () => (confirmed: boolean) => void;
}>();

export type GoogleWriteOutcome =
  | { readonly kind: 'written'; readonly result: Record<string, unknown> }
  /** The same write was asked before. No result means nobody knows whether Google did it. */
  | { readonly kind: 'earlier'; readonly result?: Record<string, unknown> }
  /** The message already wrote something else with this effect, so this may be the same action in other words. */
  | { readonly kind: 'conflict'; readonly completed: boolean; readonly blockedBatch?: boolean };

interface Entry { readonly content: string; readonly owner?: string; readonly result?: Record<string, unknown> }

// Keep only the evidence needed to answer a replay. Drop old labels, free text and other fields
// even on read, without ever discarding an unsettled claim or upgrading its certainty.
function compact(entry: Entry): Entry {
  if (!entry || !/^[a-f0-9]{64}$/u.test(entry.content)) throw new TypeError('Invalid Google write claim');
  const { content, owner, result } = entry;
  if (result?.status !== 'completed') {
    return typeof owner === 'string' && /^[a-f0-9-]{36}$/u.test(owner) ? { content, owner } : { content };
  }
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
/** A title or place as space-padded plain words, so one can be found inside another at word boundaries. */
export const words = (value: string) => ' ' + value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() + ' ';
const rewords = (left: string, right: string) => words(left).includes(words(right)) || words(right).includes(words(left));
const keyOf = (write: GoogleWrite) => `google.write.${digest(JSON.stringify([write.messageId, write.effect]))}`;
type BatchStatus = 'completed' | 'unverified' | 'failed' | 'not_attempted';
const targetsKey = (messageId: string) => `google.targets.${digest(messageId)}`;

// A thrown transaction may have rolled back or committed and lost its reply.
// Retry only a storage operation that rereads and checks its original owner.
async function retryOwnedCleanup(cleanup: () => Promise<unknown>, warn: (error: unknown) => void) {
  try { await cleanup(); }
  catch (error) {
    warn(error);
    await cleanup().catch(warn);
  }
}
interface Reservation {
  token: string;
  key: string;
  targets: string[];
  /** Only the original ordered request may replace a worker before its first event claim.
   * Absence includes older, possibly dispatched batches and must never authorize takeover. */
  preflight?: string;
}

function ownerMarker(raw: string | undefined) {
  return raw !== undefined && /^\{"owner":"[0-9a-f-]{36}"\}$/u.test(raw);
}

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
    if (guard?.replaceWith !== undefined) local.set(guard.key, guard.replaceWith);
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
      const rows = guard ? reservations(guard.expected) : [];
      const owner = rows.find(row => row.targets.includes(key));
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
      let claimGuard: InternalSettingGuard | undefined = guard;
      if (admission?.batchToken && owner?.preflight && guard) {
        // The reservation becomes non-replaceable in the transaction that creates
        // the first event claim. A rollback leaves both rows in preflight.
        delete owner.preflight;
        claimGuard = { ...guard, replaceWith: JSON.stringify(rows) };
      }
      const written = await swap(key, raw, value, claimGuard);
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

  // Successes returned in this live turn can precede a distinct action. Events asked for together also can, once the
  // first succeeded and the titles are clearly different. An interrupted write, another grant or a restart cannot.
  const completed = new WeakMap<object, Map<string, string>>();

  // Reserve every target in one compare-and-write. Release only this worker's token,
  // preserving disjoint batches that may have started while this one was running.
  async function changeReservation(registry: string, own: Reservation, action: 'reserve' | 'release') {
    let raw = await read(registry);
    for (let attempt = 0; attempt < 8; attempt++) {
      const rows = reservations(raw);
      let next: Reservation[];
      let replaced = false;
      if (action === 'release') {
        next = rows.filter(row => row.token !== own.token);
        if (next.length === rows.length) return { overlaps: [], replaced: false };
      } else {
        const overlaps = rows.filter(row => row.targets.some(target => own.targets.includes(target)));
        const prior = overlaps[0];
        if (prior && (overlaps.length !== 1 || !prior.preflight || prior.preflight !== own.preflight || prior.key !== own.key)) {
          return { overlaps, replaced: false };
        }
        replaced = !!prior;
        const reservation = { ...own };
        if (!prior) {
          // Adopting an orphaned receipt must never manufacture proof of preflight.
          const receipt = await read(own.key);
          if (receipt !== undefined && receipt !== '[]') delete reservation.preflight;
        }
        next = [...rows.filter(row => row !== prior), reservation];
      }
      const written = await swap(registry, raw, JSON.stringify(next));
      if (written.ok) return { overlaps: [], replaced };
      raw = written.current;
    }
    throw new Error('Google batch reservations are contended');
  }

  // Fence both marker installation and settlement. A paused worker must not be able
  // to overwrite its replacement's receipt, even before the replacement reads it.
  async function recordBatch(registry: string, own: Reservation, expected: string | undefined, value: string,
    release: 'retain' | 'preflight' | 'release' = 'retain') {
    for (let attempt = 0; attempt < 8; attempt++) {
      const raw = await read(registry);
      const rows = reservations(raw);
      const owner = rows.find(row => row.token === own.token);
      if (!owner || (release === 'preflight' && !owner.preflight)) return false;
      const result = await swap(own.key, expected, value, {
        key: registry, expected: raw,
        ...(release === 'retain' ? {} : { replaceWith: JSON.stringify(rows.filter(row => row !== owner)) }),
      });
      if (result.ok) return true;
      if (result.current !== expected) return false;
    }
    return false;
  }

  async function beginBatch(writes: readonly GoogleWrite[], log?: FastifyBaseLogger) {
    const ids = writes.map(write => digest(write.content));
    const key = `google.batch.${digest(JSON.stringify([writes[0]!.messageId, [...ids].sort()]))}`;
    const registry = targetsKey(writes[0]!.messageId);
    const own = { token: randomUUID(), key, targets: [...new Set(writes.map(keyOf))], preflight: digest(JSON.stringify(ids)) };
    const marker = JSON.stringify({ owner: own.token });
    const warn = (error: unknown) => log?.warn?.(safeErrorFields(error), 'google.batch_record_failed');
    const release = () => changeReservation(registry, own, 'release').catch(warn);
    let releaseOnFailure = false;
    try {
      const { overlaps, replaced } = await changeReservation(registry, own, 'reserve');
      const reserved = !overlaps.length;
      // Replaced preflights may already own a marker. Keep that pairing across
      // another outage so a future retry still has positive proof of preflight.
      releaseOnFailure = reserved && !replaced;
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
      const previous = !reserved || (current !== undefined && current !== '[]' && !(replaced && ownerMarker(current)));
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
        if (previous && !statuses.includes('unverified') && receipts.some(raw => !raw || raw === '{}' || ownerMarker(raw))) {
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
      // A marker CAS can commit and then throw. Its replaceable reservation must
      // survive in that case, and only the original batch may supersede it.
      releaseOnFailure = false;
      if (!await recordBatch(registry, own, current, marker)) throw new Error('Google batch changed during preflight');
      return { token: own.token, finish: async (items: readonly { status: string }[], claimError = false) => {
        const retryable = items.every(item => item.status === 'failed' || item.status === 'not_attempted');
        const value = retryable ? '[]' : JSON.stringify(Object.fromEntries(items.map((item, index) => [ids[index], item.status])));
        // A thrown first claim may have committed. Only release it if the same
        // transaction proves it stayed in preflight. A partial batch keeps its fence.
        const disposition = retryable && claimError ? 'preflight' :
          retryable || items.every(item => item.status === 'completed') ? 'release' : 'retain';
        await retryOwnedCleanup(() => recordBatch(registry, own, marker, value, disposition), warn);
      } };
    } catch (error) {
      // No provider dispatch is possible until beginBatch returns.
      if (releaseOnFailure) await release();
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
    const owner = randomUUID();
    const together = new Set([write.content, ...write.together ?? []].map(digest));
    const subject = write.subject.normalize('NFC').trim().toLowerCase();
    const prior = new Map(completed.get(write.turn));
    const follows = (earlier: string) => {
      const returned = prior.get(earlier);
      if (returned !== undefined) return returned !== subject;
      const beside = write.effect.startsWith('event:') ? completed.get(write.turn)?.get(earlier) : undefined;
      return beside !== undefined && !rewords(beside, subject);
    };
    return inTurn(key, async () => {
      if (signal.aborted) throw new GoogleWriteNotStarted();
      let claimed: GoogleWriteOutcome | undefined;
      try {
        claimed = await update<GoogleWriteOutcome | undefined>(key, (entries, blocked) => {
          const same = entries.find((entry) => entry.content === content);
          if (same) return { value: { kind: 'earlier', ...(same.result ? { result: same.result } : {}) } };
          const conflicts = entries.filter(entry => !entry.result || (!together.has(entry.content) && !follows(entry.content)));
          if (conflicts.length) return { value: { kind: 'conflict', completed: conflicts.every(entry => !!entry.result) } };
          if (blocked) return { value: { kind: 'conflict', completed: false, blockedBatch: true } };
          return { entries: [...entries, { content, owner }], value: undefined };
        }, write.effect.startsWith('event:') ? write : undefined);
      } catch (error) {
        log?.warn?.(safeErrorFields(error), 'google.write_record_failed');
        throw new GoogleWriteNotRecorded();
      }
      if (claimed) return claimed;
      // An identical request can claim the same content after a committed release.
      // Neither a late release nor a late result belongs to that new attempt.
      const warn = (error: unknown) => log?.warn?.(safeErrorFields(error), 'google.write_record_failed');
      const settle = (result?: Record<string, unknown>) => update(key, entries => {
        const index = entries.findIndex(entry => entry.owner === owner && entry.content === content && !entry.result);
        if (index < 0) return { value: undefined };
        if (result) entries[index] = compact({ content, result });
        else entries.splice(index, 1);
        return { entries, value: undefined };
      });
      const release = () => retryOwnedCleanup(() => settle(), warn);
      if (signal.aborted) {
        await release();
        throw new GoogleWriteNotStarted();
      }
      let result: Record<string, unknown>;
      try {
        result = await perform();
      } catch (error) {
        if (error instanceof GoogleApiError && error.kind === 'unavailable' && !(error instanceof GoogleWriteNotStarted)) {
          throw new GoogleApiError('uncertain');
        }
        if (error instanceof GoogleApiError && error.kind !== 'uncertain') await release();
        throw error;
      }
      await settle(result).catch(warn);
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
