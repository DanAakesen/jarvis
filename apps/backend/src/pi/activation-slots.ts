import { backgroundTurnAllowance } from '@jarvis/contracts';
import type { EventQueueStore } from '../proactive/events/event-queue.js';
import { dayBudget, effectiveProactiveBudget } from '../proactive/budget.js';
import { proactiveSettingsRevision } from '../proactive/preferences.js';
import type { ProactiveStore } from '../proactive/store.js';
import { copenhagenDayStart, isQuietHour, monthKey, nextSlotAfter } from '../proactive/time.js';

export const MIN_WAKE_GAP_MS = 10 * 60_000;
/**
 * Daily allowance of prompt watch wakes per local day (X watch matches and live release-feed items share it, #2464) so live
 * watch items wake promptly without starving other work.
 */
export const MAX_X_WATCH_PROMPT_WAKES_PER_DAY = 6;
/** Only a watched post may spend the last three shared prompt slots. */
export const RELEASE_PROMPT_LIMIT = 3;
/** Daily turns kept in reserve for mail/calendar/owner wakes and scheduled morning/evening looks; prompt watch wakes never spend them. */
export const X_WATCH_PROMPT_WAKE_TURN_RESERVE = 6;

export interface PiBackgroundSlotStatus {
  /** Full wakes today, against the daily turn fuse (`allowed`). The fuse only stops a runaway loop; money paces the wakes. */
  readonly used: number;
  readonly allowed: number;
  readonly remaining: number;
  /** Event wakes today that handled a prompt X watch match without an owner-class event, read from stored batches/events. */
  readonly xWatchPromptUsed?: number;
  readonly lastAt: string | null;
  readonly lastActivationType: 'event' | 'scheduled' | null;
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
  status: Pick<PiBackgroundSlotStatus, 'remaining' | 'xWatchPromptUsed'>,
  at: Date,
): boolean {
  if ((status.xWatchPromptUsed ?? 0) >= MAX_X_WATCH_PROMPT_WAKES_PER_DAY) return false;
  if (status.remaining <= X_WATCH_PROMPT_WAKE_TURN_RESERVE) return false;
  const nextSlot = nextSlotAfter(at);
  // Keep a 2x wake-gap margin so a tick starting just before the window cannot reserve inside the 10m gap and space out 07:00.
  if (nextSlot.key.endsWith('T07:00') && nextSlot.at.getTime() - at.getTime() <= MIN_WAKE_GAP_MS * 2) return false;
  return true;
}

export type PiBackgroundReservation =
  | { readonly allowed: true; readonly status: PiBackgroundSlotStatus; readonly reservedAt: Date }
  | {
    readonly allowed: false;
    readonly reason: 'paused' | 'quiet_hours' | 'spaced' | 'daily_cap' | 'daily_budget' | 'policy_changed' | 'budget_exhausted'
      | 'digest_reserved';
    readonly status: PiBackgroundSlotStatus;
    readonly reservedAt?: Date;
  };

export interface PiBackgroundSlotService {
  status(): Promise<PiBackgroundSlotStatus>;
  reconcile(runId: string): Promise<void>;
  reserve(input: {
    readonly runId: string;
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
    readonly releasePromptOnly?: boolean;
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
    const [used, xWatchPromptUsed, last, recovery, spent] = await Promise.all([
      options.queue.modelBatchesSince(day),
      options.queue.xWatchPromptBatchesSince(day).catch(() => MAX_X_WATCH_PROMPT_WAKES_PER_DAY),
      options.queue.lastBatch(),
      options.queue.recovery(at),
      options.proactive.spend?.dayTotals(monthKey(at), day).catch(() => null) ?? null,
    ]);
    const quiet = isQuietHour(at);
    const lastAt = last?.at ?? null;
    const gapReady = lastAt ? new Date(lastAt.getTime() + MIN_WAKE_GAP_MS) : at;
    const quietReady = quiet || isQuietHour(gapReady) ? nextSlotAfter(quiet ? at : gapReady).at : at;
    const nextAllowed = new Date(Math.max(gapReady.getTime(), quietReady.getTime()));
    const allowed = Math.min(backgroundTurnAllowance.maximum, settings.backgroundTurnsPerDay);
    return {
      used,
      allowed,
      remaining: Math.max(0, allowed - used),
      xWatchPromptUsed,
      lastAt: lastAt?.toISOString() ?? null,
      lastActivationType: last?.activationType ?? null,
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
      const roundUpDkk = (amount: number) => Math.ceil(amount * 10_000 - 1e-8) / 10_000;
      const reservation = await options.queue.reserveBatch({
        batchId: input.runId,
        sampleTime: () => {
          const sampledAt = options.now();
          reservedAt = sampledAt;
          return {
            at: sampledAt,
            dayStart: copenhagenDayStart(sampledAt),
            quiet: isQuietHour(sampledAt),
          };
        },
        eventCount: input.eventCount,
        activationType: input.activationType,
        ...(input.backgroundOnly ? { backgroundOnly: true } : {}),
        ...(input.xWatchPromptWake ? {
          xWatchPromptWake: true,
          releasePromptOnly: input.releasePromptOnly === true,
          xWatchPromptLimit: input.releasePromptOnly ? RELEASE_PROMPT_LIMIT : MAX_X_WATCH_PROMPT_WAKES_PER_DAY,
          xWatchTurnReserve: X_WATCH_PROMPT_WAKE_TURN_RESERVE,
        } : {}),
        allowQuiet: input.allowQuiet === true,
        minimumGapMs: MIN_WAKE_GAP_MS,
        fallbackAllowed: Math.min(backgroundTurnAllowance.maximum, settings.backgroundTurnsPerDay),
        expectedPolicyRevision: policyRevision,
        worstCaseDkk: input.worstCaseDkk ?? 0,
        fallbackBudgetDkk: effectiveProactiveBudget(settings.monthlyBudgetDkk),
        ...(options.proactive.spend ? {
          fallbackSpentDkkForMonth: (month: string) => options.proactive.spend!.monthTotal(month),
          fallbackDayTotals: (month: string, dayStart: Date) => options.proactive.spend!.dayTotals(month, dayStart),
        } : {}),
        ...(continuation === undefined ? {} : { continuationObservedDkk: roundUpDkk(continuation) }),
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
      return { allowed: true, status: updated, reservedAt };
    },
  };
}
