import { backgroundTurnAllowance } from '@jarvis/contracts';
import type { EventQueueStore } from '../proactive/events/event-queue.js';
import { effectiveProactiveBudget } from '../proactive/budget.js';
import { proactiveSettingsRevision } from '../proactive/preferences.js';
import type { ProactiveStore } from '../proactive/store.js';
import { copenhagenDayStart, isQuietHour, nextSlotAfter, scheduledTurnsAhead } from '../proactive/time.js';

export const MIN_WAKE_GAP_MS = 10 * 60_000;

export function nextEventSatisfiedSlot(now: Date): string | null {
  const next = nextSlotAfter(now).key;
  // The morning check-in is due even when a different event was handled overnight.
  return next.endsWith('T07:00') ? null : next;
}

export interface PiBackgroundSlotStatus {
  readonly used: number;
  readonly allowed: number;
  readonly remaining: number;
  readonly lastAt: string | null;
  readonly lastActivationType: 'event' | 'scheduled' | null;
  readonly lastSatisfiedSlot: string | null;
  readonly nextAllowedAt: string | null;
  readonly quiet: boolean;
  readonly queue: {
    readonly pending: number;
    readonly leased: number;
    readonly retrying: number;
  };
}

export type PiBackgroundReservation =
  | { readonly allowed: true; readonly status: PiBackgroundSlotStatus; readonly reservedAt: Date }
  | {
    readonly allowed: false;
    readonly reason: 'paused' | 'quiet_hours' | 'spaced' | 'daily_cap' | 'policy_changed' | 'budget_exhausted' | 'digest_reserved';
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
    readonly satisfiedSlot?: string | null;
    readonly allowQuiet?: boolean;
    readonly policyRevision?: string;
    readonly worstCaseDkk?: number;
    readonly digestWindow?: string;
    /** Every event in this wake is background class: stop short of the turns the scheduled runs still need today. */
    readonly backgroundOnly?: boolean;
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
    const [used, last, recovery] = await Promise.all([
      options.queue.modelBatchesSince(day),
      options.queue.lastBatch(),
      options.queue.recovery(at),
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
      lastAt: lastAt?.toISOString() ?? null,
      lastActivationType: last?.activationType ?? null,
      lastSatisfiedSlot: last?.satisfiedSlot ?? null,
      nextAllowedAt: used >= allowed || !settings.paused && nextAllowed.getTime() <= at.getTime()
        ? null
        : nextAllowed.toISOString(),
      quiet,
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
            satisfiedSlot: input.activationType === 'event'
              ? input.digestWindow || input.backgroundOnly ? null : nextEventSatisfiedSlot(sampledAt)
              : input.satisfiedSlot ?? null,
            scheduledSlotsAhead: scheduledTurnsAhead(sampledAt),
          };
        },
        eventCount: input.eventCount,
        activationType: input.activationType,
        ...(input.backgroundOnly ? { backgroundOnly: true } : {}),
        allowQuiet: input.allowQuiet === true,
        minimumGapMs: MIN_WAKE_GAP_MS,
        fallbackAllowed: Math.min(backgroundTurnAllowance.maximum, settings.backgroundTurnsPerDay),
        expectedPolicyRevision: policyRevision,
        worstCaseDkk: input.worstCaseDkk ?? 0,
        ...(continuation === undefined ? {} : {
          continuationObservedDkk: roundUpDkk(continuation),
          fallbackBudgetDkk: effectiveProactiveBudget(settings.monthlyBudgetDkk),
          ...(options.proactive.spend ? {
            fallbackSpentDkkForMonth: (month: string) => options.proactive.spend!.monthTotal(month),
          } : {}),
        }),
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
