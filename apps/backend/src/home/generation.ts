import { settlementCeiling } from '../core/usage-pricing.js';
import { randomUUID } from 'node:crypto';
import type { HomeBriefingStatus } from '@jarvis/contracts';
import {
  homeWindow, homeWindowStarts, type BriefingAssessment, type BriefingPlan, type BriefingTrigger, type HomeBriefingService,
  type HomePublication,
} from './briefing.js';
import { canRunWithinBudget, effectiveProactiveBudget } from '../proactive/budget.js';
import { nextReleaseAt, releasedBy } from '../proactive/pacing.js';
import type { ProactiveStore } from '../proactive/store.js';
import { dayKey, monthKey, nextCopenhagenDayStart, resolveCopenhagenLocalInstant } from '../proactive/time.js';
import type { StopReport } from '../core/owner-work.js';

/*
 * When PI looks at Home.
 *
 * PI writes every Home assessment. A wake that reviews something else can publish one on the way; this schedules a look made
 * only for Home for the planned windows, material changes, expiry and Dan's refresh when no wake has covered them.
 * briefing.plan builds the assessment and stampsFor checks every card, the same on both. A look's spend is recorded as kind
 * 'home': it counts toward the shared monthly cap and never toward the daily wake allowance. The worst case of an in-flight
 * look is held in the run row, which wake admission reads under the same applock, so a sublimit and the shared cap cannot be
 * overspent by a race.
 */

export const nilRevision = '00000000-0000-0000-0000-000000000000';
export const homeLeaseMs = 5 * 60_000;
export const homeRunsPerDay = 8;
export const homeFailureBlock = 3;
/** The smallest amount the ledger can hold (four decimals). Any real call costs at least this much. */
const minimumChargeDkk = 0.0001;
const warmMs = 10 * 60_000;

export type HomeOutcome = 'published' | 'empty' | 'failed' | 'superseded' | 'skipped' | 'reclaimed';
export type HomeRun = {
  runId: string | null;
  trigger: BriefingTrigger | null;
  leaseUntil: number | null;
  reservedDkk: number;
  monthKey: string | null;
  attemptedAt: number | null;
  outcome: HomeOutcome | null;
  outcomeAt: number | null;
  failures: number;
  retryAt: number | null;
  failedBasis: string | null;
  dayKey: string | null;
  runsToday: number;
};
export const idleRun: HomeRun = {
  runId: null, trigger: null, leaseUntil: null, reservedDkk: 0, monthKey: null, attemptedAt: null, outcome: null,
  outcomeAt: null, failures: 0, retryAt: null, failedBasis: null, dayKey: null, runsToday: 0,
};
export type HomeSettings = { revision: string; monthlyCeilingDkk: number | null };
export type HomeLedger = {
  budgetLimitDkk: number;
  paused: boolean;
  /** Everything spent this month, whatever its kind. */
  sharedSpentDkk: number;
  homeSpentDkk: number;
  /**
   * The part of `homeSpentDkk` that is a hold, not a billed amount: a request whose outcome is unknown is charged at its
   * reserved worst case with no token counts, so such rows have zero tokens. It counts against the caps, never as cost.
   */
  homeHeldDkk: number;
  /** Reservations held by PI batches. Home's own reservation is in the run row. */
  otherReservedDkk: number;
};
export type HomeSpend = {
  runId: string; month: string; inputTokens: number; outputTokens: number; estimatedDkk: number; createdAt: Date;
};
/** One locked unit of work. The SQL backend holds the owner's background applock for it; the memory backend a mutex. */
export interface HomeTx {
  run(): Promise<HomeRun>;
  saveRun(run: HomeRun): Promise<void>;
  settings(): Promise<HomeSettings>;
  ledger(month: string): Promise<HomeLedger>;
  /** Idempotent per run id: a replay never records a second charge. */
  recordSpend(spend: HomeSpend): Promise<void>;
}
export interface HomeBackend {
  transact<T>(work: (tx: HomeTx) => Promise<T>, signal: AbortSignal): Promise<T>;
  /** Unlocked read for status and prechecks. */
  peek(month: string, signal: AbortSignal): Promise<{ run: HomeRun; settings: HomeSettings; ledger: HomeLedger }>;
  /** Compare-and-set on the settings revision. */
  patchSettings(expectedRevision: string, monthlyCeilingDkk: number | null, signal: AbortSignal): Promise<HomeSettings | 'conflict'>;
}

export type HomeRefusal = 'running' | 'paused' | 'disabled' | 'backoff' | 'daily_cap' | 'paced' | 'budget' | 'ceiling';
export type ClaimInput = {
  runId: string; trigger: BriefingTrigger; basis: string; now: Date; worstCaseDkk: number;
  /** The first refresh a planned window asks for. Other automatic runs follow the day's pace. */
  planned?: boolean;
};
export type ClaimResult = { ok: true } | { ok: false; reason: HomeRefusal; retryAt?: number };
export type SettleInput = {
  runId: string; now: Date; outcome: Exclude<HomeOutcome, 'reclaimed'>; basis: string;
  /** Only when a request left the process. Undefined means nothing was spent. */
  spend?: { inputTokens: number; outputTokens: number; costDkk: number };
};

const round4 = (value: number) => Math.round(value * 1e4) / 1e4;
export const backoffMs = (failures: number) =>
  failures <= 1 ? 15 * 60_000 : failures === 2 ? 60 * 60_000 : 4 * 60 * 60_000;

/** Automatic runs a day. One of `homeRunsPerDay` is always left for Dan's own refresh. */
const automaticRuns = homeRunsPerDay - 1;
/** Automatic runs beyond one per planned window; these are spread over the day. */
const spreadRuns = automaticRuns - homeWindowStarts.length;

/** When the next planned window opens after `at`. */
const nextWindowAt = (at: Date): number =>
  homeWindowStarts.map(start => resolveCopenhagenLocalInstant(dayKey(at), start).getTime()).find(open => open > at.getTime()) ??
  resolveCopenhagenLocalInstant(dayKey(nextCopenhagenDayStart(at)), homeWindowStarts[0]).getTime();

/**
 * Keeps a changing night from spending the day. Each planned window gets its first refresh at once and adds one run when it
 * opens; the rest follow the day's pace. A failed window refresh keeps its place for the backoff retry.
 */
function pace(run: HomeRun, at: Date, planned: boolean): { reason: 'paced'; retryAt: number } | undefined {
  const used = run.dayKey === dayKey(at) ? run.runsToday : 0;
  const tried = run.attemptedAt !== null && homeWindow(new Date(run.attemptedAt)) === homeWindow(at) &&
    run.outcome !== 'failed' && run.outcome !== 'reclaimed';
  const morning = homeWindowStarts[0];
  const opens = homeWindowStarts.map(start => resolveCopenhagenLocalInstant(dayKey(at), start).getTime());
  const opened = opens.filter(open => open <= at.getTime()).length;
  if (used < (planned && !tried ? automaticRuns : opened + releasedBy(spreadRuns, at, morning))) return undefined;
  return { reason: 'paced', retryAt: Math.min(nextWindowAt(at), nextReleaseAt(spreadRuns, used - opened, at, morning).getTime()) };
}

/** The one admission rule, used to claim a run and to describe one read-only. */
export function admit(
  input: {
    run: HomeRun; settings: HomeSettings; ledger: HomeLedger; at: Date; manual: boolean; basis?: string; worstCaseDkk: number;
    /** Set when claiming an automatic run; a status read leaves it out, so waiting for the pace never shows as a problem. */
    pacing?: { planned: boolean };
  },
): { reason: HomeRefusal; retryAt?: number } | undefined {
  const { run, settings, ledger, manual } = input;
  const worstCaseDkk = settlementCeiling(input.worstCaseDkk);
  const at = input.at.getTime();
  if (run.runId && run.leaseUntil !== null && run.leaseUntil > at) return { reason: 'running' };
  if (ledger.paused) return { reason: 'paused' };
  if (settings.monthlyCeilingDkk === 0) return { reason: 'disabled' };
  if (!manual) {
    if (run.retryAt !== null && run.retryAt > at) return { reason: 'backoff', retryAt: run.retryAt };
    if (run.failures >= homeFailureBlock && input.basis !== undefined && run.failedBasis === input.basis) {
      return { reason: 'backoff' };
    }
  }
  if (run.dayKey === dayKey(input.at) && run.runsToday >= homeRunsPerDay) return { reason: 'daily_cap' };
  const waiting = !manual && input.pacing ? pace(run, input.at, input.pacing.planned) : undefined;
  if (waiting) return waiting;
  // PI holds have six decimal places, even though Home's own charges have four.
  if (!canRunWithinBudget(ledger.budgetLimitDkk, ledger.sharedSpentDkk + ledger.otherReservedDkk + run.reservedDkk, worstCaseDkk)) {
    return { reason: 'budget' };
  }
  if (settings.monthlyCeilingDkk !== null &&
      round4(ledger.homeSpentDkk + run.reservedDkk + worstCaseDkk) > settings.monthlyCeilingDkk) return { reason: 'ceiling' };
  return undefined;
}

export interface HomeGenerationStore {
  peek: HomeBackend['peek'];
  patchSettings: HomeBackend['patchSettings'];
  claim(input: ClaimInput, signal: AbortSignal): Promise<ClaimResult>;
  /** Raises a run's reservation to `totalDkk` under the same caps as its claim. False when they cannot cover it. */
  authorize(input: { runId: string; totalDkk: number; now: Date }, signal: AbortSignal): Promise<boolean>;
  settle(input: SettleInput, signal: AbortSignal): Promise<'settled' | 'lost'>;
}

export function createHomeGenerationStore(backend: HomeBackend): HomeGenerationStore {
  return {
    peek: backend.peek,
    patchSettings: backend.patchSettings,
    authorize: (input, signal) => backend.transact(async tx => {
      const run = await tx.run();
      if (run.runId !== input.runId) return false;
      const total = settlementCeiling(input.totalDkk);
      if (total <= run.reservedDkk) return true;
      const settings = await tx.settings();
      const ledger = await tx.ledger(run.monthKey ?? monthKey(input.now));
      if (ledger.paused || settings.monthlyCeilingDkk === 0 ||
          !canRunWithinBudget(ledger.budgetLimitDkk, ledger.sharedSpentDkk + ledger.otherReservedDkk, total) ||
          (settings.monthlyCeilingDkk !== null && round4(ledger.homeSpentDkk + total) > settings.monthlyCeilingDkk)) return false;
      await tx.saveRun({ ...run, reservedDkk: total });
      return true;
    }, signal),
    claim: (input, signal) => backend.transact(async tx => {
      const at = input.now.getTime();
      const month = monthKey(input.now);
      // Lock order, shared with PI wake admission: the cap's tables (settings, batches, spend) before this owner's run row.
      // The run row is only written under the owner's applock, so reading it first takes no lock.
      let run = await tx.run();
      const settings = await tx.settings();
      let ledger = await tx.ledger(month);
      if (run.runId && run.leaseUntil !== null && run.leaseUntil <= at) {
        // The owner of an expired lease died or stalled after reserving. Charge what it held, once, and back off.
        const charge = run.reservedDkk;
        await tx.recordSpend({
          runId: run.runId, month: run.monthKey ?? month, inputTokens: 0, outputTokens: 0,
          estimatedDkk: charge, createdAt: input.now,
        });
        // The ledger was read before the charge, so add it when it falls in this month.
        if ((run.monthKey ?? month) === month) {
          ledger = {
            ...ledger, sharedSpentDkk: ledger.sharedSpentDkk + charge, homeSpentDkk: round4(ledger.homeSpentDkk + charge),
            homeHeldDkk: round4(ledger.homeHeldDkk + charge),
          };
        }
        const failures = run.failures + 1;
        run = { ...run, runId: null, leaseUntil: null, reservedDkk: 0, outcome: 'reclaimed', outcomeAt: at,
          failures, retryAt: at + backoffMs(failures) };
        await tx.saveRun(run);
      }
      const manual = input.trigger === 'manual';
      const refusal = admit({
        run, settings, ledger, at: input.now, manual, basis: input.basis, worstCaseDkk: input.worstCaseDkk,
        pacing: { planned: input.planned === true },
      });
      if (refusal) return { ok: false, reason: refusal.reason, ...(refusal.retryAt === undefined ? {} : { retryAt: refusal.retryAt }) };
      const today = dayKey(input.now);
      await tx.saveRun({
        ...run, runId: input.runId, trigger: input.trigger, leaseUntil: at + homeLeaseMs, reservedDkk: settlementCeiling(input.worstCaseDkk),
        monthKey: month, attemptedAt: at, dayKey: today, runsToday: (run.dayKey === today ? run.runsToday : 0) + 1,
      });
      return { ok: true };
    }, signal),
    settle: (input, signal) => backend.transact(async tx => {
      const run = await tx.run();
      // Another replica reclaimed the lease and already charged the reservation. Do not charge again.
      if (run.runId !== input.runId) return 'lost';
      const at = input.now.getTime();
      if (input.spend) {
        await tx.recordSpend({
          runId: input.runId, month: run.monthKey ?? monthKey(input.now), inputTokens: input.spend.inputTokens,
          outputTokens: input.spend.outputTokens, estimatedDkk: round4(input.spend.costDkk), createdAt: input.now,
        });
      }
      const failed = input.outcome === 'failed';
      const healthy = input.outcome === 'published' || input.outcome === 'empty';
      const failures = failed ? run.failures + 1 : healthy ? 0 : run.failures;
      await tx.saveRun({
        ...run, runId: null, leaseUntil: null, reservedDkk: 0, outcome: input.outcome, outcomeAt: at, failures,
        retryAt: failed ? at + backoffMs(failures) : healthy ? null : run.retryAt,
        failedBasis: failed ? input.basis : healthy ? null : run.failedBasis,
      });
      return 'settled';
    }, signal),
  };
}

/** Home settings and run state in memory, with spend in the ProactiveStore. For tests and the no-database runtime. */
export function createMemoryHomeBackend(proactive: ProactiveStore): HomeBackend {
  let run = idleRun;
  let settings: HomeSettings = { revision: nilRevision, monthlyCeilingDkk: null };
  let queue: Promise<unknown> = Promise.resolve();
  const held = new Map<string, number>();
  const ledger = async (month: string): Promise<HomeLedger> => {
    const current = await proactive.settings.read();
    return {
      budgetLimitDkk: effectiveProactiveBudget(current.monthlyBudgetDkk), paused: current.paused,
      sharedSpentDkk: await proactive.spend.monthTotal(month), homeSpentDkk: await proactive.spend.monthTotalOfKind(month, 'home'),
      homeHeldDkk: held.get(month) ?? 0,
      otherReservedDkk: 0,
    };
  };
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };
  const spent = new Set<string>();
  return {
    transact: (work) => exclusive(() => work({
      run: async () => run, saveRun: async next => { run = next; }, settings: async () => settings, ledger,
      recordSpend: async spend => {
        if (spent.has(spend.runId)) return;
        spent.add(spend.runId);
        if (spend.inputTokens === 0 && spend.outputTokens === 0) held.set(spend.month, (held.get(spend.month) ?? 0) + spend.estimatedDkk);
        await proactive.spend.record({ ...spend, kind: 'home' });
      },
    })),
    peek: async month => ({ run, settings, ledger: await ledger(month) }),
    patchSettings: (expected, ceiling) => exclusive(async () => {
      if (settings.revision !== expected) return 'conflict' as const;
      settings = { revision: randomUUID(), monthlyCeilingDkk: ceiling };
      return settings;
    }),
  };
}

export type HomeDispatch = 'none' | 'sent' | 'unknown' | 'rejected';
export type HomeLookResult = {
  /**
   * none: nothing left the process, so nothing was billed. rejected: the service refused the request outright (401, 403 or
   * 429) and runs nothing for such a response, so nothing was billed either. sent: a response came back, which may have
   * been billed. unknown: a request was started and its fate is not known (failure or abort after dispatch). Both sent and
   * unknown without observed usage keep the hold; none and rejected release it.
   */
  dispatch: HomeDispatch;
  usage?: { inputTokens: number; outputTokens: number; costDkk: number };
  /** What became of the cards PI staged; absent when it staged none. */
  publication?: HomePublication;
  /** A fixed word for the log when nothing was published. */
  reason?: string;
};
/** The price ceiling of one look before its first request. The look asks for more before a larger request. */
export type HomeQuote = { readonly worstCaseDkk: number };
export type HomeLook = {
  runId: string;
  trigger: BriefingTrigger;
  assessment: BriefingAssessment;
  quote: HomeQuote;
  /** Raises the reservation to this total under the caps; false when they cannot cover it. */
  authorize(totalDkk: number): Promise<boolean>;
  holdsLease(): Promise<boolean>;
};
/** PI, asked for one look made only for Home. */
export interface HomeModel {
  /** True while a brain wake runs; it may write Home itself, so a second paid look would duplicate it. */
  busy(): boolean;
  /** unavailable: no priced model or PI's route is blocked. */
  quote(signal: AbortSignal): Promise<HomeQuote | 'unavailable'>;
  look(input: HomeLook, signal: AbortSignal): Promise<HomeLookResult>;
}

type Logger = { info(fields: Record<string, unknown>, message: string): void; warn(fields: Record<string, unknown>, message: string): void };
export type HomeGeneratorOptions = {
  briefing: Pick<HomeBriefingService, 'plan' | 'inspect' | 'clearRequest'>;
  store: HomeGenerationStore;
  model: HomeModel;
  now(): Date;
  log?: Logger;
  tickMs?: number;
  runId?: () => string;
};
export type HomeTickResult =
  | { result: 'skipped'; reason: string }
  | { result: 'refused'; reason: HomeRefusal }
  | { result: 'empty' | 'published' | 'superseded' | 'skipped_stale' | 'failed'; trigger: BriefingTrigger; reason?: string }
  | { result: 'busy' };

/** Longer than PI's wake deadline, shorter than the run lease. */
const lookTimeoutMs = 240_000;

export function createHomeGenerator(options: HomeGeneratorOptions) {
  const { briefing, store, model, now } = options;
  const log = options.log;
  const tickMs = options.tickMs ?? 60_000;
  const newRunId = options.runId ?? randomUUID;
  let running = false;
  let nudged = false;
  let looking = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  // Price ceiling of one look; unknown until PI has been asked, never assumed to be zero.
  let probe: { dkk: number; at: number } | undefined;
  let modelMissing = false;
  // Per replica and in memory only: avoids a locked claim every tick while something known blocks a run.
  let hold: { basis: string; until: number } | undefined;
  let faultUntil = 0;
  let lastLogged = '';
  let last: HomeTickResult | undefined;
  let lastStatus: HomeBriefingStatus | undefined;
  // The pass under way, which Dan's "Stop" can reach (#2762).
  let current: Pass | undefined;
  interface Pass { readonly stop: AbortController; working: boolean; published: boolean; readonly ended: Promise<void> }

  const note = (fields: Record<string, unknown>, level: 'info' | 'warn' = 'info') => {
    const key = JSON.stringify(fields);
    if (key === lastLogged) return;
    lastLogged = key;
    log?.[level](fields, 'home.generation');
  };

  /** Learns what a look would cost, so a status or precheck never assumes it is free. */
  async function warm(signal: AbortSignal): Promise<void> {
    if (probe && now().getTime() - probe.at < warmMs) return;
    const quote = await model.quote(signal);
    if (quote === 'unavailable') {
      modelMissing = true;
      probe = undefined;
      return;
    }
    modelMissing = false;
    probe = { dkk: settlementCeiling(quote.worstCaseDkk), at: now().getTime() };
  }

  async function run(signal: AbortSignal, pass: Pass): Promise<HomeTickResult> {
    const stopped = () => pass.stop.signal.aborted;
    const plan = await briefing.plan(signal);
    if (plan.kind === 'skip') {
      note({ result: 'skipped', reason: plan.reason });
      return { result: 'skipped', reason: plan.reason };
    }
    const at = now();
    const manual = plan.trigger === 'manual';
    if (!manual && hold && hold.basis === plan.basis && hold.until > at.getTime()) {
      return { result: 'skipped', reason: 'held' };
    }
    // What Dan stopped is not run again: his request is closed, and unchanged material waits for the next planned window.
    const drop = async (costDkk = 0): Promise<HomeTickResult> => {
      if (manual) await briefing.clearRequest(plan.requestedAt, AbortSignal.timeout(10_000)).catch(() => false);
      hold = { basis: plan.basis, until: nextWindowAt(at) };
      note({ result: 'skipped', reason: 'owner_stopped', trigger: plan.trigger, costDkk: round4(costDkk) });
      return { result: 'skipped', reason: 'owner_stopped' };
    };
    if (stopped()) return drop();
    if (plan.kind === 'empty') {
      // Nothing to say is a fact, not a failure, and costs nothing: no model call and no reservation.
      pass.working = true;
      const published = await plan.assessment.publish(AbortSignal.timeout(20_000));
      pass.published ||= published === 'published';
      note({ result: published === 'published' ? 'empty' : published, trigger: plan.trigger });
      return published === 'published'
        ? { result: 'empty', trigger: plan.trigger }
        : { result: published === 'superseded' ? 'superseded' : 'skipped_stale', trigger: plan.trigger };
    }
    if (model.busy()) {
      note({ result: 'skipped', reason: 'wake_running' });
      return { result: 'skipped', reason: 'wake_running' };
    }
    // Set before the next await, so a wake that starts now is not invited to write Home a second time.
    looking = true;
    try { return await look(plan, at, manual, signal, pass, drop); }
    finally { looking = false; }
  }

  async function look(
    plan: Extract<BriefingPlan, { assessment: BriefingAssessment }>, at: Date, manual: boolean, signal: AbortSignal,
    pass: Pass, drop: (costDkk?: number) => Promise<HomeTickResult>,
  ): Promise<HomeTickResult> {
    const stopped = () => pass.stop.signal.aborted;
    const owned = AbortSignal.any([signal, pass.stop.signal]);
    const quote = await model.quote(owned).catch((error: unknown) => {
      if (stopped()) return undefined;
      throw error;
    });
    if (quote === undefined || stopped()) return drop();
    modelMissing = quote === 'unavailable';
    if (quote === 'unavailable') {
      note({ result: 'skipped', reason: 'model_unavailable' }, 'warn');
      return { result: 'skipped', reason: 'model_unavailable' };
    }
    let reservedDkk = settlementCeiling(quote.worstCaseDkk);
    const runId = newRunId();
    const claim = await store.claim(
      { runId, trigger: plan.trigger, planned: plan.planned, basis: plan.basis, now: at, worstCaseDkk: reservedDkk }, signal);
    if (!claim.ok) {
      if (claim.reason !== 'running') {
        hold = { basis: plan.basis, until: claim.retryAt ?? at.getTime() + 10 * 60_000 };
        // A manual request that cannot run is answered by the status, not left pending to be retried every tick.
        if (manual) await briefing.clearRequest(plan.requestedAt, signal);
      }
      note({ result: 'refused', reason: claim.reason, trigger: plan.trigger });
      return { result: 'refused', reason: claim.reason };
    }
    pass.working = true;
    hold = undefined;
    let outcome: SettleInput['outcome'] = 'failed';
    let reason: string;
    let spend: SettleInput['spend'];
    try {
      // The plan may be older than the claim: another replica or PI can have published in between. Check again
      // under the lease and before any request is made, so a superseded plan never costs a second paid call.
      if (!await plan.assessment.current(AbortSignal.timeout(20_000))) {
        outcome = 'skipped';
        reason = 'stale_before_dispatch';
      } else if (stopped()) {
        reason = 'owner_stopped';
      } else {
        const callSignal = AbortSignal.any([owned, AbortSignal.timeout(lookTimeoutMs)]);
        let result: HomeLookResult;
        try {
          result = await model.look({
            runId, trigger: plan.trigger, assessment: plan.assessment, quote,
            async authorize(totalDkk) {
              const allowed = await store.authorize({ runId, totalDkk, now: now() }, callSignal);
              if (allowed) reservedDkk = Math.max(reservedDkk, settlementCeiling(totalDkk));
              return allowed;
            },
            // Its own signal: a look that runs out of time still settles cleanly instead of failing this check.
            holdsLease: async () => (await store.peek(monthKey(now()), AbortSignal.timeout(10_000))).run.runId === runId,
          }, callSignal);
        } catch {
          // A port that throws cannot say what it sent; treat it as possibly sent.
          result = { dispatch: 'unknown' };
        }
        if (result.usage) spend = result.usage;
        // No usage observed but a request may have been billed: keep the reservation as a hold, without token counts.
        else if (result.dispatch === 'sent' || result.dispatch === 'unknown') spend = { inputTokens: 0, outputTokens: 0, costDkk: reservedDkk };
        if (result.publication === 'published' || result.publication === 'superseded') {
          outcome = result.publication;
          pass.published ||= result.publication === 'published';
          reason = result.publication;
        } else if (stopped()) {
          reason = 'owner_stopped';
        } else {
          reason = result.reason ?? (result.dispatch === 'none' ? 'not_dispatched' : result.dispatch === 'rejected' ? 'rejected'
            : result.dispatch === 'unknown' ? 'dispatch_unknown' : 'no_result');
        }
      }
    } catch {
      reason = 'error';
    } finally {
      // A run Dan stopped is neither a success nor a failure to back off from; its spend is still recorded.
      if (stopped() && outcome !== 'published') outcome = 'skipped';
      const settleSignal = AbortSignal.timeout(10_000);
      const settled = await store.settle({ runId, now: now(), outcome, basis: plan.basis, ...(spend ? { spend } : {}) }, settleSignal);
      if (settled === 'lost') note({ result: 'lost_lease', trigger: plan.trigger }, 'warn');
    }
    if (stopped() && outcome !== 'published') return drop(spend?.costDkk);
    if (outcome === 'failed' && manual) await briefing.clearRequest(plan.requestedAt, AbortSignal.timeout(10_000)).catch(() => false);
    note({ result: outcome, reason, trigger: plan.trigger, costDkk: round4(spend?.costDkk ?? 0) }, outcome === 'failed' ? 'warn' : 'info');
    if (outcome === 'published') return { result: 'published', trigger: plan.trigger };
    if (outcome === 'superseded') return { result: 'superseded', trigger: plan.trigger };
    if (outcome === 'skipped') return { result: 'skipped_stale', trigger: plan.trigger };
    return { result: 'failed', trigger: plan.trigger, reason };
  }

  /** One pass. Never throws and never overlaps itself in this process; replicas are serialized by the run lease. */
  async function tick(): Promise<HomeTickResult> {
    if (running) { nudged = true; return { result: 'busy' }; }
    if (faultUntil > now().getTime()) return { result: 'skipped', reason: 'fault_backoff' };
    running = true;
    let end!: () => void;
    const pass: Pass = {
      stop: new AbortController(), working: false, published: false, ended: new Promise<void>(done => { end = done; }),
    };
    current = pass;
    try {
      do {
        nudged = false;
        try {
          last = await run(AbortSignal.timeout(homeLeaseMs - 20_000), pass);
        } catch (error) {
          faultUntil = now().getTime() + 5 * 60_000;
          last = { result: 'skipped', reason: 'error' };
          note({ result: 'error', reason: error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'internal' }, 'warn');
          break;
        }
        // A request that arrived mid-pass is answered at once, but only when this pass did real work.
      } while (nudged && !pass.stop.signal.aborted && last.result !== 'skipped' && last.result !== 'refused');
      return last!;
    } finally {
      running = false;
      current = undefined;
      end();
      // A request made while a stopped pass was ending is new work.
      if (pass.stop.signal.aborted && nudged) { nudged = false; void tick(); }
    }
  }

  function describe(
    inspection: Awaited<ReturnType<HomeGeneratorOptions['briefing']['inspect']>>,
    peek: Awaited<ReturnType<HomeGenerationStore['peek']>>, at: Date,
  ): HomeBriefingStatus {
    const { run: state, settings, ledger } = peek;
    // Only observed usage is spent. A hold for an unknown outcome is shown as reserved: it limits the caps but was not billed.
    const base = {
      assessment: inspection.assessment, generatedAt: inspection.generatedAt, revision: settings.revision,
      monthlyCeilingDkk: settings.monthlyCeilingDkk, spentDkk: round4(Math.max(0, ledger.homeSpentDkk - ledger.homeHeldDkk)),
      reservedDkk: round4(state.reservedDkk + ledger.homeHeldDkk),
    };
    const status = (run: HomeBriefingStatus['run'], retryAfterSeconds: number | null = null): HomeBriefingStatus =>
      ({ ...base, run, retryAfterSeconds });
    if (inspection.blocked) return status(inspection.blocked);
    const atMs = at.getTime();
    // Pause outranks everything, including a run that was already admitted: its result will not be published.
    if (ledger.paused) return status('paused');
    // An admitted run is running even when its own reservation is what exhausts the budget.
    if (state.runId && state.leaseUntil !== null && state.leaseUntil > atMs) return status('running');
    // A source that is stale, or whose text has not arrived since the process started, cannot be called quiet.
    if (inspection.waiting || inspection.starved || ((modelMissing || !probe) && inspection.queued)) return status('unavailable');
    const refusal = admit({ run: state, settings, ledger, at, manual: inspection.queued, worstCaseDkk: probe?.dkk ?? minimumChargeDkk });
    if (refusal?.reason === 'backoff') {
      return status('failed', refusal.retryAt === undefined ? null : Math.max(1, Math.ceil((refusal.retryAt - atMs) / 1000)));
    }
    if (refusal) return status('budget');
    if (inspection.queued) return status('queued');
    if (state.failures >= homeFailureBlock && state.outcome === 'failed') return status('failed');
    return status('idle');
  }

  return {
    tick,
    /** True while a look made only for Home runs. */
    looking: () => looking,
    /** Ask for a pass now, e.g. after a manual request. Returns at once. */
    wake() { void tick(); },
    start() {
      if (timer) return;
      timer = setInterval(() => { void tick(); }, tickMs);
      timer.unref();
      void tick();
    },
    stop() { if (timer) clearInterval(timer); timer = undefined; },
    /** Dan's "Stop" (#2762): ends the run under way before it publishes. A publish already under way completes. */
    async stopRunning(): Promise<StopReport> {
      const pass = current;
      if (!pass || pass.stop.signal.aborted) return 0;
      pass.stop.abort();
      await pass.ended;
      if (!pass.working) return 0;
      return pass.published ? { stopped: 0, partial: 1 } : 1;
    },
    /** Read-only precheck for a manual request. Never calls a model. */
    async admission(at: Date): Promise<'ok' | 'budget' | 'unavailable'> {
      const signal = AbortSignal.timeout(5000);
      // Cold start: ask the model what a run could cost before answering, rather than treating it as free.
      await warm(signal).catch(() => undefined);
      if (modelMissing || !probe) return 'unavailable';
      const peek = await store.peek(monthKey(at), signal);
      const refusal = admit({ run: peek.run, settings: peek.settings, ledger: peek.ledger, at, manual: true, worstCaseDkk: probe.dkk });
      return !refusal || refusal.reason === 'running' || refusal.reason === 'paused' ? 'ok' : 'budget';
    },
    async status(signal: AbortSignal): Promise<HomeBriefingStatus> {
      const at = now();
      try {
        await warm(signal).catch(() => undefined);
        const [inspection, peek] = await Promise.all([briefing.inspect(signal), store.peek(monthKey(at), signal)]);
        const described = describe(inspection, peek, at);
        lastStatus = described;
        return described;
      } catch (error) {
        // State could not be read: say so with what was last known on this replica, never a guess of "never".
        if (!lastStatus) throw error;
        return { ...lastStatus, run: 'unavailable', retryAfterSeconds: null, monthlyCeilingDkk: null, spentDkk: null, reservedDkk: null };
      }
    },
    async patchSettings(expectedRevision: string, monthlyCeilingDkk: number | null, signal: AbortSignal) {
      const result = await store.patchSettings(expectedRevision, monthlyCeilingDkk, signal);
      hold = undefined;
      if (result !== 'conflict' && monthlyCeilingDkk !== 0) void tick();
      return result;
    },
    lastResult: () => last,
  };
}
export type HomeGenerator = ReturnType<typeof createHomeGenerator>;
