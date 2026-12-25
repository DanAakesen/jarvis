import { sourceIds, type SourceId } from '../types.js';
import type { EventPriority, EventSignals } from './priority/types.js';

export const outreachTiers = ['low', 'medium', 'high'] as const;
export type OutreachTier = typeof outreachTiers[number];
export type OutreachRating = 'up' | 'down';

export const EVENT_SUMMARY_MAX = 400;
export const EVENT_DETAIL_MAX_BYTES = 4_096;
const HOUR_MS = 60 * 60_000;
export const EVENT_MAX_AGE_MS = 24 * HOUR_MS;
/** A feed is polled for articles from the last 48 hours, so an article found late in that window is still reviewed. */
export const NEWS_EVENT_MAX_AGE_MS = 48 * HOUR_MS;

/** How long after the subject happened an event may still be reviewed when it is first found. */
export function eventMaxAgeMs(event: Pick<ProactiveEventInput, 'source'>): number {
  return event.source === 'news' ? NEWS_EVENT_MAX_AGE_MS : EVENT_MAX_AGE_MS;
}

export const EVENT_SOURCE_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/u;
export const EVENT_KIND_PATTERN = /^[a-z][a-z0-9_.:-]{0,95}$/u;

// Non-GitHub signals can mirror GitHub activity without opening another review wake.
export function isGitHubActivity(event: Pick<ProactiveEventInput, 'source' | 'kind'>): boolean {
  return event.source === 'github' || (event.source === 'alert' && event.kind === 'deployment_failure') ||
    (event.source === 'worker' && event.kind === 'task.pull_request_opened');
}

export function isDigestChange(event: Pick<ProactiveEventInput, 'detail'>): boolean {
  return event.detail?.digest === true;
}

export function contextOnlyReason(event: Pick<ProactiveEventInput, 'source' | 'kind' | 'detail'>): string | undefined {
  // The periodic review timer is retired (#2259); a review still queued is closed unread.
  if (event.source === 'timer') return 'timer_retired';
  if (event.source === 'location' && event.kind === 'observation.unavailable' &&
      event.detail?.reason === 'location_observation_stale') return 'location_expired_context_only';
  if (isDigestChange(event) && event.source !== 'weather') return undefined;
  if (event.source === 'notes' && event.kind.startsWith('vault.')) return undefined;
  if (event.source === 'x' && event.kind === 'watch.matched') return undefined;
  if (isGitHubActivity(event) && event.source !== 'github') return 'github_context_only';
  if (event.source === 'notes' || event.source === 'todos' || event.source === 'x') return event.source + '_context_only';
  return event.source === 'weather' ? 'weather_context_only' : undefined;
}

export type EventClass = 'owner' | 'background';

interface OwnerEventRule {
  readonly source: string;
  /** Exact kinds. Every kind of the source when omitted. */
  readonly kinds?: readonly string[];
  readonly kindPrefix?: string;
  /** A `detail` flag that must be true for the rule to match. */
  readonly detailFlag?: string;
}

/**
 * The one list of what Dan has to act on. A matching event is owner class: the queue claims it before everything else and
 * its wake answers only to the monthly cap and the daily turn fuse. Everything that matches no rule is background class:
 * GitHub activity, observations, worker and cost signals. A wake only background events start also answers to
 * the daily allowance in money (`dayBudget`); when it is spent they ride along in the next owner wake or scheduled run.
 * The in-memory queue and the SQL store both read this list, so they cannot drift. Change the owner class here. With the
 * priority screen on (#2229) the brain claims by score first and uses this order as the tie-break; the table also decides
 * which wakes answer to the daily allowance and orders the scheduled runs.
 */
export const OWNER_EVENT_RULES: readonly OwnerEventRule[] = [
  { source: 'mail', kinds: ['message.new'] },
  { source: 'calendar', kinds: ['event.created', 'event.moved', 'event.cancelled', 'event.updated', 'event.new_or_changed', 'event.work_declined', 'calendar.clash'] },
  // A non-baseline notes event is an edit Dan made. Jarvis-made and first-poll changes are stored as baseline.
  { source: 'notes', kindPrefix: 'vault.' },
  { source: 'followup' },
  { source: 'reminder' },
  { source: 'alert' },
  // Urgent GitHub: a failed Deploy run, and a failed CI check on the default branch (its producer only reports those).
  { source: 'github', kinds: ['workflow_run.failure'], detailFlag: 'deployment' },
  { source: 'github', kinds: ['check_run.failure'] },
];

/**
 * An X watch match waiting for PI to judge its transient live post text (15m in-memory TTL).
 * Reset echoes (`already_notified` and `inbox_only`) already delivered or filed their own alert and never force a wake.
 */
export function isPromptXWatchEvent(
  event: Pick<ProactiveEventInput, 'source' | 'kind'> & Partial<Pick<ProactiveEventInput, 'detail'>>,
): boolean {
  return event.source === 'x' &&
    event.kind === 'watch.matched' &&
    event.detail?.delivery !== 'already_notified' &&
    event.detail?.delivery !== 'inbox_only';
}

function matchesOwnerRule(event: Pick<ProactiveEventInput, 'source' | 'kind' | 'detail'>, rule: OwnerEventRule): boolean {
  return event.source === rule.source &&
    (!rule.kinds || rule.kinds.includes(event.kind)) &&
    (!rule.kindPrefix || event.kind.startsWith(rule.kindPrefix)) &&
    (!rule.detailFlag || event.detail?.[rule.detailFlag] === true);
}

export function eventClass(event: Pick<ProactiveEventInput, 'source' | 'kind' | 'detail'>): EventClass {
  return OWNER_EVENT_RULES.some(rule => matchesOwnerRule(event, rule)) ? 'owner' : 'background';
}

export function isOwnerEvent(event: Pick<ProactiveEventInput, 'source' | 'kind' | 'detail'>): boolean {
  return eventClass(event) === 'owner';
}

// Break ties before the bounded scoring window, and after PI's score. Keep the owner class first.
function importanceOrder(event: Pick<QueuedEvent, 'signals'>) {
  return event.signals?.importance === 'critical' ? 0 : event.signals?.importance === 'high' ? 1 : 2;
}
export function compareEventsForClaim(
  left: Pick<QueuedEvent, 'source' | 'kind' | 'detail' | 'receivedAt' | 'signals'>,
  right: Pick<QueuedEvent, 'source' | 'kind' | 'detail' | 'receivedAt' | 'signals'>,
): number {
  return Number(!isOwnerEvent(left)) - Number(!isOwnerEvent(right)) ||
    importanceOrder(left) - importanceOrder(right) || left.receivedAt.getTime() - right.receivedAt.getTime();
}

const sqlLiteral = (value: string) => `N'${value.replaceAll("'", "''")}'`;
const sqlLikePattern = (prefix: string) => sqlLiteral(prefix.replace(/[%_[]/gu, '[$&]') + '%');

/** The same rules as SQL over `source`, `kind` and `detail_json`, for ordering rows in the database. */
export const OWNER_EVENT_SQL_PREDICATE = '(' + OWNER_EVENT_RULES.map(rule => {
  const parts = [`source = ${sqlLiteral(rule.source)}`];
  if (rule.kinds) parts.push(`kind IN (${rule.kinds.map(sqlLiteral).join(', ')})`);
  if (rule.kindPrefix) parts.push(`kind LIKE ${sqlLikePattern(rule.kindPrefix)}`);
  if (rule.detailFlag) {
    parts.push(`JSON_VALUE(CASE WHEN ISJSON(detail_json) = 1 THEN detail_json ELSE N'{}' END, ${sqlLiteral('$.' + rule.detailFlag)}) = N'true'`);
  }
  return `(${parts.join(' AND ')})`;
}).join(' OR ') + ')';

/** SQL twin of `isPromptXWatchEvent` over `source`, `kind` and `detail_json`. */
export const PROMPT_X_WATCH_EVENT_SQL_PREDICATE =
  `(source = N'x' AND kind = N'watch.matched' AND ` +
  `ISNULL(JSON_VALUE(CASE WHEN ISJSON(detail_json) = 1 THEN detail_json ELSE N'{}' END, N'$.delivery'), N'') ` +
  `NOT IN (N'already_notified', N'inbox_only'))`;

/** Owner class sorts first. */
export const EVENT_CLAIM_ORDER_SQL = `CASE WHEN ${OWNER_EVENT_SQL_PREDICATE} THEN 0 ELSE 1 END, CASE signal_importance WHEN 'critical' THEN 0 WHEN 'high' THEN 1 ELSE 2 END, received_at, id`;

/** The Proactive source switch that governs a bare event source, if there is one: GitHub and Worker results belong to Factory. */
export function eventSourceSwitch(source: string): SourceId | undefined {
  if ((sourceIds as readonly string[]).includes(source)) return source as SourceId;
  return source === 'github' || source === 'worker' ? 'factory' : undefined;
}

/**
 * Every Proactive source an event rests on: the one its own source follows, and any it declares in `detail.evidenceSources`
 * (a failed reminder rests on Todos, a follow-up on the sources it was made from). The queue's entrance does not queue the
 * event while one of them is off, the brain settles it as source disabled, and these are the sources the wake can offer as
 * evidence for it: an event that rests on none can never back a message to Dan.
 */
export function eventSourceSwitches(
  event: { readonly source: string; readonly detail?: Record<string, unknown> | undefined },
): SourceId[] {
  const own = eventSourceSwitch(event.source);
  const declared = event.detail?.evidenceSources;
  const evidence = Array.isArray(declared)
    ? declared.filter((value): value is SourceId =>
      typeof value === 'string' && (sourceIds as readonly string[]).includes(value))
    : [];
  return [...new Set([...(own ? [own] : []), ...evidence])];
}

/** Source and kind are free text on purpose: a new producer needs no schema or enum change. */
export interface ProactiveEventInput {
  source: string;
  kind: string;
  dedupeKey: string;
  summary: string;
  detail?: Record<string, unknown>;
  occurredAt: Date;
  /** Stable source object identity. Dedupe and updates are scoped to this, not prose. */
  identity?: string;
  /** The material state that changed. It is hashed at the queue boundary. */
  material?: unknown;
  /** Earliest time the existing queue may claim this event. */
  notBeforeAt?: Date;
  /** Record the event as already seen so a first poll never floods the model. */
  baseline?: boolean;
  /** General facts the producer knows about its own event; they feed the priority score and nothing else. */
  signals?: EventSignals;
}

export interface QueuedEvent {
  id: string;
  source: string;
  kind: string;
  dedupeKey: string;
  summary: string;
  detail: Record<string, unknown>;
  occurredAt: Date;
  receivedAt: Date;
  attempts: number;
  identity?: string | null;
  materialHash?: string | null;
  notBeforeAt?: Date | null;
  signals?: EventSignals | undefined;
  /** Set once the event is scored by the priority screen. */
  priority?: EventPriority | undefined;
  /** How many similar events were folded into this one instead of waking the brain separately. */
  collapsedCount?: number | undefined;
  /** Set on rows that were already waiting when scoring began: they are scored but never closed or folded away. */
  priorityProtected?: boolean | undefined;
  /** The receipt of the wake that held a message about this event and gave it back to wait (`returnedHold` reads it). */
  heldOutreach?: string | undefined;
  /** Set by `claim` and `claimIds`: the lease end that claim wrote. A later claim writes a later one, so a stale holder is told apart. */
  leaseToken?: Date | undefined;
}

export interface ProactiveEventSink {
  /** A sink that can tell reports what the queue did; one that cannot returns nothing, and callers must not rely on it. */
  enqueue(event: ProactiveEventInput): Promise<void | { inserted: boolean; updated?: boolean }>;
}

export const outreachCategories = [
  'deadline', 'clash', 'travel', 'todo', 'prep', 'news', 'weather', 'status', 'suggestion',
] as const;

export interface OutreachDecision {
  eventIds: string[];
  tier: OutreachTier;
  title: string;
  body: string;
  why: string;
  category: typeof outreachCategories[number];
}

export interface QuietDecision {
  eventId: string;
  why: string;
}

export interface ChannelOutcome {
  channel: string;
  status: 'sent' | 'failed' | 'skipped';
  reason: string | null;
}

export interface OutreachRecord extends OutreachDecision {
  id: string;
  batchId: string;
  itemId: string | null;
  delivery: ChannelOutcome[];
  pushedAt: string | null;
  rating: OutreachRating | null;
  ratingNote: string | null;
  ratedAt?: string | null;
  /** The chat message that carried this outreach, when it was a PI message (the full text, not a 400 character cut). */
  messageId?: string | null;
  createdAt: string;
}

/**
 * A way to reach the owner. The tier policy asks every channel registered for a tier to deliver.
 * A later VoIP call is one more channel with `tiers: ['high']`; nothing else changes.
 */
export interface OutreachChannel {
  id: string;
  tiers: readonly OutreachTier[];
  deliver(outreach: OutreachRecord, signal: AbortSignal): Promise<ChannelOutcome>;
}
