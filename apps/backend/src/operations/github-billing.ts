import { addDays, readCappedJson } from './azure-cost.js';
import { UsageNotConnected } from './usage-cache.js';

// GitHub's billing usage report for the account that owns the token (#2300). GitHub bills by UTC calendar month.
const githubApi = 'https://api.github.com';
const maxResponseBytes = 4 * 1024 * 1024;
const billingAccessReason = 'The GitHub token may not read billing for this account (a fine-grained token needs the “Plan” account permission, read).';

/**
 * What each GitHub account plan includes, as GitHub publishes it, keyed by `plan.name` from `GET /user`.
 * Checked 2026-12-12 against docs.github.com/en/billing/concepts/product-billing/github-actions ("Included compute
 * usage (per month)", a dollar amount, not minutes; artifact storage shared with Packages) and
 * docs.github.com/en/billing/concepts/product-billing/github-packages (storage shared with Actions artifacts).
 * Left out on purpose: Pro storage (the Actions page says 1 GB, the Packages page 2 GB) and Copilot premium
 * requests (they depend on the Copilot plan, which no public GitHub API returns for a personal account).
 */
export const publishedPlanAllowances = {
  checkedOn: '2026-12-12',
  plans: {
    free: { actionsComputeUsd: 12, storageGb: 0.5 },
    pro: { actionsComputeUsd: 18 },
  } as Readonly<Record<string, { actionsComputeUsd?: number; storageGb?: number }>>,
};

export interface GitHubIncluded {
  premiumRequests?: number;
  actionsComputeUsd?: number;
  storageGb?: number;
}

/** A limit and where it came from: GitHub's published plan table (with the day it was checked) or a server setting. */
export type GitHubLimit =
  | { amount: number; source: 'published_plan'; plan: string; checkedOn: string }
  | { amount: number; source: 'server_setting' };

export interface GitHubUsage {
  month: string;
  resetsOn: string;
  /** The account plan as GitHub names it (`free`, `pro`, ...), or null when GitHub did not share it with the token. */
  plan: string | null;
  premiumRequests: { used: number; included: GitHubLimit | null; daily: { date: string; count: number }[] };
  actionsMinutes: { used: number; byRunner: { runner: string; minutes: number }[] };
  /** Actions compute at list price before discounts, against the plan's included dollar amount. */
  actionsCompute: { usedUsd: number; included: GitHubLimit | null };
  storage: { averageGb: number | null; included: GitHubLimit | null };
  /** What GitHub charges this month after included usage and discounts, in US dollars. */
  billedUsd: number;
  /** Why a limit is null, in plain words; null when every limit is known. */
  includedNote: string | null;
}

export interface GitHubBillingReaderOptions {
  token?: string;
  /** Optional overrides; nothing requires them. */
  included?: GitHubIncluded;
  fetcher?: typeof fetch;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const runnerNames: Record<string, string> = {
  linux: 'Linux', linux_slim: 'Linux 1-core', linux_arm: 'Linux ARM', windows: 'Windows', windows_arm: 'Windows ARM', macos: 'macOS',
};

function runnerName(sku: string) {
  const name = sku.toLowerCase().replace(/^actions_/u, '');
  return runnerNames[name] ?? name.replaceAll('_', ' ');
}

const round = (value: number, digits: number) => Number(value.toFixed(digits));
const finite = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : 0;

export function createGitHubBillingReader(options: GitHubBillingReaderOptions) {
  const fetcher = options.fetcher ?? fetch;
  const overrides = options.included ?? {};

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
      // One read per refresh gives both the login and the plan; the cache keeps it with the rest.
      const user = await get('/user', token, signal, billingAccessReason);
      if (!object(user) || typeof user.login !== 'string' || !/^[A-Za-z0-9-]{1,39}$/u.test(user.login)) {
        throw new Error('GitHub user response was invalid');
      }
      const plan = object(user.plan) && typeof user.plan.name === 'string' && /^[a-z0-9 _-]{1,40}$/iu.test(user.plan.name)
        ? user.plan.name.toLowerCase() : null;
      const month = now.toISOString().slice(0, 7);
      const today = now.toISOString().slice(0, 10);
      const report = await get(
        `/users/${encodeURIComponent(user.login)}/settings/billing/usage?year=${month.slice(0, 4)}&month=${Number(month.slice(5))}`,
        token, signal,
        billingAccessReason + ' GitHub also answers this way when the account is not on its enhanced billing platform.');
      if (!object(report) || !Array.isArray(report.usageItems)) throw new Error('GitHub usage response was invalid');
      const premiumByDay = new Map<string, number>();
      const minutesByRunner = new Map<string, number>();
      const storageHoursByDay = new Map<string, number>();
      let computeUsd = 0;
      let billed = 0;
      for (const item of report.usageItems) {
        if (!object(item) || typeof item.date !== 'string' || typeof item.sku !== 'string' ||
            typeof item.product !== 'string' || typeof item.unitType !== 'string' ||
            typeof item.quantity !== 'number' || !Number.isFinite(item.quantity) || item.quantity < 0) {
          throw new Error('GitHub usage item was invalid');
        }
        const date = item.date.slice(0, 10);
        if (!date.startsWith(month)) continue;
        billed += finite(item.netAmount);
        if (/premium.?request/iu.test(item.sku)) {
          premiumByDay.set(date, (premiumByDay.get(date) ?? 0) + item.quantity);
        } else if (item.product.toLowerCase() === 'actions' && /minute/iu.test(item.unitType)) {
          const runner = runnerName(item.sku);
          minutesByRunner.set(runner, (minutesByRunner.get(runner) ?? 0) + item.quantity);
          computeUsd += finite(item.grossAmount);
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

      const published = plan === null ? undefined : publishedPlanAllowances.plans[plan];
      const limit = (override: number | undefined, amount: number | undefined): GitHubLimit | null =>
        override !== undefined ? { amount: override, source: 'server_setting' }
          : amount !== undefined && plan !== null
            ? { amount, source: 'published_plan', plan, checkedOn: publishedPlanAllowances.checkedOn }
            : null;
      const premiumLimit = limit(overrides.premiumRequests, undefined);
      const computeLimit = limit(overrides.actionsComputeUsd, published?.actionsComputeUsd);
      const storageLimit = limit(overrides.storageGb, published?.storageGb);
      const notes = [
        premiumLimit ? null : 'GitHub does not report which Copilot plan the account has, so the included premium requests are not known.',
        computeLimit && storageLimit ? null
          : plan === null ? 'GitHub did not share the account plan with this token, so its included amounts are not known.'
            : published ? `GitHub’s published amounts for the ${plan} plan do not settle its ${computeLimit ? 'storage' : storageLimit ? 'Actions compute' : 'Actions compute and storage'}.`
              : `Jarvis does not know what the ${plan} plan includes.`,
      ].filter((note): note is string => note !== null);
      return {
        month,
        resetsOn: addDays(first, 31).slice(0, 7) + '-01',
        plan,
        premiumRequests: {
          used: round(daily.reduce((sum, day) => sum + day.count, 0), 2),
          included: premiumLimit,
          daily,
        },
        actionsMinutes: {
          used: round([...minutesByRunner.values()].reduce((sum, value) => sum + value, 0), 2),
          byRunner: [...minutesByRunner].map(([runner, minutes]) => ({ runner, minutes: round(minutes, 2) }))
            .sort((a, b) => b.minutes - a.minutes || a.runner.localeCompare(b.runner)),
        },
        actionsCompute: { usedUsd: round(computeUsd, 2), included: computeLimit },
        storage: {
          averageGb: lastStorageDay ? round(storageHours / (Number(lastStorageDay.slice(8)) * 24), 3) : null,
          included: storageLimit,
        },
        billedUsd: round(billed, 2),
        includedNote: notes.length ? notes.join(' ') : null,
      };
    },
  };
}

export type GitHubBillingReader = ReturnType<typeof createGitHubBillingReader>;
