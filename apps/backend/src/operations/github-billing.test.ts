import { describe, expect, it, vi } from 'vitest';
import { createGitHubBillingReader } from './github-billing.js';
import { UsageNotConnected } from './usage-cache.js';

// Invented account and usage; no call leaves the test.
const signal = new AbortController().signal;
const now = new Date('2026-12-03T12:00:00Z');
const item = (date: string, product: string, sku: string, unitType: string, quantity: number, netAmount = 0) =>
  ({ date: date + 'T00:00:00Z', product, sku, unitType, quantity, pricePerUnit: 0, grossAmount: 0, discountAmount: 0, netAmount });

describe('GitHub billing usage', () => {
  it('counts premium requests per UTC day, Actions minutes per runner and average storage for this month', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ login: 'example-user' }))
      .mockResolvedValueOnce(Response.json({ usageItems: [
        item('2026-11-30', 'copilot', 'copilot_premium_request', 'requests', 50),
        item('2026-12-01', 'copilot', 'copilot_premium_request', 'requests', 4),
        item('2026-12-03', 'copilot', 'copilot_premium_request', 'requests', 2.5, 0.1),
        item('2026-12-01', 'actions', 'actions_linux', 'minutes', 120),
        item('2026-12-02', 'actions', 'actions_linux', 'minutes', 30),
        item('2026-12-02', 'actions', 'actions_windows', 'minutes', 40, 0.32),
        item('2026-12-01', 'actions', 'actions_storage', 'GigabyteHours', 12),
        item('2026-12-02', 'packages', 'packages_storage', 'GigabyteHours', 12),
      ] }));
    const reader = createGitHubBillingReader({ token: 'fixture', included: { premiumRequests: 300, actionsMinutes: 3000 }, fetcher });
    expect(await reader.usage(now, signal)).toEqual({
      month: '2026-12', resetsOn: '2027-01-01',
      premiumRequests: { used: 6.5, included: 300, daily: [
        { date: '2026-12-01', count: 4 }, { date: '2026-12-02', count: 0 }, { date: '2026-12-03', count: 2.5 },
      ] },
      actionsMinutes: { used: 190, included: 3000, byRunner: [{ runner: 'Linux', minutes: 150 }, { runner: 'Windows', minutes: 40 }] },
      storage: { averageGb: 0.5, included: null },
      billedUsd: 0.42,
      includedNote: expect.stringContaining('storage'),
    });
    expect(String(fetcher.mock.calls[1]?.[0])).toBe('https://api.github.com/users/example-user/settings/billing/usage?year=2026&month=12');
  });

  it('says not connected without a token or when the token may not read billing', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ login: 'example-user' }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(createGitHubBillingReader({ included: {}, fetcher }).usage(now, signal)).rejects.toBeInstanceOf(UsageNotConnected);
    expect(fetcher).not.toHaveBeenCalled();
    const refusal = await createGitHubBillingReader({ token: 'fixture', included: {}, fetcher }).usage(now, signal)
      .catch((error: unknown) => error);
    expect((refusal as UsageNotConnected).reason).toContain('“Plan” account permission');
  });
});
