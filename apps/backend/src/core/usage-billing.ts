import type { FastifyInstance } from 'fastify';
import {
  azureCostGroupings, azureUsagePeriods, localDay,
  type AzureBill, type AzureBudget, type AzureCostGrouping, type AzureCostReader, type AzureUsagePeriod,
} from '../operations/azure-cost.js';
import type { GitHubBillingReader, GitHubUsage } from '../operations/github-billing.js';
import { createUsageCache, type UsageCacheOptions, type UsagePart } from '../operations/usage-cache.js';

export interface AzureUsageResponse {
  period: AzureUsagePeriod;
  groupBy: AzureCostGrouping;
  timeZone: string;
  today: string;
  bill: UsagePart<AzureBill>;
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
}): UsageBilling {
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
  return {
    async azure(period, groupBy) {
      const today = localDay(now(), options.timeZone);
      // The day is in the key: a new day changes the period, so yesterday's answer is never served for today.
      const [bill, budget] = await Promise.all([
        azure.read(`bill:${period}:${groupBy}:${today}`, signal => options.azure.bill(period, groupBy, now(), signal)),
        azure.read(`budget:${today}`, signal => options.azure.budget(now(), signal)),
      ]);
      return { period, groupBy, timeZone: options.timeZone, today, bill, budget };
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
          period: { type: 'string', enum: [...azureUsagePeriods], default: '30d' },
          groupBy: { type: 'string', enum: [...azureCostGroupings], default: 'service' },
        },
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (!request.principal) return reply.code(401).send({ error: 'Unauthorized' });
    if (!isAllowedOwner(request.principal.objectId)) return reply.code(403).send({ error: 'Forbidden' });
    const period = request.query.period ?? '30d';
    const groupBy = request.query.groupBy ?? 'service';
    if (app.usageBilling) return app.usageBilling.azure(period, groupBy);
    const checkedAt = new Date().toISOString();
    return {
      period, groupBy, timeZone: 'UTC', today: checkedAt.slice(0, 10),
      bill: { ...notSetUp, checkedAt }, budget: { ...notSetUp, checkedAt },
    };
  });

  app.get('/usage/github', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (!request.principal) return reply.code(401).send({ error: 'Unauthorized' });
    if (!isAllowedOwner(request.principal.objectId)) return reply.code(403).send({ error: 'Forbidden' });
    return app.usageBilling ? app.usageBilling.github() : { ...notSetUp, checkedAt: new Date().toISOString() };
  });
}
