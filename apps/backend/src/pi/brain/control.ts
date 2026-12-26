import type { ProfileReflectionStatus } from '../../database/profile-reflection-store.js';
import { budgetState, effectiveProactiveBudget, type BudgetState } from '../../proactive/budget.js';
import type { BackgroundOutreachDecision, DigestDecision, DigestOutcome } from '../../proactive/events/event-queue.js';
import { classifyBrainQuietDiagnostic, type BrainQuietDiagnostic } from '../../proactive/quiet-diagnostics.js';
import type { ProactiveStore } from '../../proactive/store.js';
import { copenhagenDateStart, copenhagenDayStart, monthKey } from '../../proactive/time.js';
import { brainTurnKinds, piTurnCostStatus, type PiStore } from '../store.js';
import type { PiBackgroundSlotStatus } from '../activation-slots.js';
import { PI_WAKE_PREFLIGHT_DKK } from '../pricing.js';
import type { PiSituationService } from '../situation.js';
import type { BrainTickOutcome } from './outcomes.js';
import type { BrainTickRecord } from './runner.js';

export interface BrainStatus {
  /** True when the brain is wired into this backend (PI configured, proactive path and queue present). */
  readonly available: boolean;
  /** The owner's Background PI switch. Off until he turns it on; the brain wakes only while it is on. */
  readonly enabled: boolean;
  readonly updatedAt: string | null;
  readonly paused: boolean;
  readonly budget: { readonly limitDkk: number; readonly spentDkk: number; readonly state: BudgetState };
  readonly month: { readonly wakes: number; readonly costDkk: number };
  /** Today in Copenhagen: `usedTurns` counts the daily allowance, `wakes` and `costDkk` come from the turn ledger. */
  readonly today: { readonly messages: number; readonly usedTurns: number; readonly allowedTurns: number; readonly wakes: number; readonly costDkk: number };
  readonly lastWake: null | { readonly at: string; readonly totalMs: number; readonly inputTokens: number; readonly cachedTokens: number; readonly outputTokens: number; readonly costDkk: number; readonly costStatus: 'verified' | 'unverified'; readonly outcome: string };
  /**
   * The last pass of the ticker that read the queue since this backend started, or null before the first one. `off` and `empty`
   * tell a brain that is switched off from one that is on and has nothing to do; `nextDueAt` is when it looks again (null: nothing scheduled).
   */
  readonly lastTick: null | { readonly at: string; readonly outcome: BrainTickOutcome };
  readonly lastDigest: null | { readonly at: string; readonly outcome: DigestOutcome; readonly reason?: string };
  readonly lastOutreach: null | { readonly at: string; readonly outcome: 'sent' | 'quiet' | 'held'; readonly reason?: string };
  readonly lastReflection: null | (Omit<ProfileReflectionStatus, 'at'> & { readonly at: string });
  readonly nextDueAt: string | null;
  /** Decision-log entries not yet in the vault; retried on every tick. */
  readonly logPending: number;
  readonly watchWarning?: string;
  readonly slots: PiBackgroundSlotStatus;
  readonly situation: {
    readonly revision: number;
    readonly asOf: string | null;
    readonly updatedAt: string | null;
    readonly staleSources: readonly string[];
    readonly missingSources: readonly string[];
    readonly disabledSources: readonly string[];
  };
  readonly cost: {
    readonly coldSweepMinDkk: 0.14;
    readonly coldSweepMaxDkk: 0.28;
    readonly representativeToolTurnDkk: 0.17;
    readonly preflightWorstCaseDkk: number;
    readonly pricingStatus?: 'unverified';
    readonly estimatedDayMinDkk: number;
    readonly estimatedDayMaxDkk: number;
    readonly estimatedThirtyDayMinDkk: number;
    readonly estimatedThirtyDayMaxDkk: number;
  };
  readonly quietDiagnostic: BrainQuietDiagnostic;
}

export interface BrainControl {
  read(signal: AbortSignal): Promise<BrainStatus>;
  write(enabled: boolean, signal: AbortSignal): Promise<BrainStatus>;
}

export function createBrainControl(options: {
  readonly onSwitchChanged?: () => void;
  readonly owner: string;
  readonly store: Pick<PiStore, 'readBrainSwitch' | 'writeBrainSwitch' | 'spendSince' | 'lastTurn' | 'messagesSince'> & Partial<Pick<PiStore, 'recentTurns'>>;
  readonly proactive: Pick<ProactiveStore, 'settings' | 'spend'> & Partial<Pick<ProactiveStore, 'sources'>>;
  readonly now: () => Date;
  readonly situation: PiSituationService;
  readonly wakePreflightDkk?: () => number | null | Promise<number | null>;
  readonly watchesReadable?: (signal: AbortSignal) => Promise<boolean>;
  readonly lastReflection?: () => Promise<ProfileReflectionStatus | null>;
  /** Present once the brain is wired; its wake is called when the owner turns the switch on. */
  readonly brain: () => {
    wake(): void;
    readonly pendingLogs: number;
    readonly lastTick: BrainTickRecord | null;
    lastDigest?: () => Promise<DigestDecision | null>;
    lastOutreach?: () => Promise<BackgroundOutreachDecision | null>;
    readonly nextDueAt: Date | null;
    status(): Promise<PiBackgroundSlotStatus>;
  } | undefined;
}): BrainControl {
  async function read(signal: AbortSignal): Promise<BrainStatus> {
    const now = options.now();
    const brain = options.brain();
    const dayStart = copenhagenDayStart(now);
    const [state, settings, spent, reported, month, ledgerToday, last, today, situation, currentSlots, digest, outreach, reflection, readable, sourceStatuses, recentTurns] = await Promise.all([
      options.store.readBrainSwitch(options.owner, signal),
      options.proactive.settings.read(),
      options.proactive.spend.monthTotal(monthKey(now)),
      options.proactive.spend.monthTotal(monthKey(now), 'reported'),
      options.store.spendSince(copenhagenDateStart(`${monthKey(now)}-01`), brainTurnKinds, signal),
      options.store.spendSince(dayStart, brainTurnKinds, signal),
      options.store.lastTurn(brainTurnKinds, signal),
      options.store.messagesSince(dayStart, signal, options.owner),
      options.situation.read(signal),
      brain?.status(),
      brain?.lastDigest?.() ?? Promise.resolve(null),
      brain?.lastOutreach?.() ?? Promise.resolve(null),
      options.lastReflection?.().catch(() => null) ?? Promise.resolve(null),
      options.watchesReadable?.(signal),
      options.proactive.sources?.list().catch(() => []) ?? Promise.resolve([]),
      options.store.recentTurns?.(20, brainTurnKinds, signal).catch(() => []) ?? Promise.resolve([]),
    ]);
    const slots = currentSlots ?? {
      used: 0, allowed: settings.backgroundTurnsPerDay, remaining: settings.backgroundTurnsPerDay,
      lastAt: null, lastActivationType: null, nextAllowedAt: null, quiet: false, day: null,
      queue: { pending: 0, leased: 0, retrying: 0 },
    };
    const budgetLimit = effectiveProactiveBudget(settings.monthlyBudgetDkk);
    const currentBudgetState = budgetState(budgetLimit, spent);
    const verifiedPreflightDkk = options.wakePreflightDkk
      ? await options.wakePreflightDkk()
      : PI_WAKE_PREFLIGHT_DKK;
    const lastWake = last ? {
      at: last.at.toISOString(), totalMs: last.totalMs, inputTokens: last.inputTokens, cachedTokens: last.cachedTokens,
      outputTokens: last.outputTokens, costDkk: last.costDkk, costStatus: piTurnCostStatus(last), outcome: last.outcome,
    } : null;
    const lastTick = brain?.lastTick ? { at: brain.lastTick.at.toISOString(), outcome: brain.lastTick.outcome } : null;
    const lastDigest = digest ? { ...digest, at: digest.at.toISOString() } : null;
    const lastOutreach = outreach && (!last || outreach.at >= last.at)
      ? { ...outreach, at: outreach.at.toISOString() } : null;
    const lastSuccessfulBrainTurn = recentTurns.find((turn) => brainTurnKinds.includes(turn.kind) && turn.outcome === 'ok');
    const lastSuccessfulWakeAt = lastWake?.outcome === 'ok'
      ? lastWake.at
      : lastSuccessfulBrainTurn?.at.toISOString() ?? null;
    const quietDiagnostic = classifyBrainQuietDiagnostic({
      available: brain !== undefined,
      enabled: state.enabled,
      paused: settings.paused,
      budgetState: currentBudgetState,
      slotsRemaining: slots.remaining,
      slotsQuiet: slots.quiet,
      lastTick,
      lastWake,
      lastSuccessfulWakeAt,
      lastOutreach,
      lastDigest,
      lastUrgentSpacingBypass: slots.lastUrgentSpacingBypass ?? null,
      situation,
      sources: sourceStatuses,
    });
    return {
      available: brain !== undefined, enabled: state.enabled, updatedAt: state.updatedAt?.toISOString() ?? null, paused: settings.paused,
      budget: {
        limitDkk: budgetLimit,
        spentDkk: Number(reported.toFixed(4)),
        state: currentBudgetState,
      },
      month: { wakes: month.turns, costDkk: Number(month.costDkk.toFixed(4)) },
      today: {
        messages: today.count, usedTurns: slots.used, allowedTurns: slots.allowed,
        wakes: ledgerToday.turns, costDkk: Number(ledgerToday.costDkk.toFixed(4)),
      },
      lastWake,
      lastTick,
      lastDigest,
      lastOutreach,
      lastReflection: reflection ? { ...reflection, at: reflection.at.toISOString() } : null,
      nextDueAt: brain?.nextDueAt?.toISOString() ?? null,
      logPending: brain?.pendingLogs ?? 0,
      ...(readable === false ? { watchWarning: 'I cannot read my current questions. Other checks continue while watch changes are paused.' } : {}),
      slots,
      situation: {
        revision: situation.revision,
        asOf: situation.asOf,
        updatedAt: situation.updatedAt,
        staleSources: situation.staleSources,
        missingSources: situation.missingSources,
        disabledSources: situation.disabledSources,
      },
      cost: {
        coldSweepMinDkk: 0.14,
        coldSweepMaxDkk: 0.28,
        representativeToolTurnDkk: 0.17,
        preflightWorstCaseDkk: verifiedPreflightDkk ?? PI_WAKE_PREFLIGHT_DKK,
        ...(verifiedPreflightDkk === null ? { pricingStatus: 'unverified' as const } : {}),
        estimatedDayMinDkk: Number((slots.allowed * 0.14).toFixed(2)),
        estimatedDayMaxDkk: Number((slots.allowed * 0.28).toFixed(2)),
        estimatedThirtyDayMinDkk: Number((slots.allowed * 0.14 * 30).toFixed(2)),
        estimatedThirtyDayMaxDkk: Math.min(budgetLimit, Number((slots.allowed * 0.28 * 30).toFixed(2))),
      },
      quietDiagnostic,
    };
  }
  return {
    read,
    async write(enabled, signal) {
      await options.store.writeBrainSwitch(options.owner, enabled, options.now(), signal);
      options.onSwitchChanged?.();
      if (enabled) options.brain()?.wake();
      return read(signal);
    },
  };
}
