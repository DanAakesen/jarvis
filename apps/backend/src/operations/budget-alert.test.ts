import { describe, expect, it, vi } from 'vitest';
import { createArmBudgetReader, recordBudgetThresholdIfReached } from './budget-alert.js';

const at = new Date('2026-12-01T00:00:15Z');
const signal = new AbortController().signal;
const scope = '/subscriptions/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/resourceGroups/rg-test';

function setup(rows: unknown[][]) {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ properties: {
      amount: 600, category: 'Cost', timeGrain: 'Monthly', timePeriod: { startDate: '2026-10-01' },
      currentSpend: { amount: 2037.85, unit: 'DKK' }, filter: {},
    } }))
    .mockResolvedValueOnce(Response.json({ properties: {
      columns: [{ name: 'UsageDate' }, { name: 'Currency' }, { name: 'PreTaxCost' }], rows,
    } }));
  const reader = createArmBudgetReader({ resourceId: scope + '/providers/Microsoft.Consumption/budgets/monthly',
    getToken: async () => 'fixture', fetcher });
  const alerts = { record: vi.fn(async () => true) };
  return { fetcher, alerts, check: () => recordBudgetThresholdIfReached(reader, alerts, signal, () => at) };
}

describe('monthly Azure budget alert', () => {
  it('uses the dated resource group costs when the budget still shows last month’s spend', async () => {
    const { fetcher, alerts, check } = setup([[20261201, 'DKK', 0.55]]);
    expect(await check()).toBe(false);
    expect(alerts.record).not.toHaveBeenCalled();
    const [url, options] = fetcher.mock.calls[1]!;
    expect(String(url)).toContain(scope + '/providers/Microsoft.CostManagement/query');
    expect(JSON.parse(String(options?.body))).toMatchObject({ type: 'ActualCost', timeframe: 'Custom',
      timePeriod: { from: '2026-12-01T00:00:00Z', to: at.toISOString() }, dataset: { granularity: 'Daily' } });
  });

  it('still alerts for genuine first-day spending, independently of an old unverified receipt', async () => {
    const { alerts, check } = setup([[20261201, 'DKK', 480]]);
    expect(await check()).toBe(true);
    expect(alerts.record).toHaveBeenCalledWith(expect.objectContaining({
      dedupeKey: 'budget-80:actual:2026-12', title: expect.stringContaining('Dec 2026'),
    }));
  });

  it('stays quiet while billing has no rows', async () => {
    const { check, alerts } = setup([]);
    expect(await check()).toBe(false);
    expect(alerts.record).not.toHaveBeenCalled();
  });

  it.each([[20261130, 'DKK', 550], [20261201, 'USD', 550]])('rejects a mismatched billing row', async (...row) => {
    const { check, alerts } = setup([row]);
    await expect(check()).rejects.toThrow('Unexpected date, currency or amount');
    expect(alerts.record).not.toHaveBeenCalled();
  });
});
