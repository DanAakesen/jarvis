import { feedItems } from './source-priority.js';
import { validateFeedUrl } from './sources/news-url.js';
import {
  backgroundTurnAllowance, isSourcePriority, isProactiveBriefingTimes, isProactiveDigestTimes, proactiveDailyLimitBounds,
  proactiveScheduleDefaults, xDailyPostCapBounds,
} from '@jarvis/contracts';
import { defaultBrainInstructions, maxBrainInstructionLength } from './brain-instructions.js';
import type {
  FastifyBaseLogger, FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest,
  FastifyTypeProviderDefault,
} from 'fastify';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { approvalDeciderFor } from '../core/approval-interpreter.js';
import type { XDailyPostCapWrite } from '../core/settings.js';
import { errorClassName } from '../logging.js';
import {
  PROACTIVE_HARD_CAP_DKK, budgetState, canRunWithinBudget, dayBudget, effectiveProactiveBudget, estimateCost,
} from './budget.js';
import {
  copenhagenDayStart, effectiveProactiveSchedule, monthKey, nextCopenhagenDayStart, nextSlotAfter,
} from './time.js';
import { nextDigestAt } from './events/digest.js';
import { classifyWakeQuietDiagnostic } from './quiet-diagnostics.js';
import { feedbackWriteUnavailable, itemFeedback, itemIdPattern as uuidPattern, outreachFeedback, outreachRevision, outreachView } from './feedback.js';
import { OutreachRatingConflictError, type OutreachStore, type OutreachVoteState } from './events/outreach-store.js';
import type { OwnerReminderStore } from './owner-reminder-store.js';
import { createOwnerReminderHandlers } from './owner-reminders-http.js';
import { withoutRefusalCode } from './events/event-queue.js';
import {
  findingCategories, RELEASED_RUN_REASON, sourceIds,
  type Item, type RunClaim, type ScheduledRunResult, type SourceId, type SourceStatus,
} from './types.js';
import {
  sourceLabels,
  type ProactiveSettingsPatch,
  type ProactiveStore,
} from './store.js';
import {
  effectiveDailyOutreachLimit, effectiveDailyXWatchChecksLimit,
  explicitProactivePreferenceIntent, patchForProactivePreference, proactivePreferenceCandidates, proactivePreferenceHelp,
  resolveProactivePreferenceIntent,
  proactiveSettingsRevision, understoodProactivePreferences, ProactiveSettingsConflictError,
} from './preferences.js';
import { createReleasedRuns, type ReleasedRuns } from './released-runs.js';
import type { BrainControl } from '../pi/brain/control.js';
import { LOCATION_FRESHNESS_MS } from './sources/location.js';
import type { DecisionExplanation } from './events/priority/explain.js';
import type { EventExplainQuery } from './events/priority/types.js';

const statusLabels = sourceLabels;

export interface ProactiveRouteOptions {
  store: ProactiveStore;
  ownerObjectId: string;
  todoWritesEnabled: boolean;
  alertsEnabled: boolean;
  pushEnabled: boolean;
  databaseAvailable: boolean;
  registerItemDetail: boolean;
  now: () => Date;
  run?: (claim: RunClaim, signal?: AbortSignal) => Promise<ScheduledRunResult>;
  /** False while PI's route blocks new work; a manual run is then refused before it claims anything. */
  canRun?: () => Promise<boolean>;
  /** Releases still waiting for the database; shared with the scheduler, so a check also writes a sweep's. */
  releases?: ReleasedRuns;
  worstCaseDkk?: () => number | null | Promise<number | null>;
  /** Present when the event-driven path is on. */
  outreach?: OutreachStore;
  /** Why queued events were late or dropped, from their stored scores. Present when the event queue is. */
  explainEvents?: (query: EventExplainQuery) => Promise<DecisionExplanation[]>;
  /** PI background switch, queue/slot and situational-state status. */
  background?: BrainControl;
  locationStatus?: () => Promise<Pick<SourceStatus, 'state' | 'reason' | 'observedAt'>>;
  xStatus?: () => Pick<SourceStatus, 'state' | 'reason' | 'observedAt'>;
  /** Unique X posts read on the current UTC day against the owner's cap; `received` is null before the stream has counted. */
  xDailyPosts?: () => Promise<{ utcDay: string; received: number | null; cap: number }>;
  /** Writes the owner's daily X post cap into the shared settings, where the stream and the Settings screen read it. */
  writeXDailyPostCap?: (cap: number, expected: number) => Promise<XDailyPostCapWrite>;
  /** Count of ordinary proactive outreach messages stored since the Copenhagen local day start. */
  outreachSentToday?: (dayStart: Date) => Promise<number>;
  /** Owner-requested task reminders for `/proactive/reminders` list and guarded cancel. */
  ownerReminders?: OwnerReminderStore;
}

function validUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 300 || value.trim() !== value) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch { return false; }
}

async function parseSettingsPatch(
  value: unknown,
  resolveInstruction: (text: string) => Promise<Awaited<ReturnType<typeof resolveProactivePreferenceIntent>>>,
):
  Promise<
  | { patch: ProactiveSettingsPatch; expectedRevision?: string }
  | { error: 'unsupported_preference' }
  | undefined
  > {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const body = value as Record<string, unknown>;
  if (Object.hasOwn(body, 'instruction')) {
    if (Object.keys(body).some((key) => key !== 'instruction' && key !== 'expectedRevision') ||
        typeof body.instruction !== 'string' || body.instruction.length > 500 ||
        typeof body.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/u.test(body.expectedRevision)) return undefined;
    const intent = await resolveInstruction(body.instruction);
    return intent
      ? { patch: patchForProactivePreference(intent), expectedRevision: body.expectedRevision }
      : { error: 'unsupported_preference' };
  }
  if (Object.keys(body).some((key) =>
    !['paused', 'monthlyBudgetDkk', 'backgroundTurnsPerDay', 'dailyOutreachLimit', 'dailyXWatchChecksLimit',
      'sources', 'repositoryEvents', 'categories', 'suggestionScope', 'newsFeeds', 'newsFeedItems', 'brainInstructions',
      'schedule', 'expectedRevision'].includes(key))) {
    return undefined;
  }
  if (Object.hasOwn(body, 'expectedRevision') &&
      (typeof body.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/u.test(body.expectedRevision))) return undefined;
  const patch: ProactiveSettingsPatch = {};
  if (Object.hasOwn(body, 'paused')) {
    if (typeof body.paused !== 'boolean') return undefined;
    patch.paused = body.paused;
  }
  if (Object.hasOwn(body, 'monthlyBudgetDkk')) {
    if (!Number.isInteger(body.monthlyBudgetDkk) ||
        (body.monthlyBudgetDkk as number) < 0 || (body.monthlyBudgetDkk as number) > PROACTIVE_HARD_CAP_DKK) {
      return undefined;
    }
    patch.monthlyBudgetDkk = body.monthlyBudgetDkk as number;
  }
  if (Object.hasOwn(body, 'backgroundTurnsPerDay')) {
    if (!Number.isInteger(body.backgroundTurnsPerDay) ||
        (body.backgroundTurnsPerDay as number) < backgroundTurnAllowance.minimum ||
        (body.backgroundTurnsPerDay as number) > backgroundTurnAllowance.maximum) {
      return undefined;
    }
    patch.backgroundTurnsPerDay = body.backgroundTurnsPerDay as number;
  }
  if (Object.hasOwn(body, 'dailyOutreachLimit')) {
    if (!Number.isInteger(body.dailyOutreachLimit) ||
        (body.dailyOutreachLimit as number) < proactiveDailyLimitBounds.dailyOutreachLimit.minimum ||
        (body.dailyOutreachLimit as number) > proactiveDailyLimitBounds.dailyOutreachLimit.maximum ||
        typeof body.expectedRevision !== 'string') {
      return undefined;
    }
    patch.dailyOutreachLimit = body.dailyOutreachLimit as number;
  }
  if (Object.hasOwn(body, 'dailyXWatchChecksLimit')) {
    if (!Number.isInteger(body.dailyXWatchChecksLimit) ||
        (body.dailyXWatchChecksLimit as number) < proactiveDailyLimitBounds.dailyXWatchChecksLimit.minimum ||
        (body.dailyXWatchChecksLimit as number) > proactiveDailyLimitBounds.dailyXWatchChecksLimit.maximum ||
        typeof body.expectedRevision !== 'string') {
      return undefined;
    }
    patch.dailyXWatchChecksLimit = body.dailyXWatchChecksLimit as number;
  }
  if (Object.hasOwn(body, 'sources')) {
    if (!Array.isArray(body.sources)) return undefined;
    const selected: Partial<Record<SourceId, boolean>> = {};
    for (const entry of body.sources) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined;
      const source = entry as Record<string, unknown>;
      if (Object.keys(source).length !== 2 || Object.keys(source).some((key) => !['id', 'enabled'].includes(key)) ||
          typeof source.id !== 'string' || typeof source.enabled !== 'boolean') return undefined;
      const id = sourceIds.find((candidate) => candidate === source.id);
      if (id === undefined || Object.hasOwn(selected, id)) return undefined;
      selected[id] = source.enabled;
    }
    patch.sources = selected;
  }
  if (Object.hasOwn(body, 'repositoryEvents')) {
    if (typeof body.repositoryEvents !== 'boolean') return undefined;
    patch.repositoryEvents = body.repositoryEvents;
  }
  if (Object.hasOwn(body, 'categories')) {
    if (!Array.isArray(body.categories)) return undefined;
    const selected: Partial<ProactiveSettingsPatch['categories']> = {};
    for (const entry of body.categories) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined;
      const category = entry as Record<string, unknown>;
      if (Object.keys(category).length !== 2 ||
          Object.keys(category).some((key) => !['id', 'enabled'].includes(key)) ||
          typeof category.id !== 'string' || typeof category.enabled !== 'boolean') return undefined;
      const id = findingCategories.find((candidate) => candidate === category.id);
      if (id === undefined || Object.hasOwn(selected, id)) return undefined;
      selected[id] = category.enabled;
    }
    patch.categories = selected;
  }
  if (Object.hasOwn(body, 'suggestionScope')) {
    if (body.suggestionScope !== 'all' && body.suggestionScope !== 'personal' && body.suggestionScope !== 'work') {
      return undefined;
    }
    patch.suggestionScope = body.suggestionScope;
  }
  if (Object.hasOwn(body, 'newsFeedItems')) {
    if (typeof body.expectedRevision !== 'string' || Object.hasOwn(body, 'newsFeeds') ||
        !Array.isArray(body.newsFeedItems) || body.newsFeedItems.length > 10) return undefined;
    const seen = new Set<string>();
    patch.newsFeedItems = [];
    for (const item of body.newsFeedItems) {
      if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).length !== 2 ||
          !validUrl(item.url) || !isSourcePriority(item.priority)) return undefined;
      const url = validateFeedUrl(item.url)?.href;
      if (!url || url.length > 300 || seen.has(url)) return undefined;
      seen.add(url);
      patch.newsFeedItems.push({ url, priority: item.priority });
    }
  }
  if (Object.hasOwn(body, 'newsFeeds')) {
    if (!Array.isArray(body.newsFeeds) || body.newsFeeds.length > 10 || !body.newsFeeds.every(validUrl)) return undefined;
    patch.newsFeeds = body.newsFeeds as string[];
  }
  if (Object.hasOwn(body, 'brainInstructions')) {
    if (typeof body.expectedRevision !== 'string' || typeof body.brainInstructions !== 'string' ||
        !body.brainInstructions.trim() || body.brainInstructions.length > maxBrainInstructionLength) return undefined;
    patch.brainInstructions = body.brainInstructions;
  }
  if (Object.hasOwn(body, 'schedule')) {
    if (typeof body.expectedRevision !== 'string' || typeof body.schedule !== 'object' || body.schedule === null || Array.isArray(body.schedule)) return undefined;
    const rawSchedule = body.schedule as Record<string, unknown>;
    const scheduleKeys = Object.keys(rawSchedule);
    if (scheduleKeys.length === 0 || scheduleKeys.some((key) => !['timeZone', 'briefingTimes', 'digestTimes'].includes(key))) {
      return undefined;
    }
    if (Object.hasOwn(rawSchedule, 'timeZone') && rawSchedule.timeZone !== 'Europe/Copenhagen') return undefined;
    const schedulePatch: NonNullable<ProactiveSettingsPatch['schedule']> = {};
    let hasScheduleField = false;
    if (Object.hasOwn(rawSchedule, 'briefingTimes')) {
      if (!isProactiveBriefingTimes(rawSchedule.briefingTimes)) return undefined;
      schedulePatch.briefingTimes = {
        morning: rawSchedule.briefingTimes.morning,
        evening: rawSchedule.briefingTimes.evening,
      };
      hasScheduleField = true;
    }
    if (Object.hasOwn(rawSchedule, 'digestTimes')) {
      if (!isProactiveDigestTimes(rawSchedule.digestTimes)) return undefined;
      schedulePatch.digestTimes = [...rawSchedule.digestTimes];
      hasScheduleField = true;
    }
    if (!hasScheduleField) return undefined;
    patch.schedule = schedulePatch;
  }
  return {
    patch,
    ...(typeof body.expectedRevision === 'string' ? { expectedRevision: body.expectedRevision } : {}),
  };
}

function xDailyPostsView(usage: { utcDay: string; received: number | null; cap: number } | null) {
  return usage
    ? {
      utcDay: usage.utcDay,
      received: usage.received,
      cap: usage.cap,
      remaining: usage.received === null ? null : Math.max(0, usage.cap - usage.received),
      resetPeriod: xDailyPostCapBounds.resetPeriod,
      pausedByCap: usage.cap === 0 || (usage.received !== null && usage.received >= usage.cap),
    }
    : null;
}

/** The owner-facing cap with its bounds, usage and reset. Added to the settings answers; older clients ignore it. */
async function xDailyPostCapSettings(options: ProactiveRouteOptions) {
  const usage = await options.xDailyPosts?.().catch(() => null) ?? null;
  return usage
    ? { xDailyPostCap: usage.cap, xDailyPostCapBounds, xDailyPosts: xDailyPostsView(usage) }
    : {};
}

function parseXDailyPostCapBody(value: unknown): { cap: number; expected: number } | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some((key) => key !== 'xDailyPostCap' && key !== 'expectedXDailyPostCap')) return undefined;
  const { xDailyPostCap: cap, expectedXDailyPostCap: expected } = body;
  const inBounds = (entry: unknown): entry is number => typeof entry === 'number' && Number.isInteger(entry) &&
    entry >= xDailyPostCapBounds.minimum && entry <= xDailyPostCapBounds.maximum;
  return inBounds(cap) && inBounds(expected) ? { cap, expected } : undefined;
}

function parseDailyLimitsPatch(
  value: unknown,
): { patch: Pick<ProactiveSettingsPatch, 'dailyOutreachLimit' | 'dailyXWatchChecksLimit'>; expectedRevision: string } | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some((key) =>
    key !== 'dailyOutreachLimit' && key !== 'dailyXWatchChecksLimit' && key !== 'expectedRevision')) {
    return undefined;
  }
  if (typeof body.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/u.test(body.expectedRevision)) {
    return undefined;
  }
  const patch: Pick<ProactiveSettingsPatch, 'dailyOutreachLimit' | 'dailyXWatchChecksLimit'> = {};
  if (Object.hasOwn(body, 'dailyOutreachLimit')) {
    if (!Number.isInteger(body.dailyOutreachLimit) ||
        (body.dailyOutreachLimit as number) < proactiveDailyLimitBounds.dailyOutreachLimit.minimum ||
        (body.dailyOutreachLimit as number) > proactiveDailyLimitBounds.dailyOutreachLimit.maximum) {
      return undefined;
    }
    patch.dailyOutreachLimit = body.dailyOutreachLimit as number;
  }
  if (Object.hasOwn(body, 'dailyXWatchChecksLimit')) {
    if (!Number.isInteger(body.dailyXWatchChecksLimit) ||
        (body.dailyXWatchChecksLimit as number) < proactiveDailyLimitBounds.dailyXWatchChecksLimit.minimum ||
        (body.dailyXWatchChecksLimit as number) > proactiveDailyLimitBounds.dailyXWatchChecksLimit.maximum) {
      return undefined;
    }
    patch.dailyXWatchChecksLimit = body.dailyXWatchChecksLimit as number;
  }
  if (patch.dailyOutreachLimit === undefined && patch.dailyXWatchChecksLimit === undefined) {
    return undefined;
  }
  return { patch, expectedRevision: body.expectedRevision };
}

function buildDailyLimitsUsage(
  settings: Awaited<ReturnType<ProactiveStore['settings']['read']>>,
  outreachSentToday: number | null,
  xWatchChecksUsed: number | null,
) {
  const outreachLimit = effectiveDailyOutreachLimit(settings);
  const xWatchChecksLimit = effectiveDailyXWatchChecksLimit(settings);
  return {
    outreach: {
      used: outreachSentToday,
      limit: outreachLimit,
      remaining: outreachSentToday === null ? null : Math.max(0, outreachLimit - outreachSentToday),
      disabledByLimit: outreachLimit === 0,
    },
    xWatchChecks: {
      used: xWatchChecksUsed,
      limit: xWatchChecksLimit,
      remaining: xWatchChecksUsed === null ? null : Math.max(0, xWatchChecksLimit - xWatchChecksUsed),
      disabledByLimit: xWatchChecksLimit === 0,
    },
  };
}

function responseSettings(settings: Awaited<ReturnType<ProactiveStore['settings']['read']>>) {
  return {
    paused: settings.paused,
    monthlyBudgetDkk: effectiveProactiveBudget(settings.monthlyBudgetDkk),
    monthlyBudgetMaxDkk: PROACTIVE_HARD_CAP_DKK,
    backgroundTurnsPerDay: settings.backgroundTurnsPerDay,
    dailyOutreachLimit: effectiveDailyOutreachLimit(settings),
    dailyXWatchChecksLimit: effectiveDailyXWatchChecksLimit(settings),
    dailyLimitBounds: proactiveDailyLimitBounds,
    sources: sourceIds.map((id) => ({ id, enabled: settings.sources[id] })),
    repositoryEvents: settings.repositoryEvents === true,
    categories: findingCategories.map((id) => ({ id, enabled: settings.categories[id] })),
    suggestionScope: settings.suggestionScope,
    newsFeeds: settings.newsFeeds,
    newsFeedItems: feedItems(settings),
    schedule: {
      timeZone: proactiveScheduleDefaults.timeZone,
      ...effectiveProactiveSchedule(settings.schedule),
    },
    // Older iPhone builds require this key to decode settings. About me lives in /settings.
    guidance: '',
    brainInstructions: settings.brainInstructions ?? defaultBrainInstructions,
    revision: proactiveSettingsRevision(settings),
    preferences: understoodProactivePreferences(settings),
    capabilities: proactivePreferenceHelp,
  };
}

function registerRoutes<Logger extends FastifyBaseLogger>(
  options: ProactiveRouteOptions,
): FastifyPluginAsync<Record<never, never>, Server, FastifyTypeProviderDefault, Logger> {
  return async (app) => {
    let manualAdmission: Promise<void> = Promise.resolve();
    const pendingRuns = new Map<Promise<void>, AbortController>();
    const releases = options.releases
      ?? createReleasedRuns({ runs: options.store.runs, now: options.now, logger: app.log });
    app.addHook('onClose', async () => {
      for (const controller of pendingRuns.values()) controller.abort('interrupted_by_restart');
      // Before the wait below: a check may itself be waiting on an older write that never answers.
      const released = releases.close();
      await Promise.all(pendingRuns.keys());
      await released;
    });
    function owner(request: FastifyRequest, reply: FastifyReply): boolean {
      const caller = request.principal?.objectId;
      if (!caller) {
        void reply.code(401).send({ error: 'Unauthorized' });
        return false;
      }
      if (caller.toLowerCase() !== options.ownerObjectId.toLowerCase()) {
        void reply.code(403).send({ error: 'forbidden' });
        return false;
      }
      return true;
    }

    app.get('/proactive/status', async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      if (!owner(request, reply)) return;
      const now = options.now();
      const dayStart = copenhagenDayStart(now);
      const [settings, lastRun, capAccountedDkk, estimatedSpendDkk, scoringSpendDkk, day, storedStatuses, background, liveLocation, xDailyPosts, outreachSentToday] = await Promise.all([
        options.store.settings.read(),
        options.store.runs.latest(),
        options.store.spend.monthTotal(monthKey(now)),
        options.store.spend.monthTotal(monthKey(now), 'reported'),
        options.store.spend.monthTotalOfKind(monthKey(now), 'scoring'),
        options.store.spend.dayTotals(monthKey(now), dayStart),
        options.store.sources.list(),
        options.background?.read(AbortSignal.timeout(10_000)) ?? Promise.resolve(null),
        options.locationStatus?.() ?? Promise.resolve(null),
        options.xDailyPosts?.().catch(() => null) ?? Promise.resolve(null),
        options.outreachSentToday?.(dayStart).catch(() => null) ?? Promise.resolve(null),
      ]);
      const byId = new Map(storedStatuses.map((entry) => [entry.id, entry]));
      const liveX = options.xStatus?.();
      const budgetLimit = effectiveProactiveBudget(settings.monthlyBudgetDkk);
      const today = dayBudget(budgetLimit, day, now);
      const sources: SourceStatus[] = sourceIds.map((id) => {
        const status = byId.get(id);
        const enabled = settings.sources[id];
        const live = id === 'location' ? liveLocation : id === 'x' ? liveX : undefined;
        const unavailableReason = id === 'x' ? 'no_provider' : !options.databaseAvailable ? 'not_connected' : null;
        const observedMs = status?.observedAt ? Date.parse(status.observedAt) : Number.NaN;
        const current = live ?? status;
        const currentObservedMs = current?.observedAt ? Date.parse(current.observedAt) : observedMs;
        const stale = id === 'location' && Number.isFinite(currentObservedMs) &&
          now.getTime() - currentObservedMs > LOCATION_FRESHNESS_MS;
        return {
          id,
          label: statusLabels[id],
          enabled,
          state: !enabled ? 'disabled' : stale ? 'stale'
            : current?.state ?? (!options.databaseAvailable ? 'unavailable' : id === 'x' ? 'unavailable' : 'not_run'),
          reason: !enabled ? null : stale ? 'location_observation_stale' : live ? live.reason : status?.reason ?? unavailableReason,
          observedAt: current?.observedAt ?? null,
        };
      });
      return {
        paused: settings.paused,
        quietNow: false,
        schedule: {
          timeZone: proactiveScheduleDefaults.timeZone,
          ...effectiveProactiveSchedule(settings.schedule),
        },
        nextSlotAt: settings.paused ? null : nextSlotAfter(now, settings.schedule).at.toISOString(),
        nextDigestAt: settings.paused ? null : nextDigestAt(now, settings.schedule).toISOString(),
        lastRun: lastRun && { ...lastRun, reason: withoutRefusalCode(lastRun.reason) },
        budget: {
          month: monthKey(now),
          monthlyLimitDkk: budgetLimit,
          estimatedSpendDkk,
          state: budgetState(budgetLimit, capAccountedDkk),
          // The part of estimatedSpendDkk spent on scoring queued events, not on PI turns.
          scoringSpendDkk,
          // Wake and scoring spend today, and the allowance background-only wakes are held to (owner and scheduled wakes are not).
          todayDkk: today.todayDkk,
          dailyAllowanceDkk: today.dailyAllowanceDkk,
        },
        sources,
        xDailyPosts: xDailyPostsView(xDailyPosts),
        dailyLimits: (() => {
          const xWatchChecksUsed = typeof background?.slots?.xWatchPromptUsed === 'number'
            ? background.slots.xWatchPromptUsed
            : null;
          return {
            resetTimeZone: proactiveDailyLimitBounds.resetTimeZone,
            resetAt: nextCopenhagenDayStart(now).toISOString(),
            bounds: proactiveDailyLimitBounds,
            ...buildDailyLimitsUsage(settings, outreachSentToday, xWatchChecksUsed),
          };
        })(),
        capabilities: {
          todoWrites: options.todoWritesEnabled,
          alerts: options.alertsEnabled && options.pushEnabled,
        },
        background,
      };
    });

    app.get('/proactive/wakes', async (request, reply) => {
      if (!owner(request, reply)) return;
      reply.header('Cache-Control', 'private, no-store');
      const query = request.query as Record<string, unknown>;
      const limit = query.limit ?? '20';
      if (Object.keys(query).some(key => key !== 'limit') || typeof limit !== 'string' || !/^(?:[1-9]|[1-4]\d|50)$/u.test(limit)) {
        return reply.code(400).send({ error: 'invalid_request' });
      }
      try {
        const wakes = await options.store.recentWakes(Number(limit));
        return { wakes: wakes.map((wake) => ({ ...wake, ...classifyWakeQuietDiagnostic(wake) })) };
      } catch {
        return reply.code(503).send({ error: 'wake_log_unavailable' });
      }
    });

    app.get('/proactive/runs', async (request, reply) => {
      if (!owner(request, reply)) return;
      const query = request.query as Record<string, unknown>;
      const value = query.limit ?? '20';
      const limit = typeof value === 'string' && /^\d+$/u.test(value) ? Number(value) : Number.NaN;
      if (Object.keys(query).some((key) => key !== 'limit') ||
          !Number.isInteger(limit) || limit < 1 || limit > 50) {
        return reply.code(400).send({ error: 'invalid_request' });
      }
      return { runs: (await options.store.runs.list(limit)).map((run) => ({ ...run, reason: withoutRefusalCode(run.reason) })) };
    });

    app.post('/proactive/runs', async (request, reply) => {
      if (!owner(request, reply)) return;
      const previous = manualAdmission;
      let release!: () => void;
      manualAdmission = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      try {
        const now = options.now();
        const settings = await options.store.settings.read();
        if (options.background) {
          const background = await options.background.read(AbortSignal.timeout(10_000));
          if (!background.available) return reply.code(503).send({ error: 'not_available' });
          if (!background.enabled) return reply.code(409).send({ error: 'background_off' });
        }
        if (settings.paused) return reply.code(409).send({ error: 'paused' });
        if (!Object.values(settings.sources).some(Boolean)) {
          return reply.code(409).send({ error: 'no_sources' });
        }
        const spent = await options.store.spend.monthTotal(monthKey(now));
        const worstCase = options.worstCaseDkk
          ? await options.worstCaseDkk()
          : estimateCost('unknown', 100_000, 8_000).estimatedDkk;
        if (worstCase === null) {
          return reply.code(503).send({ error: 'pricing_unavailable' });
        }
        const budgetLimit = effectiveProactiveBudget(settings.monthlyBudgetDkk);
        if (budgetLimit === 0 || !canRunWithinBudget(budgetLimit, spent, worstCase)) {
          return reply.code(409).send({ error: 'budget_exhausted' });
        }
        // First, or a run whose release the database did not take still looks like one in progress.
        await releases.flush();
        const latest = await options.store.runs.running(now);
        if (latest?.status === 'running') return reply.code(409).send({ error: 'already_running', run: latest });
        const [recent, today] = await Promise.all([
          options.store.runs.countManualSince(new Date(now.getTime() - 5 * 60_000 + 1)),
          options.store.runs.countManualSince(copenhagenDayStart(now)),
        ]);
        if (recent > 0 || today >= 6) return reply.code(429).send({ error: 'rate_limited' });
        if (!options.run || options.canRun && !await options.canRun()) return reply.code(503).send({ error: 'not_available' });
        // A check still waiting here when the shutdown began claims nothing: an interrupted run would cost allowance.
        if (releases.closing) return reply.code(503).send({ error: 'not_available' });
        const claim: RunClaim | null = await options.store.runs.claim({ trigger: 'manual', slot: null, now });
        if (!claim) {
          const latest = await options.store.runs.running(now);
          if (latest?.status !== 'running') {
            const [recent, today] = await Promise.all([
              options.store.runs.countManualSince(new Date(now.getTime() - 5 * 60_000 + 1)),
              options.store.runs.countManualSince(copenhagenDayStart(now)),
            ]);
            if (recent > 0 || today >= 6) return reply.code(429).send({ error: 'rate_limited' });
          }
          return reply.code(409).send({ error: 'already_running', run: latest });
        }
        void reply.code(202).send({ run: claim.run });
        const controller = new AbortController();
        const task = Promise.resolve().then(() => options.run!(claim, controller.signal)).then(async (result) => {
          if (result === RELEASED_RUN_REASON) await releases.release(claim.run.id, claim.generation, claim.freeReclaimed);
        }, async (error) => {
          app.log.warn({ reason: 'internal_error', stage: 'manual_run', errorClass: errorClassName(error) }, 'proactive.failed');
          await options.store.runs.finish(claim.run.id, claim.generation, 'failed', 'internal_error', 0, options.now());
        }).catch((error) => {
          app.log.warn({ reason: 'internal_error', stage: 'manual_run_finish', errorClass: errorClassName(error) }, 'proactive.failed');
        }).finally(() => { pendingRuns.delete(task); });
        pendingRuns.set(task, controller);
        return reply;
      } finally {
        release();
      }
    });

    async function readLimitsSnapshot() {
      const now = options.now();
      const dayStart = copenhagenDayStart(now);
      const [settings, background, outreachSentToday] = await Promise.all([
        options.store.settings.read(),
        options.background?.read(AbortSignal.timeout(10_000)) ?? Promise.resolve(null),
        options.outreachSentToday?.(dayStart).catch(() => null) ?? Promise.resolve(null),
      ]);
      const xWatchChecksUsed = typeof background?.slots?.xWatchPromptUsed === 'number'
        ? background.slots.xWatchPromptUsed
        : null;
      return {
        version: 1 as const,
        revision: proactiveSettingsRevision(settings),
        resetTimeZone: proactiveDailyLimitBounds.resetTimeZone,
        resetAt: nextCopenhagenDayStart(now).toISOString(),
        dailyOutreachLimit: effectiveDailyOutreachLimit(settings),
        dailyXWatchChecksLimit: effectiveDailyXWatchChecksLimit(settings),
        bounds: proactiveDailyLimitBounds,
        usage: buildDailyLimitsUsage(settings, outreachSentToday, xWatchChecksUsed),
      };
    }

    app.get('/proactive/limits', async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      if (!owner(request, reply)) return;
      return readLimitsSnapshot();
    });

    app.patch('/proactive/limits', async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      if (!owner(request, reply)) return;
      const parsed = parseDailyLimitsPatch(request.body);
      if (!parsed) return reply.code(400).send({ error: 'invalid_request' });
      try {
        await options.store.settings.patch(parsed.patch, parsed.expectedRevision);
        return readLimitsSnapshot();
      } catch (error) {
        if (error instanceof ProactiveSettingsConflictError) {
          return reply.code(409).send({
            error: 'settings_changed',
            current: await readLimitsSnapshot(),
          });
        }
        throw error;
      }
    });

    app.get('/proactive/settings', async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      if (!owner(request, reply)) return;
      return {
        ...responseSettings(await options.store.settings.read()),
        ...await xDailyPostCapSettings(options),
      };
    });

    app.get('/proactive/events/explain', async (request, reply) => {
      if (!owner(request, reply)) return;
      reply.header('Cache-Control', 'private, no-store');
      if (!options.explainEvents) return reply.code(404).send({ error: 'not_found' });
      const query = request.query as Record<string, unknown>;
      const limitValue = query.limit ?? '20';
      const limit = typeof limitValue === 'string' && /^\d+$/u.test(limitValue) ? Number(limitValue) : Number.NaN;
      const since = typeof query.since === 'string' ? new Date(query.since) : undefined;
      if (Object.keys(query).some((key) => !['id', 'since', 'limit', 'reconciliation'].includes(key)) ||
          (query.reconciliation !== undefined && query.reconciliation !== 'required') ||
          !Number.isInteger(limit) || limit < 1 || limit > 100 ||
          (query.id !== undefined && (typeof query.id !== 'string' || !uuidPattern.test(query.id))) ||
          (query.since !== undefined && (since === undefined || Number.isNaN(since.getTime())))) {
        return reply.code(400).send({ error: 'invalid_request' });
      }
      return {
        events: await options.explainEvents({
          ...(query.reconciliation ? { reconciliation: true } : {}),
          limit, ...(typeof query.id === 'string' ? { eventId: query.id.toLowerCase() } : {}),
          ...(since ? { since } : {}),
        }),
      };
    });

    app.patch('/proactive/settings', async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      if (!owner(request, reply)) return;
      const controller = new AbortController();
      const abortRequest = () => controller.abort();
      const abortResponse = () => { if (!reply.raw.writableEnded) controller.abort(); };
      request.raw.once('aborted', abortRequest);
      reply.raw.once('close', abortResponse);
      try {
        const raw = request.body;
        const parsedCap = typeof raw === 'object' && raw !== null && Object.hasOwn(raw, 'xDailyPostCap')
          ? parseXDailyPostCapBody(raw) : undefined;
        if (typeof raw === 'object' && raw !== null && Object.hasOwn(raw, 'xDailyPostCap')) {
          if (!parsedCap) return reply.code(400).send({ error: 'invalid_request' });
          if (!options.writeXDailyPostCap || !options.xDailyPosts) return reply.code(503).send({ error: 'unavailable' });
          // The compare and the write are one store transaction; consumption stays what the stream counted, so zero pauses without clearing the watches.
          const saved = await options.writeXDailyPostCap(parsedCap.cap, parsedCap.expected);
          if (!saved.ok) {
            return reply.code(409).send({ error: 'settings_changed', current: { xDailyPostCap: saved.current } });
          }
          return { ...(await xDailyPostCapSettings(options)) };
        }
        const parsed = await parseSettingsPatch(request.body, async (text) => {
          const explicit = explicitProactivePreferenceIntent(text);
          const candidates = explicit ? [explicit] : proactivePreferenceCandidates(text);
          return resolveProactivePreferenceIntent(
            text,
            candidates,
            approvalDeciderFor(request),
            { messageId: `settings:${request.id}` },
            controller.signal,
          );
        });
        if (controller.signal.aborted) return;
        if (!parsed) return reply.code(400).send({ error: 'invalid_request' });
        if ('error' in parsed) return reply.code(422).send({ error: parsed.error });
        await options.store.settings.patch(parsed.patch, parsed.expectedRevision);
        return responseSettings(await options.store.settings.read());
      } catch (error) {
        if (error instanceof ProactiveSettingsConflictError) {
          return reply.code(409).send({ error: 'settings_changed' });
        }
        throw error;
      } finally {
        request.raw.off('aborted', abortRequest);
        reply.raw.off('close', abortResponse);
      }
    });

    app.get('/proactive/items', async (request, reply) => {
      if (!owner(request, reply)) return;
      const query = request.query as Record<string, unknown>;
      if (Object.keys(query).some((key) => !['state', 'limit'].includes(key))) {
        return reply.code(400).send({ error: 'invalid_request' });
      }
      const state = query.state ?? 'open';
      const limitValue = query.limit ?? '50';
      const limit = typeof limitValue === 'number' ? limitValue
        : typeof limitValue === 'string' && /^\d+$/u.test(limitValue) ? Number(limitValue) : Number.NaN;
      if ((state !== 'open' && state !== 'all' && state !== 'earlier' && state !== 'asked_in_chat') || !Number.isInteger(limit) || limit < 1 || limit > 100) {
        return reply.code(400).send({ error: 'invalid_request' });
      }
      const items: Item[] = await options.store.items.list(state, limit, options.now());
      return { items };
    });

    if (options.registerItemDetail) {
      app.get<{ Params: { id: string } }>('/proactive/items/:id', async (request, reply) => {
        reply.header('Cache-Control', 'private, no-store');
        if (!owner(request, reply)) return;
        if (!uuidPattern.test(request.params.id)) return reply.code(404).send({ error: 'not_found' });
        const item = await options.store.items.get(request.params.id, true);
        if (!item) return reply.code(404).send({ error: 'not_found' });
        if (!options.outreach) return item;
        // The linked-vote token of the newest outreach for this visible finding: a string, or null once the lookup confirmed
        // that none is linked. A failed lookup says so with `outreachRevisionUnavailable` and carries no token, so a client
        // never reads a read failure as "unlinked"; a server without an outreach store sends neither (legacy).
        try {
          const linked = await options.outreach.getByItem(item.id);
          return { ...item, outreachRevision: linked ? outreachRevision(linked) : null };
        } catch {
          app.log.warn({ reason: 'outreach_lookup_failed' }, 'proactive.failed');
          return { ...item, outreachRevisionUnavailable: true };
        }
      });
    }

    app.post<{ Params: { id: string } }>('/proactive/items/:id/feedback', async (request, reply) => {
      if (!owner(request, reply)) return;
      if (!uuidPattern.test(request.params.id)) return reply.code(404).send({ error: 'not_found' });
      const feedback = itemFeedback(request.body, options.now());
      if (!feedback) return reply.code(400).send({ error: 'invalid_request' });
      // The outreach row orders a thumb, and a finding with an outreach is rated together with it in one atomic write; a
      // failure saves neither and answers 503 feedback_write_unavailable. Only after the finding is known to be visible, as
      // before. A finding without an outreach is rated alone. With `expectedRevision` the thumb is written only while the
      // linked outreach vote still is what the client read, or already is the rating asked for (a retry that keeps the note).
      if (options.outreach && (feedback.action === 'useful' || feedback.action === 'wrong')) {
        const visible = await options.store.items.get(request.params.id);
        if (!visible) return reply.code(404).send({ error: 'not_found' });
        const rating = feedback.action === 'useful' ? 'up' : 'down';
        const outreach = options.outreach;
        try {
          // A token is only honoured against a row that still exists: a link that vanished since the client read it is a
          // change, never a licence to overwrite. `expectedRevision: null` is a confirmed absence, written under the store's lock.
          let expected: OutreachVoteState | undefined;
          if (feedback.expectedRevision !== undefined) {
            const current = await outreach.getByItem(visible.id);
            if (!current) {
              if (feedback.expectedRevision !== null) return reply.code(409).send({ error: 'outreach_rating_changed' });
              if (!await outreach.rateUnlinked(visible.id, rating)) return reply.code(404).send({ error: 'not_found' });
              const rated = await options.store.items.get(visible.id).catch(() => undefined) ?? visible;
              return { ...rated, outreachRevision: null };
            }
            const sameRating = current.rating === rating;
            if (feedback.expectedRevision === null ? !sameRating
              : outreachRevision(current) !== feedback.expectedRevision && !sameRating) {
              return reply.code(409).send({ error: 'outreach_rating_changed', current: outreachView(current) });
            }
            expected = { rating: current.rating, note: current.ratingNote };
          }
          if (await outreach.rateByItem(visible.id, rating, expected)) {
            // The vote is saved; a failed read-back must not turn it into a 503.
            const rated = await options.store.items.get(visible.id).catch(() => undefined) ?? visible;
            const linked = await outreach.getByItem(visible.id).catch(() => undefined);
            return linked ? { ...rated, outreachRevision: outreachRevision(linked) } : rated;
          }
          // A token was sent for a link that no longer exists: that is a change, not a finding-only write.
          if (feedback.expectedRevision !== undefined) return reply.code(409).send({ error: 'outreach_rating_changed' });
        } catch (error) {
          if (error instanceof OutreachRatingConflictError) {
            // Without a readable current vote nothing is saved either: 409 when the link is gone, 503 when it cannot be read.
            const current = await outreach.getByItem(visible.id).catch(() => null);
            if (current !== null) {
              return reply.code(409).send({ error: 'outreach_rating_changed', ...(current ? { current: outreachView(current) } : {}) });
            }
          }
          app.log.warn({ reason: 'outreach_rating_failed' }, 'proactive.failed');
          return reply.code(503).send({ error: feedbackWriteUnavailable });
        }
      }
      const item = await options.store.items.applyFeedback(request.params.id, feedback.action, feedback.snoozeUntil);
      if (!item) return reply.code(404).send({ error: 'not_found' });
      return item;
    });

    const reminderHandlers = createOwnerReminderHandlers({
      ...(options.ownerReminders ? { store: options.ownerReminders } : {}),
      now: options.now,
      uuidPattern,
      checkOwner: owner,
    });
    app.get('/proactive/reminders', async (request, reply) => reminderHandlers.list(request, reply));
    app.post<{ Params: { id: string } }>('/proactive/reminders/:id/cancel', async (request, reply) =>
      reminderHandlers.cancel(request, reply));

    if (options.outreach) {
      const outreach = options.outreach;
      app.get('/proactive/outreach', async (request, reply) => {
        reply.header('Cache-Control', 'private, no-store');
        if (!owner(request, reply)) return;
        const query = request.query as Record<string, unknown>;
        const value = query.limit ?? '20';
        const limit = typeof value === 'string' && /^\d+$/u.test(value) ? Number(value) : Number.NaN;
        if (Object.keys(query).some((key) => key !== 'limit') || !Number.isInteger(limit) || limit < 1 || limit > 50) {
          return reply.code(400).send({ error: 'invalid_request' });
        }
        return { outreach: (await outreach.recent(limit, new Date(options.now().getTime() - 90 * 86_400_000))).map(outreachView) };
      });

      app.post<{ Params: { id: string } }>('/proactive/outreach/:id/feedback', async (request, reply) => {
        reply.header('Cache-Control', 'private, no-store');
        if (!owner(request, reply)) return;
        if (!uuidPattern.test(request.params.id)) return reply.code(404).send({ error: 'not_found' });
        const feedback = outreachFeedback(request.body);
        if (!feedback) return reply.code(400).send({ error: 'invalid_request' });
        const id = request.params.id.toLowerCase();
        const changed = async () => {
          const current = await outreach.get(id);
          return current ? reply.code(409).send({ error: 'outreach_rating_changed', current: outreachView(current) })
            : reply.code(404).send({ error: 'not_found' });
        };
        try {
          // With `expectedRevision` the vote is written only while it still is what the client read, or already is what the
          // client asks for (a retry). The store repeats that check atomically with the write.
          let expected: { rating: 'up' | 'down' | null; note: string | null } | undefined;
          if (feedback.expectedRevision !== undefined) {
            const current = await outreach.get(id);
            if (!current) return reply.code(404).send({ error: 'not_found' });
            if (outreachRevision(current) !== feedback.expectedRevision &&
                !(current.rating === feedback.rating && current.ratingNote === feedback.note)) {
              return reply.code(409).send({ error: 'outreach_rating_changed', current: outreachView(current) });
            }
            expected = { rating: current.rating, note: current.ratingNote };
          }
          // Saving is idempotent (same rating and note keep `ratedAt`). The linked finding, or the vote on the linked chat
          // message, is written in the same atomic step: a failure saves nothing, so the client simply sends it again.
          const record = await outreach.rate(id, feedback.rating, feedback.note, expected);
          return record ? outreachView(record) : reply.code(404).send({ error: 'not_found' });
        } catch (error) {
          if (error instanceof OutreachRatingConflictError) return changed();
          app.log.warn({ reason: 'outreach_rating_failed' }, 'proactive.failed');
          return reply.code(503).send({ error: feedbackWriteUnavailable });
        }
      });
    }
  };
}

export function registerProactiveRoutes<Logger extends FastifyBaseLogger>(
  app: FastifyInstance<Server, IncomingMessage, ServerResponse, Logger>,
  options: ProactiveRouteOptions,
): void {
  app.register(registerRoutes<Logger>(options));
}
