import type { FastifyInstance } from 'fastify';
import {
  azureCostGroupings, azureUsagePeriods, localDay, postingStatus, type AzureTotal, type AzureBreakdown,
  type AzureBill, type AzureBudget, type AzureCostGrouping, type AzureCostReader, type AzureUsagePeriod,
} from '../operations/azure-cost.js';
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
  close(): Promise<void>;
}

const minute = 60_000;

// Azure posts cost a few times a day and up to a day late, so an hour-old bill hides nothing and keeps Cost
// Management's per-scope query limits far away. GitHub's report moves faster (premium requests), so 15 minutes.
export const azureUsageCache = { ttlMs: 60 * minute, retryAfterFailureMs: 5 * minute, timeoutMs: 25_000 };
export const githubUsageCache = { ttlMs: 15 * minute, retryAfterFailureMs: 5 * minute, timeoutMs: 15_000 };

export function createUsageBilling(options: {
  azure: AzureCostReader;
  github: GitHubBillingReader;
  timeZone: string;
  now?: () => Date;
  onRefreshFailed?: UsageCacheOptions['onRefreshFailed'];
}): UsageBilling & {
  morning(scope: 'group' | 'subscription', at: Date): Promise<UsagePart<AzureBill> | UsagePart<AzureTotal>>;
} {
  const now = options.now ?? (() => new Date());
  const clock = () => now().getTime();
  const azure = createUsageCache({
    ...azureUsageCache, now: clock, onRefreshFailed: options.onRefreshFailed,
    unavailableReason: 'Azure did not answer just now. Try again in a few minutes.',
    throttledReason: 'Azure is limiting cost queries just now. Try again in a few minutes.',
  });
  const github = createUsageCache({
    ...githubUsageCache, now: clock, onRefreshFailed: options.onRefreshFailed,
    unavailableReason: 'GitHub did not answer just now. Try again in a few minutes.',
  });
  const readBill = (period: AzureUsagePeriod, groupBy: AzureCostGrouping, at: Date, fresh = false) =>
    azure.read(`bill:${period}:${groupBy}:${localDay(at, options.timeZone)}`, signal => options.azure.bill(period, groupBy, at, signal), fresh);
  const readSubscription = (period: AzureUsagePeriod, at: Date, fresh = false) =>
    azure.read(`subscription:${period}:${localDay(at, options.timeZone)}`, signal => options.azure.subscription(period, at, signal), fresh);
  const missing = (at: Date, reason = 'No matching cost detail is available.') => ({ status: 'unavailable', reason, checkedAt: at.toISOString() } as const);

  return {
    async morning(scope: 'group' | 'subscription', at: Date) {
      return scope === 'group' ? readBill('current_month', 'service', at, true) : readSubscription('current_month', at, true);
    },
    async azure(period, groupBy) {
      const at = now();
      const today = localDay(at, options.timeZone);
      const current = await readBill(period, groupBy, at);
      // Queue optional reads behind the bill. A slow optional provider cannot consume the whole client deadline.
      const until = Date.now() + 6_000;
      const optional = async <T extends object>(read: Promise<UsagePart<T>>): Promise<UsagePart<T>> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([read, new Promise<UsagePart<T>>(resolve => {
            timer = setTimeout(() => resolve(missing(now(), 'Azure is still refreshing this part.')), Math.max(0, until - Date.now()));
          })]);
        } finally { clearTimeout(timer); }
      };
      const subscriptionRead = optional(readSubscription(period, at));
      const budgetRead = optional(azure.read(`budget:${today}`, signal => options.azure.budget(at, signal)));
      const base = { period, groupBy, timeZone: options.timeZone, today, subscription: await subscriptionRead, budget: await budgetRead };
      if (current.status !== 'ok') return { ...base, bill: current };
      const detail = await optional(azure.read(`detail:${period}:${today}`, signal => options.azure.detail(period, at, signal)));
      let breakdown: UsagePart<AzureBreakdown> = missing(at);
      if (detail.status !== 'ok') breakdown = detail;
      else if (detail.currency === current.currency && detail.billedThrough === current.billedThrough &&
          detail.from === current.from && detail.to === current.to &&
          Math.abs([...detail.daily.values()].reduce((sum, value) => sum + value, 0) / 1e6 - current.total) <= 0.0001 &&
          current.daily.every(day => Math.abs((detail.daily.get(day.date) ?? 0) / 1e6 - day.total) <= 0.0001)) {
        // Only combine matching daily snapshots. Put the rounding residual into the unattributed bucket.
        const { from, to, currency, billedThrough, categories, fetchedAt, refreshError } = detail;
        const assigned = categories.reduce((sum, item) => sum + (item.key === 'unclassified' ? 0 : Math.round(item.cost * 1e4)), 0);
        breakdown = { status: 'ok', from, to, currency, billedThrough, fetchedAt,
          ...(refreshError ? { refreshError } : {}), stale: current.stale || detail.stale, categories: categories.map(item =>
          item.key === 'unclassified' ? { ...item, cost: (Math.round(current.total * 1e4) - assigned) / 1e4 } : item) };
      }
      const comparison = await optional(azure.read(`previous:${period}:${groupBy}:${today}`,
        signal => options.azure.previous(period, groupBy, at, signal)));
      const previous = comparison.status === 'ok' && !comparison.stale && comparison.currency && comparison.currency === current.currency
        ? comparison : null;
      const { groupKeys, ...bill } = current;
      return { ...base, bill: {
        ...bill, scope: options.azure.scope ?? 'rg-jarvis', basis: 'ActualCost' as const, breakdown,
        ...postingStatus(current.to, current.billedThrough, at),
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
  const isAllowedOwner = (objectId: string | undefined): boolean => {
    const ownerObjectId = (app as { ownerObjectId?: unknown }).ownerObjectId;
    if (typeof ownerObjectId !== 'string' || ownerObjectId.length === 0) return true;
    return typeof objectId === 'string' && objectId.toLowerCase() === ownerObjectId.toLowerCase();
  };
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
    if (!isAllowedOwner(request.principal.objectId)) return reply.code(403).send({ error: 'Forbidden' });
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
    if (!isAllowedOwner(request.principal.objectId)) return reply.code(403).send({ error: 'Forbidden' });
    return app.usageBilling ? app.usageBilling.github() : { ...notSetUp, checkedAt: new Date().toISOString() };
  });
}
