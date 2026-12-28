import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAzureCostReader, createAzureQuotaFetch, AzureUsageError } from '../operations/azure-cost.js';
import type { AzureUsageStore } from '../operations/azure-usage-history.js';
import { createArmBudgetReader } from '../operations/budget-alert.js';
import type { GitHubBillingReader } from '../operations/github-billing.js';
import { createUsageBilling, registerUsageBillingRoutes, type AzureUsageResponse } from './usage-billing.js';
import { registerUsageRoutes } from './usage.js';

const start = '2026-12-19T10:00:00.000Z';
const scope = '/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg-example';
const resource = scope + '/providers/Microsoft.Consumption/budgets/example';
const limited = (header = 'Retry-After') => new Response('private', { status: 429, headers: { [header]: '7200' } });
const advance = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000);

function memory() {
  const rows = new Map<string, { version: number; payload: string | null }>();
  const leases = new Set<string>();
  const store: AzureUsageStore = {
    async claim(scope, part, signal) {
      signal.throwIfAborted();
      if (leases.has(scope + part)) return;
      leases.add(scope + part);
      return async () => { leases.delete(scope + part); };
    },
    async revocations() {
      return [...rows].flatMap(([key, row]) => row.payload === null && !key.endsWith('wait')
        ? [{ scope: key.slice(0, 64), part: key.slice(64), at: row.version }] : []);
    },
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
  respond?: (step: Step, signal: AbortSignal) => Response | Promise<Response | undefined> | undefined;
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
    expect(response.body).not.toMatch(/private|groupKeys|dailyMicros|token|costs":\{|"scope_hash"/iu);
    return response.json<AzureUsageResponse>();
  };
  const monitor = createArmBudgetReader({ resourceId: settings.resource ?? resource, quotaFetch,
    getToken: async () => 'fake', onAccessDenied: usage.revokeAzureAccess });
  return { app, calls, failures, read, stop, usage, monitor };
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
  it('coalesces simultaneous cold replicas, including optional reads, over one owner store', async () => {
    const store = memory();
    const a = server(store);
    const b = server(store);
    const [left, right] = await Promise.all([a.read(), b.read()]);
    expect(left).toEqual(right);
    expect(left).toMatchObject({ bill: { total: 20, previousAvailable: true }, subscription: { total: 75 }, budget: { spent: 20 } });
    expect([...a.calls, ...b.calls].sort()).toEqual(['bill', 'budget', 'detail', 'forecast', 'previous', 'subscription']);
  });

  const liveDetail = (date: number, amount = 20, currency = 'DKK') => Response.json({ properties: {
    columns: ['PreTaxCost', 'UsageDate', 'ResourceId', 'Meter', 'Currency'].map(name => ({ name })),
    rows: [[amount, date, scope + '/providers/Microsoft.CognitiveServices/accounts/example', 'gpt-live-12 Gl Unit', currency]],
  } });

  it('does not attach January billing days to December calls at the Copenhagen month boundary', async () => {
    vi.setSystemTime('2027-01-31T23:30:00Z');
    const { app, calls, read } = server(memory(), { respond: step => step === 'detail' ? liveDetail(20270101) : undefined });
    app.decorate('usageStore', { list: async () => ({ entries: [], totalEntries: '0', liveUsage: { calls: 1 } }) });
    await registerUsageRoutes(app);
    expect(await read('?period=last_month')).toMatchObject({
      bill: { from: '2027-01-01', to: '2027-01-31', breakdown: { status: 'ok' } },
    });
    calls.length = 0;
    const report = () => app.inject({ url: '/usage?period=last_month' });
    const december = await report();
    expect(december.json()).toMatchObject({ from: '2026-12-01T00:00:00.000Z', liveUsage: { calls: 1, azure: null } });
    expect(december.headers['cache-control']).toBe('private, no-store');
    vi.setSystemTime('2027-02-01T00:01:00Z');
    expect((await report()).json()).toMatchObject({ from: '2027-01-01T00:00:00.000Z',
      liveUsage: { azure: { total: 20, scope: 'rg-example', delayed: true, partial: true } } });
    expect(calls).toEqual([]);
  });

  it.each([
    ['currency and total', 20261201, 10, 'EUR'],
    ['currency', 20261201, 20, 'EUR'],
    ['total', 20261201, 10, 'DKK'],
    ['coverage', 20261202, 20, 'DKK'],
  ] as const)('withholds Live detail when %s disagrees with the bill', async (_, date, amount, currency) => {
    const instance = server(memory(), { respond: step => step === 'detail' ? liveDetail(date, amount, currency) : undefined });
    expect(await instance.read()).toMatchObject({ bill: { total: 20, currency: 'DKK', breakdown: { status: 'unavailable' } } });
    instance.calls.length = 0;
    expect(await instance.usage.liveMeters!('current_month')).toBeNull();
    expect(instance.calls).toEqual([]);
  });

  it('restores reconciled Live lines after an empty read or restart without asking Azure again', async () => {
    const store = memory();
    const follower = server(store);
    expect(await follower.usage.liveMeters!('current_month')).toBeNull();
    await server(store, { respond: step => step === 'detail' ? liveDetail(20261201) : undefined }).read();
    const replaced = server(store);
    expect(await replaced.usage.liveMeters!('current_month')).toMatchObject({ total: 20, standby: 0, currency: 'DKK', stale: false });
    expect(replaced.calls).toEqual([]);
    expect(await follower.usage.liveMeters!('current_month')).toMatchObject({ total: 20, currency: 'DKK' });
    await replaced.usage.revokeAzureAccess('group', scope);
    expect(await follower.usage.liveMeters!('current_month')).toBeNull();
    expect(follower.calls).toEqual([]);
  });

  it('keeps the last verified Live split marked stale when a conflicting refresh arrives', async () => {
    const store = memory();
    let currency = 'DKK';
    const instance = server(store, { respond: step => step === 'detail' ? liveDetail(20261201, 20, currency) : undefined });
    await instance.read();
    advance(61);
    currency = 'EUR';
    expect(await instance.read()).toMatchObject({
      bill: { currency: 'DKK', stale: false, breakdown: { status: 'ok', stale: true, fetchedAt: start } },
    });
    for (const reader of [instance, server(store)]) {
      reader.calls.length = 0;
      expect(await reader.usage.liveMeters!('current_month')).toMatchObject({
        currency: 'DKK', stale: true, fetchedAt: start, total: 20,
      });
      expect(reader.calls).toEqual([]);
    }
  });

  it.each([0, 1])('withholds Live when another grouping %i minutes later disagrees', async minutes => {
    let updated = false;
    const instance = server(memory(), { respond: step => {
      if (step === 'detail') return liveDetail(20261201);
      if (updated && step === 'bill') return Response.json({ properties: {
        columns: ['PreTaxCost', 'UsageDate', minutes ? 'ServiceName' : 'Meter', 'Currency'].map(name => ({ name })),
        rows: [[25, 20261201, 'AI', 'DKK']],
      } });
      return undefined;
    } });
    await instance.read(minutes ? '?groupBy=meter' : '');
    expect(await instance.usage.liveMeters!('current_month')).toMatchObject({ total: 20 });
    advance(minutes);
    updated = true;
    expect(await instance.read(minutes ? '' : '?groupBy=meter')).toMatchObject({
      bill: { total: 25, breakdown: { status: 'unavailable' } },
    });
    expect(await instance.usage.liveMeters!('current_month')).toBeNull();
    expect(instance.calls.filter(step => step === 'detail')).toHaveLength(1);
  });

  it('rechecks stored daily amounts even when currency, total and billed-through date still match', async () => {
    const store = memory();
    await server(store, { respond: step => step === 'detail' ? liveDetail(20261201) : undefined }).read();
    const reader = server({ ...store, async read(group, slot, signal) {
      const row = await store.read(group, slot, signal);
      if (!row?.payload || slot !== 'detail:current_month') return row;
      const saved = JSON.parse(row.payload);
      saved.value.daily = [['2026-12-01', 15_000_000], ['2026-12-02', 5_000_000]];
      return { ...row, payload: JSON.stringify(saved) };
    } });
    expect(await reader.usage.liveMeters!('current_month')).toBeNull();
    expect(await reader.read()).toMatchObject({ bill: { total: 20, breakdown: { status: 'unavailable' } } });
    expect(reader.calls).toEqual([]);
  });

  // #2912: a restart computes the budget from the stored bill, so its daily millionths must be stored with it.
  it.each([false, true])('computes the budget from a restored bill without a cost query (saved without exact days: %s)',
    async legacy => {
      const store = memory();
      const older: AzureUsageStore = { ...store, write: (group, slot, version, payload) => store.write(group, slot, version,
        legacy && payload ? payload.replace(/,"dailyMicros":\[[^\]]*\]/u, '') : payload) };
      // 99.999999 of 100: each rounded day shows 50, and rounding each service would lift the 19th to 50 too.
      const rows = () => Response.json({ properties: {
        columns: ['PreTaxCost', 'UsageDate', 'ServiceName', 'Currency'].map(name => ({ name })),
        rows: [[50, 20261218, 'Compute', 'DKK'],
          [24.9999995, 20261219, 'Compute', 'DKK'], [24.9999995, 20261219, 'Storage', 'DKK']],
      } });
      await server(older, { respond: step => step === 'bill' ? rows()
        : step === 'budget' ? new Response(null, { status: 500 }) : undefined }).read();
      advance(6);
      const restarted = server(store);
      const { budget } = await restarted.read();
      expect(restarted.calls).not.toContain('bill');
      expect(restarted.calls).not.toContain('actual');
      // An older snapshot holds only the rounded days until its next refresh.
      expect(budget).toMatchObject({ status: 'ok', spent: 100,
        ...(legacy ? {} : { alert: 'forecast_over', forecast: { total: 102, reachedOn: '2026-12-20' } }) });
      const again = server(store);
      expect((await again.read()).budget).toEqual(budget);
      expect(again.calls).not.toContain('budget');
    });

  it('stops waiting for a slow replica without racing its optional calls', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(start);
    const store = memory();
    const leader = server(store, { respond: async step => {
      if (step === 'bill') await new Promise(resolve => setTimeout(resolve, 2_000));
      return undefined;
    } });
    const follower = server(store);
    const first = leader.usage.azure('current_month', 'service');
    await vi.advanceTimersByTimeAsync(1);
    const next = follower.usage.azure('current_month', 'service');
    await vi.advanceTimersByTimeAsync(1_600);
    expect((await next).bill.status).toBe('unavailable');
    expect(follower.calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(500);
    expect(await follower.usage.azure('current_month', 'service')).toEqual(await first);
    expect(leader.calls).toHaveLength(6);
    expect(follower.calls).toEqual([]);
  });

  it('observes a longer generic wait alongside an entity limit on warm and replaced instances', async () => {
    const store = memory();
    const warm = server(store);
    await warm.read();
    const other = server(store, { respond: step => step === 'bill' ? new Response(null, { status: 429, headers: {
      'retry-after': '7200', 'x-ms-ratelimit-microsoft.costmanagement-entity-retry-after': '60',
    } }) : undefined });
    await other.read('?period=7d');
    advance(6);
    warm.calls.length = 0;
    const replaced = server(store);
    for (const instance of [warm, replaced]) {
      expect(await instance.read('?period=30d')).toMatchObject({
        bill: { status: 'unavailable' }, subscription: { status: 'unavailable' }, budget: { spent: 20 },
      });
      expect(instance.calls).toEqual([]);
    }
    const isolated = server(memory());
    expect((await isolated.read('?period=30d')).bill.status).toBe('ok');
    advance(115);
    expect((await warm.read('?period=30d')).bill.status).toBe('ok');
  });

  it('rechecks warm cached permissions across replicas while preserving independent Consumption spend', async () => {
    const store = memory();
    const warm = server(store, { amount: 13 });
    expect((await warm.read()).budget).toMatchObject({ spent: 20 });
    advance(1);
    const other = server(store, { respond: step => step === 'bill' ? new Response(null, { status: 403 }) : undefined, amount: 13 });
    expect((await other.read('?groupBy=meter')).bill.status).toBe('not_connected');
    warm.calls.length = 0;
    expect(await warm.read()).toMatchObject({ bill: { status: 'not_connected' },
      subscription: { status: 'ok', total: 75 }, budget: { status: 'ok', spent: 13, billedThrough: null } });
    expect(warm.calls).toEqual([]);
    expect(await warm.usage.morning('group', new Date())).toMatchObject({ status: 'not_connected' });
    expect((await server(memory()).read()).bill.status).toBe('ok');
  });

  it.each([undefined, 13])('drops a bill denied after stale capture and returns only independent spend (%s)', async amount => {
    const store = memory();
    await server(store).read();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(Date.parse(start) + 61 * 60_000);
    const slow = server(store, { amount, respond: async step => {
      if (step === 'bill') {
        await new Promise(resolve => setTimeout(resolve, 900));
        return new Response(null, { status: 403 });
      }
      if (step === 'budget') await new Promise(resolve => setTimeout(resolve, 450));
      return undefined;
    } });
    const read = slow.usage.azure('current_month', 'service');
    await vi.advanceTimersByTimeAsync(1_210);
    const answer = await read;
    expect(answer.bill.status).toBe('not_connected');
    expect(answer.bill).not.toHaveProperty('total');
    expect(answer.subscription).toMatchObject({ status: 'ok', total: 75 });
    if (amount === undefined) expect(answer.budget.status).not.toBe('ok');
    else expect(answer.budget).toMatchObject({ status: 'ok', spent: amount, billedThrough: null });
    expect(slow.calls).toEqual(['bill', 'subscription', 'budget']);
  });

  it.each([
    { wait: 'detail', amount: undefined, revoked: false }, { wait: 'detail', amount: 13, revoked: false },
    { wait: 'previous', amount: 13, revoked: false }, { wait: 'previous', amount: 13, revoked: true },
  ])('rechecks spend during $wait (Consumption $amount, revoked $revoked)', async ({ wait, amount, revoked }) => {
    const store = memory();
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    let finish!: () => void;
    const paused = new Promise<void>(resolve => { finish = resolve; });
    const a = server(store, { respond: async step => {
      if (step === wait) { entered(); await paused; }
      return undefined;
    } });
    const read = a.read();
    await started;
    advance(1);
    const b = server(store, { ...(amount !== undefined && { amount }),
      respond: step => step === 'bill' ? new Response(null, { status: 403 }) : undefined });
    const updated = await b.read('?groupBy=meter');
    if (revoked) {
      // Consumption access disappears after the replacement read has started, before its result arrives.
      const original = store.read;
      store.read = async (scope, part, signal) => {
        const row = await original(scope, part, signal);
        if (part === 'budget') {
          advance(1);
          await b.usage.revokeAzureAccess('budget', resource);
        }
        return row;
      };
    }
    const before = [...a.calls];
    finish();
    const result = await read;
    expect(result).toMatchObject({ bill: { status: 'not_connected' }, subscription: { status: 'ok' } });
    if (amount === undefined || revoked) expect(result.budget.status).toBe('not_connected');
    else {
      expect(result.budget).toEqual(updated.budget);
      expect(result.budget).toMatchObject({ status: 'ok', spent: 13, billedThrough: null, fetchedAt: new Date().toISOString() });
      expect((await a.read()).budget).toEqual(updated.budget);
    }
    expect(a.calls).toEqual(before);
    expect(b.calls).toEqual(['bill', 'budget']);
  });

  it.each(['budget', 'actual'] as const)('shares a monitor 403 on %s with warm and replacement Usage readers', async denied => {
    const store = memory();
    const warm = server(store, { amount: 13 });
    const replica = server(store, { amount: 13 });
    expect((await warm.read()).budget).toMatchObject({ spent: 20 });
    await replica.read();
    advance(1);
    const monitor = server(store, { respond: step => step === denied ? new Response(null, { status: 403 }) : undefined });
    await expect(monitor.monitor.read(new AbortController().signal, new Date())).rejects.toMatchObject({
      statusCode: 403, reason: denied === 'actual' ? 'cost_query' : 'budget_read',
    });
    expect(monitor.calls).toEqual(denied === 'actual' ? ['budget', 'actual'] : ['budget']);
    expect(await store.revocations(new AbortController().signal)).toHaveLength(1);
    advance(1);
    const cold = server(store, { respond: () => limited() });
    for (const reader of [warm, replica, cold]) {
      reader.calls.length = 0;
      const response = await reader.read();
      expect(response.subscription).toMatchObject({ status: 'ok', total: 75 });
      if (denied === 'budget') {
        expect(response.budget.status).toBe('not_connected');
        expect(response.bill).toMatchObject({ status: 'ok', total: 20 });
      } else {
        expect(response.bill.status).toBe('not_connected');
        expect(response.budget).toMatchObject({ status: 'ok', spent: 13, billedThrough: null, forecast: { status: 'unavailable' } });
      }
    }
    expect(warm.calls).toEqual(denied === 'actual' ? ['budget'] : []);
    expect(replica.calls).toEqual([]);
    expect(cold.calls).toEqual([denied === 'actual' ? 'bill' : 'budget']);
  });

  it.each(['budget', 'actual'] as const)('blocks client carry after monitor %s denial, restart and throttle until reauthorized', async denied => {
    const store = memory();
    const first = server(store);
    const good = await first.read();
    const meter = await first.read('?groupBy=meter');
    expect(good.budget).toMatchObject({ status: 'ok', spent: 20 });
    expect(meter.budget).toEqual(good.budget);
    advance(1);
    const monitor = server(store, { respond: step => step === denied ? new Response(null, { status: 403 }) : undefined });
    await expect(monitor.monitor.read(new AbortController().signal, new Date())).rejects.toMatchObject({ statusCode: 403 });
    await first.stop();
    await monitor.stop();
    advance(1);
    let throttled = true;
    const cold = server(store, { respond: () => throttled ? limited() : undefined });
    const blocked = await cold.read();
    const again = await cold.read();
    const other = await cold.read('?groupBy=meter');
    // Clients can carry a budget from another grouping, even when this grouping has never been sampled.
    const unseen = await cold.read('?groupBy=resource');
    const rolling = await cold.read('?period=7d');
    for (const result of [blocked, again, other, unseen, rolling]) {
      expect(result.budget.status).toBe('not_connected');
      expect(result.subscription.status).toBe(result === rolling ? 'unavailable' : 'ok');
      if (denied === 'actual') expect(result.bill.status).toBe('not_connected');
      else expect(result.bill.status).toBe(result === rolling || result === unseen ? 'unavailable' : 'ok');
    }
    expect(cold.calls.sort()).toEqual(['bill', 'budget']);
    const replacement = server(store, { respond: () => limited() });
    expect((await replacement.read()).budget.status).toBe('not_connected');
    expect(replacement.calls).toEqual([]);
    advance(121);
    throttled = false;
    cold.calls.length = 0;
    const recovered = await cold.read();
    expect(recovered).toMatchObject({ bill: { status: 'ok', total: 20, stale: false },
      budget: { status: 'ok', spent: 20, stale: false, fetchedAt: new Date().toISOString() } });
    expect(cold.calls.sort()).toEqual(['bill', 'budget', 'detail', 'forecast', 'previous', 'subscription']);
    expect(await server(store, { respond: () => limited() }).read()).toEqual(recovered);
  });

  it('sees another replica regain access before a warm refusal expires without repeating provider work', async () => {
    const store = memory();
    const warm = server(store, { respond: () => new Response(null, { status: 403 }) });
    expect(await warm.read()).toMatchObject({ bill: { status: 'not_connected' },
      subscription: { status: 'not_connected' }, budget: { status: 'not_connected' } });
    advance(1);
    const good = await server(store).read();
    expect(good).toMatchObject({ bill: { total: 20 }, subscription: { total: 75 }, budget: { spent: 20 } });
    warm.calls.length = 0;
    expect(await warm.read()).toEqual(good);
    expect(warm.calls).toEqual([]);
  });

  it('preserves independent stale spend when a filtered actuals query later loses access', async () => {
    const store = memory();
    const first = server(store, { amount: 13, respond: step => step === 'bill' ? new Response(null, { status: 503 }) : undefined });
    expect((await first.read()).budget).toMatchObject({ status: 'ok', spent: 13, billedThrough: null });
    advance(61);
    const next = server(store, { filter: { dimensions: { name: 'ServiceName' } },
      respond: step => step === 'actual' ? new Response(null, { status: 403 }) : undefined });
    expect(await next.read()).toMatchObject({ bill: { status: 'not_connected' }, subscription: { status: 'ok' },
      budget: { status: 'ok', spent: 13, stale: true, fetchedAt: start, billedThrough: null } });
    expect(next.calls.sort()).toEqual(['actual', 'bill', 'budget', 'subscription']);
  });

  it('uses the budget resource group for a missing reading and leaves unrelated scopes alone', async () => {
    const store = memory();
    const separate = scope + '-separate';
    const monitor = server(store, { respond: step => step === 'actual' ? new Response(null, { status: 403 }) : undefined });
    await expect(monitor.monitor.read(new AbortController().signal, new Date())).rejects.toMatchObject({ statusCode: 403 });
    advance(1);
    const failure = { respond: () => limited() };
    expect(await server(store, { ...failure, scope: separate }).read()).toMatchObject({
      bill: { status: 'unavailable' }, subscription: { status: 'unavailable' }, budget: { status: 'not_connected' },
    });
    expect(await server(store, { ...failure, resource: resource.replace(scope, separate) }).read()).toMatchObject({
      bill: { status: 'not_connected' }, subscription: { status: 'unavailable' }, budget: { status: 'unavailable' },
    });
    expect((await server(memory(), failure).read()).budget.status).toBe('unavailable');
  });

  it('checks timeouts against concurrent denials before allowing a client to carry optional parts', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(start);
    const store = memory();
    const slow = server(store, { respond: (step, signal) => step === 'budget' || step === 'subscription'
      ? new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))) : undefined });
    const read = slow.usage.azure('current_month', 'service');
    await vi.advanceTimersByTimeAsync(100);
    const denied = server(store, { respond: step => step === 'subscription' || step === 'budget'
      ? new Response(null, { status: 403 }) : undefined });
    await expect(denied.monitor.read(new AbortController().signal, new Date())).rejects.toMatchObject({ statusCode: 403 });
    const concurrent = denied.usage.azure('7d', 'meter');
    await vi.advanceTimersByTimeAsync(6_001);
    expect((await concurrent).subscription.status).toBe('not_connected');
    expect(await read).toMatchObject({ bill: { status: 'ok' }, subscription: { status: 'not_connected' },
      budget: { status: 'not_connected' } });
    expect(slow.calls).toEqual(['bill', 'subscription', 'budget']);
  });

  it('withholds missing readings when shared access cannot be verified', async () => {
    const store = memory();
    const failed = server({ ...store, async revocations() { throw new Error('offline'); } }, { respond: () => limited() });
    expect(await failed.read()).toMatchObject({ bill: { status: 'not_connected' },
      subscription: { status: 'not_connected' }, budget: { status: 'not_connected' } });
    expect(failed.failures).toContain('storage');
    expect(failed.calls).toEqual(['bill', 'budget']);
  });

  it.each(['budget', 'actual'] as const)('retries a transient %s denial write before immediate replacement', async denied => {
    const store = memory();
    await server(store).read();
    advance(1);
    const at = Date.now();
    const attempts: number[] = [];
    const instance = server({ ...store, async write(scope, part, version, payload) {
      if (part === 'denied' && attempts.push(version) === 1) {
        advance(1);
        throw new Error('offline');
      }
      await store.write(scope, part, version, payload);
    } }, { respond: step => step === denied ? new Response(null, { status: 403 }) : undefined });
    await expect(instance.monitor.read(new AbortController().signal, new Date())).rejects.toMatchObject({ statusCode: 403 });
    await instance.stop();
    expect(attempts).toEqual([at, at]);
    expect(instance.failures).toEqual(['storage']);
    expect(instance.calls).toEqual(denied === 'budget' ? ['budget'] : ['budget', 'actual']);
    const cold = server(store, { respond: () => limited() });
    expect(await cold.read()).toMatchObject({ budget: { status: 'not_connected' },
      bill: { status: denied === 'actual' ? 'not_connected' : 'ok' }, subscription: { status: 'ok' } });
    expect(cold.calls).toEqual(denied === 'actual' ? ['bill', 'budget'] : ['budget']);
  });

  it('keeps a newer authorized reading when retrying an earlier failed denial write', async () => {
    const store = memory();
    const at = Date.now();
    let attempts = 0;
    const instance = server({ ...store, async write(scope, part, version, payload) {
      if (part === 'denied' && ++attempts === 1) {
        advance(1);
        await server(store).read();
        advance(1);
        throw new Error('offline');
      }
      await store.write(scope, part, version, payload);
    } }, { respond: () => new Response(null, { status: 403 }) });
    await expect(instance.monitor.read(new AbortController().signal, new Date())).rejects.toMatchObject({ statusCode: 403 });
    await instance.stop();
    expect(attempts).toBe(2);
    expect(await store.revocations(new AbortController().signal)).toMatchObject([{ at }]);
    const cold = server(store, { respond: () => limited() });
    expect((await cold.read()).budget).toMatchObject({ status: 'ok', spent: 20 });
    expect(cold.calls).toEqual([]);
  });

  it('bounds persistent denial failures, enforces locally and republishes when SQL recovers', async () => {
    const store = memory();
    await server(store).read();
    advance(1);
    const at = Date.now();
    let offline = true;
    const attempts: number[] = [];
    const instance = server({ ...store, async write(scope, part, version, payload) {
      if (part === 'denied') {
        attempts.push(version);
        if (offline) throw new Error('offline');
      }
      await store.write(scope, part, version, payload);
    } }, { respond: () => new Response(null, { status: 403 }) });
    await instance.read();
    await expect(instance.monitor.read(new AbortController().signal, new Date())).rejects.toMatchObject({ statusCode: 403 });
    expect(attempts).toEqual([at, at]);
    expect(instance.failures).toEqual(['storage', 'storage']);
    expect((await instance.read()).budget.status).toBe('not_connected');
    expect(await store.revocations(new AbortController().signal)).toEqual([]);
    advance(1);
    offline = false;
    expect((await instance.read()).budget.status).toBe('not_connected');
    expect(instance.calls).toEqual(['budget']);
    expect(new Set(attempts)).toEqual(new Set([at]));
    await instance.stop();
    expect((await server(store, { respond: () => limited() }).read()).budget.status).toBe('not_connected');
  });

  it.each([
    { step: 'actual', status: 204 }, { step: 'actual', status: 200 },
    { step: 'bill', status: 204 }, { step: 'bill', status: 200 },
  ])('keeps Consumption spend and skips forecast on $step with empty HTTP $status', async ({ step, status }) => {
    const store = memory();
    const query = step === 'actual' ? '?period=30d' : '';
    const columns = ['PreTaxCost', 'UsageDate', 'ServiceName', 'Currency'].map(name => ({ name }));
    const respond = (part: Step) => part !== step ? undefined : status === 204 ? new Response(null, { status })
      : Response.json({ properties: { columns, rows: [] } });
    const first = server(store, { amount: 113, respond });
    const result = await first.read(query);
    expect(result.budget).toMatchObject({ status: 'ok', spent: 113, amount: 100, alert: 'over_budget',
      billedThrough: null, forecast: { status: 'unavailable' }, fetchedAt: start });
    expect(first.calls.sort()).toEqual(step === 'actual' ? ['actual', 'bill', 'budget', 'detail', 'previous', 'subscription']
      : ['bill', 'budget', 'subscription']);
    const replacement = server(store, { respond: () => limited() });
    expect((await replacement.read(query)).budget).toEqual(result.budget);
    expect(replacement.calls).toEqual([]);
    const missing = server(memory(), { respond });
    expect((await missing.read(query)).budget).toMatchObject({ status: 'unavailable' });
    expect(missing.calls).not.toContain('forecast');
    vi.setSystemTime('2026-12-31T23:15:00Z');
    const boundary = server(memory(), { amount: 113, respond });
    expect((await boundary.read(query)).budget).toMatchObject({ status: 'unavailable' });
    expect(boundary.calls).not.toContain('forecast');
  });

  it('rejects a saved cost-derived zero with no coverage, even when it includes a forecast', async () => {
    const store = memory();
    await server(store).read();
    const cold = server({ ...store, async read(scope, part, signal) {
      const row = await store.read(scope, part, signal);
      if (part !== 'budget' || !row?.payload) return row;
      const snapshot = JSON.parse(row.payload);
      Object.assign(snapshot.value, { spent: 0, billedThrough: null });
      return { ...row, payload: JSON.stringify(snapshot) };
    } }, { respond: () => limited() });
    expect((await cold.read()).budget.status).toBe('unavailable');
    expect(cold.calls).toEqual(['budget']);
  });

  it.each([
    { startDate: '2026-12-01T00:00:00Z', endDate: '2026-12-19T09:59:59Z' },
    { startDate: '2026-12-19T10:00:01Z' },
  ])('withholds spend outside the budget effective period %j', async timePeriod => {
    const first = server(memory(), { respond: step => step === 'budget' ? Response.json({ properties: {
      amount: 100, category: 'Cost', timeGrain: 'Monthly', timePeriod, currentSpend: { unit: 'DKK', amount: 113 },
    } }) : undefined });
    expect((await first.read('?period=30d')).budget.status).toBe('not_connected');
    expect(first.calls).not.toContain('actual');
    expect(first.calls).not.toContain('forecast');
  });

  it.each([0, -4])('retains a dated posting of %s and forecasts from its actual coverage', async spent => {
    const columns = ['PreTaxCost', 'UsageDate', 'ServiceName', 'Currency'].map(name => ({ name }));
    for (const step of ['bill', 'actual']) {
      const first = server(memory(), { amount: 113, respond: part => part !== step ? undefined
        : Response.json({ properties: { columns, rows: [[spent, 20261212, 'Compute', 'DKK']] } }) });
      const result = await first.read(step === 'actual' ? '?period=30d' : '');
      expect(result.budget).toMatchObject({ status: 'ok', spent, billedThrough: '2026-12-12', alert: 'none',
        forecast: { status: 'ok', total: spent + 2 } });
      expect(first.calls.filter(call => call === 'forecast')).toHaveLength(1);
    }
  });

  it('keeps independently authorized spend when the filtered Cost Management request is denied', async () => {
    const store = memory();
    const first = server(store, { filter: { dimensions: { name: 'ServiceName' } }, amount: 17,
      respond: step => step === 'actual' ? new Response(null, { status: 403 }) : undefined });
    expect(await first.read()).toMatchObject({
      bill: { status: 'not_connected' }, subscription: { status: 'ok' }, budget: { status: 'ok', spent: 17, billedThrough: null },
    });
    expect(first.calls.sort()).toEqual(['actual', 'bill', 'budget', 'subscription']);
    advance(1);
    const cold = server(store, { respond: () => limited() });
    expect(await cold.read()).toMatchObject({ bill: { status: 'not_connected' }, budget: { status: 'ok', spent: 17 } });
    expect(cold.calls).toEqual(['bill']);
  });

  it('cancels a waiting replica without allowing a duplicate call or releasing another lease', async () => {
    const store = memory();
    let claimStarted!: () => void;
    const waiting = new Promise<void>(resolve => { claimStarted = resolve; });
    const follower = server({ ...store, async claim() { claimStarted(); return undefined; } });
    const result = follower.usage.morning('group', new Date());
    await waiting;
    await follower.usage.close();
    expect((await result).status).toBe('unavailable');
    expect(follower.calls).toEqual([]);
  });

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
    await expect(cold.monitor.read(new AbortController().signal, new Date())).rejects.toMatchObject({ statusCode: 429, retryAfterMs: 7_200_000 });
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
    await expect(first.monitor.read(new AbortController().signal, new Date())).rejects.toMatchObject({ statusCode: 429 });
    expect(first.calls).toEqual(['budget', 'actual']);
    const second = server(store);
    expect(await second.read()).toMatchObject({ bill: { status: 'unavailable' }, budget: { status: 'unavailable' } });
    expect(second.calls).toEqual([]);
    expect(second.failures).toContain('budget/budget_cooldown/none');
  });

  it('rejects invalid snapshots and keeps the live result available when storage fails', async () => {
    const broken = server({
      ...memory(),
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
    expect(await server(store, { respond: () => limited() }).read()).toMatchObject({ bill: { status: 'not_connected' },
      subscription: { status: 'not_connected' }, budget: { status: 'not_connected' } });
  });
});
