import { describe, expect, it, vi } from 'vitest';
import { createDailyCostReport } from './daily-cost.js';

function response(value: number) {
  return Response.json({ properties: { columns: [{ name: 'Currency' }, { name: 'PreTaxCost' }], rows: [['DKK', value]] } });
}
function setup() {
  const time = { value: '2026-11-29T08:00:00Z' };
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => response(1));
  const deliver = vi.fn<(day: string, text: string, signal: AbortSignal) => Promise<void>>().mockResolvedValue(undefined);
  const warn = vi.fn();
  const report = createDailyCostReport({ subscription: 'sub', group: 'rg-jarvis', fetcher, deliver, warn,
    token: async () => 'fixture', now: () => new Date(time.value) });
  return { time, fetcher, deliver, warn, report };
}

describe('daily Azure cost report', () => {
  it('reads both scopes for yesterday in UTC and sends once from 09:00 Copenhagen across concurrent ticks', async () => {
    const t = setup();
    t.time.value = '2026-06-01T06:59:00Z';
    await t.report.tick();
    expect(t.fetcher).not.toHaveBeenCalled();
    t.time.value = '2026-06-01T07:00:00Z';
    t.fetcher.mockResolvedValueOnce(response(24)).mockResolvedValueOnce(response(0));
    await Promise.all([t.report.tick(), t.report.tick()]);
    await t.report.tick();
    expect(t.fetcher).toHaveBeenCalledTimes(2);
    expect(t.fetcher.mock.calls[1]?.[0]).toContain('/subscriptions/sub/resourceGroups/rg-jarvis/');
    expect(JSON.parse(String(t.fetcher.mock.calls[0]?.[1]?.body)).timePeriod).toEqual({
      from: '2026-05-31T00:00:00Z', to: '2026-05-31T23:59:59Z',
    });
    expect(t.deliver).toHaveBeenCalledTimes(1);
    expect(t.deliver.mock.calls[0]?.[1]).toMatch(/Subscription: DKK\s24\.00\nrg-jarvis \(included in subscription\): DKK\s0\.00/u);
  });

  it('distinguishes missing permission and unposted data from zero spend', async () => {
    const t = setup();
    t.fetcher.mockResolvedValueOnce(new Response(null, { status: 403 })).mockResolvedValueOnce(new Response(null, { status: 204 }));
    await t.report.tick();
    expect(t.deliver.mock.calls[0]?.[1]).toContain('Subscription: Billing access unavailable');
    expect(t.deliver.mock.calls[0]?.[1]).toContain('No billing data posted yet');
  });

  it('retries transient read and delivery errors and sends partial data if one scope is still down at noon', async () => {
    const t = setup();
    t.fetcher.mockRejectedValueOnce(new Error('temporary'));
    await t.report.tick();
    expect(t.deliver).not.toHaveBeenCalled();
    t.time.value = '2026-11-29T11:00:00Z';
    t.fetcher.mockRejectedValueOnce(new Error('temporary'));
    t.deliver.mockRejectedValueOnce(new Error('unavailable'));
    await t.report.tick();
    expect(t.deliver.mock.calls[0]?.[1]).toContain('Billing temporarily unavailable');
    await t.report.tick();
    expect(t.deliver).toHaveBeenCalledTimes(2);
  });
});
