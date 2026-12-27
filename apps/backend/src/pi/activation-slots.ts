import { createHash } from 'node:crypto';
import { settlementCeiling } from '../core/usage-pricing.js';
import { backgroundTurnAllowance, type UrgentSpacingBypassReason } from '@jarvis/contracts';
import type { EventQueueStore } from '../proactive/events/event-queue.js';
import {
  contextOnlyReason, eventSourceSwitches, isDigestChange, isOwnerEvent, type QueuedEvent,
} from '../proactive/events/types.js';
import { dayBudget, effectiveProactiveBudget } from '../proactive/budget.js';
import { effectiveDailyXWatchChecksLimit, proactiveSettingsRevision } from '../proactive/preferences.js';
import type { ProactiveStore } from '../proactive/store.js';
import { copenhagenDayStart, effectiveProactiveSchedule, isMorningSlotKey, monthKey, nextSlotAfter } from '../proactive/time.js';
import type { ProactiveSchedule, ProactiveSettings } from '../proactive/types.js';

export const MIN_WAKE_GAP_MS = 10 * 60_000;
/** Default daily allowance of X-forced prompt wakes per local day so live watch posts wake promptly without starving other work. */
export const MAX_X_WATCH_PROMPT_WAKES_PER_DAY = 6;
/** Daily turns kept in reserve for mail/calendar/owner wakes and scheduled morning/evening looks; X never spends them. */
export const X_WATCH_PROMPT_WAKE_TURN_RESERVE = 6;
/** Structured urgent spacing bypass horizons: never reads untrusted text. */
export const URGENT_BYPASS_IMMINENT_HORIZON_MS = 60 * 60_000;
export const URGENT_BYPASS_MAX_OCCURRED_LAG_MS = 2 * 60 * 60_000;
export const URGENT_BYPASS_MAX_RECEIVED_AGE_MS = 30 * 60_000;

export interface UrgentSpacingBypassEvaluation {
  readonly key: string;
  readonly reason: UrgentSpacingBypassReason;
  readonly eventId: string;
  readonly consolidatedEventIds: readonly string[];
  readonly source: string;
  readonly kind: string;
}

export interface UrgentSpacingBypassOptions {
  /** Event/item identities currently snoozed by Dan (honoured so snoozed topics never bypass spacing). */
  readonly snoozedIdentities?: ReadonlySet<string>;
  /**
   * The first moment the normal spacing would let this wake run. When given, a bypass needs a dated subject that starts after now and
   * before then, so waiting would lose it; a subject that has passed, starts at or after then, or has no date waits.
   */
  readonly nextPermissibleAt?: Date;
}

function isSnoozedEvent(event: QueuedEvent, nowMs: number, snoozedIdentities?: ReadonlySet<string>): boolean {
  if (event.notBeforeAt && event.notBeforeAt.getTime() > nowMs) return true;
  if (event.detail?.snoozed === true) return true;
  if (typeof event.detail?.snoozeUntil === 'string') {
    const snoozeUntilMs = Date.parse(event.detail.snoozeUntil);
    if (Number.isFinite(snoozeUntilMs) && snoozeUntilMs > nowMs) return true;
  }
  if (snoozedIdentities && snoozedIdentities.size > 0) {
    if (event.identity && snoozedIdentities.has(event.identity)) return true;
    if (event.signals?.group && snoozedIdentities.has(event.signals.group)) return true;
  }
  return false;
}

function urgentBypassScope(event: QueuedEvent): string {
  const normalizedGroup = event.signals?.group?.trim().toLowerCase();
  return normalizedGroup ? `group:${normalizedGroup}` : `${event.source}\0${event.identity ?? event.dedupeKey}`;
}

function urgentBypassKeyFor(event: QueuedEvent): string {
  // A development that moves to a different time is a verified new one and gets its own bypass; a reworded update of the same
  // time does not.
  const subjectAtMs = event.signals?.subjectAt?.getTime();
  const material = subjectAtMs !== undefined && Number.isFinite(subjectAtMs) ? `\0${subjectAtMs}` : '';
  const normalizedGroup = event.signals?.group?.trim().toLowerCase();
  if (normalizedGroup) {
    return `urgent:group:${createHash('sha256').update(`${normalizedGroup}${material}`).digest('hex').slice(0, 48)}`;
  }
  const subjectScope = event.identity ?? event.dedupeKey;
  return `urgent:${createHash('sha256').update(`${event.source}\0${subjectScope}${material}`).digest('hex').slice(0, 48)}`;
}

/**
 * Evaluates whether a waking batch contains a server-verified urgent development that may bypass the normal 10-minute wake
 * spacing rule at most once. Strictly inspects structured event metadata (source, kind, timestamps, owner-direct, structured
 * priority/signals) — never untrusted message/post text — honours pause, source switches and snoozes, and consolidates
 * related events for the same development onto one atomic bypass key.
 */
export function evaluateUrgentSpacingBypass(
  events: readonly QueuedEvent[],
  now: Date,
  settings: ProactiveSettings,
  options?: UrgentSpacingBypassOptions,
): UrgentSpacingBypassEvaluation | null {
  if (settings.paused) return null;
  const nowMs = now.getTime();
  let imminentCandidate: {
    key: string;
    scope: string;
    eventId: string;
    consolidatedEventIds: string[];
    source: string;
    kind: string;
  } | null = null;
  let criticalCandidate: {
    key: string;
    scope: string;
    eventId: string;
    consolidatedEventIds: string[];
    source: string;
    kind: string;
  } | null = null;

  for (const event of events) {
    if (contextOnlyReason(event)) continue;
    if (isDigestChange(event)) continue;
    if (eventSourceSwitches(event).some((source) => !settings.sources[source])) continue;
    if (isSnoozedEvent(event, nowMs, options?.snoozedIdentities)) continue;
    const occurredLag = nowMs - event.occurredAt.getTime();
    const receivedAge = nowMs - event.receivedAt.getTime();
    if (occurredLag > URGENT_BYPASS_MAX_OCCURRED_LAG_MS || occurredLag < -5 * 60_000) continue;
    if (receivedAge < 0 || receivedAge > URGENT_BYPASS_MAX_RECEIVED_AGE_MS) continue;
    const ownerDirect = isOwnerEvent(event) || event.signals?.ownerDirect === true;
    if (!ownerDirect) continue;
    const subjectAtMs = event.signals?.subjectAt?.getTime();
    const validSubjectAt = subjectAtMs !== undefined && Number.isFinite(subjectAtMs);
    const key = urgentBypassKeyFor(event);
    const scope = urgentBypassScope(event);
    // With the spacing end known, only a dated subject that falls inside the wait, and not yet passed, is lost by waiting.
    const nextPermissibleMs = options?.nextPermissibleAt?.getTime();
    if (nextPermissibleMs !== undefined && Number.isFinite(nextPermissibleMs) && (
      !validSubjectAt || subjectAtMs < nowMs || subjectAtMs >= nextPermissibleMs
    )) continue;
    const imminentOwnerEvent = validSubjectAt &&
      subjectAtMs >= nowMs &&
      subjectAtMs - nowMs <= URGENT_BYPASS_IMMINENT_HORIZON_MS &&
      (event.source === 'calendar' || event.source === 'reminder' ||
        event.signals?.importance === 'high' || event.signals?.importance === 'critical');
    if (imminentOwnerEvent) {
      if (!imminentCandidate) {
        imminentCandidate = {
          key,
          scope,
          eventId: event.id,
          consolidatedEventIds: [event.id],
          source: event.source,
          kind: event.kind,
        };
      } else if (imminentCandidate.scope === scope) {
        imminentCandidate.consolidatedEventIds.push(event.id);
      }
      continue;
    }
    const subjectWithinWindow = !validSubjectAt ||
      (subjectAtMs >= nowMs - 15 * 60_000 && subjectAtMs <= nowMs + 2 * 60 * 60_000);
    const criticalTimeSensitive = event.signals?.importance === 'critical' && subjectWithinWindow && (
      event.priority?.reasons.includes('time_critical') === true ||
      event.kind === 'clash' ||
      /(?:alert|reminder|cancel|delay|urgent)/iu.test(event.kind) ||
      validSubjectAt
    );
    if (criticalTimeSensitive) {
      if (!criticalCandidate) {
        criticalCandidate = {
          key,
          scope,
          eventId: event.id,
          consolidatedEventIds: [event.id],
          source: event.source,
          kind: event.kind,
        };
      } else if (criticalCandidate.scope === scope) {
        criticalCandidate.consolidatedEventIds.push(event.id);
      }
    }
  }
  const evaluation = (
    candidate: NonNullable<typeof imminentCandidate>,
    reason: UrgentSpacingBypassReason,
  ): UrgentSpacingBypassEvaluation => ({
    key: candidate.key, reason, eventId: candidate.eventId, consolidatedEventIds: candidate.consolidatedEventIds,
    source: candidate.source, kind: candidate.kind,
  });
  if (imminentCandidate) return evaluation(imminentCandidate, 'imminent_owner_event');
  if (criticalCandidate) return evaluation(criticalCandidate, 'critical_time_sensitive_development');
  return null;
}

export interface PiBackgroundSlotStatus {
  /** Full wakes today, against the daily turn fuse (`allowed`). The fuse only stops a runaway loop; money paces the wakes. */
  readonly used: number;
  readonly allowed: number;
  readonly remaining: number;
  /** Event wakes today that handled a prompt X watch match without an owner-class event, read from stored batches/events. */
  readonly xWatchPromptUsed?: number;
  /** Owner's configured daily X watch check allowance (`0..24`, default 6). */
  readonly xWatchPromptAllowed?: number;
  readonly lastAt: string | null;
  readonly lastActivationType: 'event' | 'scheduled' | null;
  readonly lastUrgentSpacingBypass?: { readonly at: string; readonly reason: UrgentSpacingBypassReason } | null;
  readonly nextAllowedAt: string | null;
  readonly quiet: boolean;
  /** Today's wake and scoring spend against the allowance for background wakes (`dayBudget`). Null when spend cannot be read. */
  readonly day: ReturnType<typeof dayBudget> | null;
  readonly queue: {
    readonly pending: number;
    readonly leased: number;
    readonly retrying: number;
  };
}

/**
 * Whether an X watch match may force an immediate wake right now: within today's bounded allowance, above the daily turn
 * reserve, and outside the spacing window immediately before the 07:00 scheduled morning wake.
 */
export function canForceXWatchPromptWake(
  status: Pick<PiBackgroundSlotStatus, 'remaining' | 'xWatchPromptUsed' | 'xWatchPromptAllowed'>,
  at: Date,
  schedule?: ProactiveSchedule,
  xWatchPromptLimit = status.xWatchPromptAllowed ?? MAX_X_WATCH_PROMPT_WAKES_PER_DAY,
): boolean {
  if (xWatchPromptLimit <= 0) return false;
  if ((status.xWatchPromptUsed ?? 0) >= xWatchPromptLimit) return false;
  if (status.remaining <= X_WATCH_PROMPT_WAKE_TURN_RESERVE) return false;
  return outsideMorningGuard(at, schedule);
}

export function outsideMorningGuard(at: Date, schedule?: ProactiveSchedule): boolean {
  const nextSlot = nextSlotAfter(at, schedule);
  // Keep a 2x wake-gap margin so a tick starting just before the window cannot reserve inside the 10m gap and space out the morning briefing.
  if (isMorningSlotKey(nextSlot.key) && nextSlot.at.getTime() - at.getTime() <= MIN_WAKE_GAP_MS * 2) return false;
  return true;
}

export type PiBackgroundReservation =
  | {
    readonly allowed: true;
    readonly status: PiBackgroundSlotStatus;
    readonly reservedAt: Date;
    readonly urgentSpacingBypassed?: UrgentSpacingBypassReason;
  }
  | {
    readonly allowed: false;
    readonly reason: 'paused' | 'quiet_hours' | 'spaced' | 'daily_cap' | 'daily_budget' | 'policy_changed' | 'budget_exhausted'
      | 'digest_reserved' | 'paced';
    readonly status: PiBackgroundSlotStatus;
    readonly reservedAt?: Date;
  };

export interface PiBackgroundSlotService {
  status(): Promise<PiBackgroundSlotStatus>;
  reconcile(runId: string): Promise<void>;
  /** Gives back a turn reserved for a wake that never reached a model. */
  release(runId: string, generation?: number): Promise<void>;
  reserve(input: {
    readonly runId: string;
    readonly generation?: number;
    readonly eventCount: number;
    readonly activationType: 'event' | 'scheduled';
    readonly allowQuiet?: boolean;
    readonly policyRevision?: string;
    readonly worstCaseDkk?: number;
    readonly digestWindow?: string;
    /** Only background events woke PI: the wake also answers to today's allowance, not only the monthly cap. */
    readonly backgroundOnly?: boolean;
    /** An X watch match forced this background wake under the bounded daily X allowance and turn reserve. */
    readonly xWatchPromptWake?: boolean;
    /** Ordinary work that can wait for the day's pace. Urgent, scheduled and requested work leaves this out. */
    readonly paced?: boolean;
    /** Server-verified urgent development allowed to bypass the 10-minute spacing rule at most once per unique key. */
    readonly urgentSpacingBypass?: {
      readonly key: string;
      readonly reason: UrgentSpacingBypassReason;
    };
    /** Cumulative, already observed spend in this same wake before another provider response. */
    readonly continuationObservedDkk?: number;
  }): Promise<PiBackgroundReservation>;
}

export function createPiBackgroundSlotService(options: {
  readonly queue: EventQueueStore;
  readonly proactive: Pick<ProactiveStore, 'settings'> & Partial<Pick<ProactiveStore, 'spend'>>;
  readonly now: () => Date;
}): PiBackgroundSlotService {
  async function status(): Promise<PiBackgroundSlotStatus> {
    const at = options.now();
    const settings = await options.proactive.settings.read();
    const day = copenhagenDayStart(at);
    const xWatchPromptAllowed = effectiveDailyXWatchChecksLimit(settings);
    const [used, xWatchPromptUsed, last, lastUrgentBypass, recovery, spent] = await Promise.all([
      options.queue.modelBatchesSince(day),
      options.queue.xWatchPromptBatchesSince(day).catch(() => Math.max(1, xWatchPromptAllowed)),
      options.queue.lastBatch(),
      options.queue.lastUrgentSpacingBypass?.().catch(() => null) ?? Promise.resolve(null),
      options.queue.recovery(at),
      options.proactive.spend?.dayTotals(monthKey(at), day).catch(() => null) ?? null,
    ]);
    const quiet = false;
    const lastAt = last?.at ?? null;
    const nextAllowed = lastAt ? new Date(lastAt.getTime() + MIN_WAKE_GAP_MS) : at;
    const allowed = Math.min(backgroundTurnAllowance.maximum, settings.backgroundTurnsPerDay);
    return {
      used,
      allowed,
      remaining: Math.max(0, allowed - used),
      xWatchPromptUsed,
      xWatchPromptAllowed,
      lastAt: lastAt?.toISOString() ?? null,
      lastActivationType: last?.activationType ?? null,
      lastUrgentSpacingBypass: lastUrgentBypass
        ? { at: lastUrgentBypass.at.toISOString(), reason: lastUrgentBypass.reason }
        : null,
      nextAllowedAt: used >= allowed || !settings.paused && nextAllowed.getTime() <= at.getTime()
        ? null
        : nextAllowed.toISOString(),
      quiet,
      day: spent ? dayBudget(effectiveProactiveBudget(settings.monthlyBudgetDkk), spent, at) : null,
      queue: recovery,
    };
  }

  return {
    status,
    async reconcile(runId) { await options.queue.reconcileBatch(runId); },
    async release(runId, generation) { await options.queue.releaseBatch(runId, generation); },
    async reserve(input) {
      const current = await status();
      const settings = await options.proactive.settings.read();
      const policyRevision = input.policyRevision ?? proactiveSettingsRevision(settings);
      if (proactiveSettingsRevision(settings) !== policyRevision) {
        return { allowed: false, reason: 'policy_changed', status: current };
      }
      if (settings.paused) return { allowed: false, reason: 'paused', status: current };
      const sampleAt = options.now();
      let reservedAt = sampleAt;
      const continuation = input.continuationObservedDkk;
      if (continuation !== undefined && (!Number.isFinite(continuation) || continuation < 0)) {
        throw new RangeError('PI continuation cost is invalid');
      }
      const reservation = await options.queue.reserveBatch({
        batchId: input.runId,
        ...(input.generation !== undefined ? { generation: input.generation } : {}),
        sampleTime: () => {
          const sampledAt = options.now();
          reservedAt = sampledAt;
          return {
            at: sampledAt,
            dayStart: copenhagenDayStart(sampledAt),
            quiet: false,
          };
        },
        eventCount: input.eventCount,
        activationType: input.activationType,
        ...(input.backgroundOnly ? { backgroundOnly: true } : {}),
        ...(input.xWatchPromptWake ? {
          xWatchPromptWake: true,
          xWatchPromptLimit: effectiveDailyXWatchChecksLimit(settings),
          xWatchTurnReserve: X_WATCH_PROMPT_WAKE_TURN_RESERVE,
        } : {}),
        ...(input.urgentSpacingBypass ? { urgentSpacingBypass: input.urgentSpacingBypass } : {}),
        ...(input.paced ? { paced: { morning: effectiveProactiveSchedule(settings.schedule).briefingTimes.morning } } : {}),
        allowQuiet: input.allowQuiet === true,
        minimumGapMs: MIN_WAKE_GAP_MS,
        fallbackAllowed: Math.min(backgroundTurnAllowance.maximum, settings.backgroundTurnsPerDay),
        expectedPolicyRevision: policyRevision,
        worstCaseDkk: settlementCeiling(input.worstCaseDkk ?? 0),
        fallbackBudgetDkk: effectiveProactiveBudget(settings.monthlyBudgetDkk),
        ...(options.proactive.spend ? {
          fallbackSpentDkkForMonth: (month: string) => options.proactive.spend!.monthTotal(month),
          fallbackDayTotals: (month: string, dayStart: Date) => options.proactive.spend!.dayTotals(month, dayStart),
        } : {}),
        ...(continuation === undefined ? {} : { continuationObservedDkk: settlementCeiling(continuation) }),
        ...(input.digestWindow ? { digestWindow: input.digestWindow } : {}),
      });
      if (!reservation.allowed) {
        return {
          allowed: false,
          reason: reservation.reason ?? 'paused',
          status: await status(),
          reservedAt,
        };
      }
      const updated = await status();
      return {
        allowed: true,
        status: updated,
        reservedAt,
        ...(reservation.urgentSpacingBypassed ? { urgentSpacingBypassed: reservation.urgentSpacingBypassed } : {}),
      };
    },
  };
}
