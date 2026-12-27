import { createHash, randomUUID } from 'node:crypto';
import type { UrgentSpacingBypassReason } from '@jarvis/contracts';
import {
  compareEventsForClaim, EVENT_DETAIL_MAX_BYTES, EVENT_KIND_PATTERN, EVENT_SOURCE_PATTERN, EVENT_SUMMARY_MAX,
  isOwnerEvent, isPromptXWatchEvent,
  type ProactiveEventInput, type QueuedEvent,
} from './types.js';
import { dayBudget } from '../budget.js';
import { monthKey } from '../time.js';
import { releasedBy } from '../pacing.js';
import { digestWindowAliases } from './digest.js';
import { mergeNewsEvidence } from './news-evidence.js';
import { withSafeContent } from './content.js';
import { normalizeSignals } from './priority/signals.js';
import { matchesRanking } from './priority/stamp.js';
import { decayFactor } from './priority/scoring.js';
import {
  type EventExplainQuery, type EventPriority, type EventPriorityRecord, type EventSignals, type TrackRecord,
} from './priority/types.js';

export const digestOutcomes = ['digest sent outreach', 'digest chose silence', 'digest outreach held'] as const;
export type DigestOutcome = (typeof digestOutcomes)[number];
const outreachHoldLabels = {
  missing_evidence: 'The source evidence could not be verified.',
  source_policy: 'The source, category or scope is turned off.',
  repeat: 'This update was already sent.',
  message_limit: 'The daily notification limit was reached.',
  invalid_message: 'The message or delivery details were incomplete.',
  delivery_error: 'Jarvis could not add the update to Chat.',
} as const;
export type OutreachHoldReason = keyof typeof outreachHoldLabels;

/**
 * Which refusal of `message_dan` held an outreach, as a short fixed code that names no message and no personal data. Every code
 * belongs to one hold reason. The stored outcome appends it (`background_outreach:held:<reason>:<code>`), as does the run log.
 * Keep each code at 19 characters or fewer: a scheduled run keeps the outcome in a 64-character reason column.
 */
const outreachRefusalReasons = {
  event_unknown: 'missing_evidence',
  evidence_invalid: 'missing_evidence',
  secret_marker: 'missing_evidence',
  future_time: 'missing_evidence',
  too_old: 'missing_evidence',
  // No longer raised (#2263); kept so outcomes stored with it still read back as a known code.
  sources_mismatch: 'missing_evidence',
  no_identity_time: 'missing_evidence',
  no_evidence: 'missing_evidence',
  event_unnamed: 'missing_evidence',
  followup_unverified: 'missing_evidence',
  source_off_since: 'missing_evidence',
  no_match: 'missing_evidence',
  weather_unsupported: 'missing_evidence',
  followup_stale: 'missing_evidence',
  policy_off: 'source_policy',
  x_inbox_only: 'source_policy',
  x_notified: 'repeat',
  duplicate_text: 'repeat',
  daily_limit: 'message_limit',
  event_repeat: 'invalid_message',
  metadata_invalid: 'invalid_message',
  text_invalid: 'invalid_message',
  delivery_refused: 'delivery_error',
  delivery_failed: 'delivery_error',
} as const satisfies Record<string, OutreachHoldReason>;
export type OutreachRefusalCode = keyof typeof outreachRefusalReasons;
export const outreachRefusalCodes = Object.keys(outreachRefusalReasons) as readonly OutreachRefusalCode[];
export const outreachRefusalReason = (code: OutreachRefusalCode): OutreachHoldReason => outreachRefusalReasons[code];

function knownRefusalCode(reason: OutreachHoldReason, code: string | undefined): OutreachRefusalCode | undefined {
  return code !== undefined && Object.hasOwn(outreachRefusalReasons, code) &&
    outreachRefusalReasons[code as OutreachRefusalCode] === reason ? code as OutreachRefusalCode : undefined;
}

/** Holds PI can correct (its evidence, its message, a failed delivery) give events back for another wake (#2263); the owner's own switches and limits do not. */
const correctableHolds: ReadonlySet<OutreachHoldReason> = new Set(['missing_evidence', 'invalid_message', 'delivery_error']);
export const isCorrectableHold = (reason: OutreachHoldReason): boolean => correctableHolds.has(reason);

/** The hold a waiting event carries back from the wake that held it: its stored receipt, read back. Anything else is no hold. */
export function returnedHold(stored: string | null | undefined): { reason: OutreachHoldReason; code?: OutreachRefusalCode; label: string } | undefined {
  const [prefix, outcome, reason, code, ...extra] = stored?.split(':') ?? [];
  if (prefix !== 'background_outreach' || outcome !== 'held' || extra.length > 0 || !reason || !Object.hasOwn(outreachHoldLabels, reason)) return undefined;
  const held = reason as OutreachHoldReason;
  const known = knownRefusalCode(held, code);
  if (code !== undefined && !known) return undefined;
  return { reason: held, ...(known ? { code: known } : {}), label: outreachHoldLabels[held] };
}

/** How an event that came back held ended, with its hold kept: the server told the owner after the tries, or a later wake sent nothing. */
export function afterHoldReceipt(ending: 'held_notice_sent' | 'quiet_after_hold', hold: { reason: OutreachHoldReason; code?: OutreachRefusalCode }): string {
  const known = knownRefusalCode(hold.reason, hold.code);
  return `${ending}:${hold.reason}${known ? `:${known}` : ''}`;
}

export interface DigestDecision {
  readonly at: Date;
  readonly outcome: DigestOutcome;
  readonly reason?: string;
}

export type BackgroundOutreachOutcome = 'sent' | 'quiet' | 'held';
export interface BackgroundOutreachDecision {
  readonly at: Date;
  readonly outcome: BackgroundOutreachOutcome;
  readonly reason?: string;
}

export const reviewReasons = ['covered', 'unchanged', 'irrelevant', 'no_action'] as const;
export const outreachQuietLabels = {
  covered: 'Already covered.',
  unchanged: 'No material change.',
  irrelevant: 'Irrelevant to the owner.',
  no_action: 'No next step for the owner.',
  not_worth_message: 'Reviewed in a wake without a message about this event.',
  text_unavailable: 'The transient source text was no longer available when the wake ran.',
  inbox_only: 'Delivered to the owner’s Inbox only without a Chat message.',
  morning_check_in: 'Reviewed during the morning check-in without an event-specific message.',
  action_only: 'Handled by a durable action without an event-specific message.',
} as const;
export type OutreachQuietReason = keyof typeof outreachQuietLabels;
export const outreachQuietReasons = Object.keys(outreachQuietLabels) as readonly OutreachQuietReason[];

function knownQuietReason(reason: string | undefined): OutreachQuietReason | undefined {
  return reason !== undefined && Object.hasOwn(outreachQuietLabels, reason) ? reason as OutreachQuietReason : undefined;
}

export function backgroundOutreachReceipt(outcome: 'held', reason: OutreachHoldReason, code?: OutreachRefusalCode): string;
export function backgroundOutreachReceipt(outcome: 'quiet', reason?: OutreachQuietReason): string;
export function backgroundOutreachReceipt(outcome: 'sent'): string;
export function backgroundOutreachReceipt(
  outcome: BackgroundOutreachOutcome,
  reason?: OutreachHoldReason | OutreachQuietReason,
  code?: OutreachRefusalCode,
): string {
  if (outcome === 'sent') return 'background_outreach:sent';
  if (outcome === 'quiet') {
    const quiet = knownQuietReason(reason);
    return quiet ? `background_outreach:quiet:${quiet}` : 'background_outreach:quiet';
  }
  const held = (reason && Object.hasOwn(outreachHoldLabels, reason) ? reason as OutreachHoldReason : undefined) ?? 'delivery_error';
  const known = knownRefusalCode(held, code);
  return `background_outreach:held:${held}${known ? `:${known}` : ''}`;
}

export function digestHeldReceipt(reason: OutreachHoldReason, code?: OutreachRefusalCode): string {
  const known = knownRefusalCode(reason, code);
  return `digest outreach held:${reason}${known ? `:${known}` : ''}`;
}

/** An outcome read back from storage. The refusal code is optional and must belong to the hold reason; any other extra segment is not ours. */
export function backgroundOutreachDecision(at: Date, stored: string | null): BackgroundOutreachDecision | null {
  const [prefix, outcome, reason, code, ...extra] = stored?.split(':') ?? [];
  if (prefix !== 'background_outreach' || extra.length > 0) return null;
  if (outcome === 'sent') return reason === undefined && code === undefined ? { at, outcome } : null;
  if (outcome === 'quiet') {
    if (code !== undefined) return null;
    return reason === undefined || knownQuietReason(reason) !== undefined ? { at, outcome } : null;
  }
  if (outcome !== 'held' || !reason || !Object.hasOwn(outreachHoldLabels, reason)) return null;
  if (code !== undefined && !knownRefusalCode(reason as OutreachHoldReason, code)) return null;
  return { at, outcome, reason: outreachHoldLabels[reason as OutreachHoldReason] };
}

/** Clients before the refusal code accept only `background_outreach:held:<reason>`; the code is for the event log, the run log and the owner's diagnostics. */
export function withoutRefusalCode(stored: string | null): string | null {
  const [prefix, outcome, reason, code, ...extra] = stored?.split(':') ?? [];
  return prefix === 'background_outreach' && outcome === 'held' && reason !== undefined && extra.length === 0 &&
    Object.hasOwn(outreachHoldLabels, reason) && knownRefusalCode(reason as OutreachHoldReason, code)
    ? `${prefix}:${outcome}:${reason}` : stored;
}

/** What counts, when learning which classes of event the owner wants to hear about, as a message sent or as silence. */
export const sentOutcomes = [
  backgroundOutreachReceipt('sent'),
  backgroundOutreachReceipt('quiet', 'inbox_only'),
  'digest sent outreach',
] as const;
export const quietOutcomes = [
  ...reviewReasons.flatMap(reason => [backgroundOutreachReceipt('quiet', reason), 'digest chose silence:' + reason]),
  backgroundOutreachReceipt('quiet'),
  backgroundOutreachReceipt('quiet', 'not_worth_message'),
  'digest chose silence',
] as const;

export function trackedOutcome(stored: string | null): 'sent' | 'quiet' | undefined {
  if (stored === null) return undefined;
  if ((sentOutcomes as readonly string[]).includes(stored)) return 'sent';
  return (quietOutcomes as readonly string[]).includes(stored) ? 'quiet' : undefined;
}

/** Rank given to events without a score so they are scored before anything else is ordered. */
export const UNSCORED_RANK = 101;

export function digestDecision(at: Date, stored: string | null): DigestDecision | null {
  // Only the first segment after the status is the hold reason; a refusal code may follow it.
  const [status, reason] = stored?.split(':', 2) ?? [];
  const outcome = digestOutcomes.find(value => value === status);
  if (!outcome) return null;
  const label = reason && Object.hasOwn(outreachHoldLabels, reason)
    ? outreachHoldLabels[reason as OutreachHoldReason] : undefined;
  return { at, outcome, ...(label ? { reason: label } : {}) };
}

export interface EventSettlement {
  id: string;
  /** Free text: what happened to the event. Never a closed list. */
  outcome: string;
  /** The model call this event was part of, when it reached the model. */
  batchId?: string;
  /** Attribute a server decision to a wake without counting it as model outreach or X prompt admission. */
  noticeWakeId?: string;
  /** State/policy invalidations can be reactivated by a later valid observation. */
  reopenable?: boolean;
  /** The still-waiting event that stands for this one in a burst; its collapsed count grows by `collapsedCount`. */
  collapsedInto?: string;
  collapsedCount?: number;
}

/** What the priority screening reads and writes. The scheduled sweeps still use `claim`'s owner-first, arrival order. */
export interface PriorityQueueStore {
  /** Only source references are needed to invalidate stale rankings before a full window is selected. */
  sourceReferences(now: Date): Promise<Pick<QueuedEvent, 'id' | 'source' | 'kind' | 'signals' | 'detail'>[]>;
  invalidateImportance(changes: readonly { id: string; importance: NonNullable<EventSignals['importance']> }[]): Promise<void>;
  /**
   * Due events with their signals and score, in the order the screening will claim them: unscored first, then by decayed
   * score. Decay is computed by the store from the stored score and the timestamps, so the window is the effective order
   * and an old high score cannot crowd out a newer event. A null prefix ignores every score. Nothing is claimed.
   */
  peekWindow(now: Date, limit: number, decay: { readonly targetMinutes: number; readonly halfLifeMinutes: number }, contextPrefix: string | null): Promise<QueuedEvent[]>;
  /** Stores scores on events that are still waiting. */
  recordScores(scores: readonly { readonly id: string; readonly priority: EventPriority; readonly importance?: EventSignals['importance']; readonly fingerprint?: string | undefined }[]): Promise<void>;
  /** Claims exactly these events when they are still due, in the order given. */
  claimIds(now: Date, ids: readonly string[], leaseMs: number): Promise<QueuedEvent[]>;
  /** How events of each class ended since `since`, keyed by `source:kind`. */
  outcomeStats(since: Date, route?: import('../../pi/brain/route.js').BrainRoute): Promise<ReadonlyMap<string, TrackRecord>>;
  /** Score, reasons and timing of events, without their content. */
  explain(query: EventExplainQuery): Promise<EventPriorityRecord[]>;
}

export interface EventBatchReservation {
  readonly at: Date;
  readonly activationType: 'event' | 'scheduled';
}

export interface EventBatchReserveInput {
  readonly generation?: number;
  readonly batchId: string;
  /** Called by the store after it has acquired the exact owner reservation lock. */
  readonly sampleTime: () => {
    readonly at: Date;
    readonly dayStart: Date;
    readonly quiet: boolean;
  };
  readonly eventCount: number;
  readonly activationType: 'event' | 'scheduled';
  /**
   * Only background events woke PI. Such a wake is also refused once today's wake and scoring spend reaches the daily allowance
   * (`dayBudget`). Owner-class wakes and scheduled looks answer only to the monthly cap and the daily turn fuse.
   */
  readonly backgroundOnly?: boolean;
  /**
   * An X watch match forced this background wake while its live post text is available. It bypasses `dayBudget`, but is
   * refused once today's persisted X-forced wakes reach `xWatchPromptLimit` or remaining daily turns are at or below
   * `xWatchTurnReserve`. The monthly cap still applies.
   */
  readonly xWatchPromptWake?: boolean;
  readonly xWatchPromptLimit?: number;
  readonly xWatchTurnReserve?: number;
  /**
   * Ordinary work that can wait: admitted only while today's wakes are below what the day's pace has opened (`releasedBy`),
   * counted from `morning`, the owner's morning briefing time. Refused with `paced`.
   */
  readonly paced?: { readonly morning: string };
  /**
   * Server-verified urgent development allowed to bypass the 10-minute wake spacing rule at most once per unique
   * development key. Never relaxes paused, policy revision, digest, daily turn, daily budget, X watch, or monthly spend caps.
   */
  readonly urgentSpacingBypass?: {
    readonly key: string;
    readonly reason: UrgentSpacingBypassReason;
  };
  readonly allowQuiet: boolean;
  readonly minimumGapMs: number;
  readonly expectedPolicyRevision: string;
  readonly worstCaseDkk: number;
  readonly digestWindow?: string;
  /** Memory-store fallback; SQL reads the owner setting inside the reservation transaction. */
  readonly fallbackAllowed: number;
  /** Existing batch only: actual cumulative cost observed so far before another PI response. */
  readonly continuationObservedDkk?: number;
  /** Memory-store fallback for the same admission check; SQL reads both values in its transaction. */
  readonly fallbackBudgetDkk?: number;
  readonly fallbackSpentDkk?: number;
  readonly fallbackSpentDkkForMonth?: (month: string) => Promise<number>;
  /** Memory-store fallback for the daily allowance of a background-only wake; SQL reads the spend rows in its transaction. */
  readonly fallbackDayTotals?: (month: string, dayStart: Date) => Promise<{ readonly beforeDay: number; readonly day: number }>;
}

export interface EventBatchReserveResult {
  readonly allowed: boolean;
  readonly reason?: 'paused' | 'quiet_hours' | 'spaced' | 'daily_cap' | 'daily_budget' | 'policy_changed' | 'budget_exhausted'
    | 'digest_reserved' | 'paced';
  readonly urgentSpacingBypassed?: UrgentSpacingBypassReason;
  readonly status: {
    readonly used: number;
    readonly allowed: number;
    readonly last: EventBatchReservation | null;
  };
}

/** The queue is a table read by the existing ticker. State is derived from columns, never an enum. */
export interface EventQueueStore extends PriorityQueueStore {
  /** Final dispatch decision. SQL reads the route, worker, optional run and every claim under one lock boundary. */
  authorizeDispatch(input: {
    pin: import('../../pi/brain/route.js').BrainRoutePin;
    events: readonly QueuedEvent[];
    now: Date;
    run?: { id: string; generation: number; held: () => Promise<boolean> };
  }): Promise<'held' | 'lost' | 'route_changed'>;
  readonly supportsSituationOutbox: boolean;
  reconcileSituationOutbox(at: Date, signal: AbortSignal): Promise<{
    readonly changed: boolean;
    readonly pending: boolean;
  }>;
  enqueue(input: ProactiveEventInput, now: Date): Promise<{ id: string; inserted: boolean; updated?: boolean }>;
  /** Cancels one stable identity without deleting its evidence. */
  cancel(identity: string, now: Date, reason: string): Promise<boolean>;
  /** Closes every unprocessed event of one source without reading it. Idempotent; a closed event is not reopened. */
  closePending(source: string, now: Date, outcome: string): Promise<number>;
  hasWork(now: Date): Promise<boolean>;
  peekDue(now: Date, limit: number, digestBefore?: Date): Promise<QueuedEvent[]>;
  /**
   * When the earliest unprocessed event becomes due, or null when none is waiting. `'owner'` looks at owner-class events only,
   * and `after` leaves out events due at or before that time, so what is waiting right now cannot hide what is due later.
   */
  nextDueAt(only?: 'owner', after?: Date): Promise<Date | null>;
  /** A scheduled wake can also claim only digest changes due by its next collection window. */
  claim(now: Date, limit: number, leaseMs: number, digestBefore?: Date): Promise<QueuedEvent[]>;
  /**
   * A claimed event is changed only for a caller that names its claim (its `claimId`) in `leases`, so neither a stale
   * worker nor one that only read the event can close or release another's work. Without a name (absent or `null`) only an
   * event no live claim holds is changed.
   */
  settle(settlements: readonly EventSettlement[], now: Date, leases?: ReadonlyMap<string, string | null>): Promise<void>;
  /**
   * Gives claimed events back until `retryAt`. `held`, the receipt of a wake that held a message about them, stays on the
   * waiting row. It names claims as `settle` does. Without a name it changes only an event no live claim holds at `now`, the
   * actual current time and never `retryAt`; without `now`, only an unclaimed one.
   */
  retryLater(ids: readonly string[], retryAt: Date, reason?: 'deferred', held?: string, noticeWakeId?: string,
    leases?: ReadonlyMap<string, string | null>, now?: Date): Promise<void>;
  /**
   * Extends claims the caller still holds, given by event id and claim token. A renewed event maps to its new deadline and an
   * already processed one to null. One whose claim ran out or moved is left out, and is never revived.
   */
  renewClaims(now: Date, leaseMs: number, held: ReadonlyMap<string, string>): Promise<Map<string, Date | null>>;
  /** Gives back the reservation of a model call that was never made, so it counts against no limit. */
  releaseBatch(batchId: string, generation?: number): Promise<void>;
  /** Records a model call before it is made; every call counts toward the daily limit, whatever its outcome. */
  startBatch(
    batchId: string,
    now: Date,
    eventCount: number,
    metadata?: { readonly activationType?: 'event' | 'scheduled' },
  ): Promise<void>;
  /** Atomically checks the owner allowance and persists the model batch. */
  reserveBatch(input: EventBatchReserveInput): Promise<EventBatchReserveResult>;
  /** Memory-store reservation cleanup after the spend ledger has committed; SQL reconciles in spend.record. */
  reconcileBatch(batchId: string): Promise<void>;
  modelBatchesSince(since: Date): Promise<number>;
  /** Event batches since `since` that handled a prompt X watch match without an owner-class event. */
  xWatchPromptBatchesSince(since: Date): Promise<number>;
  lastBatch(): Promise<EventBatchReservation | null>;
  lastUrgentSpacingBypass?(): Promise<{ readonly at: Date; readonly reason: UrgentSpacingBypassReason } | null>;
  recovery(now: Date): Promise<{
    readonly pending: number;
    readonly leased: number;
    readonly retrying: number;
  }>;
  escalatedSince(source: string, since: Date): Promise<number>;
  hasSource(source: string, kind?: string): Promise<boolean>;
  lastDigest(): Promise<DigestDecision | null>;
  lastOutreach(): Promise<BackgroundOutreachDecision | null>;
  purge(olderThan: Date): Promise<number>;
}

export interface NormalizedEvent {
  source: string;
  kind: string;
  dedupeKey: string;
  summary: string;
  detail: Record<string, unknown>;
  occurredAt: Date;
  baseline: boolean;
  identity: string;
  materialHash: string;
  notBeforeAt: Date | null;
  signals: EventSignals | undefined;
}

function oneLine(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/gu, ' ').trim();
}

/** Producers hand over loose data; this is the single place it becomes a safe row. */
export function normalizeEvent(input: ProactiveEventInput): NormalizedEvent {
  if (!EVENT_SOURCE_PATTERN.test(input.source)) throw new RangeError('Invalid event source');
  if (!EVENT_KIND_PATTERN.test(input.kind)) throw new RangeError('Invalid event kind');
  if (!Number.isFinite(input.occurredAt.getTime())) throw new RangeError('Invalid event time');
  const key = oneLine(input.dedupeKey);
  if (!key) throw new RangeError('Invalid event dedupe key');
  const dedupeKey = key.length <= 200
    ? key
    : `sha256:${createHash('sha256').update(key).digest('hex')}`;
  const summary = Array.from(oneLine(input.summary));
  if (summary.length === 0) throw new RangeError('Invalid event summary');
  let detail: Record<string, unknown> = withSafeContent(input.detail ?? {});
  if (Buffer.byteLength(JSON.stringify(detail), 'utf8') > EVENT_DETAIL_MAX_BYTES) detail = { truncated: true };
  if (input.notBeforeAt !== undefined && !Number.isFinite(input.notBeforeAt.getTime())) {
    throw new RangeError('Invalid event availability time');
  }
  const identity = oneLine(input.identity ?? dedupeKey);
  if (!identity || identity.length > 200) throw new RangeError('Invalid event identity');
  const material = input.material ?? {
    source: input.source,
    kind: input.kind,
    summary: summary.join(''),
    detail,
    occurredAt: input.occurredAt.toISOString(),
    notBeforeAt: input.notBeforeAt?.toISOString() ?? null,
  };
  let materialJson: string;
  try { materialJson = JSON.stringify(material); }
  catch { throw new RangeError('Invalid event material'); }
  if (Buffer.byteLength(materialJson, 'utf8') > EVENT_DETAIL_MAX_BYTES) {
    throw new RangeError('Invalid event material');
  }
  return {
    source: input.source,
    kind: input.kind,
    dedupeKey,
    summary: summary.length <= EVENT_SUMMARY_MAX ? summary.join('') : `${summary.slice(0, EVENT_SUMMARY_MAX - 1).join('')}…`,
    detail,
    occurredAt: input.occurredAt,
    baseline: input.baseline === true,
    identity,
    materialHash: createHash('sha256').update(materialJson).digest('hex'),
    notBeforeAt: input.notBeforeAt ? new Date(input.notBeforeAt) : null,
    signals: normalizeSignals(input.signals),
  };
}

interface MemoryRow extends QueuedEvent {
  claimedUntil: Date | null;
  retryAt: Date | null;
  processedAt: Date | null;
  outcome: string | null;
  batchId: string | null;
  reopenable: boolean;
  collapsedInto: string | null;
}

function archivedDedupeKey(key: string, generationId: string): string {
  const archived = `${key}:archived:${generationId}`;
  return archived.length <= 200
    ? archived
    : `sha256:${createHash('sha256').update(archived).digest('hex')}`;
}

/** A later successful poll may disclose another feed for an already pending story. */
export function mergedNewsSupport(previous: Record<string, unknown>, event: NormalizedEvent) {
  if (event.source !== 'news' || !Array.isArray(previous.feedKeys) || !Array.isArray(event.detail.feedKeys)) return;
  return mergeNewsEvidence(previous, event.detail);
}

function materialDedupeKey(key: string, materialHash: string): string {
  return `${key.slice(0, 175)}:${materialHash.slice(0, 24)}`;
}

export function createMemoryEventQueueStore(): EventQueueStore & { protect(id: string): void } {
  const rows = new Map<string, MemoryRow>();
  const byKey = new Map<string, string>();
  const batches: Array<EventBatchReservation & { readonly xWatchPromptWake?: boolean }> = [];
  const batchIds = new Map<string, EventBatchReservation & { readonly xWatchPromptWake?: boolean }>();
  const digestWindows = new Set<string>();
  const usedUrgentBypassKeys = new Set<string>();
  let latestUrgentBypass: { at: Date; reason: UrgentSpacingBypassReason } | null = null;
  const reservedDkk = new Map<string, { amount: number; month: string }>();
  const generations = new Map<string, number>();
  const undoReservation = new Map<string, () => void>();
  let continuationReservationInFlight = false;
  let reserveTail: Promise<void> = Promise.resolve();
  const withReserveLock = async <T>(work: () => Promise<T>): Promise<T> => {
    const previous = reserveTail;
    let release!: () => void;
    reserveTail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await work();
    } finally {
      release();
    }
  };
  const view = (row: MemoryRow): QueuedEvent => ({
    id: row.id, source: row.source, kind: row.kind, dedupeKey: row.dedupeKey, summary: row.summary,
    detail: structuredClone(row.detail), occurredAt: row.occurredAt, receivedAt: row.receivedAt, attempts: row.attempts,
    ...(row.identity !== undefined ? { identity: row.identity } : {}),
    ...(row.materialHash !== undefined ? { materialHash: row.materialHash } : {}),
    ...(row.notBeforeAt !== undefined ? { notBeforeAt: row.notBeforeAt } : {}),
    ...(row.signals ? { signals: { ...row.signals } } : {}),
    ...(row.priority ? { priority: row.priority } : {}),
    ...(row.collapsedCount ? { collapsedCount: row.collapsedCount } : {}),
    ...(row.priorityProtected ? { priorityProtected: true } : {}),
    ...(row.processedAt === null && row.outcome !== null ? { heldOutreach: row.outcome } : {}),
  });
  const due = (row: MemoryRow, now: Date, digestBefore?: Date) => row.processedAt === null &&
    (!digestBefore || row.detail.digest === true) &&
    (row.notBeforeAt == null || row.notBeforeAt <= (digestBefore ?? now)) &&
    (row.retryAt === null || row.retryAt <= now) && (row.claimedUntil === null || row.claimedUntil <= now);
  const claimedView = (row: MemoryRow): QueuedEvent => ({ ...view(row), claimId: row.claimId, leaseToken: row.claimedUntil! });
  /** True when the caller names a claim that no longer holds the row, or names none while one does. */
  const lostLease = (row: MemoryRow, token: string | null | undefined, now?: Date) => token
    ? row.claimId !== token || !row.claimedUntil
    : row.claimedUntil !== null && (!now || row.claimedUntil > now);
  return {
    /** Memory only: marks a row as protected, as SQL marks rows waiting before migration 0131. The PI rehearsal copies the flag. */
    protect(id: string) {
      const row = rows.get(id);
      if (row) row.priorityProtected = true;
    },
    supportsSituationOutbox: false,
    async reconcileSituationOutbox() { return { changed: false, pending: false }; },
    async enqueue(input, now) {
      const event = normalizeEvent(input);
      const active = [...rows.values()].find((row) =>
        row.identity === event.identity && row.processedAt === null);
      if (active?.materialHash === event.materialHash) {
        const merged = mergedNewsSupport(active.detail, event);
        if (!merged) return { id: active.id, inserted: false };
        active.detail = merged;
        if (!('scoreSource' in merged) || active.signals?.importance !== event.signals?.importance) active.priority = undefined;
        active.signals = event.signals;
        return { id: active.id, inserted: false, updated: true };
      }
      const existing = byKey.get(event.dedupeKey);
      const existingRow = existing ? rows.get(existing) : undefined;
      if (existingRow && event.source === 'cost' && event.kind === 'spike.daily') {
        return { id: existingRow.id, inserted: false };
      }
      const sameMaterial = [...rows.values()]
        .filter((row) => row.identity === event.identity && row.materialHash === event.materialHash)
        .sort((left, right) => right.receivedAt.getTime() - left.receivedAt.getTime())[0];
      const id = randomUUID();
      const previous = sameMaterial ?? existingRow;
      if (previous?.identity === event.identity &&
          previous.materialHash === event.materialHash &&
          previous.processedAt !== null &&
          !previous.reopenable) {
        return { id: previous.id, inserted: false };
      }
      const reopensPrevious = previous?.identity === event.identity &&
        previous.materialHash === event.materialHash &&
        previous.processedAt !== null &&
        previous.reopenable;
      if (reopensPrevious) {
        if (active) {
          active.processedAt = now;
          active.claimId = undefined;
          active.claimedUntil = null;
          active.outcome = 'superseded by material change';
          active.reopenable = true;
        }
        const archived = archivedDedupeKey(previous.dedupeKey, id);
        byKey.delete(previous.dedupeKey);
        previous.dedupeKey = archived;
        byKey.set(archived, previous.id);
      }
      if (previous && !reopensPrevious && !active && previous.identity !== event.identity) {
        return { id: previous.id, inserted: false };
      }
      if (active) {
        active.processedAt = now;
        active.claimId = undefined;
        active.claimedUntil = null;
        active.outcome = 'superseded by material change';
        active.reopenable = true;
      }
      const baseOccupied = byKey.has(event.dedupeKey);
      const dedupeKey = baseOccupied || active
        ? materialDedupeKey(event.dedupeKey, event.materialHash)
        : event.dedupeKey;
      rows.set(id, {
        id, source: event.source, kind: event.kind, dedupeKey, summary: event.summary,
        detail: event.detail, occurredAt: event.occurredAt, receivedAt: now, attempts: 0,
        identity: event.identity, materialHash: event.materialHash, notBeforeAt: event.notBeforeAt,
        ...(event.signals ? { signals: event.signals } : {}),
        claimedUntil: null, retryAt: null, processedAt: event.baseline ? now : null,
        outcome: event.baseline ? 'baseline' : null, batchId: null, reopenable: false, collapsedInto: null,
      });
      byKey.set(dedupeKey, id);
      return { id, inserted: true };
    },
    async cancel(identity, now, reason) {
      let changed = false;
      for (const row of rows.values()) {
        if (row.identity !== identity || row.processedAt !== null) continue;
        row.processedAt = now;
        row.claimId = undefined;
        row.claimedUntil = null;
        row.outcome = reason.slice(0, 400);
        row.reopenable = true;
        changed = true;
      }
      return changed;
    },
    async closePending(source, now, outcome) {
      let closed = 0;
      for (const row of rows.values()) {
        if (row.source !== source || row.processedAt !== null) continue;
        row.processedAt = now;
        row.claimId = undefined;
        row.claimedUntil = null;
        row.outcome = outcome.slice(0, 400);
        row.reopenable = false;
        closed += 1;
      }
      return closed;
    },
    async hasWork(now) { return [...rows.values()].some((row) => due(row, now)); },
    async nextDueAt(only, after) {
      const times = [...rows.values()].filter((row) => row.processedAt === null && (only !== 'owner' || isOwnerEvent(row)))
        .map((row) => Math.max(
          row.retryAt?.getTime() ?? 0,
          row.claimedUntil?.getTime() ?? 0,
          row.notBeforeAt?.getTime() ?? 0,
          row.receivedAt.getTime(),
        )).filter((at) => after === undefined || at > after.getTime());
      return times.length ? new Date(Math.min(...times)) : null;
    },
    async peekDue(now, limit, digestBefore) {
      return [...rows.values()].filter(row => due(row, now, digestBefore))
        .sort(compareEventsForClaim).slice(0, limit).map(row => row.claimedUntil ? claimedView(row) : view(row));
    },
    async claim(now, limit, leaseMs, digestBefore) {
      const claimed = [...rows.values()].filter((row) => due(row, now, digestBefore))
        .sort(compareEventsForClaim).slice(0, limit);
      for (const row of claimed) {
        row.claimId = randomUUID();
        row.claimedUntil = new Date(now.getTime() + leaseMs);
        row.attempts += 1;
      }
      return claimed.map(claimedView);
    },
    async sourceReferences(now) {
      return [...rows.values()].filter(row => due(row, now) && (row.detail.feedKeys || row.detail.watchIds))
        .map(({ id, source, kind, signals, priority, detail: { feedKeys, feedVersions, watchIds, watchRevision, delivery, scoreSource } }) =>
          ({ id, source, kind, signals, detail: { feedKeys, feedVersions, watchIds, watchRevision, delivery, scoreSource, scored: !!priority?.contextHash } }));
    },
    async invalidateImportance(changes) {
      for (const { id, importance } of changes) {
        const row = rows.get(id);
        if (!row || row.processedAt) continue;
        row.signals = { ...row.signals, importance };
        row.priority = undefined;
      }
    },
    async peekWindow(now, limit, decay, contextPrefix) {
      return [...rows.values()].filter((row) => due(row, now))
        .map(row => ({ row, rank: row.priority && matchesRanking(contextPrefix, row.priority)
          ? row.priority.score * decayFactor(row, now, decay) : UNSCORED_RANK }))
        .sort((left, right) => right.rank - left.rank || compareEventsForClaim(left.row, right.row) ||
          (left.row.id < right.row.id ? -1 : left.row.id > right.row.id ? 1 : 0))
        .slice(0, limit).map(({ row }) => view(row));
    },
    async recordScores(scores) {
      for (const { id, priority, importance, fingerprint } of scores) {
        const row = rows.get(id);
        if (row && row.processedAt === null) {
          row.priority = priority;
          if (fingerprint) row.detail = { ...row.detail, scoreSource: fingerprint };
          if (importance) row.signals = { ...row.signals, importance };
        }
      }
    },
    async claimIds(now, ids, leaseMs) {
      const claimed: MemoryRow[] = [];
      for (const id of ids) {
        const row = rows.get(id);
        if (!row || !due(row, now)) continue;
        row.claimId = randomUUID();
        row.claimedUntil = new Date(now.getTime() + leaseMs);
        row.attempts += 1;
        claimed.push(row);
      }
      return claimed.map(claimedView);
    },
    async outcomeStats(since) {
      const stats = new Map<string, { sent: number; quiet: number }>();
      for (const row of rows.values()) {
        const result = trackedOutcome(row.outcome);
        if (!row.processedAt || row.processedAt < since || !result) continue;
        const key = `${row.source}:${row.kind}`;
        const entry = stats.get(key) ?? { sent: 0, quiet: 0 };
        entry[result] += 1;
        stats.set(key, entry);
      }
      // Ratings of messages are kept in SQL only.
      return new Map([...stats].map(([key, { sent, quiet }]) => [key, { sent, quiet, useful: 0, wrong: 0 }]));
    },
    async explain({ eventId, since, limit, reconciliation }) {
      return [...rows.values()]
        .filter(row => (!eventId || row.id === eventId) && (!since || row.receivedAt >= since)
          && (!reconciliation || row.outcome === 'legacy effect needs reconciliation'))
        .sort((left, right) => right.receivedAt.getTime() - left.receivedAt.getTime())
        .slice(0, limit)
        .map((row): EventPriorityRecord => ({
          occurredAt: row.occurredAt, id: row.id, source: row.source, kind: row.kind, receivedAt: row.receivedAt, processedAt: row.processedAt,
          outcome: row.outcome, priority: row.priority ?? null, collapsedCount: row.collapsedCount ?? 0,
          collapsedInto: row.collapsedInto, protected: row.priorityProtected === true,
          subjectAt: row.signals?.subjectAt ?? null, ownerDirect: row.signals?.ownerDirect ?? null,
          importance: row.signals?.importance ?? null, group: row.signals?.group ?? null, attempts: row.attempts,
        }));
    },
    async settle(settlements, now, leases) {
      for (const { id, outcome, batchId, reopenable, collapsedInto, collapsedCount } of settlements) {
        const row = rows.get(id);
        if (!row || lostLease(row, leases?.get(id), now)) continue;
        if (collapsedInto) {
          if (row.processedAt !== null) continue;
          const lead = rows.get(collapsedInto);
          if (lead && lead.processedAt === null) lead.collapsedCount = (lead.collapsedCount ?? 0) + (collapsedCount ?? 1);
          row.collapsedInto = collapsedInto;
        }
        row.processedAt = now;
        row.claimId = row.claimedUntil && row.claimedUntil > now ? leases?.get(id) ?? undefined : undefined;
        row.claimedUntil = null;
        row.outcome = outcome.slice(0, 400);
        row.batchId = batchId ?? null;
        row.reopenable = reopenable === true;
      }
    },
    async retryLater(ids, retryAt, reason, held, _noticeWakeId, leases, now) {
      for (const id of ids) {
        const row = rows.get(id);
        if (!row || row.processedAt || lostLease(row, leases?.get(id), now)) continue;
        if (reason === 'deferred' && row.claimedUntil) row.attempts = Math.max(0, row.attempts - 1);
        if (held !== undefined) row.outcome = held.slice(0, 400);
        row.claimedUntil = null;
        row.claimId = undefined;
        row.retryAt = retryAt;
      }
    },
    async startBatch(batchId, now, _eventCount, metadata) {
      if (batchIds.has(batchId)) return;
      const reservation = {
        at: new Date(now),
        activationType: metadata?.activationType ?? 'event',
      } as const;
      batches.push(reservation);
      batchIds.set(batchId, reservation);
    },
    async authorizeDispatch({ events, now, run }) {
      if (run && !await run.held()) return 'lost';
      return events.every(({ id, claimId }) => {
        const row = rows.get(id);
        return claimId && row?.claimId === claimId && (row.processedAt !== null || (row.claimedUntil && row.claimedUntil > now));
      }) ? 'held' : 'lost';
    },
    async renewClaims(now, leaseMs, held) {
      const renewed = new Map<string, Date | null>();
      for (const [id, token] of held) {
        const row = rows.get(id);
        if (!row || row.claimId !== token) continue;
        if (row.processedAt !== null) { renewed.set(id, null); continue; }
        if (!row.claimedUntil || row.claimedUntil <= now) continue;
        row.claimedUntil = new Date(now.getTime() + leaseMs);
        renewed.set(id, row.claimedUntil);
      }
      return renewed;
    },
    async reconcileBatch(batchId) { reservedDkk.delete(batchId); undoReservation.delete(batchId); },
    async releaseBatch(batchId, generation) {
      await withReserveLock(async () => {
        if (generations.get(batchId) !== generation) return;
        if (reservedDkk.has(batchId)) undoReservation.get(batchId)?.();
        undoReservation.delete(batchId);
      });
    },
    async reserveBatch(input) {
      return withReserveLock(async () => {
        const previous = generations.get(input.batchId);
        const transfer = previous !== undefined && input.generation !== undefined && input.generation > previous &&
          input.continuationObservedDkk === undefined && reservedDkk.has(input.batchId);
        if (transfer) {
          undoReservation.get(input.batchId)?.();
          undoReservation.delete(input.batchId);
        }
        const existing = batchIds.get(input.batchId);
        const last = batches.at(-1) ?? null;
        const sampled = input.sampleTime();
        const { at, dayStart } = sampled;
        const used = batches.filter(({ at: createdAt }) => createdAt >= dayStart).length;
        const denied = (reason: NonNullable<EventBatchReserveResult['reason']>): EventBatchReserveResult => ({
          allowed: false,
          reason,
          status: { used, allowed: input.fallbackAllowed, last },
        });
        if (previous !== undefined && !transfer && (existing || (input.generation ?? 0) < previous) && previous !== input.generation) return denied('policy_changed');
        if (existing) {
          if (input.continuationObservedDkk !== undefined) {
            if (continuationReservationInFlight) return denied('budget_exhausted');
            continuationReservationInFlight = true;
            try {
              const currentMonth = monthKey(at);
              const currentReserved = reservedDkk.get(input.batchId);
              if (!currentReserved || currentReserved.month !== currentMonth) return denied('budget_exhausted');
              const target = Math.max(currentReserved.amount, input.continuationObservedDkk + input.worstCaseDkk);
              const fallbackSpent = input.fallbackSpentDkkForMonth
                ? await input.fallbackSpentDkkForMonth(currentMonth)
                : input.fallbackSpentDkk ?? 0;
              const otherReserved = [...reservedDkk.entries()]
                .filter(([id, reservation]) => id !== input.batchId && reservation.month === currentMonth)
                .reduce((sum, [, reservation]) => sum + reservation.amount, 0);
              // Memory mode tracks only unreconciled batches; SQL uses its owner lock and spend rows for production admission.
              if (input.fallbackBudgetDkk !== undefined &&
                  fallbackSpent + otherReserved + target > input.fallbackBudgetDkk + 1e-9) {
                return denied('budget_exhausted');
              }
              reservedDkk.set(input.batchId, { amount: target, month: currentMonth });
            } finally {
              continuationReservationInFlight = false;
            }
          }
          return {
            allowed: true,
            status: { used, allowed: input.fallbackAllowed, last },
          };
        }
        if (input.continuationObservedDkk !== undefined) return denied('budget_exhausted');
        if (input.digestWindow && digestWindowAliases(input.digestWindow).some((key) => digestWindows.has(key))) {
          return denied('digest_reserved');
        }
        if (used >= input.fallbackAllowed) return denied('daily_cap');
        if (input.paced && used >= releasedBy(input.fallbackAllowed, at, input.paced.morning)) return denied('paced');
        const isSpaced = last !== null && at.getTime() - last.at.getTime() < input.minimumGapMs;
        const applyUrgentBypass = isSpaced &&
          input.urgentSpacingBypass !== undefined &&
          !usedUrgentBypassKeys.has(input.urgentSpacingBypass.key);
        if (isSpaced && !applyUrgentBypass) return denied('spaced');
        if (input.fallbackBudgetDkk !== undefined) {
          const currentMonth = monthKey(at);
          const fallbackSpent = input.fallbackSpentDkkForMonth
            ? await input.fallbackSpentDkkForMonth(currentMonth)
            : input.fallbackSpentDkk ?? 0;
          const otherReserved = [...reservedDkk.values()]
            .filter((reservation) => reservation.month === currentMonth)
            .reduce((sum, reservation) => sum + reservation.amount, 0);
          if (input.fallbackBudgetDkk <= 0 ||
              fallbackSpent + otherReserved + input.worstCaseDkk > input.fallbackBudgetDkk + 1e-9) {
            return denied('budget_exhausted');
          }
        }
        if (input.backgroundOnly && input.fallbackBudgetDkk !== undefined && input.fallbackDayTotals &&
            dayBudget(input.fallbackBudgetDkk, await input.fallbackDayTotals(monthKey(at), dayStart), at).spent) {
          return denied('daily_budget');
        }
        if (input.xWatchPromptWake) {
          const reserve = input.xWatchTurnReserve ?? 0;
          if (input.fallbackAllowed - used <= reserve) return denied('daily_budget');
          if (input.xWatchPromptLimit !== undefined) {
            let xUsed = 0;
            for (const [batchId, batch] of batchIds) {
              if (batch.at < dayStart) continue;
              if (batch.xWatchPromptWake === true) {
                xUsed += 1;
                continue;
              }
              if (batch.activationType !== 'event') continue;
              let hasPromptX = false;
              let hasOwner = false;
              for (const row of rows.values()) {
                if (row.batchId !== batchId) continue;
                if (isPromptXWatchEvent(row)) hasPromptX = true;
                if (isOwnerEvent(row)) hasOwner = true;
              }
              if (hasPromptX && !hasOwner) xUsed += 1;
            }
            if (xUsed >= input.xWatchPromptLimit) return denied('daily_budget');
          }
        }
        const reservation = {
          at: new Date(at),
          activationType: input.activationType,
          ...(input.xWatchPromptWake ? { xWatchPromptWake: true } : {}),
        } as const;
        batches.push(reservation);
        if (input.generation !== undefined) generations.set(input.batchId, input.generation);
        batchIds.set(input.batchId, reservation);
        reservedDkk.set(input.batchId, { amount: input.worstCaseDkk, month: monthKey(at) });
        if (input.digestWindow) digestWindows.add(input.digestWindow);
        const previousBypass = latestUrgentBypass;
        const bypass = applyUrgentBypass ? input.urgentSpacingBypass : undefined;
        if (bypass) {
          usedUrgentBypassKeys.add(bypass.key);
          latestUrgentBypass = { at: new Date(at), reason: bypass.reason };
        }
        const recordedBypass = latestUrgentBypass;
        undoReservation.set(input.batchId, () => {
          batches.splice(batches.indexOf(reservation), 1);
          batchIds.delete(input.batchId);
          reservedDkk.delete(input.batchId);
          if (input.digestWindow) digestWindows.delete(input.digestWindow);
          if (!bypass) return;
          usedUrgentBypassKeys.delete(bypass.key);
          if (latestUrgentBypass === recordedBypass) latestUrgentBypass = previousBypass;
        });
        return {
          allowed: true,
          ...(applyUrgentBypass && input.urgentSpacingBypass ? { urgentSpacingBypassed: input.urgentSpacingBypass.reason } : {}),
          status: {
            used: used + 1,
            allowed: input.fallbackAllowed,
            last: { at: reservation.at, activationType: reservation.activationType },
          },
        };
      });
    },
    async modelBatchesSince(since) { return batches.filter(({ at }) => at >= since).length; },
    async xWatchPromptBatchesSince(since) {
      let count = 0;
      for (const [batchId, batch] of batchIds) {
        if (batch.at < since) continue;
        if (batch.xWatchPromptWake === true) {
          count += 1;
          continue;
        }
        if (batch.activationType !== 'event') continue;
        let hasPromptX = false;
        let hasOwner = false;
        for (const row of rows.values()) {
          if (row.batchId !== batchId) continue;
          if (isPromptXWatchEvent(row)) hasPromptX = true;
          if (isOwnerEvent(row)) hasOwner = true;
        }
        if (hasPromptX && !hasOwner) count += 1;
      }
      return count;
    },
    async lastBatch() {
      if (batches.length === 0) return null;
      const value = batches.reduce((latest, entry) => entry.at > latest.at ? entry : latest);
      return { ...value, at: new Date(value.at) };
    },
    async lastUrgentSpacingBypass() {
      return latestUrgentBypass ? { at: new Date(latestUrgentBypass.at), reason: latestUrgentBypass.reason } : null;
    },
    async recovery(now) {
      const open = [...rows.values()].filter((row) => row.processedAt === null);
      return {
        pending: open.length,
        leased: open.filter((row) => row.claimedUntil !== null && row.claimedUntil > now).length,
        retrying: open.filter((row) => row.retryAt !== null && row.retryAt > now).length,
      };
    },
    async escalatedSince(source, since) {
      return [...rows.values()].filter((row) => row.source === source && row.batchId !== null &&
        row.processedAt !== null && row.processedAt >= since).length;
    },
    async hasSource(source, kind) {
      return [...rows.values()].some(row => row.source === source && (kind === undefined || row.kind === kind));
    },
    async lastDigest() {
      let last: DigestDecision | null = null;
      for (const row of rows.values()) {
        if (row.processedAt && (!last || row.processedAt > last.at)) {
          last = digestDecision(row.processedAt, row.outcome) ?? last;
        }
      }
      return last;
    },
    async lastOutreach() {
      const rank = (outcome: BackgroundOutreachOutcome) => outcome === 'sent' ? 0 : outcome === 'held' ? 1 : 2;
      let last: BackgroundOutreachDecision | null = null;
      for (const row of rows.values()) {
        if (!row.processedAt) continue;
        const next = backgroundOutreachDecision(row.processedAt, row.outcome);
        if (!next) continue;
        if (!last || next.at > last.at || (next.at.getTime() === last.at.getTime() && rank(next.outcome) < rank(last.outcome))) {
          last = next;
        }
      }
      return last;
    },
    async purge(olderThan) {
      let removed = 0;
      for (const [id, row] of rows) {
        if (row.processedAt && row.processedAt < olderThan) {
          rows.delete(id);
          byKey.delete(row.dedupeKey);
          removed += 1;
        }
      }
      return removed;
    },
  };
}
