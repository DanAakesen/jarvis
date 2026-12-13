import { describe, expect, it, vi } from 'vitest';
import { createGitHubBillingReader } from './github-billing.js';
import { UsageNotConnected } from './usage-cache.js';

// Invented account and usage; no call leaves the test.
const signal = new AbortController().signal;
const now = new Date('2026-12-03T12:00:00Z');
const item = (date: string, product: string, sku: string, unitType: string, quantity: number, grossAmount = 0, netAmount = 0) =>
  ({ date: date + 'T00:00:00Z', product, sku, unitType, quantity, pricePerUnit: 0, grossAmount, discountAmount: 0, netAmount });
const items = [
  item('2026-11-30', 'copilot', 'copilot_premium_request', 'requests', 50),
  item('2026-12-01', 'copilot', 'copilot_premium_request', 'requests', 4),
  item('2026-12-03', 'copilot', 'copilot_premium_request', 'requests', 2.5, 0.1, 0.1),
  item('2026-12-01', 'actions', 'actions_linux', 'minutes', 120, 0.72),
  item('2026-12-02', 'actions', 'actions_linux', 'minutes', 30, 0.18),
  item('2026-12-02', 'actions', 'actions_windows', 'minutes', 40, 0.4, 0.32),
  item('2026-12-01', 'actions', 'actions_storage', 'GigabyteHours', 12),
  item('2026-12-02', 'packages', 'packages_storage', 'GigabyteHours', 12),
];

function reader(user: object | Response, included = {}) {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(user instanceof Response ? user : Response.json(user))
    .mockResolvedValueOnce(Response.json({ usageItems: items }));
  return { fetcher, github: createGitHubBillingReader({ token: 'fixture', included, fetcher }) };
}

describe('GitHub billing usage', () => {
  it('counts this UTC month and takes the limits of a known plan from the published table', async () => {
    const { github, fetcher } = reader({ login: 'example-user', plan: { name: 'free', space: 1, private_repos: 1, collaborators: 0 } });
    expect(await github.usage(now, signal)).toEqual({
      month: '2026-12', resetsOn: '2027-01-01', plan: 'free',
      premiumRequests: { used: 6.5, included: null, daily: [
        { date: '2026-12-01', count: 4 }, { date: '2026-12-02', count: 0 }, { date: '2026-12-03', count: 2.5 },
      ] },
      actionsMinutes: { used: 190, byRunner: [{ runner: 'Linux', minutes: 150 }, { runner: 'Windows', minutes: 40 }] },
      actionsCompute: { usedUsd: 1.3, included: { amount: 12, source: 'published_plan', plan: 'free', checkedOn: '2026-12-12' } },
      storage: { averageGb: 0.5, included: { amount: 0.5, source: 'published_plan', plan: 'free', checkedOn: '2026-12-12' } },
      billedUsd: 0.42,
      includedNote: expect.stringContaining('Copilot plan'),
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(String(fetcher.mock.calls[1]?.[0])).toBe('https://api.github.com/users/example-user/settings/billing/usage?year=2026&month=12');
  });

  it.each([
    ['an unknown plan', { login: 'example-user', plan: { name: 'mystery' } }, 'mystery'],
    ['a plan GitHub did not share', { login: 'example-user' }, null],
  ])('gives usage without a guessed limit for %s, and a server setting still wins', async (_case, user, plan) => {
    const usage = await reader(user, { premiumRequests: 300 }).github.usage(now, signal);
    expect(usage).toMatchObject({
      plan, actionsCompute: { usedUsd: 1.3, included: null }, storage: { included: null },
      premiumRequests: { used: 6.5, included: { amount: 300, source: 'server_setting' } },
    });
    expect(usage.includedNote).toBeTruthy();
  });

  it('says not connected without a token or when the token may not read billing', async () => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(createGitHubBillingReader({ fetcher }).usage(now, signal)).rejects.toBeInstanceOf(UsageNotConnected);
    expect(fetcher).not.toHaveBeenCalled();
    const refusal = await reader(new Response(null, { status: 403 })).github.usage(now, signal).catch((error: unknown) => error);
    expect((refusal as UsageNotConnected).reason).toContain('“Plan” account permission');
  });
});
