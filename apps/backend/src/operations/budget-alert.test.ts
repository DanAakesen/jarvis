import { afterEach, describe, expect, it, vi } from 'vitest';
import { BudgetCheckError, createArmBudgetReader, recordBudgetThresholdIfReached, startBudgetAlertMonitor } from './budget-alert.js';

const at = new Date('2026-12-01T00:00:15Z');
const signal = new AbortController().signal;
const scope = '/subscriptions/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/resourceGroups/rg-test';

const columns = [{ name: 'UsageDate' }, { name: 'Currency' }, { name: 'PreTaxCost' }];

function budget() {
  return Response.json({ properties: {
    amount: 600, category: 'Cost', timeGrain: 'Monthly', timePeriod: { startDate: '2026-10-01' },
    currentSpend: { amount: 2037.85, unit: 'DKK' }, filter: {},
  } });
}

function setup(rows: unknown[][], costs: Response = Response.json({ properties: { columns, rows } }),
  getToken = async () => 'fixture') {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(budget())
    .mockResolvedValueOnce(costs);
  const reader = createArmBudgetReader({ resourceId: scope + '/providers/Microsoft.Consumption/budgets/monthly',
    getToken, fetcher });
  const alerts = { record: vi.fn(async () => true) };
  return { fetcher, alerts, check: () => recordBudgetThresholdIfReached(reader, alerts, signal, () => at) };
}

describe('monthly Azure budget alert', () => {
  afterEach(() => { vi.useRealTimers(); });

  // #2518: production refused the start-up cost query with 429. The check waits as long as Azure says and tries again.
  it('waits out a 429 for as long as Azure asks, then reports the normal outcome', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(at);
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(budget())
      .mockResolvedValueOnce(new Response(null, {
        status: 429, headers: { 'x-ms-ratelimit-microsoft.costmanagement-qpu-retry-after': '40' },
      }))
      .mockResolvedValueOnce(budget())
      .mockResolvedValueOnce(Response.json({ properties: { columns, rows: [[20261201, 'DKK', 0.55]] } }));
    const reader = createArmBudgetReader({ resourceId: scope + '/providers/Microsoft.Consumption/budgets/monthly',
      getToken: async () => 'fixture', fetcher });
    const failed = vi.fn();
    const checked = vi.fn();
    const stop = startBudgetAlertMonitor(reader, { record: vi.fn(async () => true) }, failed, checked,
      { firstCheckDelayMs: 90_000 });
    await vi.advanceTimersByTimeAsync(89_999);
    expect(fetcher).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(39_999);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(checked).toHaveBeenCalledExactlyOnceWith('below_threshold', 2);
    expect(failed).not.toHaveBeenCalled();
    await stop();
  });

  it('uses the dated resource group costs when the budget still shows last month’s spend', async () => {
    const { fetcher, alerts, check } = setup([[20261201, 'DKK', 0.55]]);
    expect(await check()).toBe('below_threshold');
    expect(alerts.record).not.toHaveBeenCalled();
    const [url, options] = fetcher.mock.calls[1]!;
    expect(String(url)).toContain(scope + '/providers/Microsoft.CostManagement/query');
    expect(JSON.parse(String(options?.body))).toMatchObject({ type: 'ActualCost', timeframe: 'Custom',
      timePeriod: { from: '2026-12-01T00:00:00Z', to: at.toISOString() }, dataset: { granularity: 'Daily' } });
  });

  it('still alerts for genuine first-day spending, independently of an old unverified receipt', async () => {
    const { alerts, check } = setup([[20261201, 'DKK', 480]]);
    expect(await check()).toBe('alert_recorded');
    expect(alerts.record).toHaveBeenCalledWith(expect.objectContaining({
      dedupeKey: 'budget-80:actual:2026-12', title: expect.stringContaining('Dec 2026'),
    }));
  });

  it('stays quiet while billing has no rows', async () => {
    const { check, alerts } = setup([]);
    expect(await check()).toBe('no_costs');
    expect(alerts.record).not.toHaveBeenCalled();
  });

  // #2518: the log names the step that failed, never an amount, a currency or an identifier.
  const timeout = async (): Promise<string> => { throw new DOMException('slow', 'TimeoutError'); };
  it.each([
    { reason: 'unexpected_date', rows: [[20261130, 'DKK', 550]] },
    { reason: 'unexpected_currency', rows: [[20261201, 'USD', 550]] },
    { reason: 'unexpected_amount', rows: [[20261201, 'DKK', '550']] },
    { reason: 'cost_paged', costs: Response.json({ properties: { columns, rows: [], nextLink: 'https://management.azure.com/next' } }) },
    { reason: 'cost_columns', costs: Response.json({ properties: { columns: columns.slice(0, 2), rows: [[20261201, 'DKK']] } }) },
    { reason: 'cost_query', costs: new Response('refused', { status: 400 }), statusCode: 400 },
    { reason: 'token', getToken: timeout, cause: 'TimeoutError' },
  ])('reports a failed $reason step without its data', async ({ reason, rows = [], costs, getToken, statusCode, cause }) => {
    const { check, alerts } = setup(rows, costs, getToken);
    const error = await check().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BudgetCheckError);
    const failure = error as BudgetCheckError;
    expect([failure.reason, failure.message, failure.statusCode, (failure.cause as Error | undefined)?.name])
      .toEqual([reason, 'Azure budget check failed: ' + reason, statusCode, cause]);
    expect(alerts.record).not.toHaveBeenCalled();
  });
});
