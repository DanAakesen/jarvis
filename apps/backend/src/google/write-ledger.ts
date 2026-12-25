import { createHash } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import type { SettingsStore } from '../core/settings.js';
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
  readonly label: string;
}

export type GoogleWriteOutcome =
  | { readonly kind: 'written'; readonly result: Record<string, unknown> }
  /** The same write was asked before. No result means nobody knows whether Google did it. */
  | { readonly kind: 'earlier'; readonly result?: Record<string, unknown> }
  /** The message already wrote something else with this effect, so this may be the same action in other words. */
  | { readonly kind: 'conflict'; readonly label: string; readonly completed: boolean };

interface Entry { readonly content: string; readonly label: string; readonly result?: Record<string, unknown> }

export class GoogleWriteNotRecorded extends ToolFailure {
  constructor() {
    super('I could not record this action, so I did not send or create it. Try again shortly.');
    // Marks a failure that reached Google with nothing, so the same call may be tried again.
    this.cause = new GoogleApiError('unavailable');
  }
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

/**
 * One SQL row per message and effect, claimed before Google is called. A claim without a result stays after a crash,
 * a lost answer or a failed save, and blocks the write from being sent again. Only a known refusal releases it.
 */
export function googleWriteLedger(store?: SettingsStore) {
  const local = new Map<string, string>();
  const durable = store?.readInternal && store.compareAndWriteInternal ? store : undefined;
  const read = async (key: string) => durable ? durable.readInternal!(key) : local.get(key);
  const swap = async (key: string, expected: string | undefined, value: string) => {
    if (durable) return durable.compareAndWriteInternal!(key, expected, value);
    if (local.get(key) !== expected) return { ok: false as const, current: local.get(key) };
    local.set(key, value);
    return { ok: true as const };
  };

  async function update<T>(key: string, change: (entries: Entry[]) => { entries?: Entry[]; value: T }): Promise<T> {
    let raw = await read(key);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const entries: unknown = raw === undefined ? [] : JSON.parse(raw);
      if (!Array.isArray(entries)) throw new TypeError('Invalid Google write record');
      const next = change(entries as Entry[]);
      if (!next.entries) return next.value;
      const written = await swap(key, raw, JSON.stringify(next.entries));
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

  return function once(
    write: GoogleWrite,
    perform: () => Promise<Record<string, unknown>>,
    signal: AbortSignal,
    log?: FastifyBaseLogger,
  ): Promise<GoogleWriteOutcome> {
    const key = `google.write.${digest(JSON.stringify([write.messageId, write.effect]))}`;
    const content = digest(write.content);
    const together = new Set([write.content, ...write.together ?? []].map(digest));
    return inTurn(key, async () => {
      signal.throwIfAborted();
      let claimed: GoogleWriteOutcome | undefined;
      try {
        claimed = await update<GoogleWriteOutcome | undefined>(key, (entries) => {
          const same = entries.find((entry) => entry.content === content);
          if (same) return { value: { kind: 'earlier', ...(same.result ? { result: same.result } : {}) } };
          const other = entries.find((entry) => !together.has(entry.content));
          if (other) return { value: { kind: 'conflict', label: other.label, completed: other.result?.status === 'completed' } };
          return { entries: [...entries, { content, label: write.label }], value: undefined };
        });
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
      await settle((entries) => entries.map((entry) => entry.content === content ? { ...entry, result } : entry));
      return { kind: 'written', result };
    });
  };
}
