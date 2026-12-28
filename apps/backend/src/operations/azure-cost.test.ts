import { describe, expect, it, vi } from 'vitest';
import { AzureUsageError, createAzureCostReader, postingStatus, usagePeriodDays } from './azure-cost.js';
import { createArmBudgetReader, recordBudgetThresholdIfReached } from './budget-alert.js';
import { UsageNotConnected } from './usage-cache.js';

// Invented scope, budget and amounts; no call leaves the test.
const billScope = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-example';
const budgetResourceId = billScope + '/providers/Microsoft.Consumption/budgets/example-monthly';
const signal = new AbortController().signal;

const costResponse = (columns: string[], rows: unknown[][]) =>
  Response.json({ properties: { columns: columns.map(name => ({ name })), rows } });

function reader(...responses: Response[]) {
  const fetcher = vi.fn<typeof fetch>();
  for (const response of responses) fetcher.mockResolvedValueOnce(response);
  const azure = createAzureCostReader({ billScope, budgetResourceId, timeZone: 'Europe/Copenhagen', getToken: async () => 'fixture', fetcher });
  const body = (call: number) => JSON.parse(String(fetcher.mock.calls[call]?.[1]?.body)) as { timePeriod: unknown; dataset: unknown };
  return { azure, fetcher, body };
}

describe('Usage periods', () => {
  it('distinguishes billing lag from an open UTC day across the local month boundary', () => {
    const at = new Date('2026-11-30T23:30:00Z');
    expect(postingStatus('2026-12-01', null, at)).toEqual({ partial: true, delayed: true });
    expect(postingStatus('2026-11-30', '2026-11-29', at)).toEqual({ partial: true, delayed: false });
    expect(postingStatus('2026-10-31', '2026-10-31', at)).toEqual({ partial: false, delayed: false });
    expect(postingStatus('2026-10-31', '2026-10-30', at)).toEqual({ partial: true, delayed: true });
  });

  it.each([
    // Copenhagen is already in December while UTC is still in November.
    ['current_month', '2026-12-01', '2026-12-01', '2026-12-01', '2026-11-30', '2026-11-30'],
    ['current_month', '2026-12-12', '2026-12-01', '2026-12-12', '2026-11-19', '2026-11-30'],
    ['last_month', '2024-03-05', '2024-02-01', '2024-02-29', '2024-01-03', '2024-01-31'],
    ['30d', '2026-03-01', '2026-01-31', '2026-03-01', '2026-01-01', '2026-01-30'],
  ] as const)('%s on %s covers %s to %s and the equal days before', (period, today, from, to, previousFrom, previousTo) => {
    const days = usagePeriodDays(period, today);
    expect(days).toMatchObject({ from, to, previous: { from: previousFrom, to: previousTo } });
    expect(usagePeriodDays('7d', today).days).toBe(7);
  });
});

describe('Azure bill', () => {
  it('sums exact money per day and group, folds small groups into Other and marks unfinished days', async () => {
    const columns = ['PreTaxCost', 'UsageDate', 'ServiceName', 'Currency'];
    const services = ['Models', 'Apps', 'Database', 'Logs', 'Registry', 'Storage', 'Vault'];
    // Copenhagen 2026-12-08 00:30 is UTC 2026-12-07 23:30: Dec 7 is still being charged, Dec 8 has not started.
    const { azure, body } = reader(
      costResponse(columns, [
        ...services.map((service, index) => [0.1 * (7 - index), 20261202, service, 'DKK']),
        [0.2, 20261202, 'Models', 'DKK'],
        [1.25, 20261207, 'Apps', 'DKK'],
      ]),
      costResponse(['PreTaxCost', 'ServiceName', 'Currency'], [[0.3, 'Models', 'DKK'], [9, 'Retired', 'DKK']]),
    );
    const bill = await azure.bill('7d', 'service', new Date('2026-12-07T23:30:00Z'), signal);
    expect(body(0)).toMatchObject({
      timePeriod: { from: '2026-12-02T00:00:00Z', to: '2026-12-08T23:59:59Z' },
      dataset: { granularity: 'Daily', grouping: [{ type: 'Dimension', name: 'ServiceName' }] },
    });
    const previous = await azure.previous('7d', 'service', new Date('2026-12-07T23:30:00Z'), signal);
    expect(previous).toMatchObject({ from: '2026-11-25', to: '2026-12-01', total: 9.3 });
    expect(previous.costs.get('Models')).toBe(300_000);
    expect(body(1)).toMatchObject({ timePeriod: { from: '2026-11-25T00:00:00Z', to: '2026-12-01T23:59:59Z' }, dataset: { granularity: 'None' } });
    expect(bill).toMatchObject({
      currency: 'DKK', from: '2026-12-02', to: '2026-12-08', days: 7, billedThrough: '2026-12-07',
      total: 4.25, previous: null,
      series: ['Apps', 'Models', 'Database', 'Logs', 'Registry', 'Other'], groupCount: 7,
    });
    expect(bill.groups[1]).toEqual({ name: 'Models', cost: 0.9, previousCost: 0 });
    expect(bill.daily[0]).toEqual({ date: '2026-12-02', complete: true, total: 3, costs: [0.6, 0.9, 0.5, 0.4, 0.3, 0.3] });
    expect(bill.daily.map(day => day.complete)).toEqual([true, true, true, true, true, false, false]);
  });

  it('says not connected when the identity may not read cost, and refuses mixed currencies', async () => {
    const forbidden = reader(new Response(null, { status: 403 }));
    const refusal = await forbidden.azure.bill('30d', 'resource', new Date('2026-12-12T10:00:00Z'), signal).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(UsageNotConnected);
    expect((refusal as UsageNotConnected).reason).toContain('Cost Management Reader');
    const mixed = reader(
      costResponse(['PreTaxCost', 'UsageDate', 'Meter', 'Currency'], [[1, 20261210, 'vCPU', 'DKK'], [1, 20261210, 'vCPU', 'USD']]),
      costResponse(['PreTaxCost', 'Meter', 'Currency'], []),
    );
    await expect(mixed.azure.bill('7d', 'meter', new Date('2026-12-12T10:00:00Z'), signal))
      .rejects.toMatchObject({ reason: 'unexpected_currency' });
  });

  it('names the failed step, status and Azure\'s wait without Azure\'s text (#2546)', async () => {
    const at = new Date('2026-12-12T10:00:00Z');
    const throttled = reader(new Response('quota-secret', {
      status: 429, headers: { 'x-ms-ratelimit-microsoft.costmanagement-entity-retry-after': '45' },
    }));
    const limited = await throttled.azure.bill('30d', 'service', at, signal).catch((error: unknown) => error);
    expect(limited).toBeInstanceOf(AzureUsageError);
    expect(limited).toMatchObject({ reason: 'cost_query', kind: 'http', statusCode: 429, retryAfterMs: 45_000 });
    expect(String((limited as Error).message)).not.toContain('secret');
    const undated = reader(costResponse(['PreTaxCost', 'UsageDate', 'ServiceName', 'Currency'], [[1, 20261340, 'Apps', 'DKK']]));
    await expect(undated.azure.bill('30d', 'service', at, signal)).rejects.toMatchObject({ reason: 'unexpected_date', kind: 'protocol' });
  });
});

describe('Azure budget', () => {
  const budget = (amount: number) => Response.json({ properties: {
    amount, category: 'Cost', timeGrain: 'Monthly', timePeriod: { startDate: '2026-10-01T00:00:00Z' },
    currentSpend: { amount: 0, unit: 'DKK' },
    notifications: {
      actual80: { enabled: true, threshold: 80, thresholdType: 'Actual' },
      forecast100: { enabled: true, threshold: 100, thresholdType: 'Forecasted' },
    },
  } });
  const actual = () => costResponse(['PreTaxCost', 'UsageDate', 'Currency'], [[20, 20261201, 'DKK'], [30.5, 20261210, 'DKK']]);
  const now = new Date('2026-12-12T10:00:00Z');

  it('adds the forecast after the last billed day and finds the day the budget is reached', async () => {
    const forecast = costResponse(['Cost', 'UsageDate', 'CostStatus', 'Currency'],
      Array.from({ length: 21 }, (_, index) => [5, 20261211 + index, 'Forecast', 'DKK']));
    const { azure, body, fetcher } = reader(budget(100), actual(), forecast);
    expect(await azure.budget(now, signal)).toEqual({
      month: '2026-12', currency: 'DKK', amount: 100, spent: 50.5, billedThrough: '2026-12-10', alertPercents: [80],
      alert: 'forecast_over', forecast: { status: 'ok', total: 155.5, reachedOn: '2026-12-20' },
    });
    expect(String(fetcher.mock.calls[2]?.[0])).toContain('/providers/Microsoft.CostManagement/forecast?');
    expect(body(2).timePeriod).toEqual({ from: '2026-12-11T00:00:00Z', to: '2026-12-31T23:59:59Z' });
  });

  it('keeps the budget when the forecast is not permitted', async () => {
    const { azure } = reader(budget(60), actual(), new Response(null, { status: 403 }));
    expect(await azure.budget(now, signal)).toMatchObject({
      spent: 50.5, alert: 'threshold_reached', forecast: { status: 'not_connected', reason: expect.stringContaining('forecast') },
    });
  });

  // #2912: the bill shows four decimals. Usage must decide from the exact days behind them, as the alert does.
  const yearEnd = new Date('2026-12-31T12:00:00Z');
  // Rows are [cost, day]. Each gets its own service, as Azure splits a day when Usage groups it.
  const yearEndBill = (rows: number[][]) => costResponse(['PreTaxCost', 'UsageDate', 'ServiceName', 'Currency'],
    rows.map(([cost, day], index) => [cost, day, 'Service ' + index, 'DKK']));
  async function usageFromBill(amount: number, rows: number[][], ...forecast: Response[]) {
    const { azure, fetcher } = reader(yearEndBill(rows), budget(amount), ...forecast);
    const bill = await azure.bill('current_month', 'service', yearEnd, signal);
    const result = await azure.budget(yearEnd, signal, { ...bill, fetchedAt: yearEnd.toISOString() });
    expect(fetcher).toHaveBeenCalledTimes(2 + forecast.length);
    return result;
  }

  // `daily` is the alert's ungrouped answer; `services` is the same days split as Usage's grouped query returns them.
  it.each([
    { name: 'just below, shown as 480', daily: [[479.999999, 20261231]], alert: 'none', outcome: 'below_threshold' },
    { name: 'exactly 80 percent', daily: [[477.96, 20261229], [1.02, 20261230], [1.02, 20261231]],
      alert: 'threshold_reached', outcome: 'alert_recorded' },
    { name: 'just above', daily: [[480.000001, 20261231]], alert: 'threshold_reached', outcome: 'alert_recorded' },
    { name: 'a day below 80 percent whose services would each round up', daily: [[479.999999, 20261231]],
      services: [[239.9999995, 20261231], [239.9999995, 20261231]], alert: 'none', outcome: 'below_threshold' },
    { name: 'a day at 80 percent whose services would each round down', daily: [[480, 20261231]],
      services: [[159.9999994, 20261231], [159.9999994, 20261231], [160.0000012, 20261231]],
      alert: 'threshold_reached', outcome: 'alert_recorded' },
    { name: 'just below the whole budget, shown as 600', daily: [[599.999999, 20261231]],
      alert: 'threshold_reached', outcome: 'alert_recorded' },
    { name: 'the whole budget', daily: [[600, 20261231]], alert: 'over_budget', outcome: 'alert_recorded' },
  ])('shows on Usage the state the alert decided on: $name', async ({ daily, services = daily, alert, outcome }) => {
    expect(await usageFromBill(600, services)).toMatchObject({ alert });
    const monitor = createArmBudgetReader({ resourceId: budgetResourceId, getToken: async () => 'fixture',
      fetcher: vi.fn<typeof fetch>().mockResolvedValueOnce(budget(600)).mockResolvedValueOnce(
        costResponse(['PreTaxCost', 'UsageDate', 'Currency'], daily.map(([cost, day]) => [cost, day, 'DKK']))) });
    expect(await recordBudgetThresholdIfReached(monitor, { record: async () => true }, signal, () => yearEnd)).toBe(outcome);
  });

  it('dates the crossing from the exact running total, and keeps it after a later credit', async () => {
    // Each day shows as 0.5, but together they are 0.99992 of a budget of 1.
    expect(await usageFromBill(1, [[0.49996, 20261230], [0.49996, 20261231]]))
      .toMatchObject({ spent: 0.9999, forecast: { total: 0.9999, reachedOn: null } });
    expect(await usageFromBill(1, [[1.000001, 20261230], [-0.1, 20261231]]))
      .toMatchObject({ spent: 0.9, alert: 'threshold_reached', forecast: { total: 0.9, reachedOn: '2026-12-30' } });
  });

  it('calls a forecast over budget even when the shown total rounds down to it', async () => {
    const forecast = costResponse(['Cost', 'UsageDate', 'CostStatus', 'Currency'], [[50.000001, 20261231, 'Forecast', 'DKK']]);
    expect(await usageFromBill(100, [[50, 20261230]], forecast))
      .toMatchObject({ alert: 'forecast_over', forecast: { total: 100, reachedOn: '2026-12-31' } });
  });
});

describe('azureRetryAfterMs and azureRetryScope', () => {
  it('picks the longest Azure Cost Management retry header, supports HTTP-date Retry-After, and distinguishes shared vs entity limits', async () => {
    const { azureRetryAfterMs, azureRetryScope } = await import('./azure-cost.js');
    const nowMs = Date.parse('2026-12-15T10:00:00Z');
    const multi = new Response(null, {
      status: 429,
      headers: {
        'x-ms-ratelimit-microsoft.costmanagement-qpu-retry-after': '15',
        'x-ms-ratelimit-microsoft.costmanagement-entity-retry-after': '90',
        'retry-after': '30',
      },
    });
    expect(azureRetryAfterMs(multi, nowMs)).toBe(90_000);
    expect(azureRetryScope(multi, nowMs)).toBe('shared');

    const entityOnly = new Response(null, {
      status: 429,
      headers: { 'x-ms-ratelimit-microsoft.costmanagement-entity-retry-after': '45' },
    });
    expect(azureRetryAfterMs(entityOnly, nowMs)).toBe(45_000);
    expect(azureRetryScope(entityOnly, nowMs)).toBe('entity');

    const httpDate = new Response(null, {
      status: 503,
      headers: { 'retry-after': 'Tue, 15 Dec 2026 10:02:30 GMT' },
    });
    expect(azureRetryAfterMs(httpDate, nowMs)).toBe(150_000);
    expect(azureRetryScope(httpDate, nowMs)).toBe('shared');

    const consumptionHeader = new Response(null, {
      status: 429,
      headers: { 'x-ms-ratelimit-microsoft.consumption-retry-after': '7200' },
    });
    expect(azureRetryAfterMs(consumptionHeader, nowMs)).toBe(7_200_000);
    expect(azureRetryScope(consumptionHeader, nowMs)).toBe('shared');

    const oversized = new Response(null, {
      status: 429,
      headers: { 'retry-after': '99999999999999999999' },
    });
    expect(azureRetryAfterMs(oversized, nowMs)).toBe(86_400_000);
  });
});
