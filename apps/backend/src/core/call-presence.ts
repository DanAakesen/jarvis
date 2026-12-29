import { createHash } from 'node:crypto';
import type { SettingsStore } from './settings.js';

/*
 * Which of Dan's calls are running, and the Live conversation a recovery may continue (#2910). A call holds its presence for as
 * long as it runs, and the database drops it when the holding process dies, so "no call is running" is read across processes and
 * never guessed from a timeout. Each process also counts its own calls, so one that failed to register or lost its lock is still
 * seen where it runs.
 */

export interface CallPresenceHold {
  release(): Promise<void>;
  /** Whether no other call of the owner is registered now. */
  alone(): Promise<boolean>;
}

export interface CallPresence {
  /**
   * Registers one running call of `owner`. With `onlyIfIdle` it registers only when no call of the owner is registered anywhere,
   * otherwise `busy`. Rejects when that cannot be established.
   */
  enter(owner: string, onlyIfIdle: boolean): Promise<CallPresenceHold | 'busy'>;
}

const RETRY_MS = 5_000;

const running = new WeakMap<CallPresence, Map<string, number>>();

/** Counts a call of `owner` this process runs, registered or not, until the returned function is called. */
export function countCall(presence: CallPresence, owner: string): () => void {
  const calls = running.get(presence) ?? new Map<string, number>();
  running.set(presence, calls);
  const key = owner.toLowerCase();
  calls.set(key, (calls.get(key) ?? 0) + 1);
  let counted = true;
  return () => {
    if (!counted) return;
    counted = false;
    calls.set(key, calls.get(key)! - 1);
  };
}

/** How many calls of `owner` this process runs on `presence`. */
export const callsHere = (presence: CallPresence, owner: string): number => running.get(presence)?.get(owner.toLowerCase()) ?? 0;

/**
 * The presence of an ordinary call: it never delays or fails the call, and is tried again while the call runs. Its `alone` counts
 * this process's calls too, and rejects until the call is registered.
 */
export function holdCallPresence(
  presence: CallPresence | null | undefined, owner: string, failed: (error: unknown) => void,
): CallPresenceHold {
  const uncount = presence ? countCall(presence, owner) : undefined;
  let held: CallPresenceHold | undefined;
  let released = false;
  let retry: NodeJS.Timeout | undefined;
  let entering = Promise.resolve();
  const enter = (from: CallPresence): void => {
    entering = from.enter(owner, false).then(async result => {
      if (result === 'busy') return;
      if (released) await result.release();
      else held = result;
    }).catch(error => {
      failed(error);
      if (released) return;
      retry = setTimeout(() => enter(from), RETRY_MS);
      retry.unref?.();
    });
  };
  if (presence) enter(presence);
  return {
    async alone() {
      await entering;
      if (!held) throw new Error('Call presence not registered');
      return callsHere(presence!, owner) === 1 && held.alone();
    },
    async release() {
      released = true;
      clearTimeout(retry);
      await entering;
      const current = held;
      held = undefined;
      await current?.release().catch(failed);
      uncount?.();
    },
  };
}

/** The latest Live call on one device kind, kept so a recovery after a restart can tell whose conversation it may continue. */
export interface RecoverableCall {
  readonly jarvisSessionId: string;
  /** The login that held it, hashed: only the same one continues it. */
  readonly login: string;
  /** The server process holding it, so another one's shutdown leaves it open. */
  readonly holder: string;
  /** Dan ended it, so it is not continued. */
  readonly ended: boolean;
}

export interface CallRecovery {
  read(owner: string, scope: string): Promise<RecoverableCall | undefined>;
  write(owner: string, scope: string, record: RecoverableCall): Promise<void>;
  /** Marks the recorded conversation ended, if it is still that one. */
  end(owner: string, scope: string, jarvisSessionId: string): Promise<void>;
}

export const loginOf = (ownerSessionId: string | undefined): string =>
  createHash('sha256').update(ownerSessionId ?? '').digest('hex');

/** The records as internal settings rows, which no settings route returns. Nothing without a store that can compare and write. */
export function createCallRecovery(settings: SettingsStore | null | undefined): CallRecovery | undefined {
  if (!settings?.readInternal || !settings.writeInternal || !settings.compareAndWriteInternal) return undefined;
  const key = (scope: string) => `voice.live.recovery.${scope}`;
  const parse = (raw: string | undefined, owner: string): RecoverableCall | undefined => {
    if (raw === undefined) return undefined;
    const value = JSON.parse(raw) as Partial<RecoverableCall> & { owner?: unknown };
    if (value.owner !== owner || typeof value.jarvisSessionId !== 'string' || typeof value.login !== 'string' ||
        typeof value.holder !== 'string' || typeof value.ended !== 'boolean') return undefined;
    return { jarvisSessionId: value.jarvisSessionId, login: value.login, holder: value.holder, ended: value.ended };
  };
  return {
    read: async (owner, scope) => parse(await settings.readInternal!(key(scope)), owner),
    write: (owner, scope, record) => settings.writeInternal!(key(scope), JSON.stringify({ owner, ...record })),
    async end(owner, scope, jarvisSessionId) {
      const raw = await settings.readInternal!(key(scope));
      const current = parse(raw, owner);
      if (current?.jarvisSessionId !== jarvisSessionId || current.ended) return;
      await settings.compareAndWriteInternal!(key(scope), raw, JSON.stringify({ owner, ...current, ended: true }));
    },
  };
}
