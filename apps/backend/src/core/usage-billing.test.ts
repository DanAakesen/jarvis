import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { createAzureCostReader, AzureUsageError, type AzureCostReader } from '../operations/azure-cost.js';
import type { GitHubBillingReader } from '../operations/github-billing.js';
import { createUsageCache, UsageNotConnected } from '../operations/usage-cache.js';
import { createUsageBilling, registerUsageBillingRoutes } from './usage-billing.js';

const minute = 60_000;
const disconnected = async (): Promise<never> => { throw new UsageNotConnected('Not configured'); };
const optionalReads = { subscription: disconnected, detail: disconnected, previous: disconnected };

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

  it('keeps the budget when Azure throttles the bill, says so, and asks again only after Azure\'s wait (#2546)', async () => {
    let now = Date.parse('2026-12-13T18:00:00Z');
    const failures: unknown[][] = [];
    const bill = vi.fn<AzureCostReader['bill']>()
      .mockRejectedValueOnce(new AzureUsageError('cost_query', { statusCode: 429, retryAfterMs: 10 * minute }))
      .mockResolvedValue({ total: 1 } as Awaited<ReturnType<AzureCostReader['bill']>>);
    const budget = vi.fn<AzureCostReader['budget']>().mockResolvedValue({ spent: 2 } as Awaited<ReturnType<AzureCostReader['budget']>>);
    const usage = createUsageBilling({
      azure: { bill, budget, ...optionalReads }, github: {} as GitHubBillingReader, timeZone: 'Europe/Copenhagen',
      now: () => new Date(now), onRefreshFailed: (...args) => failures.push(args),
    });
    try {
      const first = await usage.azure('30d', 'service');
      expect(first.bill).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('limiting cost queries') });
      expect(first.budget).toMatchObject({ status: 'ok', spent: 2 });
      expect(failures).toEqual([['bill:30d:service:2026-12-13', expect.any(AzureUsageError), 'none']]);
      now += 6 * minute;
      expect((await usage.azure('30d', 'service')).bill).toMatchObject({ status: 'unavailable' });
      expect(bill).toHaveBeenCalledOnce();
      now += 5 * minute;
      expect((await usage.azure('30d', 'service')).bill).toMatchObject({ status: 'ok', total: 1, stale: false });
      expect(budget).toHaveBeenCalledOnce();
    } finally {
      await usage.close();
    }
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
  it('answers not connected for both parts when billing is not set up, sets private no-store, and enforces owner access', async () => {
    const app = Fastify();
    app.decorate('usageBilling', null);
    app.decorate('ownerObjectId', '11111111-1111-4111-8111-111111111111');
    app.decorateRequest('principal', null);
    app.addHook('onRequest', async request => {
      if (request.headers.authorization === 'Bearer owner') {
        (request as { principal: unknown }).principal = { objectId: '11111111-1111-4111-8111-111111111111' };
      } else if (request.headers.authorization === 'Bearer other') {
        (request as { principal: unknown }).principal = { objectId: '22222222-2222-4222-8222-222222222222' };
      }
    });
    registerUsageBillingRoutes(app);
    try {
      const unauth = await app.inject({ url: '/usage/github' });
      expect(unauth.statusCode).toBe(401);
      expect(unauth.headers['cache-control']).toBe('private, no-store');

      const forbiddenAzure = await app.inject({ url: '/usage/azure', headers: { authorization: 'Bearer other' } });
      expect(forbiddenAzure.statusCode).toBe(403);
      expect(forbiddenAzure.headers['cache-control']).toBe('private, no-store');

      const forbiddenGithub = await app.inject({ url: '/usage/github', headers: { authorization: 'Bearer other' } });
      expect(forbiddenGithub.statusCode).toBe(403);
      expect(forbiddenGithub.headers['cache-control']).toBe('private, no-store');

      const azure = await app.inject({ url: '/usage/azure?period=current_month&groupBy=meter', headers: { authorization: 'Bearer owner' } });
      expect(azure.statusCode).toBe(200);
      expect(azure.headers['cache-control']).toBe('private, no-store');
      expect(azure.json()).toMatchObject({
        period: 'current_month', groupBy: 'meter', bill: { status: 'not_connected' }, budget: { status: 'not_connected' },
      });

      const github = await app.inject({ url: '/usage/github', headers: { authorization: 'Bearer owner' } });
      expect(github.statusCode).toBe(200);
      expect(github.headers['cache-control']).toBe('private, no-store');
      expect(github.json()).toMatchObject({
        status: 'not_connected',
      });

      expect((await app.inject({ url: '/usage/azure?period=all', headers: { authorization: 'Bearer owner' } })).statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('serves GitHub USD billing periods with freshness metadata and does not poll remote billing unless requested', async () => {
    const bill = vi.fn<AzureCostReader['bill']>().mockResolvedValue({
      currency: 'DKK',
      total: 123.45,
      from: '2026-04-01',
      to: '2026-04-20',
      groups: [{ name: 'Container Apps', total: 123.45 }],
      daily: [{ date: '2026-04-20', total: 12.34 }],
    } as unknown as Awaited<ReturnType<AzureCostReader['bill']>>);
    const budget = vi.fn<AzureCostReader['budget']>().mockResolvedValue({
      currency: 'DKK',
      amount: 500,
      spent: 123.45,
      forecast: 200,
      name: 'monthly-azure',
      period: { from: '2026-04-01', to: '2026-04-30' },
    } as unknown as Awaited<ReturnType<AzureCostReader['budget']>>);
    const githubUsage = vi.fn<GitHubBillingReader['usage']>().mockResolvedValue({
      currency: 'USD',
      grossTotal: 19.5,
      discountTotal: 19.5,
      netTotal: 0,
      from: '2026-04-01',
      to: '2026-04-20',
      products: [{ name: 'Actions', gross: 19.5, discount: 19.5, net: 0 }],
    } as unknown as Awaited<ReturnType<GitHubBillingReader['usage']>>);

    const usage = createUsageBilling({
      azure: { bill, budget, ...optionalReads },
      github: { usage: githubUsage },
      timeZone: 'Europe/Copenhagen',
      now: () => new Date('2026-04-20T10:00:00.000Z'),
    });
    const app = Fastify();
    app.decorate('usageBilling', usage);
    app.decorate('ownerObjectId', '11111111-1111-4111-8111-111111111111');
    app.decorateRequest('principal', null);
    app.addHook('onRequest', async request => {
      if (request.headers.authorization === 'Bearer owner') {
        (request as { principal: unknown }).principal = { objectId: '11111111-1111-4111-8111-111111111111' };
      }
    });
    registerUsageBillingRoutes(app);
    try {
      // Nothing is polled on boot or idle before an explicit usage route request
      expect(bill).not.toHaveBeenCalled();
      expect(budget).not.toHaveBeenCalled();
      expect(githubUsage).not.toHaveBeenCalled();

      const ghRes = await app.inject({ url: '/usage/github', headers: { authorization: 'Bearer owner' } });
      expect(ghRes.statusCode).toBe(200);
      expect(ghRes.json()).toMatchObject({
        status: 'ok',
        currency: 'USD',
        fetchedAt: '2026-04-20T10:00:00.000Z',
        stale: false,
      });
      expect(githubUsage).toHaveBeenCalledTimes(1);
      expect(bill).not.toHaveBeenCalled();

      const azRes = await app.inject({ url: '/usage/azure?period=30d&groupBy=resource', headers: { authorization: 'Bearer owner' } });
      expect(azRes.statusCode).toBe(200);
      expect(azRes.json()).toMatchObject({
        period: '30d',
        groupBy: 'resource',
        bill: { status: 'ok', currency: 'DKK', fetchedAt: '2026-04-20T10:00:00.000Z', stale: false },
        budget: { status: 'ok', currency: 'DKK', fetchedAt: '2026-04-20T10:00:00.000Z', stale: false },
      });
    } finally {
      await app.close();
      await usage.close();
    }
  });
});

describe('Azure scope reconciliation', () => {
  const now = () => new Date('2026-12-18T10:00:00Z');
  const billScope = '/subscriptions/fixture-private/resourceGroups/rg-jarvis';
  function fixture(...responses: Response[]) {
    const fetcher = vi.fn<typeof fetch>();
    for (const response of responses) fetcher.mockResolvedValueOnce(response);
    const azure = createAzureCostReader({ billScope, timeZone: 'Europe/Copenhagen', getToken: async () => 'fixture-token', fetcher });
    const usage = createUsageBilling({ azure, github: {} as GitHubBillingReader, timeZone: 'Europe/Copenhagen', now });
    return { usage, fetcher, reader: azure };
  }
  function cost(dimensions: string[], rows: unknown[][]) {
    const columns = ['PreTaxCost', 'UsageDate', ...dimensions, 'Currency'].map(name => ({ name }));
    return Response.json({ properties: { columns, rows: rows.map(([amount, ...keys]) => [amount, 20261217, ...keys, 'DKK']) } });
  }

  it('shares both current reads with the briefing, separates scopes and reconciles credits once', async () => {
    const account = billScope + '/providers/Microsoft.CognitiveServices/accounts/fixture';
    const { usage, fetcher } = fixture(
      cost(['ServiceName'], [[10, 'Compute'], [11, 'AI']]),
      cost([], [[99]]),
      cost(['ResourceId', 'Meter'], [
        [5, account, 'GPT-6.1 Terra Input'], [6, account, 'GPT Realtime Audio'],
        [3, billScope + '/providers/Microsoft.Sql/servers/sql', 'Compute'],
        [4, billScope + '/providers/Microsoft.App/sandboxGroups/jarvis-factory', 'Compute'],
        [4, account, 'Other'], [-1, null, 'Credit'],
      ]),
      Response.json({ properties: {
        columns: ['PreTaxCost', 'ServiceName', 'Currency'].map(name => ({ name })), rows: [[9, 'Compute', 'DKK']],
      } }),
    );
    const app = Fastify();
    app.decorate('usageBilling', usage);
    app.decorateRequest('principal', null);
    app.addHook('onRequest', async request => { Object.assign(request, { principal: { objectId: 'owner' } }); });
    registerUsageBillingRoutes(app);
    try {
      const [group, subscription, response] = await Promise.all([
        usage.morning('group', now()), usage.morning('subscription', now()), app.inject({ url: '/usage/azure' }),
      ]);
      expect(group).toMatchObject({ total: 21 });
      expect(subscription).toMatchObject({ total: 99 });
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('private, no-store');
      expect(response.body).not.toMatch(/fixture|providers|ResourceId|token|groupKeys/iu);
      expect(Object.keys(response.json()).sort()).toEqual(['bill', 'budget', 'groupBy', 'period', 'subscription', 'timeZone', 'today']);
      expect(response.json()).toMatchObject({
        period: 'current_month', groupBy: 'service', today: '2026-12-18', timeZone: 'Europe/Copenhagen',
        subscription: { status: 'ok', currency: 'DKK', total: 99, billedThrough: '2026-12-17', partial: true, delayed: false },
        bill: { status: 'ok', fetchedAt: now().toISOString(), scope: 'rg-jarvis', basis: 'ActualCost', total: 21,
          previousAvailable: true, previous: { total: 9 }, groups: [{ name: 'AI', previousCost: 0 }, { name: 'Compute', previousCost: 9 }],
          breakdown: { status: 'ok', categories: [
            { key: 'infrastructure', cost: 3 }, { key: 'models', cost: 5 }, { key: 'voice', cost: 6 },
            { key: 'factory', cost: 4 }, { key: 'shared', cost: 4 }, { key: 'unclassified', cost: -1 },
          ] } },
      });
      expect(fetcher).toHaveBeenCalledTimes(4);
      expect(String(fetcher.mock.calls[1]![0])).not.toContain('resourceGroups');
      expect(JSON.parse(String(fetcher.mock.calls[2]![1]?.body)).dataset.grouping).toEqual([
        { type: 'Dimension', name: 'ResourceId' }, { type: 'Dimension', name: 'Meter' },
      ]);
    } finally { await app.close(); await usage.close(); }
  });

  it('reads the GPT-Live bill lines from the stored detail only, keeping standby apart and reporting no line as unknown', async () => {
    const account = billScope + '/providers/Microsoft.CognitiveServices/accounts/fixture';
    const detail = ['ResourceId', 'Meter'];
    const previous = () => Response.json({ properties: {
      columns: ['PreTaxCost', 'ServiceName', 'Currency'].map(name => ({ name })), rows: [[9, 'AI', 'DKK']],
    } });
    const { usage, fetcher } = fixture(
      cost(['ServiceName'], [[12.5, 'AI']]), cost([], [[12.5]]),
      cost(detail, [
        [6, account, 'gpt-live-12 Gl Unit'], [1.5, account, 'gpt-live-12 standby Gl Unit'], [1.75, account, 'GPT-6.1 Terra Input'],
        [0.25, account, 'gpt-live-12 mini Gl Unit'], [3, billScope + '/providers/Microsoft.Sql/servers/sql', 'Compute'],
      ]),
      previous(),
    );
    const without = fixture(cost(['ServiceName'], [[5, 'AI']]), cost([], [[5]]),
      cost(detail, [[5, account, 'GPT Realtime Audio']]), previous());
    const old = fixture(cost(['ServiceName'], [[6, 'AI']]), cost([], [[6]]),
      cost(detail, [[6, account, 'gpt-live-12 Gl Unit']]), previous());
    try {
      expect(await usage.liveMeters!('current_month')).toBeNull();
      expect(fetcher).not.toHaveBeenCalled();
      expect(await usage.azure('current_month', 'service')).toMatchObject({
        bill: { breakdown: { status: 'ok', categories: expect.arrayContaining([{ key: 'voice', cost: 7.75 }, { key: 'models', cost: 1.75 }]) } },
      });
      expect(await usage.liveMeters!('current_month')).toEqual({
        from: '2026-12-01', to: '2026-12-18', currency: 'DKK', billedThrough: '2026-12-17', fetchedAt: now().toISOString(), stale: false,
        total: 7.5, standby: 1.5, scope: 'rg-jarvis', partial: true, delayed: false,
      });
      expect(await usage.liveMeters!('30d')).toBeNull();
      expect(fetcher).toHaveBeenCalledTimes(4);

      await without.usage.azure('current_month', 'service');
      expect(await without.usage.liveMeters!('current_month')).toMatchObject({ total: null, standby: null });

      // A reading stored before the Live lines were read never looked for them, so it says nothing about them.
      const earlier = createUsageBilling({
        azure: { ...old.reader, detail: async (...args) => ({ ...await old.reader.detail(...args), liveMeters: undefined }) },
        github: {} as GitHubBillingReader, timeZone: 'Europe/Copenhagen', now,
      });
      try {
        await earlier.azure('current_month', 'service');
        expect(await earlier.liveMeters!('current_month')).toBeNull();
      } finally { await earlier.close(); }
    } finally { await usage.close(); await without.usage.close(); }
  });

  it('recovers the iOS 30d service view after shared 429s and retains both stale figures on relapse', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now());
    const scope = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-jarvis';
    const limited = () => new Response('private', { status: 429, headers: { 'Retry-After': '600' } });
    const resource = () => Response.json({ properties: {
      amount: 100, category: 'Cost', timeGrain: 'Monthly', timePeriod: { startDate: '2026-01-01T00:00:00Z' },
      currentSpend: { unit: 'DKK' },
    } });
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(limited())
      .mockResolvedValueOnce(resource()) // No currentSpend amount and no available cost query.
      .mockResolvedValueOnce(cost(['ServiceName'], [[42, 'Compute']]))
      .mockResolvedValueOnce(cost([], [[90]]))
      .mockResolvedValueOnce(resource())
      .mockResolvedValueOnce(cost([], [[30]]))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(cost(['ResourceId', 'Meter'], [[42, 'sample', 'Compute']]))
      .mockResolvedValueOnce(limited()) // Previous period only.
      .mockResolvedValueOnce(limited()) // Next hourly refresh.
      .mockResolvedValueOnce(resource());
    const azure = createAzureCostReader({ billScope: scope, budgetResourceId: scope + '/providers/Microsoft.Consumption/budgets/monthly',
      timeZone: 'Europe/Copenhagen', getToken: async () => 'fixture', fetcher });
    const usage = createUsageBilling({ azure, github: {} as GitHubBillingReader, timeZone: 'Europe/Copenhagen' });
    const app = Fastify();
    app.decorate('usageBilling', usage);
    app.decorateRequest('principal', null);
    app.addHook('onRequest', async request => { Object.assign(request, { principal: { objectId: 'owner' } }); });
    registerUsageBillingRoutes(app);
    const read = async () => (await app.inject({ url: '/usage/azure?period=30d&groupBy=service' })).json();
    try {
      const unavailable = { status: 'unavailable', reason: expect.stringContaining('limiting cost queries') };
      expect(await read()).toMatchObject({ period: '30d', groupBy: 'service', bill: unavailable, budget: unavailable });
      vi.setSystemTime(Date.now() + 9 * minute);
      await Promise.all([read(), read(), read()]);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(String(fetcher.mock.calls[1]?.[0])).toContain('Microsoft.Consumption');
      vi.setSystemTime(Date.now() + 2 * minute);
      const fetchedAt = new Date().toISOString();
      const good = await read();
      expect(good).toMatchObject({
        period: '30d', groupBy: 'service',
        bill: { status: 'ok', stale: false, fetchedAt, from: '2026-11-19', to: '2026-12-18',
          total: 42, previous: null, previousAvailable: false },
        budget: { status: 'ok', stale: false, fetchedAt, amount: 100, spent: 30 },
      });
      expect(fetcher).toHaveBeenCalledTimes(9);
      vi.setSystemTime(Date.now() + 61 * minute);
      await read();
      await new Promise(resolve => setImmediate(resolve));
      const stale = { status: 'ok', stale: true, fetchedAt, refreshError: expect.stringContaining('limiting cost queries') };
      expect(await read()).toMatchObject({ period: '30d', bill: { ...stale, total: 42 }, budget: { ...stale, spent: 30 } });
      expect(fetcher).toHaveBeenCalledTimes(11);
    } finally { await app.close(); await usage.close(); vi.useRealTimers(); }
  });

  it('keeps the 30d bill and comparison when only Consumption throttles', async () => {
    const scope = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-jarvis';
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(cost(['ServiceName'], [[42, 'Compute']]))
      .mockResolvedValueOnce(cost([], [[90]])).mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(cost(['ResourceId', 'Meter'], [[42, 'sample', 'Compute']]))
      .mockResolvedValueOnce(Response.json({ properties: {
        columns: ['PreTaxCost', 'ServiceName', 'Currency'].map(name => ({ name })), rows: [[9, 'Compute', 'DKK']],
      } }));
    const azure = createAzureCostReader({ billScope: scope, budgetResourceId: scope + '/providers/Microsoft.Consumption/budgets/monthly',
      timeZone: 'Europe/Copenhagen', getToken: async () => 'fixture', fetcher });
    const usage = createUsageBilling({ azure, github: {} as GitHubBillingReader, timeZone: 'Europe/Copenhagen', now });
    try {
      expect(await usage.azure('30d', 'service')).toMatchObject({
        period: '30d', bill: { status: 'ok', total: 42, previous: { total: 9 }, previousAvailable: true },
        budget: { status: 'unavailable' },
      });
      expect(fetcher).toHaveBeenCalledTimes(5);
    } finally { await usage.close(); }
  });

  it('returns the current bill on the optional deadline even when a subscription read hangs', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(cost(['Meter'], [[8, 'Compute']]))
      .mockImplementationOnce(async (_, init) => new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }));
    const azure = createAzureCostReader({ billScope, timeZone: 'Europe/Copenhagen', getToken: async () => 'fixture', fetcher });
    const usage = createUsageBilling({ azure, github: {} as GitHubBillingReader, timeZone: 'Europe/Copenhagen', now });
    try {
      const request = usage.azure('current_month', 'meter');
      await vi.advanceTimersByTimeAsync(6_010);
      expect(await request).toMatchObject({
        bill: { status: 'ok', total: 8, previousAvailable: false, breakdown: { status: 'unavailable' } },
        subscription: { status: 'unavailable' },
      });
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally { await usage.close(); vi.useRealTimers(); }
  });

  it('preserves a successful Daily Meter read when optional reads fail, disagree or throttle', async () => {
    const { usage, fetcher } = fixture(
      cost(['Meter'], [[438.7384, 'Compute']]), new Response('private', { status: 403 }),
      cost(['ResourceId', 'Meter'], [[400, 'private', 'x']]), new Response('private', { status: 429 }),
    );
    try {
      const result = await usage.azure('current_month', 'meter');
      expect(result).toMatchObject({
        bill: { status: 'ok', from: '2026-12-01', to: '2026-12-18', currency: 'DKK', total: 438.7384,
          previousAvailable: false, previous: null, breakdown: { status: 'unavailable' } },
        subscription: { status: 'not_connected' }, budget: { status: 'not_connected' },
      });
      expect(JSON.stringify(result)).not.toContain('private');
      expect(String(fetcher.mock.calls[0]![0])).toContain('/resourceGroups/rg-jarvis/providers/Microsoft.CostManagement/query?api-version=2025-03-01');
      expect(JSON.parse(String(fetcher.mock.calls[0]![1]?.body))).toEqual({
        type: 'ActualCost', timeframe: 'Custom', timePeriod: { from: '2026-12-01T00:00:00Z', to: '2026-12-18T23:59:59Z' },
        dataset: { aggregation: { totalCost: { name: 'PreTaxCost', function: 'Sum' } },
          granularity: 'Daily', grouping: [{ type: 'Dimension', name: 'Meter' }] },
      });
      await usage.azure('current_month', 'meter');
      await usage.azure('7d', 'resource');
      expect(fetcher).toHaveBeenCalledTimes(4);
    } finally { await usage.close(); }
  });
});
