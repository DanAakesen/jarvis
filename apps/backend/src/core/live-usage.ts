import type { LiveUsage, LiveUsageAmount, LiveUsageCall, LiveUsageCallEstimate, LiveUsageClosure, LiveUsageEstimate } from '@jarvis/contracts';
import { DKK_PER_USD, LIVE_VOICE_MINIMUM_SECONDS, LIVE_VOICE_RATES, roundCost } from './usage-pricing.js';

/**
 * GPT-Live 1.2 usage, kept apart from the dollar ledger and from GPT-Realtime 2.1. One row per provider (Foundry) session, however
 * Jarvis hears about it: the sideband's `session.closed`, the host's own close of an orphan, or a plain end. The provider's seconds are
 * cumulative, so the row holds the latest figure and a replay, a duplicate or an out-of-order snapshot can never add time twice.
 * The report estimates a list-price amount from those seconds when it is read; no amount is stored or added to the ledger, and the
 * only evidence of an actual charge is the Azure bill, which posts with a delay. The Realtime hook `endSession({providerVoiceSeconds})`
 * is deliberately not used: it takes seconds but writes `voice/minutes` rows that the report prices as GPT-Realtime.
 */

/** The same bound `endSession` puts on `providerVoiceSeconds`: a longer figure is not believed and counts as no figure. */
const MAX_SECONDS = 24 * 60 * 60;
const MAX_PROVIDER_SESSION_ID = 128;
export const LIVE_USAGE_RECENT_CALLS = 20;

export interface LiveCallObservation {
  /** Foundry's session id: the one key both the sideband and the orphan closer know, so a session is recorded once. */
  readonly providerSessionId: string;
  readonly jarvisSessionId: string;
  /** The broker's epoch for this provider session; unknown for an orphan the broker never made ready. */
  readonly epoch?: number;
  /** When Jarvis saw this: wall-clock time, never the host's monotonic clock. */
  readonly at: Date;
  readonly ended?: boolean;
  /** Seconds the host measured from ready to end. An estimate for comparison; never billed. */
  readonly elapsedSeconds?: number;
  /** The provider's cumulative `usage.seconds`: its reported duration, not billed time. */
  readonly providerSeconds?: number;
  /** The seconds are the provider's final figure from `session.closed`. */
  readonly providerSecondsFinal?: boolean;
  /** `confirmed` only on the provider's own receipt (`session.closed`, or an orphan close it confirmed). */
  readonly closure?: LiveUsageClosure;
}

export interface LiveCallRow {
  readonly providerSessionId: string;
  readonly jarvisSessionId: string;
  readonly epoch: number | null;
  readonly startedAt: Date;
  readonly endedAt: Date | null;
  readonly elapsedSeconds: number | null;
  readonly providerSeconds: number | null;
  readonly providerSecondsFinal: boolean;
  readonly closure: LiveUsageClosure;
}

export interface LiveUsageSink {
  /** Optional so the app's `UsageStore` (which only has it with a database) can be passed as it is. */
  recordLiveCall?(observation: LiveCallObservation): Promise<void>;
}

/** Whether the id can key a row: it comes from the provider, so it is bounded rather than trusted. */
export const validProviderSessionId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_PROVIDER_SESSION_ID;

const seconds = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_SECONDS
    ? Math.round(value * 1000) / 1000
    : null;

const round = (value: number): number => Math.round(value * 1000) / 1000;

/** Folds one observation into the provider session's row. Idempotent: replaying any observation, in any order, never adds time. */
export function applyLiveObservation(previous: LiveCallRow | undefined, observation: LiveCallObservation): LiveCallRow {
  const reported = seconds(observation.providerSeconds);
  let providerSeconds = previous?.providerSeconds ?? null;
  let providerSecondsFinal = previous?.providerSecondsFinal ?? false;
  if (reported !== null && !providerSecondsFinal) {
    if (observation.providerSecondsFinal === true) {
      providerSeconds = reported;
      providerSecondsFinal = true;
    } else if (providerSeconds === null || reported > providerSeconds) {
      providerSeconds = reported;
    }
  }
  return {
    providerSessionId: observation.providerSessionId,
    jarvisSessionId: previous?.jarvisSessionId ?? observation.jarvisSessionId,
    epoch: previous?.epoch ?? observation.epoch ?? null,
    // The earliest sighting is the start, so writes that land out of order cannot move it later.
    startedAt: previous && previous.startedAt <= observation.at ? previous.startedAt : observation.at,
    endedAt: previous?.endedAt ?? (observation.ended === true ? observation.at : null),
    elapsedSeconds: previous?.elapsedSeconds ?? seconds(observation.elapsedSeconds),
    providerSeconds,
    providerSecondsFinal,
    // A receipt is never taken back: a later "unconfirmed" cannot undo a confirmed close.
    closure: previous?.closure === 'confirmed' || observation.closure === 'confirmed' ? 'confirmed' : 'unconfirmed',
  };
}

/** The rate in force when the call began; undefined before the first known price, such as a row dated 1970. */
const rateFor = (startedAt: Date) =>
  LIVE_VOICE_RATES.filter(rate => startedAt.getTime() >= Date.parse(rate.effectiveFrom + 'T00:00:00Z')).at(-1);

/** The session is priced as active throughout (Jarvis never configures standby); `low` prices all of it as standby instead. */
function priced(row: LiveCallRow): LiveUsageCallEstimate | null {
  const rate = rateFor(row.startedAt);
  if (row.providerSeconds === null || !rate) return null;
  const billedSeconds = Math.max(row.providerSeconds, LIVE_VOICE_MINIMUM_SECONDS);
  const usd = billedSeconds / 3600 * rate.activeUsdPerHour;
  const lowUsd = billedSeconds / 3600 * rate.standbyUsdPerHour;
  return { usd, dkk: usd * DKK_PER_USD, lowUsd, lowDkk: lowUsd * DKK_PER_USD, billedSeconds };
}

const rounded = ({ usd, dkk, lowUsd, lowDkk }: LiveUsageAmount): LiveUsageAmount =>
  ({ usd: roundCost(usd), dkk: roundCost(dkk), lowUsd: roundCost(lowUsd), lowDkk: roundCost(lowDkk) });

/** The period's estimate over every call that could be priced; null when none could, never zero. */
function estimateOf(rows: readonly LiveCallRow[]): LiveUsageEstimate | null {
  const known = rows.flatMap(row => { const value = priced(row); return value ? [{ row, value }] : []; });
  if (known.length === 0) return null;
  const total = known.reduce<LiveUsageAmount>((sum, { value }) => ({
    usd: sum.usd + value.usd, dkk: sum.dkk + value.dkk, lowUsd: sum.lowUsd + value.lowUsd, lowDkk: sum.lowDkk + value.lowDkk,
  }), { usd: 0, dkk: 0, lowUsd: 0, lowDkk: 0 });
  const current = LIVE_VOICE_RATES[LIVE_VOICE_RATES.length - 1]!;
  return {
    ...rounded(total),
    pricedCalls: known.length,
    unpricedCalls: rows.length - known.length,
    notFinalCalls: known.filter(({ row }) => !row.providerSecondsFinal).length,
    rate: { ...current, dkkPerUsd: DKK_PER_USD, minimumSeconds: LIVE_VOICE_MINIMUM_SECONDS },
  };
}

const callOf = (row: LiveCallRow): LiveUsageCall => {
  const estimate = priced(row);
  return {
    jarvisSessionId: row.jarvisSessionId,
    epoch: row.epoch,
    startedAt: row.startedAt.toISOString(),
    endedAt: row.endedAt?.toISOString() ?? null,
    elapsedSeconds: row.elapsedSeconds,
    providerSeconds: row.providerSeconds,
    providerSecondsFinal: row.providerSecondsFinal,
    closure: row.closure,
    estimate: estimate && { ...rounded(estimate), billedSeconds: estimate.billedSeconds },
  };
};

/** A total of the figures that exist; null when none do, so "nothing known" is never shown as zero. */
const totalOf = (values: readonly (number | null)[]): number | null => {
  const known = values.filter((value): value is number => value !== null);
  return known.length === 0 ? null : round(known.reduce((sum, value) => sum + value, 0));
};

/** The report section for the calls in one period; undefined when there were none. */
export function summarizeLiveUsage(rows: readonly LiveCallRow[]): LiveUsage | undefined {
  if (rows.length === 0) return undefined;
  const unconfirmedCalls = rows.filter(row => row.closure === 'unconfirmed').length;
  const newestFirst = [...rows].sort((a, b) =>
    b.startedAt.getTime() - a.startedAt.getTime() || (b.epoch ?? -1) - (a.epoch ?? -1)
      || b.providerSessionId.localeCompare(a.providerSessionId));
  return {
    model: 'gpt-live-1.2',
    calls: rows.length,
    providerSeconds: totalOf(rows.map(row => row.providerSeconds)),
    unreportedCalls: rows.filter(row => row.providerSeconds === null).length,
    elapsedSeconds: totalOf(rows.map(row => row.elapsedSeconds)),
    // Never an actual charge per call: older clients show this as the Azure charge, so estimates live in `estimate`.
    cost: { status: 'unverified', usd: null, dkk: null },
    estimate: estimateOf(rows),
    unconfirmedCalls,
    mayStillBeCharging: unconfirmedCalls > 0,
    recent: newestFirst.slice(0, LIVE_USAGE_RECENT_CALLS).map(callOf),
  };
}

/** The part of the broker's lifecycle event this module reads: `usage` carries the provider's `usage` object and, on close, a reason. */
export interface LiveLifecycleInput {
  readonly kind: string;
  readonly epoch?: number;
  readonly closeReason?: string;
  readonly usage?: object;
}

interface LiveCall {
  readonly providerSessionId: string;
  readonly jarvisSessionId: string;
  readonly at: Date;
  readonly elapsedSeconds?: number;
}

const secondsOf = (usage: object | undefined): number | null => seconds((usage as { seconds?: unknown } | undefined)?.seconds);

/**
 * What to record for one lifecycle event of a provider session, or undefined when the event is not about usage. `usage` with a
 * `closeReason` is Foundry's `session.closed`: the provider's receipt and its final figure. `usage` without one is a cumulative
 * snapshot. `ended` is the host's own end of the epoch: it says nothing about the provider, so it never confirms.
 */
export function liveObservationFromLifecycle(event: LiveLifecycleInput, call: LiveCall): LiveCallObservation | undefined {
  if (event.epoch === undefined) return undefined;
  const base = { providerSessionId: call.providerSessionId, jarvisSessionId: call.jarvisSessionId, epoch: event.epoch, at: call.at };
  if (event.kind === 'ready') return base;
  if (event.kind === 'ended') {
    return { ...base, ended: true, ...(call.elapsedSeconds !== undefined ? { elapsedSeconds: call.elapsedSeconds } : {}) };
  }
  if (event.kind !== 'usage') return undefined;
  const reported = secondsOf(event.usage);
  const closed = event.closeReason !== undefined;
  return {
    ...base,
    ...(reported !== null ? { providerSeconds: reported, ...(closed ? { providerSecondsFinal: true } : {}) } : {}),
    ...(closed ? { closure: 'confirmed' as const } : {}),
  };
}

/**
 * What to record when the host's close of an orphaned provider session settles. Only Foundry's own confirmation counts: an
 * `unconfirmed` outcome is still recorded, so a session nobody could close shows up as one that may still be charging.
 */
export function liveObservationFromOrphan(
  outcome: { readonly status: string; readonly usage?: object },
  call: LiveCall,
): LiveCallObservation {
  const base = { providerSessionId: call.providerSessionId, jarvisSessionId: call.jarvisSessionId, at: call.at };
  if (outcome.status !== 'closed') return base;
  const reported = secondsOf(outcome.usage);
  return { ...base, closure: 'confirmed', ...(reported !== null ? { providerSeconds: reported, providerSecondsFinal: true } : {}) };
}

export interface LiveUsageRecorderOptions {
  /** Absent when the backend has no usage store: the recorder then does nothing. */
  readonly sink: LiveUsageSink | undefined;
  readonly jarvisSessionId: string;
  /** The host's clock in milliseconds. Durations only: in production it is monotonic (`performance.now()`), not a time of day. */
  readonly now: () => number;
  /** Epoch milliseconds, which date a row and so decide the report period it falls in. */
  readonly wallNow?: () => number;
  /** Called with a failed write or a lifecycle event that cannot be keyed; the call itself is never affected. */
  readonly onError?: (error: unknown) => void;
}

/**
 * The host's whole hook for one Live call: three calls (`lifecycle`, `orphanReported`, `orphanSettled`) that feed the same provider
 * session row from both paths. It maps each epoch to its provider session from the `ready` event's `providerSessionId`, measures the
 * ready-to-end seconds itself, and writes in order, never blocking and never throwing into the call.
 */
export function createLiveUsageRecorder(options: LiveUsageRecorderOptions) {
  const providerOf = new Map<number, string>();
  const readyAt = new Map<number, number>();
  let tail: Promise<void> = Promise.resolve();
  const write = (observation: LiveCallObservation) => {
    const record = options.sink?.recordLiveCall?.bind(options.sink);
    if (!record) return;
    tail = tail.then(() => record(observation)).catch(error => options.onError?.(error));
  };
  const at = () => new Date((options.wallNow ?? Date.now)());
  const keyed = (providerSessionId: unknown): providerSessionId is string => {
    if (validProviderSessionId(providerSessionId)) return true;
    options.onError?.(new Error('Live usage cannot be recorded: the provider session id is missing or unusable'));
    return false;
  };
  return {
    lifecycle(event: LiveLifecycleInput & { readonly providerSessionId?: string }): void {
      if (event.epoch === undefined || !options.sink) return;
      if (event.kind === 'ready') {
        const providerSessionId = event.providerSessionId;
        if (!keyed(providerSessionId)) return;
        providerOf.set(event.epoch, providerSessionId);
        readyAt.set(event.epoch, options.now());
      }
      const providerSessionId = providerOf.get(event.epoch);
      if (providerSessionId === undefined) return;
      const started = readyAt.get(event.epoch);
      const elapsedSeconds = event.kind === 'ended' && started !== undefined ? (options.now() - started) / 1000 : undefined;
      const observation = liveObservationFromLifecycle(event, {
        providerSessionId, jarvisSessionId: options.jarvisSessionId, at: at(), ...(elapsedSeconds !== undefined ? { elapsedSeconds } : {}),
      });
      if (observation) write(observation);
    },
    /** The broker gave up on a session's own close and handed it to the host: recorded now, so a restart cannot lose it. */
    orphanReported(providerSessionId: string): void {
      if (!options.sink || !keyed(providerSessionId)) return;
      write({ providerSessionId, jarvisSessionId: options.jarvisSessionId, at: at() });
    },
    orphanSettled(providerSessionId: string, outcome: { readonly status: string; readonly usage?: object }): void {
      if (!options.sink || !keyed(providerSessionId)) return;
      write(liveObservationFromOrphan(outcome, { providerSessionId, jarvisSessionId: options.jarvisSessionId, at: at() }));
    },
    /** Resolves once every write made so far has settled; the host awaits it before shutdown. */
    idle: (): Promise<void> => tail,
  };
}
