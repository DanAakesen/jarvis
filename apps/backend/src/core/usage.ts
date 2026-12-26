import type { FastifyInstance } from 'fastify';
import type {
  LiveUsage,
  UsageCostTotal,
  UsageEntry,
  UsagePeriod,
  UsageReport,
  UsageRole,
  UsageRoleCoverage,
  UsageToolCallCount,
} from '@jarvis/contracts';
import type { JarvisTool } from './tool-registry.js';
import { ToolFailure } from './tool-registry.js';
import type { LiveCallObservation } from './live-usage.js';
import { isBillingOwner } from './usage-billing.js';
import { validImageItemId, validSessionId } from '../vision/screen.js';

export type {
  UsageEntry,
  UsageMetric,
  UsagePeriod,
  UsageRole,
  UsageSource,
  UsageVerification,
} from '@jarvis/contracts';

export interface HealthToolCount {
  tool: string;
  count: string;
}

export interface FoundryTokenModalityBreakdown {
  readonly textInputTokens?: number;
  readonly cachedTextInputTokens?: number;
  readonly audioInputTokens?: number;
  readonly cachedAudioInputTokens?: number;
  readonly imageInputTokens?: number;
  readonly cachedImageInputTokens?: number;
  readonly textOutputTokens?: number;
  readonly audioOutputTokens?: number;
  /** True when the provider omitted or reported an inconsistent modality/cache split; cost must remain unverified. */
  readonly incomplete?: boolean;
}

export interface FoundryModelUsage {
  role: UsageRole;
  model: string;
  inputTokens: number;
  outputTokens: number;
  eventId: string;
  breakdown?: FoundryTokenModalityBreakdown;
  cache?: import('./usage-pricing.js').InputCache;
  imageReservation?: { sessionId: string; itemId: string };
  /** True when the underlying ARM model could not be verified (e.g., unresolved deployment alias); forces cost_status='unverified' with null cost. */
  pricingUnverified?: boolean;
}

export interface AudioTranscriptionUsage {
  readonly model: string;
  readonly audioSeconds: number;
  readonly eventId: string;
}

export interface UsageStore {
  /** Total priced usage in [from, to), including active sandbox time in that interval. */
  totalCostDkk?(from: Date, to: Date): Promise<number>;
  list(from: Date | null, to: Date, detailBy?: 'day' | 'month', todayAsOf?: Date): Promise<{
    entries: UsageEntry[];
    totalEntries: string;
    healthToolCounts?: HealthToolCount[];
    healthCostTotals?: UsageCostTotal[];
    monthlyCostTotals?: UsageCostTotal[];
    toolCalls?: UsageToolCallCount[];
    /** GPT-Live 1.2 calls that started in [from, to); absent when there were none. Never part of `entries` or the cost totals. */
    liveUsage?: LiveUsage;
    /** Set (to true) only when the Live read failed: the rest of the report is intact and the Live figures are unknown, not zero. Never alongside `liveUsage`. */
    liveUsageUnavailable?: true;
  }>;
  recordFoundryUsage?(usage: FoundryModelUsage): Promise<void>;
  recordAudioTranscriptionUsage?(usage: AudioTranscriptionUsage): Promise<void>;
  /** The host's one hook for a GPT-Live provider session (see `liveObservationFromLifecycle`); idempotent per provider session. */
  recordLiveCall?(observation: LiveCallObservation): Promise<void>;
}

const periodDays: Record<Exclude<UsagePeriod, 'current_month' | 'last_month'>, number | null> = {
  today: null,
  '7d': 7,
  '30d': 30,
  '90d': 90,
  all: null,
};
const usagePeriods = [...Object.keys(periodDays), 'current_month', 'last_month'];
const maxResponseBytes = 1024 * 1024;
const roleCoverage: UsageRoleCoverage[] = [
  {
    role: 'chat',
    usageStatus: 'measured',
    costStatus: 'estimated',
    note: 'Foundry-reported model tokens; list-price costs are estimates, not provider invoices.',
  },
  {
    role: 'smoke',
    usageStatus: 'measured',
    costStatus: 'estimated',
    note: 'Foundry-reported post-deploy chat canary tokens; list-price costs are estimates, not provider invoices.',
  },
  {
    role: 'voice',
    usageStatus: 'measured',
    costStatus: 'estimated',
    note: 'Foundry-reported GPT-Realtime 2.1 tokens use verified Sweden Central Global modality/cached list rates when full breakdown is reported; MAI-Transcribe-2-Streaming bills actual streamed audio at $0.54/audio hour introductory pricing through end of 2026.',
  },
  {
    role: 'live',
    usageStatus: 'measured',
    costStatus: 'estimated',
    note: 'GPT-Live 1.2 provider-reported seconds, recorded once per provider session in liveUsage and kept apart from GPT-Realtime. liveUsage.estimate prices them at the Sweden Central Global list price (USD 3.00 an hour active, USD 1.20 standby, from 1 December 2026) and is never added to other totals. The only actual charge is the Azure bill, which posts about a day late. A call without a provider closure receipt may still be open and charging.',
  },
  {
    role: 'vision',
    usageStatus: 'measured',
    costStatus: 'estimated',
    note: 'Foundry-reported tokens and published list-price estimates.',
  },
  {
    role: 'embeddings',
    usageStatus: 'measured',
    costStatus: 'unverified',
    note: 'Foundry input tokens are reported; deployment pricing has not been verified.',
  },
];

function usageRange(period: UsagePeriod, to: Date): { from: Date | null; to: Date } {
  if (period === 'current_month' || period === 'last_month') {
    const year = to.getUTCFullYear();
    const month = to.getUTCMonth();
    const start = new Date(Date.UTC(year, month, 1));
    if (period === 'current_month') return { from: start, to };
    return { from: new Date(Date.UTC(year, month - 1, 1)), to: start };
  }
  if (period === 'today') {
    return { from: new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate())), to };
  }
  const days = periodDays[period];
  return { from: days === null ? null : new Date(to.getTime() - days * 24 * 60 * 60 * 1000), to };
}

function summarizeSpend(entries: UsageEntry[], key: (entry: UsageEntry) => string | null) {
  const groups = new Map<string | null, {
    usd: number;
    dkk: number;
    estimatedEntries: number;
    unverifiedEntries: number;
  }>();
  for (const entry of entries) {
    const label = key(entry);
    const total = groups.get(label) ?? { usd: 0, dkk: 0, estimatedEntries: 0, unverifiedEntries: 0 };
    if (entry.costStatus !== 'unverified') {
      total.usd += entry.costUsd ?? 0;
      total.dkk += entry.costDkk ?? 0;
    }
    if (entry.costStatus === 'estimated') total.estimatedEntries += 1;
    if (entry.costStatus === 'unverified') total.unverifiedEntries += 1;
    groups.set(label, total);
  }
  // Four decimals, as the Usage page shows DKK; it also drops the float noise of summing many small costs.
  const money = (value: number) => Number(value.toFixed(4));
  return [...groups].map(([label, total]) => ({
    label,
    ...total,
    usd: money(total.usd),
    dkk: money(total.dkk),
    costStatus: total.unverifiedEntries > 0 ? 'unverified' : total.estimatedEntries > 0 ? 'estimated' : 'measured',
  })).sort((a, b) => (a.label ?? '').localeCompare(b.label ?? ''));
}

const foundryUsageRoles = ['chat', 'smoke', 'voice', 'vision', 'embeddings'] as const;

function validFoundryUsage(value: unknown): value is FoundryModelUsage {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const usage = value as Record<string, unknown>;
  if (usage.imageReservation !== undefined) {
    const image = usage.imageReservation as Record<string, unknown> | null;
    if (usage.role !== 'chat' || !image || typeof image !== 'object' ||
        typeof image.sessionId !== 'string' || !validSessionId(image.sessionId) ||
        typeof image.itemId !== 'string' || !validImageItemId(image.itemId)) return false;
  }
  return (foundryUsageRoles as readonly string[]).includes(String(usage.role)) &&
    typeof usage.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(usage.model) &&
    Number.isSafeInteger(usage.inputTokens) && Number(usage.inputTokens) >= 0 &&
    Number(usage.inputTokens) <= 10_000_000 &&
    Number.isSafeInteger(usage.outputTokens) && Number(usage.outputTokens) >= 0 &&
    Number(usage.outputTokens) <= 10_000_000 &&
    typeof usage.eventId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(usage.eventId);
}

declare module 'fastify' {
  interface FastifyInstance {
    usageStore: UsageStore | null;
  }
}

export async function registerUsageRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { period?: UsagePeriod } }>('/usage', {
    schema: {
      querystring: {
        type: 'object',
        properties: { period: { type: 'string', enum: usagePeriods, default: '30d' } },
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (!app.usageStore) return reply.code(503).send({ error: 'Usage service unavailable' });
    const period = request.query.period ?? '30d';
    const now = new Date();
    const { from, to } = usageRange(period, now);
    // SQL excludes the next month's midnight. Show the final included day in calendar reports.
    const through = (period === 'last_month' ? new Date(to.getTime() - 1) : to).toISOString();
    const report = await app.usageStore.list(from, to, period === 'all' ? 'month' : 'day', now);
    const { healthToolCounts = [], ...usageReport } = report;
    // The bill's Live lines are read from stored Azure readings only; a billing problem never hides the usage itself.
    const billing = app.usageBilling;
    if (usageReport.liveUsage && billing?.liveMeters && app.ownerObjectId && request.principal && isBillingOwner(app, request.principal.objectId)) {
      // Rolling N x 24 hours starts partway through a different day than Azure's N calendar days.
      // Keep that bill on the Azure tab. Even calendar months can disagree at local midnight.
      const reading = period === 'current_month' || period === 'last_month'
        ? await billing.liveMeters(period, now).catch(error => {
          request.log.warn({ error: error instanceof Error ? error.name : 'unknown' }, 'usage.live_azure_unavailable');
          return null;
        })
        : null;
      const endDay = through.slice(0, 10);
      const azure = reading && reading.from === from?.toISOString().slice(0, 10) &&
        (reading.to === endDay || (period === 'current_month' && reading.partial && reading.to < endDay)) ? reading : null;
      usageReport.liveUsage = { ...usageReport.liveUsage, azure };
    }
    const result = {
      period,
      from: from?.toISOString() ?? null,
      to: through,
      ...usageReport,
      pricing: { basis: 'estimate', historicalEstimates: 'may_include_full_rate_cached_input', unverifiedCosts: 'excluded' },
      healthToolUsage: {
        date: now.toISOString().slice(0, 10),
        tools: healthToolCounts,
      },
      healthCostTotals: report.healthCostTotals ?? [],
      monthlyCostTotals: report.monthlyCostTotals ?? [],
      toolCalls: report.toolCalls ?? [],
      roleCoverage,
      codexToolCallsToday: null, // Older clients require this field.
      truncated: BigInt(report.totalEntries) > BigInt(report.entries.length),
    } satisfies UsageReport;
    if (Buffer.byteLength(JSON.stringify(result)) > maxResponseBytes) {
      return reply.code(413).send({ error: 'Usage report too large' });
    }
    return result;
  });

  app.post<{ Body: FoundryModelUsage }>('/usage/foundry', {
    config: { jarvisAgent: true },
    schema: {
      body: {
        type: 'object',
        properties: {
          role: { type: 'string', enum: [...foundryUsageRoles] },
          model: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9][A-Za-z0-9._-]*$' },
          inputTokens: { type: 'integer', minimum: 0, maximum: 10_000_000 },
          cache: { type: 'object', properties: {
            cachedTokens: { type: 'integer', minimum: 0, maximum: 10_000_000 },
            cacheWriteTokens: { type: 'integer', minimum: 0, maximum: 10_000_000 },
          }, required: ['cachedTokens'], additionalProperties: false },
          outputTokens: { type: 'integer', minimum: 0, maximum: 10_000_000 },
          eventId: { type: 'string', format: 'uuid' },
          imageReservation: { type: 'object', properties: {
            sessionId: { type: 'string', pattern: '^[1-9][0-9]{0,18}$' },
            itemId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' },
          }, required: ['sessionId', 'itemId'], additionalProperties: false },
        },
        required: ['role', 'model', 'inputTokens', 'outputTokens', 'eventId'],
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    if (!request.agentPrincipal) return reply.code(403).send({ error: 'Forbidden' });
    if (!app.usageStore?.recordFoundryUsage) return reply.code(503).send({ error: 'Usage service unavailable' });
    if (!validFoundryUsage(request.body)) return reply.code(400).send({ error: 'Invalid Foundry usage' });
    await app.usageStore.recordFoundryUsage({ ...request.body, role: request.body.role });
    return reply.code(204).send();
  });
}

export const getUsageTool: JarvisTool = {
  name: 'get_usage',
  description: 'Return usage spend grouped by area and model for the requested period. Use today for today’s UTC spend.',
  sensitive: true,
  inputSchema: {
    type: 'object',
    properties: { period: { type: 'string', enum: usagePeriods } },
    required: ['period'],
    additionalProperties: false,
  },
  execute: async (input, request) => {
    const { period } = input as { period: UsagePeriod };
    const store = request.server.usageStore;
    if (!store) throw new ToolFailure('Usage data is currently unavailable.');
    const { from, to } = usageRange(period, new Date());
    const report = await store.list(from, to);
    const [total] = summarizeSpend(report.entries, () => 'all');
    return {
      period,
      from: from?.toISOString() ?? null,
      to: to.toISOString(),
      total: total ? {
        usd: total.usd,
        dkk: total.dkk,
        estimatedEntries: total.estimatedEntries,
        unverifiedEntries: total.unverifiedEntries,
        costStatus: total.costStatus,
      } : {
        usd: 0, dkk: 0, estimatedEntries: 0, unverifiedEntries: 0, costStatus: 'measured',
      },
      areas: summarizeSpend(report.entries, (entry) => entry.role ?? entry.source)
        .map(({ label, ...spend }) => ({ area: label, ...spend })),
      models: summarizeSpend(report.entries, (entry) => entry.model)
        .map(({ label, ...spend }) => ({ model: label, ...spend })),
      unpricedToolCalls: report.toolCalls ?? [],
      truncated: BigInt(report.totalEntries) > BigInt(report.entries.length),
    };
  },
};
