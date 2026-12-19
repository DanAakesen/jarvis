import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDailyCostReport, type DailyCostLogEvent, type DailyCostMessage } from './daily-cost.js';
import { replyNotificationPayload } from '../push/reply-notifications.js';
import type { PiProactiveReceipt } from '../pi/store.js';

function response(value: number) {
  return Response.json({ properties: { columns: [{ name: 'Currency' }, { name: 'PreTaxCost' }], rows: [['DKK', value]] } });
}
function setup(overrides: Partial<Parameters<typeof createDailyCostReport>[0]> = {}) {
  const time = { value: '2026-11-29T08:00:00Z' };
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => response(1));
  const deliver = vi.fn<Parameters<typeof createDailyCostReport>[0]['deliver']>().mockResolvedValue(undefined);
  const warn = vi.fn<(event: DailyCostLogEvent) => void>();
  const info = vi.fn<(event: DailyCostLogEvent) => void>();
  const token = vi.fn<Parameters<typeof createDailyCostReport>[0]['token']>().mockResolvedValue('fixture');
  const report = createDailyCostReport({
    subscription: 'sub', group: 'rg-jarvis', fetcher, deliver, warn, info, token,
    now: () => new Date(time.value),
    ...overrides,
  });
  return { time, fetcher, deliver, warn, info, token, report };
}

function advanceMs(time: { value: string }, ms: number) {
  time.value = new Date(Date.parse(time.value) + ms).toISOString();
}

describe('daily Azure cost report', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps a stale shared read unsettled until one recovery without any direct ARM calls', async () => {
    let stale = true;
    const calls: string[] = [];
    const t = setup({ readCost: async key => {
      calls.push(key);
      return {
        from: '2026-11-01', to: '2026-11-29', billedThrough: '2026-11-28', currency: 'DKK', total: key === 'group' ? 12 : 25,
        status: 'ok', fetchedAt: '2026-11-29T11:00:00Z', partial: true, delayed: false, stale: key === 'group' && stale,
      };
    } });
    t.time.value = '2026-11-29T11:00:00Z';
    await t.report.tick();
    expect(calls).toEqual(['group', 'subscription']);
    expect(t.deliver.mock.calls[0]?.[1].kind).toBe('fallback');
    expect(t.deliver.mock.calls[0]?.[1].text).toMatch(/last known DKK\s12\.00/u);
    stale = false;
    advanceMs(t.time, 3_600_000);
    await t.report.tick();
    await t.report.tick();
    expect(t.deliver.mock.calls.map(call => call[1].kind)).toEqual(['fallback', 'recovery']);
    expect(t.fetcher).not.toHaveBeenCalled();
    expect(t.token).not.toHaveBeenCalled();
  });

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
    expect(report.runId).toBe('azure-cost:2026-06-01');
    expect(report.kind).toBe('complete');
    expect(report.text).toMatch(/Subscription: DKK\s24\.00\nrg-jarvis: DKK\s0\.00/u);
    const payload = replyNotificationPayload({
      sessionId: '1', messageId: '2', proactiveText: report.text, subscriptionSummary: report.subscriptionSummary,
    });
    expect(JSON.parse(payload.toString()).aps.alert).toEqual({ title: 'Azure costs', body: report.text });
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
    expect(t.fetcher).toHaveBeenCalledTimes(2);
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

  it('honours shared QPU Retry-After headers without calling the second scope, and entity Retry-After without re-querying settled scopes', async () => {
    const t = setup();
    t.fetcher.mockResolvedValueOnce(new Response('throttled secret body', {
      status: 429,
      headers: { 'x-ms-ratelimit-microsoft.costmanagement-qpu-retry-after': '600' },
    }));
    await t.report.tick();
    expect(t.fetcher).toHaveBeenCalledTimes(1);
    expect(t.warn).toHaveBeenCalledWith({
      reason: 'daily_cost_retry',
      scope: 'subscription',
      failure: 'cost_query',
      kind: 'http',
      statusCode: 429,
      retryAfterMs: 600_000,
      retryScope: 'shared',
      attempt: 1,
      delayMs: 600_000,
    });

    // Still inside the 10-minute shared cooldown: neither token nor fetcher is called.
    advanceMs(t.time, 5 * 60_000);
    await t.report.tick();
    expect(t.token).toHaveBeenCalledTimes(1);
    expect(t.fetcher).toHaveBeenCalledTimes(1);

    // At +10 min: subscription returns entity-scoped 429 (180s), so group still proceeds and settles.
    // Backoff on attempt 2 (10 min) exceeds the shorter 180s header, so subscription waits 10 min.
    advanceMs(t.time, 5 * 60_000);
    t.fetcher
      .mockResolvedValueOnce(new Response(null, {
        status: 429,
        headers: { 'x-ms-ratelimit-microsoft.costmanagement-entity-retry-after': '180' },
      }))
      .mockResolvedValueOnce(response(12));
    await t.report.tick();
    expect(t.fetcher).toHaveBeenCalledTimes(3);

    // 5 min later: subscription still waiting out 10-minute backoff, group already settled -> zero calls.
    advanceMs(t.time, 5 * 60_000);
    await t.report.tick();
    expect(t.fetcher).toHaveBeenCalledTimes(3);

    // 5 min later (10 min total): only subscription is queried; group is NOT re-queried.
    advanceMs(t.time, 5 * 60_000);
    t.fetcher.mockResolvedValueOnce(response(48));
    await t.report.tick();
    expect(t.fetcher).toHaveBeenCalledTimes(4);
    expect(String(t.fetcher.mock.calls[3]?.[0])).not.toContain('/resourceGroups/');
    expect(t.deliver).toHaveBeenCalledTimes(1);
    expect(t.deliver.mock.calls[0]?.[1].runId).toBe('azure-cost:2026-11-29');
    expect(t.deliver.mock.calls[0]?.[1].text.replace(/\u00a0/gu, ' ')).toContain('Subscription: DKK 48.00\nrg-jarvis: DKK 12.00');
  });

  it('uses bounded exponential backoff over repeated short 429 Retry-After headers so afternoon recovery still runs once', async () => {
    const t = setup();
    t.fetcher.mockImplementation(async () => new Response('throttled sub-123', {
      status: 429,
      headers: { 'retry-after': '30' },
    }));
    // 5-minute ticks from 09:00..12:00 Copenhagen (37 ticks): backoff floor keeps attempts at 6, not 16 by 10:15.
    for (let minute = 0; minute <= 180; minute += 5) {
      t.time.value = new Date(Date.parse('2026-11-29T08:00:00Z') + minute * 60_000).toISOString();
      await t.report.tick();
    }
    expect(t.fetcher).toHaveBeenCalledTimes(6);
    const subDelays = t.warn.mock.calls
      .map(([event]) => event)
      .filter((event) => event.reason === 'daily_cost_retry' && event.scope === 'subscription')
      .map((event) => event.delayMs);
    expect(subDelays).toEqual([5 * 60_000, 10 * 60_000, 20 * 60_000, 40 * 60_000, 60 * 60_000, 60 * 60_000]);
    expect(t.deliver).toHaveBeenCalledTimes(1);
    expect(t.deliver.mock.calls[0]?.[1].runId).toBe('azure-cost:2026-11-29:fallback');
    expect(JSON.stringify(t.warn.mock.calls)).not.toMatch(/sub-123|throttled|DKK|rg-jarvis/u);

    // At 12:15 Copenhagen (60 min after 11:15 attempt), Azure recovers -> sends one update and stops.
    t.time.value = '2026-11-29T11:15:00Z';
    t.fetcher.mockReset();
    t.fetcher.mockResolvedValueOnce(response(110)).mockResolvedValueOnce(response(25));
    await t.report.tick();
    expect(t.fetcher).toHaveBeenCalledTimes(2);
    expect(t.deliver).toHaveBeenCalledTimes(2);
    expect(t.deliver.mock.calls[1]?.[1].runId).toBe('azure-cost:2026-11-29');
    expect(t.deliver.mock.calls[1]?.[1].kind).toBe('recovery');

    t.time.value = '2026-11-29T13:15:00Z';
    await t.report.tick();
    expect(t.fetcher).toHaveBeenCalledTimes(2);
    expect(t.deliver).toHaveBeenCalledTimes(2);
  });

  it('respects multi-hour consumption Retry-After from receipt time, keeps noon fallback independent, and honours waits crossing midnight', async () => {
    const t = setup();
    // 10:15 Copenhagen (09:15Z): slow request completes 30s later (receipt time 10:15:30) with 7200s (2h) header.
    t.time.value = '2026-11-29T09:15:00Z';
    t.fetcher.mockImplementationOnce(async () => {
      advanceMs(t.time, 30_000);
      return new Response(null, {
        status: 429,
        headers: { 'x-ms-ratelimit-microsoft.consumption-retry-after': '7200' },
      });
    });
    await t.report.tick();
    expect(t.fetcher).toHaveBeenCalledTimes(1);
    expect(t.warn).toHaveBeenCalledWith(expect.objectContaining({
      reason: 'daily_cost_retry',
      scope: 'subscription',
      retryScope: 'shared',
      retryAfterMs: 7_200_000,
      delayMs: 7_200_000,
    }));

    // 11:20 (past 1h, still inside 2h provider minimum): zero calls.
    t.time.value = '2026-11-29T10:20:00Z';
    await t.report.tick();
    expect(t.fetcher).toHaveBeenCalledTimes(1);

    // 12:00: noon fallback STILL fires independently of active cooldown with zero Azure calls.
    t.time.value = '2026-11-29T11:00:00Z';
    await t.report.tick();
    expect(t.fetcher).toHaveBeenCalledTimes(1);
    expect(t.deliver).toHaveBeenCalledTimes(1);
    expect(t.deliver.mock.calls[0]?.[1].runId).toBe('azure-cost:2026-11-29:fallback');

    // 12:15:00 (2h after request start, 30s before receipt + 7200s): still cooling down.
    t.time.value = '2026-11-29T11:15:00Z';
    await t.report.tick();
    expect(t.fetcher).toHaveBeenCalledTimes(1);

    // 12:15:30 (2h after receipt time): recovers once.
    t.time.value = '2026-11-29T11:15:30Z';
    t.fetcher.mockResolvedValueOnce(response(95)).mockResolvedValueOnce(response(20));
    await t.report.tick();
    expect(t.fetcher).toHaveBeenCalledTimes(3);
    expect(t.deliver).toHaveBeenCalledTimes(2);
    expect(t.deliver.mock.calls[1]?.[1].runId).toBe('azure-cost:2026-11-29');

    // Next day at 18:00 Copenhagen (17:00Z): 16h provider minimum extends past 22:00 into tomorrow 10:00.
    t.time.value = '2026-11-30T17:00:00Z';
    t.fetcher.mockResolvedValueOnce(new Response(null, {
      status: 429,
      headers: { 'retry-after': '57600' },
    }));
    await t.report.tick();
    expect(t.fetcher).toHaveBeenCalledTimes(4);

    // Tomorrow 09:00 and 09:55 Copenhagen: provider minimum still honoured across day rollover.
    t.time.value = '2026-12-01T08:00:00Z';
    await t.report.tick();
    t.time.value = '2026-12-01T08:55:00Z';
    await t.report.tick();
    expect(t.fetcher).toHaveBeenCalledTimes(4);

    // Tomorrow 10:00 Copenhagen (09:00Z): cooldown elapsed -> queries and succeeds.
    t.time.value = '2026-12-01T09:00:00Z';
    t.fetcher.mockResolvedValueOnce(response(5)).mockResolvedValueOnce(response(2));
    await t.report.tick();
    expect(t.fetcher).toHaveBeenCalledTimes(6);
    expect(t.deliver.mock.calls.at(-1)?.[1].runId).toBe('azure-cost:2026-12-01');
  });

  it('shows truthful same-month last-known figures with as-of time and period on fallback, never mixes months, and keeps the subscription banner accurate', async () => {
    const t = setup();
    // Day 1 (Nov 28): both scopes succeed.
    t.time.value = '2026-11-28T08:00:00Z';
    t.fetcher.mockResolvedValueOnce(response(120)).mockResolvedValueOnce(response(30));
    await t.report.tick();
    expect(t.deliver).toHaveBeenCalledTimes(1);

    // Day 2 (Nov 29): subscription fails through noon, group succeeds at 09:00.
    t.time.value = '2026-11-29T08:00:00Z';
    t.fetcher.mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(response(35));
    await t.report.tick();
    expect(t.deliver).toHaveBeenCalledTimes(1);

    t.time.value = '2026-11-29T11:00:00Z';
    t.fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await t.report.tick();
    expect(t.deliver).toHaveBeenCalledTimes(2);
    const novFallback = t.deliver.mock.calls[1]![1];
    expect(novFallback.runId).toBe('azure-cost:2026-11-29:fallback');
    expect(novFallback.text.replace(/\u00a0/gu, ' ')).toBe([
      'Azure costs · November so far (partial)',
      'Subscription: Billing temporarily unavailable (last known DKK 120.00, as of 28 Nov 09:00 for November so far)',
      'rg-jarvis: DKK 35.00 (as of 09:00)',
    ].join('\n'));
    expect(novFallback.subscriptionSummary.replace(/\u00a0/gu, ' ')).toBe(
      'Billing temporarily unavailable (last known DKK 120.00, as of 28 Nov 09:00) · November so far',
    );

    // Day 3 (Dec 1 — new billing month): both scopes fail -> MUST NOT present November amounts as December.
    t.time.value = '2026-12-01T11:00:00Z';
    t.fetcher.mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(new Response(null, { status: 503 }));
    await t.report.tick();
    expect(t.deliver).toHaveBeenCalledTimes(3);
    const decFallback = t.deliver.mock.calls[2]![1];
    expect(decFallback.runId).toBe('azure-cost:2026-12-01:fallback');
    expect(decFallback.text).toBe([
      'Azure costs · December so far (temporarily unavailable)',
      'Subscription: Billing temporarily unavailable',
      'rg-jarvis: Billing temporarily unavailable',
    ].join('\n'));
    expect(decFallback.subscriptionSummary).toBe('Billing temporarily unavailable · December so far');
    expect(decFallback.text).not.toContain('120');
    expect(decFallback.text).not.toContain('35');
  });

  it('continues bounded recovery after fallback inside the owner window and timestamps earlier settled scopes without re-querying them', async () => {
    const t = setup();
    // 09:00: group settles, subscription returns entity-scoped 429 (3600s).
    t.time.value = '2026-11-29T08:00:00Z';
    t.fetcher
      .mockResolvedValueOnce(new Response(null, {
        status: 429,
        headers: {
          'x-ms-ratelimit-microsoft.costmanagement-entity-retry-after': '3600',
        },
      }))
      .mockResolvedValueOnce(response(40));
    await t.report.tick();

    // 12:00: subscription fails with 503 + HTTP-date Retry-After for 12:30 Copenhagen (11:30Z) -> sends fallback.
    t.time.value = '2026-11-29T11:00:00Z';
    t.fetcher.mockResolvedValueOnce(new Response(null, {
      status: 503,
      headers: { 'retry-after': 'Sun, 29 Nov 2026 11:30:00 GMT' },
    }));
    await t.report.tick();
    expect(t.deliver).toHaveBeenCalledTimes(1);
    expect(t.deliver.mock.calls[0]?.[1].runId).toBe('azure-cost:2026-11-29:fallback');

    // 12:15: still inside Retry-After -> no query, no repeat fallback.
    t.time.value = '2026-11-29T11:15:00Z';
    await t.report.tick();
    expect(t.fetcher).toHaveBeenCalledTimes(3);
    expect(t.deliver).toHaveBeenCalledTimes(1);

    // 12:30: subscription recovers -> sends ONE corrected report labelling 09:00 group figure explicitly.
    t.time.value = '2026-11-29T11:30:00Z';
    t.fetcher.mockResolvedValueOnce(response(152));
    await t.report.tick();
    expect(t.fetcher).toHaveBeenCalledTimes(4);
    expect(t.deliver).toHaveBeenCalledTimes(2);
    const recovery = t.deliver.mock.calls[1]![1];
    expect(recovery.runId).toBe('azure-cost:2026-11-29');
    expect(recovery.kind).toBe('recovery');
    expect(recovery.text.replace(/\u00a0/gu, ' ')).toBe([
      'Azure costs · November so far (updated)',
      'Subscription: DKK 152.00',
      'rg-jarvis: DKK 40.00 (as of 09:00)',
    ].join('\n'));
    expect(recovery.subscriptionSummary.replace(/\u00a0/gu, ' ')).toBe('DKK 152.00 · November so far (updated)');
    expect(t.info).toHaveBeenCalledWith({ reason: 'daily_cost_recovered', unsettled: 0 });

    // Later afternoon ticks do nothing.
    t.time.value = '2026-11-29T15:00:00Z';
    await t.report.tick();
    expect(t.fetcher).toHaveBeenCalledTimes(4);
    expect(t.deliver).toHaveBeenCalledTimes(2);
  });

  it('timestamps an earlier morning subscription reading in both the late combined report and banner without re-querying it', async () => {
    const t = setup();
    // 09:00: subscription settles, group fails.
    t.time.value = '2026-11-29T08:00:00Z';
    t.fetcher.mockResolvedValueOnce(response(120)).mockResolvedValueOnce(new Response(null, { status: 503 }));
    await t.report.tick();

    // 12:00: group still fails -> fallback labels 09:00 subscription reading accurately.
    t.time.value = '2026-11-29T11:00:00Z';
    t.fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await t.report.tick();
    expect(t.deliver).toHaveBeenCalledTimes(1);
    expect(t.deliver.mock.calls[0]?.[1].subscriptionSummary.replace(/\u00a0/gu, ' ')).toBe(
      'DKK 120.00 (as of 09:00) · November so far',
    );

    // 14:30: group recovers -> ONLY group is queried; subscription keeps its 09:00 timestamp and banner is NOT falsely marked (updated).
    t.time.value = '2026-11-29T13:30:00Z';
    t.fetcher.mockResolvedValueOnce(response(35));
    await t.report.tick();
    expect(t.fetcher).toHaveBeenCalledTimes(4);
    expect(String(t.fetcher.mock.calls[3]?.[0])).toContain('/resourceGroups/rg-jarvis/');
    const recovery = t.deliver.mock.calls[1]![1];
    expect(recovery.text.replace(/\u00a0/gu, ' ')).toBe([
      'Azure costs · November so far (updated)',
      'Subscription: DKK 120.00 (as of 09:00)',
      'rg-jarvis: DKK 35.00',
    ].join('\n'));
    expect(recovery.subscriptionSummary.replace(/\u00a0/gu, ' ')).toBe(
      'DKK 120.00 (as of 09:00) · November so far',
    );
  });

  it('stops recovery cleanly at the daily attempt cap and outside the owner window', async () => {
    const t = setup({ maxAttemptsPerDay: 2 });
    t.time.value = '2026-11-29T11:00:00Z';
    t.fetcher.mockResolvedValue(new Response(null, { status: 500 }));
    await t.report.tick();
    expect(t.deliver).toHaveBeenCalledTimes(1);

    advanceMs(t.time, 5 * 60_000);
    await t.report.tick();
    expect(t.fetcher).toHaveBeenCalledTimes(4);
    expect(t.warn).toHaveBeenCalledWith({
      reason: 'daily_cost_exhausted',
      scope: 'subscription',
      failure: 'cost_query',
      attempt: 2,
    });

    // Further ticks within window make no more Azure calls after cap is reached.
    advanceMs(t.time, 60 * 60_000);
    await t.report.tick();
    expect(t.fetcher).toHaveBeenCalledTimes(4);
    expect(t.deliver).toHaveBeenCalledTimes(1);

    // After 22:00 Copenhagen (21:00Z) on a fresh day with no prior cap: outside window -> no calls.
    t.time.value = '2026-11-30T21:00:00Z';
    await t.report.tick();
    expect(t.fetcher).toHaveBeenCalledTimes(4);
  });

  it('preserves last-known amounts, settled scopes, and delivery deduplication across restarts using durable receipts without stale overwrites', async () => {
    const receipts: PiProactiveReceipt[] = [];
    const saveReceipt = (report: DailyCostMessage, at: Date) => {
      if (receipts.some((entry) => entry.runId === report.runId)) return;
      receipts.unshift({ runId: report.runId, evidence: report.evidence, at });
    };
    const readReceipts = vi.fn(async (since: Date) =>
      receipts.filter((entry) => entry.at >= since));

    // Process 1: Dec 14 delivers complete report with evidence.
    const p1 = setup({
      readReceipts,
      deliver: async (_day, report) => saveReceipt(report, new Date(p1.time.value)),
    });
    p1.time.value = '2026-12-14T08:00:00Z';
    p1.fetcher.mockResolvedValueOnce(response(140)).mockResolvedValueOnce(response(35));
    await p1.report.tick();
    expect(receipts).toHaveLength(1);

    // Add an older out-of-order receipt from Dec 12 to prove stale evidence never overwrites Dec 14.
    receipts.push({
      runId: 'azure-cost:2026-12-12',
      at: new Date('2026-12-12T08:00:00Z'),
      evidence: [{
        source: 'azure-cost', ref: 'subscription', identity: '2026-12', label: 'DKK 90.00',
        observedAt: '2026-12-12T08:00:00.000Z', verifiedAt: '2026-12-12T08:00:00.000Z', origin: 'event', materialHash: 'ok',
      }],
    });

    // Process 2 (restarted on Dec 15): subscription throttled at noon, group succeeds -> fallback uses Dec 14 last-known.
    const p2Delivered: DailyCostMessage[] = [];
    const p2 = setup({
      readReceipts,
      deliver: async (_day, report) => { p2Delivered.push(report); saveReceipt(report, new Date(p2.time.value)); },
    });
    p2.time.value = '2026-12-15T11:00:00Z';
    p2.fetcher
      .mockResolvedValueOnce(new Response(null, {
        status: 429,
        headers: { 'x-ms-ratelimit-microsoft.costmanagement-entity-retry-after': '600' },
      }))
      .mockResolvedValueOnce(response(38));
    await p2.report.tick();
    expect(p2Delivered).toHaveLength(1);
    expect(p2Delivered[0]!.runId).toBe('azure-cost:2026-12-15:fallback');
    expect(p2Delivered[0]!.text.replace(/\u00a0/gu, ' ')).toContain(
      'Subscription: Billing temporarily unavailable (last known DKK 140.00, as of 14 Dec 09:00 for December so far)',
    );
    expect(p2Delivered[0]!.text.replace(/\u00a0/gu, ' ')).toContain('rg-jarvis: DKK 38.00');

    // Process 3 (restarted at 12:30 after fallback): restores settled group, queries ONLY subscription, sends ONE recovery.
    const p3Delivered: DailyCostMessage[] = [];
    const p3 = setup({
      readReceipts,
      deliver: async (_day, report) => { p3Delivered.push(report); saveReceipt(report, new Date(p3.time.value)); },
    });
    p3.time.value = '2026-12-15T11:30:00Z';
    p3.fetcher.mockResolvedValueOnce(response(148));
    await p3.report.tick();
    expect(p3.fetcher).toHaveBeenCalledTimes(1);
    expect(String(p3.fetcher.mock.calls[0]?.[0])).not.toContain('/resourceGroups/');
    expect(p3Delivered).toHaveLength(1);
    expect(p3Delivered[0]!.runId).toBe('azure-cost:2026-12-15');
    expect(p3Delivered[0]!.kind).toBe('recovery');
    expect(p3Delivered[0]!.text.replace(/\u00a0/gu, ' ')).toContain('Subscription: DKK 148.00\nrg-jarvis: DKK 38.00 (as of 12:00)');

    // Process 4 (restarted at 13:30 after recovery): sees complete receipt -> ZERO Azure calls and ZERO deliveries.
    const p4 = setup({ readReceipts });
    p4.time.value = '2026-12-15T12:30:00Z';
    await p4.report.tick();
    expect(p4.token).not.toHaveBeenCalled();
    expect(p4.fetcher).not.toHaveBeenCalled();
    expect(p4.deliver).not.toHaveBeenCalled();
  });

  it('staggers the initial scheduled tick on start and cancels cleanly on stop', async () => {
    vi.useFakeTimers();
    const t = setup({ firstTickDelayMs: 45_000 });
    t.report.start();
    await vi.advanceTimersByTimeAsync(44_000);
    expect(t.fetcher).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(t.fetcher).toHaveBeenCalledTimes(2);
    expect(t.deliver).toHaveBeenCalledTimes(1);
    await t.report.stop();
  });

  it('applies a shared 503 Retry-After floor across both scopes during a provider outage while keeping entity throttles and plain 503 distinct', async () => {
    const t = setup();
    // 09:00 Copenhagen (08:00Z): subscription returns 503 with shared Retry-After: 900 (15 min).
    // Group MUST NOT be queried during the shared provider outage.
    t.time.value = '2026-11-29T08:00:00Z';
    t.fetcher.mockResolvedValueOnce(new Response(null, {
      status: 503,
      headers: { 'retry-after': '900' },
    }));
    await t.report.tick();
    expect(t.fetcher).toHaveBeenCalledTimes(1);
    expect(t.warn).toHaveBeenCalledWith(expect.objectContaining({
      reason: 'daily_cost_retry',
      scope: 'subscription',
      retryScope: 'shared',
      retryAfterMs: 900_000,
      delayMs: 900_000,
    }));

    // 09:10 Copenhagen (inside 15-min shared 503 cooldown): neither subscription nor group is queried.
    advanceMs(t.time, 10 * 60_000);
    await t.report.tick();
    expect(t.fetcher).toHaveBeenCalledTimes(1);

    // 09:15 Copenhagen (cooldown elapsed): subscription returns entity-scoped 429 (600s), so group IS queried immediately.
    advanceMs(t.time, 5 * 60_000);
    t.fetcher
      .mockResolvedValueOnce(new Response(null, {
        status: 429,
        headers: { 'x-ms-ratelimit-microsoft.costmanagement-entity-retry-after': '600' },
      }))
      .mockResolvedValueOnce(response(18));
    await t.report.tick();
    expect(t.fetcher).toHaveBeenCalledTimes(3);

    // Plain 503 without Retry-After still does not block the other scope.
    const plain = setup();
    plain.time.value = '2026-11-29T08:00:00Z';
    plain.fetcher
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(response(22));
    await plain.report.tick();
    expect(plain.fetcher).toHaveBeenCalledTimes(2);
  });
});
