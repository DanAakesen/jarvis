import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAzureCostReader, createAzureQuotaFetch, AzureUsageError } from '../operations/azure-cost.js';
import type { AzureUsageStore } from '../operations/azure-usage-history.js';
import { createArmBudgetReader } from '../operations/budget-alert.js';
import type { GitHubBillingReader } from '../operations/github-billing.js';
import { createUsageBilling, registerUsageBillingRoutes, type AzureUsageResponse } from './usage-billing.js';

const start = '2026-12-19T10:00:00.000Z';
const scope = '/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg-example';
const resource = scope + '/providers/Microsoft.Consumption/budgets/example';
const limited = (header = 'Retry-After') => new Response('private', { status: 429, headers: { [header]: '7200' } });
const advance = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000);

function memory() {
  const rows = new Map<string, { version: number; payload: string | null }>();
  const store: AzureUsageStore = {
    async read(scope, part) {
      const row = rows.get(scope + part);
      if (row && row.version > (rows.get(scope + 'denied')?.version ?? 0)) return row;
    },
    async write(scope, part, version, payload) {
      if ((rows.get(scope + part)?.version ?? 0) < version) rows.set(scope + part, { version, payload });
    },
  };
  return store;
}

type Step = 'bill' | 'subscription' | 'budget' | 'actual' | 'detail' | 'previous' | 'forecast';
type Settings = {
  scope?: string; resource?: string; zone?: string; amount?: number; currency?: string; filter?: object;
  token?: () => Promise<string>;
  respond?: (step: Step, signal: AbortSignal) => Response | Promise<Response> | undefined;
};

const close: (() => Promise<void>)[] = [];
function server(store: AzureUsageStore, settings: Settings = {}) {
  const billScope = settings.scope ?? scope;
  const timeZone = settings.zone ?? 'Europe/Copenhagen';
  const calls: Step[] = [];
  const failures: string[] = [];
  const quotaFetch = createAzureQuotaFetch(async (url, init) => {
    const path = String(url);
    const query = init?.body ? JSON.parse(String(init.body)) : undefined;
    const dimensions: string[] = query?.dataset.grouping?.map((g: { name: string }) => g.name) ?? [];
    const step: Step = !query ? 'budget' : path.includes('/forecast?') ? 'forecast'
      : query.dataset.granularity === 'None' ? 'previous'
        : dimensions.length > 1 ? 'detail' : dimensions.length ? 'bill'
          : path.includes('/resourceGroups/') ? 'actual' : 'subscription';
    calls.push(step);
    const override = await settings.respond?.(step, init!.signal!);
    if (override) return override;
    if (step === 'budget') return Response.json({ properties: {
      amount: 100, category: 'Cost', timeGrain: 'Monthly', timePeriod: { startDate: '2026-01-01T00:00:00Z' },
      currentSpend: { unit: settings.currency ?? 'DKK', amount: settings.amount }, filter: settings.filter,
    } });
    const date = Number(query.timePeriod.from.slice(0, 10).replaceAll('-', ''));
    const columns = ['PreTaxCost', 'UsageDate', ...dimensions, 'Currency'].map(name => ({ name }));
    const total = { bill: 20, subscription: 75, detail: 20, actual: 18, previous: 15, forecast: 2 }[step];
    const keys = dimensions.map(key => key === 'ResourceId' ? '/private/provider/resource' : 'Compute');
    return Response.json({ properties: { columns, rows: [[total, date, ...keys, 'DKK']] } });
  }, store);
  const azure = createAzureCostReader({ billScope, budgetResourceId: settings.resource ?? resource, timeZone,
    quotaFetch, getToken: settings.token ?? (async () => 'private-token') });
  const usage = createUsageBilling({ azure, github: {} as GitHubBillingReader, store, timeZone,
    onRefreshFailed: (key, error, served) => failures.push([key.split(':')[0],
      error instanceof AzureUsageError ? error.reason : 'other', served].join('/')),
    onStorageError: () => failures.push('storage'),
  });
  const app = Fastify();
  app.decorate('usageBilling', usage);
  app.decorate('ownerObjectId', 'owner');
  app.decorateRequest('principal', null);
  app.addHook('onRequest', async request => { Object.assign(request, { principal: { objectId: 'owner' } }); });
  registerUsageBillingRoutes(app);
  const stop = async () => { await app.close(); await usage.close(); };
  close.push(stop);
  const read = async (query = '') => {
    const response = await app.inject({ url: '/usage/azure' + query });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.body).not.toMatch(/private|groupKeys|token|costs":\{|"scope_hash"/iu);
    return response.json<AzureUsageResponse>();
  };
  return { calls, failures, read, stop, usage, quotaFetch };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(start);
});
afterEach(async () => {
  await Promise.all(close.splice(0).map(stop => stop()));
  vi.useRealTimers();
});

describe('Azure Usage across revisions', () => {
  it('coalesces reads, restores both maps, replays a shared quota without probing and recovers after the provider wait', async () => {
    const store = memory();
    const first = server(store);
    const [good] = await Promise.all([first.read(), first.read(), first.usage.morning('group', new Date())]);
    expect(good).toMatchObject({
      bill: { status: 'ok', total: 20, previousAvailable: true, groups: [{ previousCost: 15 }], breakdown: { status: 'ok' } },
      budget: { status: 'ok', spent: 20, forecast: { status: 'ok', total: 22 } }, subscription: { status: 'ok', total: 75 },
    });
    expect(first.calls.sort()).toEqual(['bill', 'budget', 'detail', 'forecast', 'previous', 'subscription']);
    await first.stop();
    const second = server(store, { respond: () => limited() });
    expect(await second.read()).toEqual(good);
    expect(second.calls).toEqual([]);
    await second.stop();

    advance(61);
    const cold = server(store, { respond: () => limited() });
    const stale = { status: 'ok', stale: true, fetchedAt: start, refreshError: expect.stringContaining('limiting') };
    expect(await cold.read()).toMatchObject({
      bill: { ...stale, total: 20, billedThrough: '2026-12-01', previousAvailable: false, breakdown: stale },
      subscription: { ...stale, total: 75 }, budget: { ...stale, spent: 20 },
    });
    expect(cold.failures).toContain('bill/cost_query/stale');
    expect(cold.failures).toContain('subscription/cost_cooldown/stale');
    expect(cold.failures).toContain('budget/budget_read/stale');
    expect(cold.calls).toEqual(['bill', 'budget']);
    await cold.stop();
    advance(70);
    const replay = server(store);
    expect((await replay.read()).bill).toMatchObject(stale);
    expect(replay.calls).toEqual([]);
    expect(replay.failures).toContain('bill/cost_cooldown/stale');
    advance(51);
    expect(await replay.usage.morning('group', new Date())).toMatchObject({ stale: false, fetchedAt: new Date().toISOString() });
    expect(replay.calls).toEqual(['bill']);
    expect((await replay.read()).bill).toMatchObject({ stale: false, total: 20 });
  });

  it('reports a genuine cold 429 once, keeps a valid Consumption spend without coverage and shares waits with the alert reader', async () => {
    const cold = server(memory(), { amount: 0, respond: step => step === 'bill' ? limited() : undefined });
    const result = await cold.read();
    expect(result).toMatchObject({
      bill: { status: 'unavailable' }, subscription: { status: 'unavailable' },
      budget: { status: 'ok', amount: 100, spent: 0, billedThrough: null, forecast: { status: 'unavailable' } },
    });
    expect(await cold.read()).toEqual(result);
    expect(cold.calls).toEqual(['bill', 'budget']);
    const monitor = createArmBudgetReader({ resourceId: resource, quotaFetch: cold.quotaFetch, getToken: async () => 'fake' });
    await expect(monitor.read(new AbortController().signal, new Date())).rejects.toMatchObject({ statusCode: 429, retryAfterMs: 7_200_000 });
    expect(cold.calls).toEqual(['bill', 'budget']);
    expect(cold.failures).toEqual(['bill/cost_query/none', 'subscription/cost_cooldown/none']);
  });

  it('retains the original shorter month, rejects shifted windows, other scopes, grouping, owners, zones and month changes', async () => {
    const store = memory();
    const first = server(store);
    await first.read();
    await first.read('?period=7d');
    await first.stop();
    advance(24 * 60);
    const failure = { respond: () => limited() };
    const cold = server(store, failure);
    expect(await cold.read()).toMatchObject({ today: '2026-12-20',
      bill: { from: '2026-12-01', to: '2026-12-19', days: 19, stale: true, fetchedAt: start, previousAvailable: false },
      subscription: { to: '2026-12-19', stale: true }, budget: { month: '2026-12', stale: true } });
    expect((await cold.read('?period=7d')).bill.status).toBe('unavailable');
    expect((await cold.read('?groupBy=meter')).bill.status).toBe('unavailable');
    expect((await server(store, { ...failure, scope: scope + '-other' }).read()).bill.status).toBe('unavailable');
    expect((await server(store, { ...failure, resource: resource + '-other' }).read()).budget.status).toBe('unavailable');
    expect((await server(store, { ...failure, zone: 'UTC' }).read()).bill.status).toBe('unavailable');
    expect((await server(memory(), failure).read()).bill.status).toBe('unavailable');
    vi.setSystemTime('2026-12-31T23:15:00Z');
    const changed = await server(store, failure).read();
    expect(changed).toMatchObject({ today: '2027-01-01', bill: { status: 'unavailable' },
      subscription: { status: 'unavailable' }, budget: { status: 'unavailable' } });
  });

  it('keeps independently recovered parts when only the group is limited and never reuses a filtered bill', async () => {
    const store = memory();
    await server(store).read();
    advance(61);
    const partial = server(store, { amount: 13,
      respond: step => step === 'bill' ? limited('x-ms-ratelimit-microsoft.costmanagement-entity-retry-after') : undefined });
    expect(await partial.read()).toMatchObject({
      bill: { status: 'ok', stale: true, fetchedAt: start }, subscription: { status: 'ok', stale: false },
      budget: { status: 'ok', stale: false, spent: 13, billedThrough: null, forecast: { status: 'unavailable' } },
    });
    expect(partial.calls.sort()).toEqual(['bill', 'budget', 'subscription']);
    const filtered = server(memory(), { filter: { dimensions: { name: 'ServiceName' } },
      respond: step => step === 'forecast' ? limited() : undefined });
    expect((await filtered.read()).budget).toMatchObject({ status: 'ok', spent: 18, forecast: { status: 'unavailable' } });
    expect(filtered.calls.filter(step => step === 'actual')).toHaveLength(1);
    expect((await server(memory(), { currency: 'USD' }).read()).budget.status).toBe('unavailable');
  });

  it('keeps restored coverage on timeout, and a stuck optional call cannot queue ahead of a new bill', async () => {
    const store = memory();
    await server(store).read();
    advance(61);
    const hang = (signal: AbortSignal) => new Promise<Response>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    const slow = server(store, { respond: (step, signal) =>
      step === 'bill' || step === 'subscription' ? hang(signal) : undefined, amount: 21 });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date(start).getTime() + 61 * 60_000);
    const read = slow.usage.azure('current_month', 'service');
    await vi.advanceTimersByTimeAsync(1_600);
    expect(await read).toMatchObject({ bill: { stale: true, fetchedAt: start }, subscription: { stale: true },
      budget: { spent: 21, stale: false } });
    expect(slow.calls).toEqual(['bill', 'subscription', 'budget']);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(await slow.usage.morning('group', new Date())).toMatchObject({ stale: true, fetchedAt: start,
      refreshError: expect.stringContaining('did not answer') });

    const optional = server(memory(), { respond: (step, signal) =>
      step === 'subscription' || step === 'forecast' ? hang(signal) : undefined });
    const first = optional.usage.azure('current_month', 'service');
    await vi.advanceTimersByTimeAsync(6_001);
    expect(await first).toMatchObject({ bill: { status: 'ok' }, subscription: { status: 'unavailable' },
      budget: { spent: 20, forecast: { status: 'unavailable' } } });
    const second = optional.usage.azure('7d', 'meter');
    await vi.advanceTimersByTimeAsync(6_001);
    expect(await second).toMatchObject({ bill: { status: 'ok', days: 7 } });
    expect(optional.calls.filter(step => step === 'bill')).toHaveLength(2);
  });

  it('reuses yesterday only as stale at local midnight and never crosses the UTC budget month blindly', async () => {
    vi.setSystemTime('2026-12-19T22:59:00Z');
    const store = memory();
    await server(store).read();
    advance(2);
    const next = await server(store, { respond: () => limited() }).read();
    expect(next).toMatchObject({ today: '2026-12-20', bill: { to: '2026-12-19', stale: true, refreshError: expect.any(String) } });
    vi.setSystemTime('2026-12-31T23:15:00Z');
    const boundary = server(memory(), { amount: 29, respond: step => step === 'bill' ? limited() : undefined });
    expect((await boundary.read()).budget.status).toBe('unavailable');
  });

  it('does not erase a successful bill when Azure denies a comparison or detail', async () => {
    const store = memory();
    const first = server(store, {
      respond: step => step === 'previous' || step === 'detail' ? new Response(null, { status: 403 }) : undefined,
    });
    const good = { status: 'ok', total: 20, previousAvailable: false, breakdown: { status: 'not_connected' } };
    expect((await first.read()).bill).toMatchObject(good);
    expect((await first.read()).bill).toMatchObject(good);
    const second = server(store, { respond: () => limited() });
    expect((await second.read()).bill).toMatchObject({ status: 'ok', total: 20, previousAvailable: false });
    expect(second.calls).toEqual(['detail']);
  });

  it('expires the tenant quota before the longer group quota without retrying the group', async () => {
    const store = memory();
    const first = server(store, { respond: step => step === 'bill' ? new Response(null, {
      status: 429, headers: {
        'x-ms-ratelimit-microsoft.costmanagement-entity-retry-after': '7200',
        'x-ms-ratelimit-microsoft.costmanagement-tenant-retry-after': '600',
      },
    }) : undefined });
    await first.read();
    expect(first.calls).toEqual(['bill', 'budget']);
    advance(11);
    const second = server(store, { amount: 12 });
    expect(await second.read()).toMatchObject({ bill: { status: 'unavailable' },
      subscription: { status: 'ok', total: 75 }, budget: { status: 'ok', spent: 12 } });
    expect(second.calls.sort()).toEqual(['budget', 'subscription']);
  });

  it('applies monitor quota to Usage and honors an explicit Consumption wait even after replacement', async () => {
    const store = memory();
    const first = server(store, { respond: step => step === 'actual'
      ? limited('x-ms-ratelimit-microsoft.consumption-retry-after') : undefined });
    const monitor = createArmBudgetReader({ resourceId: resource, quotaFetch: first.quotaFetch, getToken: async () => 'fake' });
    await expect(monitor.read(new AbortController().signal, new Date())).rejects.toMatchObject({ statusCode: 429 });
    expect(first.calls).toEqual(['budget', 'actual']);
    const second = server(store);
    expect(await second.read()).toMatchObject({ bill: { status: 'unavailable' }, budget: { status: 'unavailable' } });
    expect(second.calls).toEqual([]);
    expect(second.failures).toContain('budget/budget_cooldown/none');
  });

  it('rejects invalid snapshots and keeps the live result available when storage fails', async () => {
    const broken = server({
      async read() { return { version: 1, payload: '{"private":"broken"}' }; },
      async write() { throw new Error('private'); },
    });
    expect((await broken.read()).bill).toMatchObject({ status: 'ok', total: 20 });
    expect(broken.failures).toContain('storage');
    expect((await broken.read()).bill).toMatchObject({ status: 'ok', total: 20 });
    expect(broken.calls).toHaveLength(6);
  });

  it.each([401, 403, 404, 'identity'])('never restores a denied read after %s, even on another restart', async status => {
    const store = memory();
    await server(store).read();
    advance(61);
    const denied = server(store, status === 'identity' ? { token: async () => { throw new Error('private'); } }
      : { respond: () => new Response(null, { status }) });
    expect(await denied.read()).toMatchObject({ bill: { status: 'not_connected' },
      subscription: { status: 'not_connected' }, budget: { status: 'not_connected' } });
    advance(1);
    expect(await server(store, { respond: () => limited() }).read()).toMatchObject({ bill: { status: 'unavailable' },
      subscription: { status: 'unavailable' }, budget: { status: 'unavailable' } });
  });
});
