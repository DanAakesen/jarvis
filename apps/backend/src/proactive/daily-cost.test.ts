import { describe, expect, it, vi } from 'vitest';
import { createDailyCostReport } from './daily-cost.js';
import { replyNotificationPayload } from '../push/reply-notifications.js';

function response(value: number) {
  return Response.json({ properties: { columns: [{ name: 'Currency' }, { name: 'PreTaxCost' }], rows: [['DKK', value]] } });
}
function setup() {
  const time = { value: '2026-11-29T08:00:00Z' };
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => response(1));
  const deliver = vi.fn<Parameters<typeof createDailyCostReport>[0]['deliver']>().mockResolvedValue(undefined);
  const warn = vi.fn();
  const report = createDailyCostReport({ subscription: 'sub', group: 'rg-jarvis', fetcher, deliver, warn,
    token: async () => 'fixture', now: () => new Date(time.value) });
  return { time, fetcher, deliver, warn, report };
}

describe('daily Azure cost report', () => {
  it('reads month-to-date costs at both scopes and sends once from 09:00 Copenhagen across concurrent ticks', async () => {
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
    for (const [, request] of t.fetcher.mock.calls) {
      expect(JSON.parse(String(request?.body))).toMatchObject({
        type: 'ActualCost', timePeriod: { from: '2026-06-01T00:00:00Z', to: '2026-06-01T07:00:00.000Z' },
        dataset: { granularity: 'None', aggregation: { totalCost: { function: 'Sum' } } },
      });
    }
    expect(t.deliver).toHaveBeenCalledTimes(1);
    const report = t.deliver.mock.calls[0]![1];
    expect(report.text).toMatch(/Subscription: DKK\s24\.00\nrg-jarvis: DKK\s0\.00/u);
    const payload = replyNotificationPayload({
      sessionId: '1', messageId: '2', proactiveText: report.text, subscriptionSummary: report.subscriptionSummary,
    });
    expect(JSON.parse(payload.toString()).aps.alert).toEqual({ title: 'Azure subscription', body: 'DKK 24.00 · June so far' });
  });

  it('includes earlier posted charges and revisions each day and starts fresh on December 1', async () => {
    const t = setup();
    async function run(at: string, expectedStart: string, total: number) {
      t.time.value = at;
      t.fetcher.mockResolvedValueOnce(response(total)).mockResolvedValueOnce(response(total / 2));
      await t.report.tick();
      for (const [, request] of t.fetcher.mock.calls.slice(-2)) {
        expect(JSON.parse(String(request?.body)).timePeriod).toEqual({
          from: expectedStart + 'T00:00:00Z', to: new Date(at).toISOString(),
        });
      }
      const [reportDay, report] = t.deliver.mock.calls.at(-1)!;
      expect(reportDay).toBe(at.slice(0, 10));
      const money = (value: number) => 'DKK ' + value.toFixed(2);
      const chat = report.text.replace(/\u00a0/gu, ' ');
      expect(chat.split('\n').slice(1)).toEqual([
        'Subscription: ' + money(total), 'rg-jarvis: ' + money(total / 2),
      ]);
      expect(report.subscriptionSummary.replace(/\u00a0/gu, ' ')).toContain(money(total));
    }
    await run('2026-11-29T08:00:00Z', '2026-11-01', 120);
    await run('2026-11-30T08:00:00Z', '2026-11-01', 145);
    await run('2026-12-01T08:00:00Z', '2026-12-01', 2);
    expect(t.deliver).toHaveBeenCalledTimes(3);
  });

  it('distinguishes missing permission and unposted data from zero spend', async () => {
    const t = setup();
    t.fetcher.mockResolvedValueOnce(new Response(null, { status: 403 })).mockResolvedValueOnce(new Response(null, { status: 204 }));
    await t.report.tick();
    expect(t.deliver.mock.calls[0]?.[1].subscriptionSummary).toBe('Billing access unavailable · November so far');
    expect(t.deliver.mock.calls[0]?.[1].text).toContain('No billing data posted yet');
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
    expect(t.deliver.mock.calls[0]?.[1].subscriptionSummary).toBe('Billing temporarily unavailable · November so far');
    await t.report.tick();
    expect(t.deliver).toHaveBeenCalledTimes(2);
  });
});
