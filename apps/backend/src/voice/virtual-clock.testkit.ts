import type WebSocket from 'ws';
import type { VoiceRelayClock } from './relay.js';

export interface VirtualClock extends VoiceRelayClock {
  /** The deadline of the earliest pending timer, or undefined when nothing is scheduled. */
  nextDeadline(): number | undefined;
  /** Moves the clock to `target`, firing every timer that falls due on the way in deadline order. */
  runTo(target: number): void;
}

interface Pending {
  readonly deadline: number;
  readonly order: number;
  readonly callback: () => void;
  readonly handle: ReturnType<typeof setTimeout>;
}

/** A clock whose timers only fire when a test moves it, so quiet windows cost no real time. */
export function createVirtualClock(): VirtualClock {
  let current = 1_000;
  let counter = 0;
  const pending = new Map<ReturnType<typeof setTimeout>, Pending>();
  const earliest = () => [...pending.values()].sort((a, b) => a.deadline - b.deadline || a.order - b.order)[0];
  return {
    now: () => current,
    setTimeout(callback, milliseconds) {
      const handle = { unref: () => handle, ref: () => handle, hasRef: () => false } as unknown as ReturnType<typeof setTimeout>;
      counter += 1;
      pending.set(handle, { deadline: current + Math.max(0, milliseconds), order: counter, callback, handle });
      return handle;
    },
    clearTimeout(handle) {
      if (handle) pending.delete(handle);
    },
    nextDeadline: () => earliest()?.deadline,
    runTo(target) {
      for (let next = earliest(); next && next.deadline <= target; next = earliest()) {
        current = Math.max(current, next.deadline);
        pending.delete(next.handle);
        next.callback();
      }
      current = Math.max(current, target);
    },
  };
}

const realSetTimeout = setTimeout;

function roundTrip(socket: WebSocket): Promise<void> {
  if (socket.readyState !== socket.OPEN) return Promise.resolve();
  return new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(guard);
      socket.off('pong', done);
      socket.off('close', done);
      resolve();
    };
    const guard = realSetTimeout(done, 250);
    socket.once('pong', done);
    socket.once('close', done);
    socket.ping();
  });
}

/**
 * Waits until every message the test and the relay have already sent over these sockets has been
 * handled. A ping answered after earlier frames proves they were read, so virtual time can move on
 * without racing real network delivery.
 */
export async function settle(sockets: readonly WebSocket[]): Promise<void> {
  // A socket that is still connecting cannot answer a ping; give the real handshake a moment.
  if (sockets.length === 0 || sockets.some(socket => socket.readyState !== socket.OPEN)) {
    await new Promise<void>(resolve => realSetTimeout(resolve, 2));
  }
  for (let round = 0; round < 2; round += 1) {
    await new Promise<void>(resolve => setImmediate(resolve));
    await Promise.all(sockets.map(roundTrip));
  }
  await new Promise<void>(resolve => setImmediate(resolve));
}
