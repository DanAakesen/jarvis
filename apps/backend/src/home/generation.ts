import { randomUUID } from 'node:crypto';
import type { HomeBriefingStatus } from '@jarvis/contracts';
import type { BriefingTrigger, HomeBriefingService } from './briefing.js';
import { effectiveProactiveBudget } from '../proactive/budget.js';
import type { ProactiveStore } from '../proactive/store.js';
import { dayKey, monthKey } from '../proactive/time.js';
import { findingCategories } from '../proactive/types.js';

/*
 * Independent Home assessment generation.
 *
 * Home no longer waits for a PI outreach wake. A single model call writes the same assessment document the PI wake writes,
 * through the same validation (briefing.plan builds it, stampsFor checks it). Home spend is recorded as kind 'home': it counts
 * toward the shared monthly cap and never toward the daily wake allowance. The worst case of an in-flight call is held in the
 * run row, which wake admission reads under the same applock, so a sublimit and the shared cap cannot be overspent by a race.
 */

export const nilRevision = '00000000-0000-0000-0000-000000000000';
export const homeLeaseMs = 5 * 60_000;
export const homeRunsPerDay = 8;
export const homeFailureBlock = 3;
/** Pessimistic bounds of one call. The prompt is capped at 16 KB and the completion at maxOutputTokens. */
export const homeWorstCaseTokens = { input: 18_000, output: 3_072 } as const;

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

export type HomeRefusal = 'running' | 'paused' | 'disabled' | 'backoff' | 'daily_cap' | 'budget' | 'ceiling';
export type ClaimInput = {
  runId: string; trigger: BriefingTrigger; basis: string; now: Date; worstCaseDkk: number;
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

/** The one admission rule, used to claim a run and to describe one read-only. */
export function admit(
  input: { run: HomeRun; settings: HomeSettings; ledger: HomeLedger; at: Date; manual: boolean; basis?: string; worstCaseDkk: number },
): { reason: HomeRefusal; retryAt?: number } | undefined {
  const { run, settings, ledger, manual, worstCaseDkk } = input;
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
  if (round4(ledger.sharedSpentDkk + ledger.otherReservedDkk + run.reservedDkk + worstCaseDkk) > ledger.budgetLimitDkk) {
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
  settle(input: SettleInput, signal: AbortSignal): Promise<'settled' | 'lost'>;
}

export function createHomeGenerationStore(backend: HomeBackend): HomeGenerationStore {
  return {
    peek: backend.peek,
    patchSettings: backend.patchSettings,
    claim: (input, signal) => backend.transact(async tx => {
      const at = input.now.getTime();
      const month = monthKey(input.now);
      let run = await tx.run();
      if (run.runId && run.leaseUntil !== null && run.leaseUntil <= at) {
        // The owner of an expired lease died or stalled after reserving. Charge what it held, once, and back off.
        await tx.recordSpend({
          runId: run.runId, month: run.monthKey ?? month, inputTokens: 0, outputTokens: 0,
          estimatedDkk: run.reservedDkk, createdAt: input.now,
        });
        const failures = run.failures + 1;
        run = { ...run, runId: null, leaseUntil: null, reservedDkk: 0, outcome: 'reclaimed', outcomeAt: at,
          failures, retryAt: at + backoffMs(failures) };
        await tx.saveRun(run);
      }
      const manual = input.trigger === 'manual';
      const refusal = admit({
        run, settings: await tx.settings(), ledger: await tx.ledger(month), at: input.now, manual,
        basis: input.basis, worstCaseDkk: input.worstCaseDkk,
      });
      if (refusal) return { ok: false, reason: refusal.reason, ...(refusal.retryAt === undefined ? {} : { retryAt: refusal.retryAt }) };
      const today = dayKey(input.now);
      await tx.saveRun({
        ...run, runId: input.runId, trigger: input.trigger, leaseUntil: at + homeLeaseMs, reservedDkk: input.worstCaseDkk,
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
  const ledger = async (month: string): Promise<HomeLedger> => {
    const current = await proactive.settings.read();
    return {
      budgetLimitDkk: effectiveProactiveBudget(current.monthlyBudgetDkk), paused: current.paused,
      sharedSpentDkk: await proactive.spend.monthTotal(month), homeSpentDkk: await proactive.spend.monthTotalOfKind(month, 'home'),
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

export type HomeModelResult = {
  text?: string;
  /** True once a request may have left the process. Such a call is billed even when it returns no usable text. */
  dispatched: boolean;
  usage?: { inputTokens: number; outputTokens: number; costDkk: number };
};
export interface HomeModel {
  /** Undefined when no model is usable. */
  worstCaseDkk(signal: AbortSignal): Promise<number | undefined>;
  complete(prompt: string, signal: AbortSignal): Promise<HomeModelResult>;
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

export const homeSystemPrompt = [
  'You write the Home assessment for one person: what deserves their attention now, from verified evidence only.',
  'Return at most 7 items. An empty list is correct when nothing deserves attention.',
  'Each item cites 1 to 4 refIds copied exactly from the candidates. Never invent, quote or paraphrase a subject line, a sender,',
  'an identifier, an address, a link or an amount. Describe what matters and what to do in plain words.',
  'headline is at most 120 characters, body at most 400, highlights are one or two phrases of at most 64.',
  'expiresAt is an ISO 8601 UTC time in the future and within 24 hours of now. Prefer the earliest expiry among the cited candidates.',
  'scope is personal, work or unknown. category is one of the allowed categories.',
  'Do not repeat items in prior that were dismissed or marked wrong. Follow the style note only for tone.',
  'You have no tools. Do not ask questions. Do not address anyone. Output only the JSON object.',
].join(' ');

export const homeResponseSchema = {
  name: 'home_assessment',
  schema: {
    type: 'object', additionalProperties: false, required: ['items'],
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object', additionalProperties: false,
          required: ['headline', 'body', 'highlights', 'expiresAt', 'category', 'scope', 'refIds'],
          properties: {
            headline: { type: 'string' }, body: { type: 'string' },
            highlights: { type: 'array', items: { type: 'string' } },
            expiresAt: { type: 'string' },
            category: { type: 'string', enum: [...findingCategories] },
            scope: { type: 'string', enum: ['personal', 'work', 'unknown'] },
            refIds: { type: 'array', items: { type: 'string' } },
          },
        },
      },
    },
  },
} as const;

export function createHomeGenerator(options: HomeGeneratorOptions) {
  const { briefing, store, model, now } = options;
  const log = options.log;
  const tickMs = options.tickMs ?? 60_000;
  const newRunId = options.runId ?? randomUUID;
  let running = false;
  let nudged = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let lastWorstCase = 0;
  let modelMissing = false;
  // Per replica and in memory only: avoids a locked claim every tick while something known blocks a run.
  let hold: { basis: string; until: number } | undefined;
  let faultUntil = 0;
  let lastLogged = '';
  let last: HomeTickResult | undefined;
  let lastStatus: HomeBriefingStatus | undefined;

  const note = (fields: Record<string, unknown>, level: 'info' | 'warn' = 'info') => {
    const key = JSON.stringify(fields);
    if (key === lastLogged) return;
    lastLogged = key;
    log?.[level](fields, 'home.generation');
  };

  async function run(signal: AbortSignal): Promise<HomeTickResult> {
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
    if (plan.kind === 'empty') {
      // Nothing to say is a fact, not a failure, and costs nothing: no model call and no reservation.
      const published = await plan.assessment.publish(AbortSignal.timeout(20_000));
      note({ result: published === 'published' ? 'empty' : published, trigger: plan.trigger });
      return published === 'published'
        ? { result: 'empty', trigger: plan.trigger }
        : { result: published === 'superseded' ? 'superseded' : 'skipped_stale', trigger: plan.trigger };
    }
    const worstCaseDkk = await model.worstCaseDkk(signal);
    modelMissing = worstCaseDkk === undefined;
    if (worstCaseDkk === undefined) {
      note({ result: 'skipped', reason: 'model_unavailable' }, 'warn');
      return { result: 'skipped', reason: 'model_unavailable' };
    }
    lastWorstCase = worstCaseDkk;
    const runId = newRunId();
    const claim = await store.claim({ runId, trigger: plan.trigger, basis: plan.basis, now: at, worstCaseDkk }, signal);
    if (!claim.ok) {
      if (claim.reason !== 'running') {
        hold = { basis: plan.basis, until: claim.retryAt ?? at.getTime() + 10 * 60_000 };
        // A manual request that cannot run is answered by the status, not left pending to be retried every tick.
        if (manual) await briefing.clearRequest(plan.requestedAt, signal);
      }
      note({ result: 'refused', reason: claim.reason, trigger: plan.trigger });
      return { result: 'refused', reason: claim.reason };
    }
    hold = undefined;
    let outcome: SettleInput['outcome'] = 'failed';
    let reason: string;
    let spend: SettleInput['spend'];
    try {
      const callSignal = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
      let result: HomeModelResult;
      try {
        result = await model.complete(plan.assessment.prompt, callSignal);
      } catch {
        // The request may have been sent. Charge the whole reservation rather than guess it was free.
        result = { dispatched: true };
      }
      if (result.dispatched) {
        spend = result.usage ?? {
          inputTokens: homeWorstCaseTokens.input, outputTokens: homeWorstCaseTokens.output, costDkk: worstCaseDkk,
        };
      }
      let parsed: unknown;
      try { parsed = result.text === undefined ? undefined : JSON.parse(result.text); } catch { parsed = undefined; }
      if (parsed === undefined) reason = result.dispatched ? 'no_result' : 'not_dispatched';
      else if (!plan.assessment.stage(parsed)) reason = 'invalid_output';
      else {
        const published = await plan.assessment.publish(AbortSignal.timeout(20_000));
        outcome = published === 'published' ? 'published' : published;
        reason = published;
      }
    } catch {
      reason = 'error';
    } finally {
      const settleSignal = AbortSignal.timeout(10_000);
      const settled = await store.settle({ runId, now: now(), outcome, basis: plan.basis, ...(spend ? { spend } : {}) }, settleSignal);
      if (settled === 'lost') note({ result: 'lost_lease', trigger: plan.trigger }, 'warn');
    }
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
    try {
      do {
        nudged = false;
        try {
          last = await run(AbortSignal.timeout(150_000));
        } catch (error) {
          faultUntil = now().getTime() + 5 * 60_000;
          last = { result: 'skipped', reason: 'error' };
          note({ result: 'error', reason: error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'internal' }, 'warn');
          break;
        }
        // A request that arrived mid-pass is answered at once, but only when this pass did real work.
      } while (nudged && last.result !== 'skipped' && last.result !== 'refused');
      return last!;
    } finally {
      running = false;
    }
  }

  function describe(
    inspection: Awaited<ReturnType<HomeGeneratorOptions['briefing']['inspect']>>,
    peek: Awaited<ReturnType<HomeGenerationStore['peek']>>, at: Date,
  ): HomeBriefingStatus {
    const { run: state, settings, ledger } = peek;
    const base = {
      assessment: inspection.assessment, generatedAt: inspection.generatedAt, revision: settings.revision,
      monthlyCeilingDkk: settings.monthlyCeilingDkk, spentDkk: round4(ledger.homeSpentDkk), reservedDkk: round4(state.reservedDkk),
    };
    const status = (run: HomeBriefingStatus['run'], retryAfterSeconds: number | null = null): HomeBriefingStatus =>
      ({ ...base, run, retryAfterSeconds });
    if (inspection.blocked) return status(inspection.blocked);
    const atMs = at.getTime();
    // Pause outranks everything, including a run that was already admitted: its result will not be published.
    if (ledger.paused) return status('paused');
    // An admitted run is running even when its own reservation is what exhausts the budget.
    if (state.runId && state.leaseUntil !== null && state.leaseUntil > atMs) return status('running');
    if (inspection.waiting || (modelMissing && inspection.queued)) return status('unavailable');
    const refusal = admit({ run: state, settings, ledger, at, manual: inspection.queued, worstCaseDkk: lastWorstCase });
    if (refusal?.reason === 'paused') return status('paused');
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
    /** Ask for a pass now, e.g. after a manual request. Returns at once. */
    wake() { void tick(); },
    start() {
      if (timer) return;
      timer = setInterval(() => { void tick(); }, tickMs);
      timer.unref();
      void tick();
    },
    stop() { if (timer) clearInterval(timer); timer = undefined; },
    /** Read-only precheck for a manual request. Never calls a model. */
    async admission(at: Date): Promise<'ok' | 'budget' | 'unavailable'> {
      if (modelMissing) return 'unavailable';
      const signal = AbortSignal.timeout(5000);
      const peek = await store.peek(monthKey(at), signal);
      const refusal = admit({ run: peek.run, settings: peek.settings, ledger: peek.ledger, at, manual: true, worstCaseDkk: lastWorstCase });
      return !refusal || refusal.reason === 'running' || refusal.reason === 'paused' ? 'ok' : 'budget';
    },
    async status(signal: AbortSignal): Promise<HomeBriefingStatus> {
      const at = now();
      try {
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
