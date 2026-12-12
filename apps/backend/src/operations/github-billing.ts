import { addDays, readCappedJson } from './azure-cost.js';
import { UsageNotConnected } from './usage-cache.js';

// GitHub's billing usage report for the account that owns the token (#2300). GitHub bills by UTC calendar month.
const githubApi = 'https://api.github.com';
const maxResponseBytes = 4 * 1024 * 1024;
const billingAccessReason = 'The GitHub token may not read billing for this account (a fine-grained token needs the “Plan” account permission, read).';

export interface GitHubIncluded {
  premiumRequests?: number;
  actionsMinutes?: number;
  storageGb?: number;
}

export interface GitHubUsage {
  month: string;
  resetsOn: string;
  premiumRequests: { used: number; included: number | null; daily: { date: string; count: number }[] };
  actionsMinutes: { used: number; included: number | null; byRunner: { runner: string; minutes: number }[] };
  storage: { averageGb: number | null; included: number | null };
  /** What GitHub charges this month after included usage and discounts, in US dollars. */
  billedUsd: number;
  /** Why a limit is null: GitHub's API does not report included amounts, so the server must be told them. */
  includedNote: string | null;
}

export interface GitHubBillingReaderOptions {
  token?: string;
  included: GitHubIncluded;
  fetcher?: typeof fetch;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const runnerNames: Record<string, string> = {
  linux: 'Linux', linux_arm: 'Linux ARM', windows: 'Windows', windows_arm: 'Windows ARM', macos: 'macOS',
};

function runnerName(sku: string) {
  const name = sku.toLowerCase().replace(/^actions_/u, '');
  return runnerNames[name] ?? name.replaceAll('_', ' ');
}

const round = (value: number, digits: number) => Number(value.toFixed(digits));

export function createGitHubBillingReader(options: GitHubBillingReaderOptions) {
  const fetcher = options.fetcher ?? fetch;
  let login: string | undefined;

  async function get(path: string, token: string, signal: AbortSignal, forbidden: string) {
    const response = await fetcher(githubApi + path, {
      headers: {
        Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token, 'X-GitHub-Api-Version': '2022-11-28',
      },
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if ([401, 403, 404].includes(response.status) && !response.headers.get('x-ratelimit-remaining')?.startsWith('0')) {
        throw new UsageNotConnected(response.status === 401 ? 'GitHub refused the token; it may have expired.' : forbidden);
      }
      throw new Error('GitHub request failed: ' + response.status);
    }
    return readCappedJson(response, maxResponseBytes);
  }

  return {
    async usage(now: Date, signal: AbortSignal): Promise<GitHubUsage> {
      const token = options.token;
      if (!token) throw new UsageNotConnected('No GitHub token for billing is set up on this server.');
      if (!login) {
        const user = await get('/user', token, signal, billingAccessReason);
        if (!object(user) || typeof user.login !== 'string' || !/^[A-Za-z0-9-]{1,39}$/u.test(user.login)) {
          throw new Error('GitHub user response was invalid');
        }
        login = user.login;
      }
      const month = now.toISOString().slice(0, 7);
      const today = now.toISOString().slice(0, 10);
      const report = await get(
        `/users/${encodeURIComponent(login)}/settings/billing/usage?year=${month.slice(0, 4)}&month=${Number(month.slice(5))}`,
        token, signal,
        billingAccessReason + ' GitHub also answers this way when the account is not on its enhanced billing platform.');
      if (!object(report) || !Array.isArray(report.usageItems)) throw new Error('GitHub usage response was invalid');
      const premiumByDay = new Map<string, number>();
      const minutesByRunner = new Map<string, number>();
      const storageHoursByDay = new Map<string, number>();
      let billed = 0;
      for (const item of report.usageItems) {
        if (!object(item) || typeof item.date !== 'string' || typeof item.sku !== 'string' ||
            typeof item.product !== 'string' || typeof item.unitType !== 'string' ||
            typeof item.quantity !== 'number' || !Number.isFinite(item.quantity) || item.quantity < 0) {
          throw new Error('GitHub usage item was invalid');
        }
        const date = item.date.slice(0, 10);
        if (!date.startsWith(month)) continue;
        if (typeof item.netAmount === 'number' && Number.isFinite(item.netAmount)) billed += item.netAmount;
        if (/premium.?request/iu.test(item.sku)) {
          premiumByDay.set(date, (premiumByDay.get(date) ?? 0) + item.quantity);
        } else if (item.product.toLowerCase() === 'actions' && /minute/iu.test(item.unitType)) {
          const runner = runnerName(item.sku);
          minutesByRunner.set(runner, (minutesByRunner.get(runner) ?? 0) + item.quantity);
        } else if (/gigabyte.?hour/iu.test(item.unitType)) {
          storageHoursByDay.set(date, (storageHoursByDay.get(date) ?? 0) + item.quantity);
        }
      }
      const first = month + '-01';
      const daily = Array.from({ length: Number(today.slice(8)) }, (_, index) => {
        const date = addDays(first, index);
        return { date, count: round(premiumByDay.get(date) ?? 0, 2) };
      });
      // Storage is billed in gigabyte-hours; the average over the month so far is what the included gigabytes cover.
      const lastStorageDay = [...storageHoursByDay.keys()].sort().at(-1);
      const storageHours = [...storageHoursByDay.values()].reduce((sum, value) => sum + value, 0);
      const included = options.included;
      const missing = [
        included.premiumRequests === undefined ? 'premium requests' : null,
        included.actionsMinutes === undefined ? 'Actions minutes' : null,
        included.storageGb === undefined ? 'storage' : null,
      ].filter(Boolean);
      return {
        month,
        resetsOn: addDays(first, 31).slice(0, 7) + '-01',
        premiumRequests: {
          used: round(daily.reduce((sum, day) => sum + day.count, 0), 2),
          included: included.premiumRequests ?? null,
          daily,
        },
        actionsMinutes: {
          used: round([...minutesByRunner.values()].reduce((sum, value) => sum + value, 0), 2),
          included: included.actionsMinutes ?? null,
          byRunner: [...minutesByRunner].map(([runner, minutes]) => ({ runner, minutes: round(minutes, 2) }))
            .sort((a, b) => b.minutes - a.minutes || a.runner.localeCompare(b.runner)),
        },
        storage: {
          averageGb: lastStorageDay ? round(storageHours / (Number(lastStorageDay.slice(8)) * 24), 3) : null,
          included: included.storageGb ?? null,
        },
        billedUsd: round(billed, 2),
        includedNote: missing.length
          ? `GitHub does not report what your plan includes, and the included ${missing.join(', ')} are not set on this server.`
          : null,
      };
    },
  };
}

export type GitHubBillingReader = ReturnType<typeof createGitHubBillingReader>;
