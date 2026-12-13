import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { createUsageCache, UsageNotConnected } from '../operations/usage-cache.js';
import { registerUsageBillingRoutes } from './usage-billing.js';

const minute = 60_000;

function cache() {
  const clock = { now: Date.parse('2026-12-12T10:00:00Z') };
  const onRefreshFailed = vi.fn();
  const usage = createUsageCache({
    ttlMs: 60 * minute, retryAfterFailureMs: 5 * minute, timeoutMs: 25_000, now: () => clock.now,
    unavailableReason: 'Not answering.', onRefreshFailed,
  });
  return { clock, usage, onRefreshFailed };
}

afterEach(() => { vi.useRealTimers(); });

describe('Usage billing cache', () => {
  it('serves the last good answer with its age while refreshing, and after a failed refresh', async () => {
    const { clock, usage, onRefreshFailed } = cache();
    const load = vi.fn().mockResolvedValueOnce({ total: 1 }).mockRejectedValueOnce(new Error('429'));
    expect(await usage.read('bill', load)).toEqual({ total: 1, status: 'ok', fetchedAt: '2026-12-12T10:00:00.000Z', stale: false });
    clock.now += 59 * minute;
    await usage.read('bill', load);
    expect(load).toHaveBeenCalledTimes(1);
    clock.now += 2 * minute;
    // Expired: the old answer comes back at once, marked stale, and the refresh runs behind it and fails.
    expect(await usage.read('bill', load)).toMatchObject({ total: 1, stale: true });
    await vi.waitFor(() => expect(onRefreshFailed).toHaveBeenCalledOnce());
    expect(await usage.read('bill', load)).toMatchObject({ total: 1, stale: true, refreshError: 'Not answering.' });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('runs one refresh at a time and reports not connected or unavailable when there is nothing to show', async () => {
    const { usage } = cache();
    let release!: () => void;
    const first = vi.fn(() => new Promise<object>(resolve => { release = () => resolve({ ok: 1 }); }));
    const second = vi.fn().mockRejectedValue(new UsageNotConnected('Needs a role.'));
    const reads = [usage.read('a', first), usage.read('b', second)];
    await vi.waitFor(() => expect(first).toHaveBeenCalled());
    expect(second).not.toHaveBeenCalled();
    release();
    expect((await Promise.all(reads))[1]).toMatchObject({ status: 'not_connected', reason: 'Needs a role.' });
    expect(await usage.read('c', vi.fn().mockRejectedValue(new Error('500')))).toMatchObject({ status: 'unavailable', reason: 'Not answering.' });
  });

  it('aborts a refresh at its time limit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { usage } = cache();
    let aborted = false;
    const read = usage.read('slow', signal => new Promise<object>(() => { signal.addEventListener('abort', () => { aborted = true; }); }));
    await vi.advanceTimersByTimeAsync(25_000);
    expect(await read).toMatchObject({ status: 'unavailable' });
    expect(aborted).toBe(true);
  });
});

describe('Usage billing routes', () => {
  it('answers not connected for both parts when billing is not set up, and only to the owner', async () => {
    const app = Fastify();
    app.decorate('usageBilling', null);
    app.decorateRequest('principal', null);
    app.addHook('onRequest', async request => {
      if (request.headers.authorization) (request as { principal: unknown }).principal = { kind: 'owner' };
    });
    registerUsageBillingRoutes(app);
    try {
      expect((await app.inject({ url: '/usage/github' })).statusCode).toBe(401);
      const azure = await app.inject({ url: '/usage/azure?period=current_month&groupBy=meter', headers: { authorization: 'Bearer x' } });
      expect(azure.json()).toMatchObject({
        period: 'current_month', groupBy: 'meter', bill: { status: 'not_connected' }, budget: { status: 'not_connected' },
      });
      expect((await app.inject({ url: '/usage/azure?period=all', headers: { authorization: 'Bearer x' } })).statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});
