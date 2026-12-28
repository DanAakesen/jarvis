import type { LiveUsageAzureBill } from '@jarvis/contracts';
import type { FastifyInstance } from 'fastify';
import {
  azureAccessDomain, azureCostGroupings, azureUsagePeriods, localDay, postingStatus, usagePeriodDays, type AzureTotal, type AzureBreakdown,
  type AzureDetail, type AzureBill, type AzureBudget, type AzureCostGrouping, type AzureCostReader, type AzureUsagePeriod,
} from '../operations/azure-cost.js';
import { createAzureUsageHistory, type AzureUsageStore } from '../operations/azure-usage-history.js';
import type { GitHubBillingReader, GitHubUsage } from '../operations/github-billing.js';
import { createUsageCache, type UsageCacheOptions, type UsagePart } from '../operations/usage-cache.js';

export interface AzureUsageResponse {
  period: AzureUsagePeriod;
  groupBy: AzureCostGrouping;
  timeZone: string;
  today: string;
  subscription: UsagePart<AzureTotal>;
  bill: UsagePart<AzureBill & Pick<AzureTotal, 'partial' | 'delayed'> & {
    scope: string; basis: 'ActualCost'; breakdown: UsagePart<AzureBreakdown>;
  }>;
  budget: UsagePart<AzureBudget>;
}

export interface UsageBilling {
  azure(period: AzureUsagePeriod, groupBy: AzureCostGrouping): Promise<AzureUsageResponse>;
  github(): Promise<UsagePart<GitHubUsage>>;
  /** The GPT-Live 1.2 bill lines in the last stored cost reading for this period; null without one. */
  liveMeters?(period: AzureUsagePeriod, at?: Date): Promise<LiveUsageAzureBill | null>;
  close(): Promise<void>;
}

/** Azure billing figures go only to the configured owner. */
export function isBillingOwner(app: FastifyInstance, objectId: string | undefined): boolean {
  const ownerObjectId = (app as { ownerObjectId?: unknown }).ownerObjectId;
  if (typeof ownerObjectId !== 'string' || ownerObjectId.length === 0) return true;
  return typeof objectId === 'string' && objectId.toLowerCase() === ownerObjectId.toLowerCase();
}

const minute = 60_000;

/** A meter split is evidence only for the bill it reconciles to, including the distribution across posting days. */
function matchesBill(bill: AzureBill, detail: AzureDetail): boolean {
  return !!bill.currency && detail.currency === bill.currency && detail.billedThrough === bill.billedThrough &&
    detail.from === bill.from && detail.to === bill.to &&
    Math.abs([...detail.daily.values()].reduce((sum, value) => sum + value, 0) / 1e6 - bill.total) <= 0.0001 &&
    bill.daily.every(day => Math.abs((detail.daily.get(day.date) ?? 0) / 1e6 - day.total) <= 0.0001);
}

function coverage(value: Pick<AzureTotal, 'to' | 'billedThrough'>, expectedTo: string, at: Date) {
  return { ...postingStatus(value.to, value.billedThrough, at), ...(value.to < expectedTo ? { partial: true } : {}) };
}

// Azure posts cost a few times a day and up to a day late, so an hour-old bill hides nothing and keeps Cost
// Management's per-scope query limits far away. GitHub's report moves faster (premium requests), so 15 minutes.
export const azureUsageCache = { ttlMs: 60 * minute, retryAfterFailureMs: 5 * minute, timeoutMs: 25_000 };
export const githubUsageCache = { ttlMs: 15 * minute, retryAfterFailureMs: 5 * minute, timeoutMs: 15_000 };

export function createUsageBilling(options: {
  azure: AzureCostReader;
  store?: AzureUsageStore;
  onStorageError?: () => void;
  github: GitHubBillingReader;
  timeZone: string;
  now?: () => Date;
  onRefreshFailed?: UsageCacheOptions['onRefreshFailed'];
}): UsageBilling & {
  revokeAzureAccess(kind: 'group' | 'budget', id: string): Promise<void>;
  morning(scope: 'group' | 'subscription', at: Date): Promise<UsagePart<AzureBill> | UsagePart<AzureTotal>>;
} {
  const now = options.now ?? (() => new Date());
  const clock = () => now().getTime();
  const azure = createUsageCache({
    ...azureUsageCache, now: clock, onRefreshFailed: options.onRefreshFailed,
    ...(options.azure.resources ? {
      history: createAzureUsageHistory(options.store, options.timeZone, options.azure.resources),
    } : {}),
    onStorageError: options.onStorageError,
    staleWaitMs: 750, maxThrottleWaitMs: 24 * 60 * minute,
    lane: key => key.startsWith('bill:') ? 'primary' : key.startsWith('budget:') ? 'budget' : 'optional',
    unavailableReason: 'Azure did not answer just now. Try again in a few minutes.',
    throttledReason: 'Azure is limiting cost queries just now. Try again in a few minutes.',
  });
  const github = createUsageCache({
    ...githubUsageCache, now: clock, onRefreshFailed: options.onRefreshFailed,
    unavailableReason: 'GitHub did not answer just now. Try again in a few minutes.',
  });
  const billKey = (period: AzureUsagePeriod, groupBy: AzureCostGrouping, day: string) => `bill:${period}:${groupBy}:${day}`;
  const detailKey = (period: AzureUsagePeriod, day: string) => `detail:${period}:${day}`;
  const scope = options.azure.scope ?? 'rg-jarvis';
  const subscriptionKey = (period: AzureUsagePeriod, day: string) => `subscription:${period}:${day}`;
  const missing = (at: Date, reason = 'No matching cost detail is available.') => ({ status: 'unavailable', reason, checkedAt: at.toISOString() } as const);

  return {
    revokeAzureAccess: (kind, id) => azure.revoke(azureAccessDomain(kind, id, options.timeZone)),
    async morning(scope: 'group' | 'subscription', at: Date) {
      await azure.sync();
      const day = localDay(at, options.timeZone);
      const key = scope === 'group' ? billKey('current_month', 'service', day) : subscriptionKey('current_month', day);
      const part = scope === 'group'
        ? await azure.read(key, signal => options.azure.bill('current_month', 'service', at, signal), true)
        : await azure.read(key, signal => options.azure.subscription('current_month', at, signal), true);
      const checked = await azure.sync();
      return checked<AzureBill | AzureTotal>(key, part);
    },
    async azure(period, groupBy) {
      const at = now();
      const today = localDay(at, options.timeZone);
      await azure.sync();
      const keys = {
        bill: billKey(period, groupBy, today), subscription: subscriptionKey(period, today),
        budget: `budget:${today}`, detail: detailKey(period, today), previous: `previous:${period}:${groupBy}:${today}`,
      };
      const billRead = await azure.read(keys.bill, signal => options.azure.bill(period, groupBy, at, signal));
      const expected = usagePeriodDays(period, today);
      // Consumption can answer independently even when the subscription hangs or Cost Management throttles.
      const until = Date.now() + 6_000;
      const optional = async <T extends object>(read: Promise<UsagePart<T>>): Promise<UsagePart<T>> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([read, new Promise<UsagePart<T>>(resolve => {
            timer = setTimeout(() => resolve(missing(now(), 'Azure is still refreshing this part.')), Math.max(0, until - Date.now()));
          })]);
        } finally { clearTimeout(timer); }
      };
      // A slow primary on another replica must not trigger a competing set of optional calls here.
      const mode = azure.following(billRead) ? 'cached' : false;
      const subscriptionRead = optional(azure.read(keys.subscription, signal => options.azure.subscription(period, at, signal), mode));
      const budgetRead = optional(azure.read(keys.budget, signal =>
        options.azure.budget(at, signal, billRead.status === 'ok' && !billRead.stale ? billRead : null, azure.revoke), mode));
      const [total, budget] = await Promise.all([subscriptionRead, budgetRead]);
      // A new detail query cannot describe an old bill. Restore matching detail without spending more quota.
      const canQueryDetail = async () => {
        if (billRead.status !== 'ok' || billRead.stale || !billRead.currency || Date.now() >= until) return false;
        const authorized = await azure.sync();
        return authorized(keys.bill, billRead).status === 'ok' && Date.now() < until;
      };
      const detailRead = billRead.status !== 'ok' ? missing(at)
        : await optional(azure.read(keys.detail, async signal => {
          const detail = await options.azure.detail(period, at, signal);
          // A conflicting refresh must not overwrite the last good split in memory or storage.
          if (!matchesBill(billRead, detail)) throw new Error('Azure cost detail does not match the bill');
          return detail;
        }, await canQueryDetail() ? false : 'cached'));
      const comparisonRead = !(await canQueryDetail()) ? missing(at)
        : await optional(azure.read(keys.previous,
          signal => options.azure.previous(period, groupBy, at, signal)));

      const { verify: checked, part: effectiveBudget } = await azure.reconcile<AzureBudget>(keys.budget, budget);
      // No awaits after the final check. A denial may have arrived while another part was pending.
      const current = checked<AzureBill & { groupKeys: string[]; dailyMicros?: number[] }>(keys.bill, billRead);
      const subscription = checked<AzureTotal>(keys.subscription, total);
      const base = { period, groupBy, timeZone: options.timeZone, today, budget: checked<AzureBudget>(keys.budget, effectiveBudget),
        subscription: subscription.status === 'ok'
          ? { ...subscription, ...coverage(subscription, expected.to, at) } : subscription };
      if (current.status !== 'ok') return { ...base, bill: current };
      const detail = checked<AzureDetail>(keys.detail, detailRead);
      let breakdown: UsagePart<AzureBreakdown> = missing(at);
      if (detail.status !== 'ok') breakdown = detail;
      else if (matchesBill(current, detail)) {
        // Only combine matching daily snapshots. Put the rounding residual into the unattributed bucket.
        const { from, to, currency, billedThrough, categories, fetchedAt } = detail;
        const refreshError = detail.refreshError ?? current.refreshError;
        const assigned = categories.reduce((sum, item) => sum + (item.key === 'unclassified' ? 0 : Math.round(item.cost * 1e4)), 0);
        breakdown = { status: 'ok', from, to, currency, billedThrough, fetchedAt,
          ...(refreshError ? { refreshError } : {}), stale: current.stale || detail.stale, categories: categories.map(item =>
          item.key === 'unclassified' ? { ...item, cost: (Math.round(current.total * 1e4) - assigned) / 1e4 } : item) };
      }
      const comparison = checked<Awaited<ReturnType<AzureCostReader['previous']>>>(keys.previous, comparisonRead);
      const previous = comparison.status === 'ok' && !comparison.stale && comparison.currency && comparison.currency === current.currency &&
        current.from === expected.from && current.to === expected.to &&
        comparison.from === expected.previous.from && comparison.to === expected.previous.to
        ? comparison : null;
      const { groupKeys, ...bill } = current;
      delete bill.dailyMicros;
      return { ...base, bill: {
        ...bill, scope, basis: 'ActualCost' as const, breakdown,
        ...coverage(current, expected.to, at),
        previousAvailable: !!previous,
        previous: previous && { from: previous.from, to: previous.to, total: previous.total },
        groups: previous ? current.groups.map((group, index) => ({
          ...group, previousCost: Math.round((previous.costs.get(groupKeys[index]!) ?? 0) / 100) / 1e4,
        })) : current.groups,
      } };
    },
    github() {
      return github.read(`github:${now().toISOString().slice(0, 7)}`, signal => options.github.usage(now(), signal));
    },
    async liveMeters(period, at = now()) {
      const today = localDay(at, options.timeZone);
      const expected = usagePeriodDays(period, today);
      const key = detailKey(period, today);
      await azure.sync();
      // Any grouping can populate the common detail. Use the latest bill, never hunt for an older agreeing one.
      const read = await azure.read(key, signal => options.azure.detail(period, at, signal), 'cached');
      const bills = read.status !== 'ok' || read.liveMeters === undefined ? [] : await Promise.all(azureCostGroupings.map(async group => {
        const id = billKey(period, group, today);
        return { id, part: await azure.read(id, signal => options.azure.bill(period, group, at, signal), 'cached') };
      }));
      const checked = await azure.sync();
      const detail = checked<AzureDetail>(key, read);
      if (detail.status !== 'ok' || detail.liveMeters === undefined) return null;
      const verified = bills.map(({ id, part }) => checked<AzureBill>(id, part))
        .filter(bill => bill.status === 'ok').sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt));
      const current = verified[0];
      if (!current || verified.some(bill => bill.fetchedAt === current.fetchedAt && !matchesBill(bill, detail))) return null;
      const { from, to, currency, billedThrough, fetchedAt, liveMeters } = detail;
      return { from, to, currency, billedThrough, fetchedAt, scope, stale: current.stale || detail.stale,
        ...coverage(current, expected.to, at),
        total: liveMeters?.total ?? null, standby: liveMeters?.standby ?? null };
    },
    async close() {
      await Promise.all([azure.close(), github.close()]);
    },
  };
}

declare module 'fastify' {
  interface FastifyInstance {
    usageBilling: UsageBilling | null;
  }
}

export function registerUsageBillingRoutes(app: FastifyInstance) {
  const notSetUp = { status: 'not_connected', reason: 'Billing is not set up on this server.', checkedAt: '' } as const;
  app.get<{ Querystring: { period?: AzureUsagePeriod; groupBy?: AzureCostGrouping } }>('/usage/azure', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          period: { type: 'string', enum: [...azureUsagePeriods], default: 'current_month' },
          groupBy: { type: 'string', enum: [...azureCostGroupings], default: 'service' },
        },
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (!request.principal) return reply.code(401).send({ error: 'Unauthorized' });
    if (!isBillingOwner(app, request.principal.objectId)) return reply.code(403).send({ error: 'Forbidden' });
    const period = request.query.period ?? 'current_month';
    const groupBy = request.query.groupBy ?? 'service';
    if (app.usageBilling) return app.usageBilling.azure(period, groupBy);
    const checkedAt = new Date().toISOString();
    return {
      period, groupBy, timeZone: 'UTC', today: checkedAt.slice(0, 10),
      bill: { ...notSetUp, checkedAt }, subscription: { ...notSetUp, checkedAt }, budget: { ...notSetUp, checkedAt },
    };
  });

  app.get('/usage/github', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (!request.principal) return reply.code(401).send({ error: 'Unauthorized' });
    if (!isBillingOwner(app, request.principal.objectId)) return reply.code(403).send({ error: 'Forbidden' });
    return app.usageBilling ? app.usageBilling.github() : { ...notSetUp, checkedAt: new Date().toISOString() };
  });
}
