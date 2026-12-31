import { EventEmitter } from 'node:events';
import sql from 'mssql';
import { describe, expect, it, vi } from 'vitest';
import { createHomeBriefing } from '../home/briefing.js';
import { createNowFeedStore } from './now-feed-store.js';
import { createProactiveStore } from './proactive-store.js';
import { createDatabaseWakeRetry } from './wake-retry.js';

const owner = '11111111-1111-4111-8111-111111111111';

type Request = { sqlTextOrProcedure: string; callback(error?: Error): void };

/**
 * The installed driver's pool, queue and request code over sockets that only record what is sent, wired as in production.
 * A statement holds its connection until `finish`, so `max` statements saturate the pool.
 */
async function localPool(max: number) {
  const sent: string[] = [];
  const running: Request[] = [];
  let cancelled = 0;
  const socket = () => {
    let request: Request | undefined;
    return Object.assign(new EventEmitter(), {
      execSql(next: Request) { request = next; sent.push(next.sqlTextOrProcedure); running.push(next); },
      cancel() {
        cancelled += 1;
        running.splice(running.indexOf(request!), 1);
        request!.callback(Object.assign(new Error('Canceled.'), { code: 'ECANCEL' }));
      },
    });
  };
  const pool = new sql.ConnectionPool({ server: 'fixture.invalid', database: 'fixture', pool: { min: 0, max } });
  Object.assign(pool, { _poolCreate: async () => socket(), _poolDestroy: async () => {}, _poolValidate: () => true });
  await pool.connect();
  createDatabaseWakeRetry(pool, new AbortController().signal);
  const finish = () => running.shift()!.callback();
  const saturate = async () => {
    const held = Array.from({ length: max }, () => pool.request().query('SELECT blocker'));
    await vi.waitFor(() => expect(running).toHaveLength(max));
    return async () => {
      for (let left = max; left > 0; left -= 1) finish();
      await Promise.all(held);
      // The queue is first come, first served, so everything queued before this statement is dealt with when it completes.
      let drained = false;
      void pool.request().query('SELECT blocker').then(() => { drained = true; });
      await vi.waitFor(() => {
        while (running.length) finish();
        expect(drained).toBe(true);
      });
    };
  };
  return { pool, sent, running, finish, saturate, cancelled: () => cancelled, sentFeeds: () => sent.filter(s => !s.includes('blocker')) };
}

const unused = () => { throw new Error('unused'); };

describe('reads on a saturated pool', () => {
  it('never sends what is left of a Home read after one part of it fails', async () => {
    const db = await localPool(1);
    const release = await db.saturate();
    const proactive = createProactiveStore(db.pool, owner);
    const home = createHomeBriefing({
      store: { read: unused, save: unused }, situation: { read: unused }, instruction: unused, budget: unused,
      now: () => new Date(),
      // Production reads the brain switch and the settings side by side.
      settings: async signal => {
        await Promise.all([Promise.reject(new Error('switch unreadable')), proactive.settings.read(signal)]);
        return null;
      },
    });
    await expect(home.read(AbortSignal.timeout(100))).rejects.toThrow('switch unreadable');
    await release();
    expect(db.sentFeeds()).toEqual([]);
  });

  it('releases a queued caller at its deadline and never sends its statement, though the pool holds its place', async () => {
    const db = await localPool(1);
    const release = await db.saturate();
    const store = createProactiveStore(db.pool, owner);
    const signal = AbortSignal.timeout(30);
    const reads = [store.settings.read(signal), store.sources.list(signal)];
    await Promise.all(reads.map(read => expect(read).rejects.toMatchObject({ code: 'ECANCEL' })));
    // The driver has no way to withdraw a queued acquisition; it is handed a connection later and releases it unused.
    expect(db.pool.pending).toBe(2);
    await release();
    expect(db.sentFeeds()).toEqual([]);
  });

  it('bounds how long a Now poll waits, for a connection or for an answer', async () => {
    const db = await localPool(1);
    const release = await db.saturate();
    const now = createNowFeedStore(db.pool, () => {}, 50);
    const polls = await Promise.allSettled([now.read(), now.read()]);
    expect(polls.map(poll => poll.status === 'rejected' && poll.reason.name)).toEqual(['TimeoutError', 'TimeoutError']);
    await release();
    expect(db.sentFeeds()).toEqual([]);

    await expect(now.read()).rejects.toMatchObject({ name: 'TimeoutError' });
    await vi.waitFor(() => expect(db.cancelled()).toBe(1));
    expect(db.sentFeeds()).toHaveLength(1);
    expect([db.pool.pending, db.pool.borrowed]).toEqual([0, 0]);
  });
});
