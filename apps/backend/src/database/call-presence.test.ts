import sql from 'mssql';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CallPresenceHold } from '../core/call-presence.js';
import { createCallPresence } from './call-presence.js';

/*
 * The real presence over mssql's own transaction and request state machine; only the network is faked. A shared lock stays with
 * its connection until that transaction rolls back, as SQL Server keeps it.
 */

function fakeServer() {
  const locks = new Set<object>();
  let paused: { match: string; reached: () => void; answer: Promise<Error | undefined> } | undefined;
  vi.spyOn(sql.ConnectionPool.prototype, 'connect').mockImplementation(async function (this: sql.ConnectionPool) { return this; });
  vi.spyOn(sql.ConnectionPool.prototype, 'close').mockImplementation(async () => {});
  const pool = sql.ConnectionPool.prototype as unknown as { acquire: unknown; release: unknown };
  vi.spyOn(pool as { acquire(who: unknown, done: (...args: unknown[]) => void): void }, 'acquire')
    .mockImplementation(function (this: sql.ConnectionPool, _who, done) {
      const connection = {
        on() {}, removeListener() {},
        beginTransaction: (ready: () => void) => { setImmediate(ready); },
        rollbackTransaction: (ready: () => void) => { setImmediate(() => { locks.delete(connection); ready(); }); },
      };
      setImmediate(done, null, connection, (this as unknown as { config: unknown }).config);
    });
  vi.spyOn(pool as { release(connection: unknown): void }, 'release').mockImplementation(() => {});
  type Request = { parent: { acquire(who: unknown, done: (error: Error | null, held: object) => void): void; release(held: object): void };
    parameters: Record<string, { value: unknown }> };
  vi.spyOn(sql.Request.prototype as unknown as { _query(command: string, done: (...args: unknown[]) => void): void }, '_query')
    .mockImplementation(function (this: unknown, command, done) {
      const request = this as Request;
      request.parent.acquire(request, (error, held) => {
        if (error) return done(error);
        const answer = (failure?: Error) => setImmediate(() => {
          let rows: unknown[] = [];
          if (!failure && command.includes('APPLOCK_TEST')) rows = [{ alone: [...locks].every(lock => lock === held) ? 1 : 0 }];
          else if (!failure && command.includes('@onlyIfIdle')) {
            const busy = !!request.parameters.onlyIfIdle!.value && [...locks].some(lock => lock !== held);
            if (!busy) locks.add(held);
            rows = [{ held: !busy }];
          }
          request.parent.release(held);
          if (failure) done(failure);
          else done(null, [rows], {}, [rows.length]);
        });
        const wait = paused && command.includes(paused.match) ? paused : undefined;
        if (!wait) return answer();
        paused = undefined;
        wait.reached();
        void wait.answer.then(answer);
      });
    });
  return {
    held: () => locks.size,
    /** Holds the next query containing `match` in flight until it is answered or failed. */
    pause(match: string) {
      const reached = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<Error | undefined>();
      paused = { match, reached: reached.resolve, answer: answer.promise };
      return { reached: reached.promise, answer: () => answer.resolve(undefined), fail: () => answer.resolve(new Error('check failed')) };
    },
  };
}

const create = () => createCallPresence({ server: 'x', database: 'y', options: {} });
const enter = async (presence: ReturnType<typeof create>, onlyIfIdle: boolean) =>
  await presence.enter('owner', onlyIfIdle) as CallPresenceHold;

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('call presence on SQL', () => {
  it('a release while the grant check is in flight still drops the lock, so the next idle entry gets in', async () => {
    const server = fakeServer();
    const presence = create();
    const hold = await enter(presence, true);
    const check = server.pause('APPLOCK_TEST');
    const alone = hold.alone();
    await check.reached;
    const released = [hold.release(), hold.release()];
    check.answer();
    await expect(alone).resolves.toBe(true);
    await Promise.all(released);
    expect(server.held()).toBe(0);
    await (await enter(presence, true)).release();
  });

  it('a failed check ends its transaction, so neither the lock nor the gate stays behind', async () => {
    const server = fakeServer();
    const presence = create();
    const hold = await enter(presence, true);
    const check = server.pause('APPLOCK_TEST');
    const alone = hold.alone();
    await check.reached;
    check.fail();
    await expect(alone).rejects.toThrow('check failed');
    expect(server.held()).toBe(0);
    await expect(hold.alone()).rejects.toThrow('Call presence lost');
    await hold.release();
    await (await enter(presence, true)).release();
  });

  it('a keepalive that comes due during a check waits for it instead of dropping the lock', async () => {
    const server = fakeServer();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const presence = create();
    const hold = await enter(presence, false);
    const check = server.pause('APPLOCK_TEST');
    const alone = hold.alone();
    await check.reached;
    vi.advanceTimersByTime(60_000);
    check.answer();
    await expect(alone).resolves.toBe(true);
    await expect(hold.alone()).resolves.toBe(true);
    expect(server.held()).toBe(1);
    await hold.release();
    expect(server.held()).toBe(0);
  });

  it('closing while an entry is in flight leaves no lock behind', async () => {
    const server = fakeServer();
    const presence = create();
    const query = server.pause('@onlyIfIdle');
    const entry = presence.enter('owner', false);
    await query.reached;
    const closing = presence.close();
    query.answer();
    await expect(entry).rejects.toThrow('Call presence closed');
    await closing;
    expect(server.held()).toBe(0);
  });
});
