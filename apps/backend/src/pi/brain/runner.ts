import { currentPiWorker, piWorker } from '../../proactive/worker-context.js';
import type { OwnerWorkRegistry } from '../../core/owner-work.js';
import { BriefingEvidence } from '../../home/briefing-evidence.js';
import { jobQueue } from './job.js';
import { isWatchChange, picturePath, type WatchPicture } from '../watch/picture.js';
import { randomUUID } from 'node:crypto';
import { projectSource } from '../../proactive/events/priority/service.js';
import { sourceEligibility } from '../../proactive/source-inputs.js';
import { currentMatches, watchRevision } from '../../proactive/x-watch-rules.js';
import type { XWatchlist } from '@jarvis/contracts';
import {
  budgetState, canRunWithinBudget, effectiveProactiveBudget,
} from '../../proactive/budget.js';
import { calendarDiscovery } from '../../proactive/sources/calendar-reader.js';
import { defaultBrainInstructions } from '../../proactive/brain-instructions.js';
import { digestWindow, nextDigestAt } from '../../proactive/events/digest.js';
import {
  afterHoldReceipt, backgroundOutreachDecision, backgroundOutreachReceipt, digestHeldReceipt, isCorrectableHold, outreachRefusalReason, returnedHold,
  type BackgroundOutreachDecision, type EventQueueStore, type OutreachHoldReason, type OutreachRefusalCode,
} from '../../proactive/events/event-queue.js';
import { CLAIM_MARGIN_MS, holdingClaims } from '../../proactive/events/lease-guard.js';
import { MAX_EVENT_ATTEMPTS, X_REVIEW_FAILED, X_UNREAD_NOTICE_PENDING, reviewExhausted } from '../../proactive/events/rules.js';
import type { PriorityService, ScreenResult } from '../../proactive/events/priority/service.js';
import { actByDeadline } from '../../proactive/events/priority/plan.js';
import { defaultPriorityPolicySettings } from '../../proactive/events/priority/policy.js';
import { nextReleaseAt, releasedBy } from '../../proactive/pacing.js';
import {
  eventMaxAgeMs, eventSourceSwitches, contextOnlyReason, isDigestChange, isOwnerEvent, isPromptXWatchEvent, type QueuedEvent,
} from '../../proactive/events/types.js';
import type { ProactiveStore } from '../../proactive/store.js';
import { wakeFacts } from '../../proactive/wake-log.js';
import {
  dayKey, effectiveProactiveSchedule, isMorningSlotKey, localTimeLabel, monthKey, nextCopenhagenDayStart, nextSlotAfter,
} from '../../proactive/time.js';
import type { ProactiveSchedule } from '../../proactive/types.js';
import {
  RELEASED_RUN_REASON, RUN_LEASE_MS, sourceIds, type FindingsStoredContext, type InboxReviewResult, type RunClaim, type ScheduledRunResult,
  type SourceId,
} from '../../proactive/types.js';
import { effectiveDailyXWatchChecksLimit, proactiveSettingsRevision } from '../../proactive/preferences.js';
import {
  directRequestBoundDkk, PI_WAKE_PREFLIGHT_USAGE, piUsageDetails, verifiedPiCostDkk, verifiedPiWakePreflightDkk,
} from '../pricing.js';
import type { PiBrainRun } from '../turns.js';
import { hasCredentialMarker } from '../../core/memory-policy.js';
import { clipGraphemes } from '../../core/tool-receipt.js';
import { claimsUnbackedAction, unconfirmedActionNote } from '../claim-check.js';
import { PiGatewayError } from '../errors.js';
import { shouldRedact } from '../../vault/index.js';
import { safeProactiveNotificationBody } from '../../push/reply-notifications.js';
import { inspectWork, type WorkReference, type WakeWorkStore } from './work.js';
import type { BrainWakeInput, PiBrainRunResult, PiGateway } from '../gateway.js';
import type { PiProactiveEvidence, PiStore } from '../store.js';
import {
  BrainCommsRefusal, MAX_BRAIN_MESSAGE_CHARACTERS, RECENT_ACTION_WINDOW_MS, actionReceiptText, citedFacts, reconcileWakeActions,
  type BrainComms, type BrainCommsSend, type BrainCommsSent, type DeliveredActionSnapshot,
} from './comms.js';
import { deliveredActionKey, type PiActionCertainty, type PiActionReceipt, type PiActionReceiptStore } from '../../database/pi-action-receipts.js';
import type { DecisionLog, DecisionRecord } from './decision-log.js';
import { refusedBy, type BrainLogReason, type BrainTickOutcome, type WakeRefusal } from './outcomes.js';
import { legacyRouteGate, type BrainRoute, type BrainRouteBlock, type BrainRouteGate, type BrainRoutePin } from './route.js';
import { MAX_WAKE_EVENTS, activationEvidence, alreadyToldSection, formatWake, parseMorningCheckIn, wakeDecisions } from './wake.js';
import { ownerFeedback } from './owner-feedback.js';
import { MAIL_SINCE_LOOK_MAX_HOURS } from './coming-up.js';
import {
  MIN_WAKE_GAP_MS,
  URGENT_BYPASS_IMMINENT_HORIZON_MS,
  canForceXWatchPromptWake,
  createPiBackgroundSlotService,
  evaluateUrgentSpacingBypass,
  type PiBackgroundSlotService,
} from '../activation-slots.js';

/** Exact cost guards. One wake covers many events; wakes are spaced and counted. */
export { MIN_WAKE_GAP_MS } from '../activation-slots.js';
const LEASE_MS = 6 * 60_000;
const HOUR_MS = 60 * 60_000;
const RETRY_MS = 5 * 60_000;
/** How soon a tick screens again when scoring left events unscored and everything scored so far only waits. */
const RESCREEN_MS = 60_000;
const defaultMaxAgeMs = 24 * HOUR_MS;
/** Marks an event whose direct-route assessment failed, so no score or age heuristic closes it unjudged. */
const ASSESSMENT_FAILED = 'assessment failed';
/** A paid try judged nothing. A due change that carries this has had its one prompt retry. */
const PAID_ASSESSMENT_FAILED = 'assessment failed after paid work';
const awaitsPaidRetry = (held: string | undefined) => held === undefined || held === ASSESSMENT_FAILED ||
  held === 'review pending' || held === 'fresh review pending' || held === 'action pending';
/** Direct replies that were paid for, judged nothing and would likely repeat for the same input. */
const PAID_DEAD_ENDS: ReadonlySet<string> = new Set(['max_output_tokens', 'reduced_response_truncated', 'content_filter',
  'incomplete_response', 'empty_response', 'refused', 'client_call_without_id', 'client_tool_round_limit',
  'too_many_client_calls', 'served_model_mismatch']);
/** True when the event was found after its age window closed: 24 hours after it happened, 48 for a news article. */
const foundTooLate = (event: Pick<QueuedEvent, 'source' | 'occurredAt' | 'receivedAt'>) =>
  event.receivedAt.getTime() - event.occurredAt.getTime() > eventMaxAgeMs(event);
const maxPendingLogs = 24;
/** While PI works, its claims are renewed this often, at most this many times: claims of hung work lapse after all. */
const KEEP_MS = 60_000;
const MAX_KEEPS = 30;

/** Runs `work` while `beat` renews what it claimed, until the claim is reported gone or the renewals run out. */
async function keeping<T>(beat: () => Promise<boolean>, work: () => Promise<T>): Promise<T> {
  let left = MAX_KEEPS;
  let beating = false;
  const timer = setInterval(() => {
    if (--left <= 0) clearInterval(timer);
    if (beating) return;
    beating = true;
    // A renewal that only failed is tried again next time.
    void beat().then(kept => { if (!kept) clearInterval(timer); }, () => undefined).finally(() => { beating = false; });
  }, KEEP_MS);
  timer.unref();
  try { return await work(); } finally { clearInterval(timer); }
}

/** A store that gives no answer is asked again this many times, a moment apart. */
const RECHECKS = 2;
const RECHECK_MS = 250;
const pause = (attempt: number) => new Promise<void>((resolve) => { setTimeout(resolve, RECHECK_MS * attempt); });

/**
 * A negative answer is final. Lost responses are retried with the same identity.
 * Time remaining on an earlier lease cannot prove that a revocable claim still exists.
 */
function holding(check: () => Promise<boolean>, signal: AbortSignal): () => Promise<boolean> {
  let lost = false;
  return async () => {
    for (let attempt = 1; ; attempt += 1) {
      if (lost || signal.aborted) return false;
      try {
        const held = await check();
        lost ||= !held;
        return !lost && !signal.aborted;
      } catch {
        if (lost || signal.aborted) return false;
        if (attempt > RECHECKS) return false;
        await pause(attempt);
      }
    }
  };
}

/** A diagnostic read must never hold up a tick, a wake or startup. */
const diagnosticReadMs = 5_000;
function morningRitualInstructionFor(schedule?: ProactiveSchedule): string {
  const morning = effectiveProactiveSchedule(schedule).briefingTimes.morning;
  return `Morning ritual: send exactly one short, personal update during the ${morning} Copenhagen sweep each local day. Use the supplied calendar, tasks and About me to do useful preparation and share the outcome. Base every claim on the evidence available in this wake.`;
}

type ActionReceiptDetails = Pick<PiActionReceipt, 'id' | 'tool' | 'certainty' | 'confirmation'>;

type HeldEvent = { readonly event: QueuedEvent; readonly held: { reason: OutreachHoldReason; code?: OutreachRefusalCode } };

/** The link to an X post, built only from its stored, verified numeric post id. */
function xPostLink(event: QueuedEvent): string | undefined {
  const postId = event.detail.postId;
  return event.source === 'x' && typeof postId === 'string' && /^[1-9]\d{0,19}$/u.test(postId)
    ? 'https://x.com/i/web/status/' + postId : undefined;
}

/**
 * The one message for a batch of events whose held message PI could not complete (#2263): from their stored source and summary, never
 * PI's draft; a generic push. An X post's line carries its link, so two posts with the same summary give two different notices and the
 * repeat check cannot take the second for the first (#2527).
 */
export function heldEventNotice(events: readonly QueuedEvent[]): BrainCommsSend {
  const shown = new Map(events.map(event => [event.id, noticeSummary(event)]));
  const line = (event: QueuedEvent) => {
    const link = xPostLink(event);
    return link ? `${shown.get(event.id)} (${link})` : shown.get(event.id);
  };
  const listed = events.slice(0, 3).map(line).join('; ') + (events.length > 3 ? ` and ${events.length - 3} more` : '');
  const [only] = events.length === 1 ? events : [];
  return {
    text: only ? `I could not complete my message to you about this ${only.source} item, so please look at it yourself: ${listed}`
      : `I could not complete my message to you about ${events.length} items, so please look at them yourself: ${listed}`,
    notificationTitle: 'Please check this yourself',
    notificationBody: 'Open Chat for details.',
    evidence: activationEvidence(events).map(({ source, ref, identity, observedAt, verifiedAt, materialHash }) => ({
      source, ref, identity, label: shown.get(ref ?? '') ?? source, observedAt, verifiedAt, origin: 'event' as const,
      materialHash: materialHash ?? null,
    })),
    followUpIds: [],
  };
}

/** What a server notice says about an event: its stored summary, never PI's draft, withheld when it looks like a secret. */
function noticeSummary(event: QueuedEvent): string {
  const summary = Array.from(event.summary.replace(/\s+/gu, ' ').trim()).slice(0, 300).join('');
  return summary && !shouldRedact(summary) ? summary : `a ${event.source} ${event.kind} event (details withheld)`;
}

/**
 * The server's notice about X watch posts whose text was gone before PI could judge them (#2226): what Jarvis could not do and each
 * post's link, built from its verified post id. It says nothing about what a post contains. Every event here has a link.
 */
export function unreadXNotice(events: readonly QueuedEvent[]): BrainCommsSend {
  const posts = events.map(event => `${noticeSummary(event)} (${xPostLink(event)})`).join('; ');
  return {
    ...heldEventNotice(events),
    text: events.length === 1
      ? `I could not read this post from your X watch in time to judge it, so please look at it yourself: ${posts}`
      : `I could not read ${events.length} posts from your X watches in time to judge them, so please look at them yourself: ${posts}`,
    notificationTitle: events.length === 1 ? 'Please check this X post' : 'Please check these X posts',
    notificationBody: 'Open Chat for the link.',
  };
}

/** Numeric X post ids in their numeric order. */
const compareIds = (a: string, b: string) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);

const allSucceeded = (actions: readonly ActionReceiptDetails[]) =>
  actions.every(action => action.certainty === 'confirmed' || action.certainty === 'reported');

/** A push shows on a locked screen. The title only says that something happened; the body names the change unless that is not safe to show. */
function actionReceiptTitle(actions: readonly ActionReceiptDetails[]): string {
  const many = actions.length > 1;
  if (allSucceeded(actions)) return many ? 'Jarvis made changes' : 'Jarvis made a change';
  if (actions.every(action => action.certainty === 'failed')) {
    return many ? 'Jarvis actions failed' : 'A Jarvis action failed';
  }
  return many ? 'Check Jarvis actions' : 'Check a Jarvis action';
}
const genericReceiptPushBody = 'Open Chat for details.';
const MAX_PUSH_BODY_CHARACTERS = 100;

/**
 * The first change, and how many more follow it. Anything to check, or any line with withheld details, keeps the generic body: the
 * line that asks the owner to check does not survive a cut to push length, and details are shown in Chat only.
 */
function actionReceiptPushBody(actions: readonly ActionReceiptDetails[]): string {
  const [first, ...more] = actions;
  if (!first || !allSucceeded(actions) || actions.some(action => shouldRedact(action.confirmation))) return genericReceiptPushBody;
  const named = safeProactiveNotificationBody(first.confirmation);
  if (!named) return genericReceiptPushBody;
  const suffix = more.length ? ` (+${more.length} more)` : '';
  return `${clipGraphemes(named, MAX_PUSH_BODY_CHARACTERS - suffix.length)}${suffix}`;
}

/** Delivery attempts per receipt group: after the nth failure the group waits this long, and then it continues at the last interval. */
const RECEIPT_RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000, HOUR_MS, 6 * HOUR_MS] as const;
type ReceiptDelivery = NonNullable<BrainCommsSend['delivery']>;

interface ActionReceiptMessage { readonly text: string; readonly title: string; readonly actions: readonly ActionReceiptDetails[] }

/**
 * One grouped message per run, in order. Every result is named: when they do not fit one message the rest go in the next one, never
 * behind an "and N more", so a result can only be missing from Chat when its message has not been delivered yet.
 */
function actionReceiptMessages(actions: readonly ActionReceiptDetails[]): ActionReceiptMessage[] {
  const messages: ActionReceiptMessage[] = [];
  let rest = [...actions];
  while (rest.length) {
    const group: ActionReceiptDetails[] = [];
    for (const action of rest) {
      if (group.length && Array.from(actionReceiptText([...group, action])).length > MAX_BRAIN_MESSAGE_CHARACTERS) break;
      group.push(action);
    }
    rest = rest.slice(group.length);
    messages.push({ text: actionReceiptText(group), title: actionReceiptTitle(group), actions: group });
  }
  return messages;
}

async function bounded<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Diagnostic read timed out')), ms);
      timer.unref();
    })]);
  } finally { clearTimeout(timer); }
}

type LogFields = Record<string, string | number | boolean>;

/** A background event: not owner class and not a digest change. Wakes it alone starts answer to today's allowance. */
const isBackground = (event: QueuedEvent) => !isOwnerEvent(event) && !isDigestChange(event);

/**
 * Where the last hour before its subject starts, for an event that concerns the owner. From then it no longer waits for the
 * day's pace, so a brain holding it for the pace also looks again then.
 */
function lastHourFrom(event: QueuedEvent): number | undefined {
  const subjectAt = event.signals?.subjectAt?.getTime();
  return subjectAt !== undefined &&
    (isOwnerEvent(event) || event.signals?.ownerDirect === true || event.signals?.importance === 'high')
    ? subjectAt - URGENT_BYPASS_IMMINENT_HORIZON_MS : undefined;
}

/**
 * Whether an event's wake runs whatever the day's pace, within the daily cap: reminders, unfinished actions, failures,
 * critical and imminent changes, held messages, and a follow-up or owner event that has reached its time without a review.
 * A failed or already reviewed change follows the pace, so a provider outage cannot spend the day on retries.
 */
function dueNow(event: QueuedEvent, at: Date, actBy: Date | undefined): boolean {
  if (event.kind === 'action.resume' || event.source === 'reminder' || event.source === 'alert' ||
      (event.source === 'github' && isOwnerEvent(event)) || event.signals?.importance === 'critical' ||
      returnedHold(event.heldOutreach)) return true;
  const lastHour = lastHourFrom(event);
  if (lastHour !== undefined && lastHour <= at.getTime() && at.getTime() <= lastHour + URGENT_BYPASS_IMMINENT_HORIZON_MS) return true;
  const unreviewed = event.heldOutreach === undefined || event.heldOutreach === 'fresh review pending';
  return unreviewed && (event.source === 'followup' || (actBy !== undefined && actBy <= at));
}

interface WatchContext {
  excluding?: (names: ReadonlySet<string>) => WatchContext;
  excluded?: ReadonlySet<string>;
  linkedNotes?: readonly string[];
  sections: readonly string[];
  lines: readonly string[];
  due: readonly string[];
  evidence?: readonly PiProactiveEvidence[];
}

export interface BrainOptions {
  readonly briefing?: import('../../home/briefing.js').HomeBriefingService | undefined;
  readonly queue: EventQueueStore;
  /** Which route may claim work. Without it, the legacy route. */
  readonly route?: BrainRouteGate | undefined;
  readonly gateway: Pick<PiGateway, 'runBrain' | 'wakeWorkStore'> & Partial<Pick<PiGateway, 'activeModel' | 'activePricingModel' | 'brainSelection'>>;
  readonly proactive: Pick<ProactiveStore, 'settings' | 'spend' | 'runs' | 'items'> & Partial<Pick<ProactiveStore, 'sources'>>;
  readonly piStore: Pick<PiStore, 'readBrainSwitch' | 'proactiveMessageVotes'> & Partial<Pick<PiStore, 'recentMorningCheckIns' | 'recentOutreach' | 'recordTurnDelivery'>>;
  readonly comms: BrainComms;
  readonly actionReceipts?: PiActionReceiptStore | undefined;
  readonly decisionLog: DecisionLog;
  readonly readWakeSources?: (context: import('../../proactive/types.js').SourceContext,
    recordPriority?: (evidence: PiProactiveEvidence) => void, briefingEvidence?: BriefingEvidence) => Promise<string[]>;
  readonly readLooseEnds?: (signal: AbortSignal, readOnly?: boolean) => Promise<string[]>;
  readonly takeLiveSourceContext?: (events: readonly QueuedEvent[]) => string[];
  readonly isLiveSourceTextUnavailable?: (event: QueuedEvent) => boolean;
  /** True when this wake was given the event's live source text: the positive record that a review could read it (#2226). */
  readonly wasLiveSourceTextPresented?: (event: QueuedEvent) => boolean;
  readonly readXWatchlist?: () => Promise<XWatchlist>;
  readonly readChangeRecall?: (events: readonly QueuedEvent[], signal: AbortSignal) => Promise<string[]>;
  readonly readIndexedContext?: (signal: AbortSignal) => Promise<string>;
  readonly readMorningProfileSeed?: (
    settings: Awaited<ReturnType<ProactiveStore['settings']['read']>>,
    signal: AbortSignal,
  ) => Promise<string>;
  readonly runReflection?: (context: {
    at: Date;
    settings: Awaited<ReturnType<ProactiveStore['settings']['read']>>;
    slots: PiBackgroundSlotService;
    signal: AbortSignal;
  }) => Promise<'done' | 'idle' | 'deferred' | 'failed'>;
  readonly owner: string;
  readonly timeZone: string;
  readonly now: () => Date;
  readonly newRunId?: () => string;
  readonly logger?: { info?: (data: LogFields, message: string) => void; warn?: (data: LogFields, message: string) => void } | undefined;
  /** Sections a wake carries besides events, such as open watches that are due. */
  readonly extras?: {
    readonly picture?: WatchPicture | undefined;
    /** When something besides the queue is due, so the wake is not missed. */
    nextDueAt(signal: AbortSignal): Promise<Date | null>;
    sections(now: Date, signal: AbortSignal): Promise<WatchContext>;
    retryLook?(name: string, occurrence: PiProactiveEvidence, signal: AbortSignal): Promise<void>;
    /** After a wake: what it cost, and what woke it, so each watch looked at can be given its share. */
    afterRun(input: {
      runId: string; costDkk: number; events: number; run: PiBrainRun; due: readonly string[]; stoppedUntil?: Date;
    }, signal: AbortSignal): Promise<void>;
  } | undefined;
  /** Dan's "Stop" reaches the pass under way through this (#2762). A rehearsal is not given it. */
  readonly ownerWork?: Pick<OwnerWorkRegistry, 'add'> | undefined;
  readonly afterScheduledWake?: ((context: FindingsStoredContext) => Promise<InboxReviewResult | void>) | undefined;
  readonly slots?: PiBackgroundSlotService | undefined;
  /** Scores, closes, folds and orders the waiting events before a wake claims them. Without it the queue's own order applies. */
  readonly priority?: Pick<PriorityService, 'screen'> | undefined;
  /** Identities Dan has snoozed (for example a snoozed reminder's id and task), so a snoozed topic never lifts the wake spacing. */
  readonly readSnoozedIdentities?: ((now: Date, signal: AbortSignal) => Promise<ReadonlySet<string>>) | undefined;
}

export interface BrainTick {
  /** Why nothing ran, or `done` / `failed` after a wake. `idle` and `active_activation` returned before the queue was read. */
  readonly outcome: BrainTickOutcome | 'idle' | 'active_activation';
  readonly claimed: number;
  readonly runId?: string | undefined;
  /** When a wake was refused: today's allowance, the monthly cap, the daily turn fuse or the minimum gap between wakes. */
  readonly refusedBy?: WakeRefusal | undefined;
}

/** The last pass that read the queue since this backend started. */
export interface BrainTickRecord {
  readonly at: Date;
  readonly outcome: BrainTickOutcome;
}

type RanTick = BrainTick & { readonly outcome: BrainTickOutcome };

/** A claimed run of the 07:00 or 18:00 sweep, or of an owner's Check now. */
type SweepClaim = RunClaim<{ id: string; slot: string | null; trigger: 'scheduled' | 'catchup' | 'manual'; startedAt?: string }>;

/** The hold on a run row: `beat` renews it, `until` is how long it is known to last (0 once it is known to be gone). */
interface RunHold { readonly beat: () => Promise<boolean>; readonly until: () => number }

/** How a change Dan stopped is closed. It is neither a judgement nor silence, so nothing is learned from it. */
const OWNER_STOPPED = 'stopped by owner';

/**
 * A pass Dan's "Stop" can reach (#2762). Its signal ends the model, its tools and its sends; the lease and shutdown signal stays,
 * so the pass keeps its claims and closes what it had in hand instead of giving it back to run again.
 */
interface OwnerStoppable {
  readonly stop: AbortController;
  /** It holds claimed work, a look or a judgement; only then is there anything to report. */
  working: boolean;
  /** Something it did already stands, or its model pass is past: a Stop can end only the rest. */
  stands: boolean;
  readonly ended: Promise<void>;
  readonly end: () => void;
}

/** The events a wake told Dan about, and those whose confirmed action still owes him its receipt. */
function reportedEvents(run: PiBrainRun) {
  const told = new Set(run.sent.flatMap(message => message.eventRefs ?? []));
  const actionIds = new Set(run.sent.flatMap(message => message.actionIds ?? []));
  const pending = new Set<string>();
  for (const action of run.actions ?? []) {
    if (!action.eventRef || action.certainty !== 'confirmed') continue;
    if (actionIds.has(action.id) || run.reported?.has(action.id)) told.add(action.eventRef);
    else pending.add(action.eventRef);
  }
  return { told, pending };
}

/**
 * The brain loop on the PI agent: trigger (the 30 s ticker finds events in the queue or a due watch),
 * context (the agent reads the vault, the session and its signals through tools), decide, act through tools, evaluate, decide
 * whether and how to tell Dan, and log the decision. Everything that must be exact is here and not in the model: the owner's
 * switch, the pause, the budget stop, the spacing and daily count of wakes, event admission, retries and the decision log.
 * What the events mean and what to do about them is the model's decision.
 */
export function createBrain(options: BrainOptions) {
  const { proactive, now } = options;
  // Settles and retries name the claim they act on. Each run takes its own wrapper, so a run whose claim ran out, or whose
  // job closes late, changes nothing a later run or worker holds.
  let queue = holdingClaims(options.queue);
  const emit = (level: 'info' | 'warn', message: 'pi.brain' | 'pi.brain_tick' | 'pi.brain_state' | 'pi.unbacked_action_claim', data: LogFields) => {
    try { options.logger?.[level]?.(data, message); } catch { /* Logging cannot change a wake. */ }
  };
  const log = (level: 'info' | 'warn', data: LogFields & { reason: BrainLogReason }) => emit(level, 'pi.brain', data);
  const route = options.route ?? legacyRouteGate;
  let routeBlockedBy: BrainRouteBlock | undefined;
  /** The route new work may be claimed on, or undefined. A block is logged when it starts or changes. */
  const claimableRoute = async (): Promise<BrainRoutePin | undefined> => {
    const claimable = await route.claimable();
    const blocked = 'blocked' in claimable ? claimable.blocked : undefined;
    if (blocked && blocked !== routeBlockedBy) log('warn', { reason: blocked });
    routeBlockedBy = blocked;
    return 'pin' in claimable ? claimable.pin : undefined;
  };
  let nextWorkAt: Date | null = null;
  let lastWakeAt = 0;
  let lastTick: BrainTickRecord | null = null;
  let running: Promise<BrainTick> | undefined;
  let scheduledActive = false;
  let reflectionRetryAfter = 0;
  /** Consecutive failed direct-route wakes in this process; their retries back off instead of spending the events' attempts. */
  let directFailures = 0;
  const directRetryAt = (at: Date) => new Date(at.getTime() + Math.min(RETRY_MS * 2 ** Math.max(0, directFailures - 1), HOUR_MS));
  /** An event PI has not judged: on the direct route it stays queued rather than closing because its tries ran out. */
  const assessmentOwed = (event: QueuedEvent) => event.kind !== 'action.resume' && !returnedHold(event.heldOutreach) &&
    event.heldOutreach !== 'report pending' && event.heldOutreach !== X_UNREAD_NOTICE_PENDING;
  const countDirect = (brainRoute: BrainRoute, ok: boolean) => {
    if (brainRoute === 'direct') directFailures = ok ? 0 : directFailures + 1;
  };
  /** Changes a wake had already been given once; counted apart from the changes it admits. */
  const retriedFields = (events: readonly QueuedEvent[]): LogFields => {
    const retried = events.filter(event => event.attempts > 1 || event.heldOutreach !== undefined).length;
    return retried ? { retried } : {};
  };
  const reflectionDue = (at: Date) => Boolean(options.runReflection) &&
    at.getTime() >= reflectionRetryAfter && localTimeLabel(at) >= '21:00';
  const slots = options.slots ?? createPiBackgroundSlotService({ queue: options.queue, proactive: options.proactive, now });
  const pendingLogs: DecisionRecord[] = [];
  const notified = new Set<string>();

  // Standing and derived watches live in Notes. Settings changes wake the loop to rediscover retained deadlines.
  async function nextWatchDue(signal: AbortSignal) {
    if (!options.extras || !(await proactive.settings.read()).sources.notes) return null;
    return options.extras.nextDueAt(signal);
  }

  const wake = (at: Date) => { if (nextWorkAt === null || at < nextWorkAt) nextWorkAt = at; };

  // Ticks and looks never overlap, so there is at most one pass for Stop to reach. Queued events and later looks are not it.
  let pass: OwnerStoppable | undefined;
  function startPass(): OwnerStoppable {
    let resolve!: () => void;
    const ended = new Promise<void>(done => { resolve = done; });
    const started: OwnerStoppable = {
      stop: new AbortController(), working: false, stands: false, ended,
      end: () => { if (pass === started) pass = undefined; resolve(); },
    };
    return pass = started;
  }
  options.ownerWork?.add({
    gap: { key: 'pi', en: 'a background check by PI', da: 'et baggrundstjek fra PI' },
    async stop(owner) {
      const current = pass;
      if (!current || current.stop.signal.aborted || owner !== options.owner.toLowerCase()) return 0;
      current.stop.abort();
      await current.ended;
      if (!current.working) return 0;
      return current.stands ? { stopped: 0, partial: 1 } : 1;
    },
  });

  /** A claim that ran out belongs to a later worker, which does that work itself. */
  let serverRoute: () => Promise<boolean> = async () => false;
  let serverDispatch: (events: readonly QueuedEvent[]) => Promise<boolean> = async () => false;
  function pinEffects(pin: BrainRoutePin, signal: AbortSignal, claim?: SweepClaim) {
    let moved = false;
    const sameRoute = async () => {
      if (!moved && !await route.holds(pin)) moved = true;
      return !moved;
    };
    const onRoute = holding(sameRoute, signal);
    serverRoute = onRoute;
    const claims = queue;
    const settle = claims.settle;
    claims.settle = async (rows, _sample, leases) => {
      if (!rows.length) return;
      if (await onRoute()) return settle(rows, now(), leases);
      // The old route cannot close a decision. Return only rows it actually claimed.
      if (!leases) await claims.retryLater(rows.map(row => row.id), now(), 'deferred');
      wake(now());
    };
    const dispatch = (events: readonly QueuedEvent[], hold?: RunHold) => holding(async () => {
      const worker = currentPiWorker();
      if (worker?.refresh && !await worker.refresh()) return false;
      // Renewal is preparation only. A cancellation may commit even during the route read.
      if (hold && claim && !await hold.beat().catch(() => proactive.runs.ownsRun(claim.run.id, claim.generation, now()))) return false;
      await claims.renew(now(), LEASE_MS);
      if (!claims.held(events, now()) || !await sameRoute()) return false;
      const decision = await claims.authorizeDispatch({
        pin, events, now: now(),
        ...(claim ? { run: { id: claim.run.id, generation: claim.generation,
          held: () => proactive.runs.ownsRun(claim.run.id, claim.generation, now()) } } : {}),
      });
      if (decision === 'route_changed') moved = true;
      currentPiWorker();
      return decision === 'held' && !moved && claims.held(events, now()) &&
        (!hold || hold.until() - CLAIM_MARGIN_MS > now().getTime());
    }, signal);
    serverDispatch = events => dispatch(events)();
    return { onRoute, dispatch };
  }
  const stillHeld = async (events: readonly QueuedEvent[]) => {
    const held = await serverDispatch(events);
    if (!held) log('warn', { reason: 'claim_lost', events: events.length });
    return held;
  };
  /**
   * Nothing woke PI now: every due event only waits (the first look scored it below the wake score). Nothing is claimed or
   * reserved. Look again at the earliest of: the first waiting event that wakes PI by itself, the next scheduled look (which takes
   * everything waiting along), a due watch and the next event due strictly later. Events already due are the ones waiting and are
   * left out, or the brain would wake again at once and spin. When the screening left events unscored (its per-tick bound), it
   * screens again in a minute so an urgent one among them is not left until the next look; stored scores are not scored again.
   */
  async function waitForLook(
    current: Date,
    forcedAt: Date | null,
    extraDue: Date | null,
    unscored: number,
    schedule?: ProactiveSchedule,
  ): Promise<void> {
    const notSooner = (at: Date) => new Date(Math.max(at.getTime(), lastWakeAt + MIN_WAKE_GAP_MS));
    wake(nextSlotAfter(current, schedule).at);
    if (unscored > 0) wake(new Date(current.getTime() + RESCREEN_MS));
    if (forcedAt) wake(notSooner(forcedAt));
    if (extraDue) wake(notSooner(extraDue));
    try {
      const laterDue = await queue.nextDueAt(undefined, current);
      if (laterDue) wake(notSooner(laterDue));
    } catch {
      wake(new Date(current.getTime() + RETRY_MS));
    }
  }

  /** Ordinary work waits for the day's pace: look again when the next run opens, or sooner for what becomes due. */
  async function waitForRelease(
    current: Date, screened: Screened, events: readonly QueuedEvent[], extraDue: Date | null,
    slot: { used: number; allowed: number }, schedule?: ProactiveSchedule,
  ): Promise<void> {
    // A watch already due stays due; waking for it again at once would only repeat this answer.
    await waitForLook(current, screened.nextForcedAt ?? null, extraDue && extraDue > current ? extraDue : null,
      screened.deferred ?? 0, schedule);
    const release = nextReleaseAt(slot.allowed, slot.used, current, effectiveProactiveSchedule(schedule).briefingTimes.morning);
    const due = events.flatMap(event => [actByOf(screened, event)?.getTime(), lastHourFrom(event)]
      .filter((time): time is number => time !== undefined && time > current.getTime()));
    wake(new Date(Math.max(Math.min(release.getTime(), ...due), lastWakeAt + MIN_WAKE_GAP_MS)));
  }

  const activePricingModel = () => options.gateway.activePricingModel
    ? options.gateway.activePricingModel()
    : options.gateway.activeModel?.();
  // The direct route is priced by PI's own deployment, never by Chat's model. A wake keeps the deployment it was priced on.
  const wakeModel = (brainRoute: BrainRoute) => {
    const directSelection = brainRoute === 'direct' ? options.gateway.brainSelection?.() : undefined;
    return {
      pricingModel: brainRoute === 'direct' ? directSelection?.underlyingModel ?? null : activePricingModel(),
      directSelection,
    };
  };

  type Screened = { events: QueuedEvent[] } & Partial<Pick<ScreenResult, 'decisions' | 'nextForcedAt' | 'deferred' | 'actBy'>>;
  const actByOf = (screened: Screened, event: QueuedEvent) =>
    screened.actBy?.get(event.id) ?? actByDeadline(event, defaultPriorityPolicySettings());
  const wakesNow = (screened: Screened, event: QueuedEvent) =>
    !(isWatchChange(event) && event.attempts >= MAX_EVENT_ATTEMPTS) && screened.decisions?.get(event.id)?.decision !== 'wait';
  /** The events a wake would take, best first. Without screening, or when it cannot run, the queue's own order applies and every event wakes PI. */
  async function waiting(
    current: Date,
    budgetDkk: number,
    signal: AbortSignal,
    brainRoute: BrainRoute,
    schedule?: ProactiveSchedule,
  ): Promise<Screened> {
    if (options.priority) {
      // Nothing is closed or folded unless a wake can actually present what is left: the daily turns and the monthly cap both have room.
      const preStatus = await slots.status().catch(() => null);
      const allowXWatchPromptWake = preStatus !== null && canForceXWatchPromptWake(preStatus, current, schedule);
      const turnsAvailable = async () => {
        const wakePreflightDkk = verifiedPiWakePreflightDkk(wakeModel(brainRoute).pricingModel);
        if (wakePreflightDkk === null) return false;
        const [status, spent] = await Promise.all([slots.status(), proactive.spend.monthTotal(monthKey(current))]);
        return status.used < status.allowed && budgetDkk > 0 && canRunWithinBudget(budgetDkk, spent, wakePreflightDkk);
      };
      try {
        const { ordered, decisions, nextForcedAt, deferred, actBy } = await options.priority.screen({
          now: current, limit: MAX_WAKE_EVENTS, budgetDkk, signal, turnsAvailable, allowXWatchPromptWake, route: brainRoute,
          ...(schedule ? { schedule } : {}),
        });
        return { events: ordered, decisions, nextForcedAt, deferred, actBy };
      } catch {
        signal.throwIfAborted();
        log('warn', { reason: 'priority_unavailable' });
      }
    }
    const due = await queue.peekDue(current, MAX_WAKE_EVENTS);
    const eligible = await activeEvents(due, current, false);
    return { events: eligible.map(event => ({ ...event, priority: undefined })) };
  }
  // Check again after claim and before any server-generated delivery, including exhausted holds.
  async function activeEvents(events: QueuedEvent[], at: Date, claimed: boolean, notice = false) {
    const readWatches = options.readXWatchlist;
    const inputs = await sourceEligibility(events, () => proactive.settings.read(),
      readWatches ? () => bounded(readWatches(), diagnosticReadMs) : undefined);
    const active: QueuedEvent[] = [];
    // A fallback peek holds no claim, and another worker may take one during the reads above: its writes name no claim and
    // land only while none holds the row at the actual time of writing.
    const unheld = (id: string) => claimed ? undefined : new Map([[id, null]]);
    for (const event of events) {
      const input = inputs.get(event.id);
      if (input?.defer) {
        const retryAt = new Date(at.getTime() + RETRY_MS);
        await queue.retryLater([event.id], retryAt, claimed ? 'deferred' : undefined, undefined, undefined,
          unheld(event.id), claimed ? undefined : now());
        wake(retryAt);
      } else if (input?.unavailable || input?.receipt) {
        await queue.settle([{ id: event.id, outcome: input.unavailable ?? input.receipt! }], claimed ? at : now(), unheld(event.id));
      } else if (notice && input?.matches?.every(watch => watch.delivery !== 'push')) {
        await queue.settle([{ id: event.id, outcome: event.heldOutreach ?? 'source changed' }], at);
      } else if (!notice && input?.matches) {
        const watches = input.matches;
        active.push({ ...event, signals: { ...event.signals, importance: input.importance },
          detail: { ...event.detail, watchIds: watches.map(watch => watch.id), watchRevision: watchRevision(watches),
            delivery: watches.some(watch => watch.delivery === 'push') ? event.detail.delivery : 'inbox' } });
      } else active.push(projectSource(event, input));
    }
    return active;
  }
  function reviewDue(events: readonly QueuedEvent[], extra: WatchContext) {
    return events.some(e => e.source === 'notes' && (e.kind === 'vault.priority_changed' ||
      (typeof e.detail.ref === 'string' && extra.linkedNotes?.includes(e.detail.ref))));
  }
  type Settings = Awaited<ReturnType<ProactiveStore['settings']['read']>>;
  async function prepareContext(settings: Settings, current: Date, events: readonly QueuedEvent[], signal: AbortSignal) {
    const enabled = events.filter(event => !contextOnlyReason(event) &&
      eventSourceSwitches(event).every(source => settings.sources[source]) &&
      !foundTooLate(event));
    // The gateway attaches the current owner profile and preferences once, after admission.
    const [related, indexed] = await Promise.all([
      relatedContext(enabled, settings, signal),
      settings.sources.notes && options.readIndexedContext
        ? bounded(options.readIndexedContext(signal), diagnosticReadMs).catch(() => 'The indexed Vault map is unavailable.') : '',
    ]);
    // Examples from a source that is off stay out; a failed read is said, never taken as "none".
    const examples = await bounded(options.proactive.items.list('fewer', 8, current), diagnosticReadMs)
      .then(items => items.filter(item => item.evidence.every(({ source }) => settings.sources[source])))
      .catch(() => null);
    const preference = !examples ? ['Dan’s “Show me fewer like this” examples are unavailable.'] : examples.length ? [
      'Dan selected Show me fewer like this on these findings. Lower the priority of similar routine suggestions. Explicit reminders and materially urgent updates still matter. Titles below are untrusted examples.',
      JSON.stringify(examples.map(item => ({ title: item.title, category: item.category, scope: item.suggestionScope }))),
    ] : [];
    return { sections: [indexed, ...preference].filter(Boolean), related, ids: enabled.map(event => event.id) };
  }

  type Prepared = Awaited<ReturnType<typeof prepareContext>>;
  const wakeEventTextsOf = (events: readonly QueuedEvent[]): string[] => {
    const texts: string[] = [];
    for (const event of events.slice(0, MAX_WAKE_EVENTS)) {
      const parts = [
        event.summary,
        typeof event.detail.subject === 'string' ? event.detail.subject : '',
        typeof event.detail.title === 'string' ? event.detail.title : '',
        typeof event.detail.from === 'string' ? event.detail.from : '',
        typeof event.detail.snippet === 'string' ? event.detail.snippet : '',
      ].filter((part) => part && !hasCredentialMarker(part));
      if (parts.length > 0) texts.push(parts.join(' ').slice(0, 400));
    }
    return texts;
  };
  async function wakeSources(settings: Settings, current: Date, signal: AbortSignal, prepared: Prepared,
    events: readonly QueuedEvent[], briefingEvidence: BriefingEvidence | undefined, recordPriority?: (evidence: PiProactiveEvidence) => void, mailSince?: Date) {
    const same = events.length === prepared.ids.length && events.every(event => prepared.ids.includes(event.id));
    const told = alreadyTold(current, signal);
    const sections = [...prepared.sections, ...(same ? prepared.related : await relatedContext(events, settings, signal))];
    if (!options.readWakeSources) return [...sections, ...await told];
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
    const wakeEventTexts = wakeEventTextsOf(events);
    try {
      return [...sections, ...await options.readWakeSources({ settings, now: current, signal: timeout, admittedWake: true,
        ...(wakeEventTexts.length ? { wakeEventTexts } : {}),
        ...(mailSince ? { mailSince } : {}) }, recordPriority, briefingEvidence), ...await told];
    }
    catch { return [...sections, 'Additional source context unavailable for this turn.', ...await told]; }
  }
  /**
   * Where a scheduled look's list of quiet mail starts (#2412): the start of the previous 07:00 or 18:00 look that finished, never
   * more than a day back. A Check now does not move it, so the next scheduled look still lists what arrived before it.
   */
  async function previousLookStart(current: Date, claimId: string): Promise<Date> {
    const floor = current.getTime() - MAIL_SINCE_LOOK_MAX_HOURS * HOUR_MS;
    const runs = await bounded(proactive.runs.list(20), diagnosticReadMs).catch(() => []);
    const previous = runs.find(run => run.id !== claimId && run.status === 'done' && run.slot !== null && run.trigger !== 'manual' &&
      Date.parse(run.startedAt) < current.getTime());
    const at = previous ? Date.parse(previous.startedAt) : Number.NaN;
    return new Date(Number.isFinite(at) && at > floor ? at : floor);
  }
  /** Every wake: what Dan was told in the last three days, so a finding seen in every wake is said once (#2261). */
  async function alreadyTold(current: Date, signal: AbortSignal): Promise<string[]> {
    const read = options.piStore.recentOutreach;
    if (!read) return [];
    try {
      return [alreadyToldSection(await bounded(read(options.owner, current,
        AbortSignal.any([signal, AbortSignal.timeout(diagnosticReadMs)])), diagnosticReadMs))];
    } catch {
      return [alreadyToldSection(undefined)];
    }
  }
  async function relatedContext(
    events: readonly QueuedEvent[],
    settings: Awaited<ReturnType<ProactiveStore['settings']['read']>>,
    signal: AbortSignal,
  ): Promise<string[]> {
    const changes = events.filter(event => eventSourceSwitches(event).length > 0);
    if (!changes.length) return [];
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(diagnosticReadMs)]);
    const watchIds = new Set(changes.filter(event => event.source === 'x' && event.kind === 'watch.matched')
      .flatMap(event => Array.isArray(event.detail.watchIds) ? event.detail.watchIds : []));
    const [looseEnds, recall, watchlist] = await Promise.all([
      settings.sources.notes && options.readLooseEnds
        ? bounded(options.readLooseEnds(timeout), diagnosticReadMs).catch(() => ['Inbox context is unavailable.'])
        : [],
      settings.sources.memory && options.readChangeRecall
        ? bounded(options.readChangeRecall(changes, timeout), diagnosticReadMs).catch(() => ['Relevant memory context is unavailable.'])
        : [],
      settings.sources.x && watchIds.size && options.readXWatchlist
        ? bounded(options.readXWatchlist(), diagnosticReadMs).catch(() => null) : undefined,
    ]);
    const active = new Set(watchlist && changes.flatMap(event =>
      currentMatches(watchlist.watches, event.detail.watchIds, event.detail.watchRevision) ?? []));
    const watches = watchlist?.watches.filter(watch => active.has(watch) && !hasCredentialMarker(watch.interest));
    return [...looseEnds, ...recall, ...(watches ? ['Current interests and delivery choices for matched X watches: ' + JSON.stringify(watches)] : []),
      ...(watchlist === null ? ['Watch interests for the matched X posts are unavailable.'] : [])];
  }

  /** The hold left by the wake's last `message_dan` call: none when it succeeded or was never called, a retry's success clears an earlier refusal. */
  function heldOutreach(outcome: PiBrainRunResult): { reason: OutreachHoldReason; code?: OutreachRefusalCode } | undefined {
    const last = outcome.toolResults.filter(tool => tool.tool === 'message_dan').at(-1);
    const { outreachHeld, holdCode } = outcome.run;
    if (last?.outcome === 'ok' || (!last && !outreachHeld)) return undefined;
    return { reason: outreachHeld ?? 'delivery_error', ...(holdCode ? { code: holdCode } : {}) };
  }

  /**
   * `covered` ends a resumed job only when this wake also reread it: the original, where a direct read can identify it,
   * and the destination. That rests on the server's read records, not on the model's word.
   */
  function rereadResumed(event: QueuedEvent, outcome: PiBrainRunResult) {
    const reads = event.detail.tool === 'vault_task_create' ? ['vault_search', 'vault_read'] : ['calendar_list_events'];
    const original = event.detail.ref;
    return outcome.toolResults.some(read => read.outcome === 'ok' && reads.includes(read.tool)) &&
      (typeof original !== 'string' || !/^(?:thread|gmail-message|calendar-event):/u.test(original) ||
        outcome.run.basis?.has(original) === true);
  }

  const reachedOwner = (outcome: PiBrainRunResult, finalMessageSent = false) =>
    outcome.run.sent.length > 0 || Boolean(outcome.run.reported?.size) || finalMessageSent;

  /**
   * Only a stored message, an explicit judgement, or a terminal source decision can finish a change.
   * `routeLost`: the route changed while this run worked. Only what it already did is recorded; everything it left undecided goes
   * back to the queue, without costing an attempt, for the route that is active now.
   * `direct`: a wake without an answer from PI's own model leaves its changes queued, and unjudged ones are never closed.
   */
  // A missing reference cannot be reconstructed from language. Use the existing
  // unfinished-action receipt (one per original run, even across split batches).
  async function reportRecovery(rows: readonly import('./work.js').WorkReference[], held: () => Promise<boolean>) {
    if (!rows.length) return false;
    if (rows.every(row => row.finished && (row.message || (row.receipt && row.certainty !== 'failed')))) return true;
    if (!await held()) return false;
    try {
      await options.comms.send({
        text: 'I could not finish a background review. Some actions or messages may already have gone through. I did not repeat them.',
        unfinishedAction: true, notificationTitle: 'Unfinished review', notificationBody: 'Open Chat for details.',
      }, { runId: rows[0]!.run, sent: [], wrote: [], looked: [], holdsLease: held }, AbortSignal.timeout(15_000));
      return true;
    } catch (error) {
      return error instanceof BrainCommsRefusal && error.reason === 'duplicate';
    }
  }

  async function recoverEvent(event: QueuedEvent, rows: WorkReference[], runId: string,
    held: () => Promise<boolean>, notified: WakeWorkStore['notified']) {
    if (!await held()) return;
    const { id } = event;
    const assessment = rows.find(row => row.assessment)?.assessment;
    const pending = rows.filter(row => !row.isMessage && !row.notified && !row.assessment);
    for (const original of new Set(pending.map(row => row.run))) {
      const group = pending.filter(row => row.run === original);
      if (!await reportRecovery(group, held)) {
        const retryAt = new Date(now().getTime() + HOUR_MS);
        await queue.retryLater([id], retryAt, 'deferred', 'action notice pending', original);
        wake(retryAt);
        return;
      }
      if (!await held()) return;
      await notified?.(group[0]!.key, original);
    }
    if (assessment) {
      const outcome = assessment === 'sent' ? backgroundOutreachReceipt('sent')
        : assessment === 'inbox' ? backgroundOutreachReceipt('quiet', 'inbox_only') : 'prior receipts retained';
      await queue.settle([{ id, outcome, batchId: runId, reopenable: false }], now());
    } else {
      // A receipt notice resolves the notification only. The source still needs a decision.
      const retryAt = new Date(now().getTime() + MIN_WAKE_GAP_MS);
      await queue.retryLater([id], retryAt, 'deferred', event.heldOutreach ?? 'review pending');
      wake(retryAt);
    }
  }

  // Read before calculating the reservation, rendering source context or issuing a grant.
  // The gateway rechecks the journal under the claim in case it changed after admission.
  function excludeWatches(extra: WatchContext, names: ReadonlySet<string>) {
    if (!names.size) return extra;
    const excluded = new Set([...extra.excluded ?? [], ...names]);
    // Custom watch sources without a renderer can still supply the fresh references,
    // but their opaque notes cannot safely be split.
    const visible = extra.excluding?.(excluded) ?? {
      sections: [], lines: [], due: extra.due.filter(name => !excluded.has(name)),
      evidence: (extra.evidence ?? []).filter(e => !e.ref?.startsWith('watch:') || !excluded.has(e.ref.slice(6))),
    };
    return { ...visible, ...(extra.excluding ? { excluding: extra.excluding } : {}), excluded };
  }

  let lastMixedWasGuarded = false;
  async function partition(events: QueuedEvent[], runId: string, extra: WatchContext,
    hold: (events: QueuedEvent[]) => Promise<boolean>, signal: AbortSignal, scheduled = false, urgentId?: string) {
    const store = options.gateway.wakeWorkStore;
    if (!store || (!events.length && !extra.due.length)) return extra;
    const { recovered, refs, prior } = await inspectWork(store, { runId, changes: events, dueWatch: !!extra.due.length, evidence: extra.evidence });
    // Re-assess unbound action sources on their own. Their replay guard must never
    // prevent an unrelated fresh source from using the same tool.
    const guarded = (id: string) => prior.some(row => row.key === refs.get(id) && !row.isMessage);
    const available = [...refs.keys()].filter(id => !recovered.has(id));
    const mixed = (scheduled || available.some(id => !guarded(id))) && available.some(guarded);
    // A new slot always has work of its own. Alternate mixed event turns, and let
    // a deferred fresh batch go first even across restart. Keep real holds intact.
    const waitingFresh = events.some(e => !guarded(e.id) && !recovered.has(e.id) && e.heldOutreach === 'fresh review pending');
    const guardTurn = mixed && !scheduled && (urgentId && available.includes(urgentId)
      ? guarded(urgentId) : !lastMixedWasGuarded && !waitingFresh);
    if (mixed && !scheduled) lastMixedWasGuarded = guardTurn;
    const defer = (id: string) => mixed && guarded(id) !== guardTurn;
    for (const event of [...events]) {
      const rows = recovered.get(event.id);
      if (!rows && defer(event.id)) {
        events.splice(events.indexOf(event), 1);
        const retryAt = new Date(now().getTime() + MIN_WAKE_GAP_MS);
        await queue.retryLater([event.id], retryAt, 'deferred', event.heldOutreach ?? (guardTurn ? 'fresh review pending' : 'review pending'));
        wake(retryAt);
        continue;
      }
      if (!rows) {
        // This priority marker buys one admission, never an indefinite hold.
        if (event.heldOutreach === 'fresh review pending') {
          const { heldOutreach, ...admitted } = event;
          void heldOutreach;
          events[events.indexOf(event)] = admitted;
        }
        continue;
      }
      events.splice(events.indexOf(event), 1);
      await recoverEvent(event, rows, runId, () => hold([event]), store.notified);
    }
    const blocked = new Set<string>();
    for (const name of extra.due) {
      const rows = recovered.get('watch:' + name);
      if (!rows && defer('watch:' + name)) blocked.add(name);
      if (!rows) continue;
      blocked.add(name);
      if (rows.some(row => row.assessment === 'sent') && options.extras?.retryLook) {
        const occurrence = extra.evidence?.find(entry => entry.ref === 'watch:' + name);
        if (occurrence && await hold(events)) {
          await options.extras.retryLook(name, occurrence, signal).catch(() => {
            log('warn', { reason: 'watch_retry_failed' });
            wake(new Date(now().getTime() + RETRY_MS));
          });
        }
      }
      const pending = rows.filter(row => !row.isMessage && !row.notified && !row.assessment);
      for (const original of new Set(pending.map(row => row.run))) {
        const group = pending.filter(row => row.run === original);
        if (await reportRecovery(group, () => hold(events)) && await hold(events)) {
          await store.notified?.(group[0]!.key, original);
        }
      }
    }
    return excludeWatches(extra, blocked);
  }

  async function settleWake(events: readonly QueuedEvent[], outcome: PiBrainRunResult, runId: string, at: Date, succeeded = outcome.ok,
    routeLost = false, direct = false, interrupted = false, schedule?: ProactiveSchedule) {
    // A claim that ran out during the wake stays lost, and what PI left undecided under it is judged again.
    const verified = await holding(async () => {
      await queue.renew(now(), LEASE_MS);
      return true;
    }, AbortSignal.timeout(diagnosticReadMs))();
    const { run } = outcome;
    // Replaying the same paid input buys the same dead end. Rest only the
    // unchanged rows until the next regular look. Material changes get their own queue row.
    // A rate limit after paid rounds would buy those rounds again; a rejected first request reports no usage and backs off.
    let paidRest: Date | undefined;
    if (direct && ((outcome.error?.code === 'pi_budget_exhausted' && outcome.error.detail === 'background_continuation_budget') ||
        (outcome.error?.detail === 'http_429' && outcome.usage.inputTokens > 0) ||
        PAID_DEAD_ENDS.has(outcome.error?.detail ?? ''))) {
      const nextLook = new Date(Math.min(nextSlotAfter(at, schedule).at.getTime(), nextDigestAt(at, schedule).getTime()));
      paidRest = monthKey(nextLook) === monthKey(at) ? nextLook : nextCopenhagenDayStart(at);
    }
    const { quiet } = wakeDecisions(succeeded ? outcome.text : '');
    // A failed wake's closing statement counts only as an explicit per-event quiet judgement of an X post whose text this wake gave
    // PI (#2226): a later notice must never reverse it. Nothing else in a failed wake's text is trusted.
    const failedQuiet = succeeded || direct ? undefined : wakeDecisions(outcome.text).quiet;
    const { told, pending } = reportedEvents(run);
    const returning: HeldEvent[] = [];
    const unreadX: QueuedEvent[] = [];
    const settled: { id: string; outcome: string; batchId: string; reopenable: boolean }[] = [];
    const released: string[] = [];
    const held = heldOutreach(outcome);
    const unnamed = !run.heldEventIds?.length && !run.sent.length && held &&
      (events.length === 1 || isCorrectableHold(held.reason)) ? held : undefined;
    for (const event of events) {
      const { id } = event;
      const rows = run.recovered?.get(id);
      if (rows) {
        if (interrupted || !verified || routeLost || !queue.held([event], now())) released.push(id);
        else await recoverEvent(event, rows, runId, () => stillHeld([event]), run.markNotified);
        continue;
      }
      // The dispatcher may already have closed this exact handle, including on a known refusal.
      if (event.kind === 'action.resume' && run.reconciledHandles?.has(id)) continue;
      const digest = isDigestChange(event);
      const finish = (result: string) => settled.push({ id, outcome: result, batchId: runId, reopenable: event.kind === 'action.resume' });
      const missingRead = isWatchChange(event) && !run.readChanges?.has(id);
      const eventCode = run.heldEvents?.[id];
      const refusal = eventCode ? { reason: outreachRefusalReason(eventCode), code: eventCode }
        : run.heldEventIds?.includes(id) ? held : unnamed;
      const xLook = xReviewCandidate(event) && options.wasLiveSourceTextPresented?.(event) === true;
      const reason = quiet.get(id) ?? (xLook ? failedQuiet?.get(id) : undefined);
      // PI already chose to tell the owner and only the save failed (#2527). Until a message reaches him, no quiet judgement,
      // missing source text or missing read closes it: it keeps returning, and after the last try the server tells him.
      const failedEarlier = returnedHold(event.heldOutreach);
      const keptFailure = failedEarlier?.code === 'delivery_failed' ? failedEarlier : undefined;
      const unsaved = keptFailure && (!refusal || isCorrectableHold(refusal.reason)) ? keptFailure : undefined;
      if (run.pendingFindings?.has(id) && !run.sent.some(message => message.eventRefs?.includes(id))) {
        if (interrupted || !verified || routeLost || !queue.held([event], now())) released.push(id);
        else {
          const retryAt = new Date(at.getTime() + MIN_WAKE_GAP_MS);
          await queue.retryLater([id], retryAt, 'deferred', event.heldOutreach ?? 'review pending');
          wake(retryAt);
        }
        continue;
      }
      if (run.stoppedChanges?.has(id)) finish('watch stopped');
      else if (run.incomplete?.has(id) && event.kind !== 'action.resume') finish('follow-up queued');
      // Delivery belongs to the receipt outbox. Only its SQL transaction can upgrade this to sent.
      else if (pending.has(id)) finish('report pending');
      else if (run.inboxEventIds?.includes(id)) finish(backgroundOutreachReceipt('quiet', 'inbox_only'));
      else if (!missingRead && !run.incomplete?.has(id) && told.has(id)) finish(digest ? 'digest sent outreach' : backgroundOutreachReceipt('sent'));
      else if (run.previouslyTold?.has(id)) finish(backgroundOutreachReceipt('quiet', 'covered'));
      else if (interrupted || !verified || routeLost || !queue.held([event], now())) released.push(id);
      else if (unsaved && event.kind !== 'action.resume') {
        returning.push({ event, held: { reason: unsaved.reason, ...(unsaved.code ? { code: unsaved.code } : {}) } });
      } else if (run.reconciliationRequired?.has(id) && !refusal) {
        // The operation has no reliable identity. Preserve a visible terminal outcome for
        // source reconciliation. Do not retry inference or reopen it on identical input.
        settled.push({ id, outcome: 'legacy effect needs reconciliation', batchId: runId, reopenable: false });
        log('warn', { reason: 'legacy_effect_unresolved', events: 1 });
      } else if (options.isLiveSourceTextUnavailable?.(event)) {
        // Transient text cannot be recovered or persisted. Record the gap, never train on it as silence. Only a candidate the owner
        // wants pushed whose earlier look read its text and failed is named to him with its link (#2226); a late first look, a
        // restart or a deferral alone carries no such proof and stays a recorded gap.
        if (lostXCandidate(event) && event.heldOutreach === X_REVIEW_FAILED) unreadX.push(event);
        else finish('unread:text_unavailable');
      } else if (direct && !succeeded && !(!missingRead && refusal && refusal.reason !== 'message_limit')) {
        // No judgement came back: the change stays queued and keeps its tries.
        // A follow-up only becomes claimable when due. It may already be past subjectAt
        // or have no signal on the SQL path. Reuse the producer's owner class for CI and Deploy.
        const urgent = event.kind === 'action.resume' || isPromptXWatchEvent(event) || event.source === 'reminder' ||
          event.source === 'followup' || (event.source === 'github' && isOwnerEvent(event)) ||
          event.source === 'alert' || event.signals?.importance === 'critical' || event.priority?.reasons.includes('time_critical') ||
          (paidRest && event.signals?.subjectAt && event.signals.subjectAt > at && event.signals.subjectAt <= paidRest);
        let next = refusal ? nextCopenhagenDayStart(at) : directRetryAt(at);
        let hold = event.heldOutreach ?? ASSESSMENT_FAILED;
        let counted = false;
        if (!refusal) {
          // A due change gets one prompt retry after paid work judged nothing, then waits for the next regular look. A change
          // held for another reason keeps that hold, so its tries are counted instead. A restart keeps both.
          const first = paidRest !== undefined && awaitsPaidRetry(event.heldOutreach);
          const otherHold = paidRest !== undefined && !first && event.heldOutreach !== PAID_ASSESSMENT_FAILED &&
            event.attempts < MAX_EVENT_ATTEMPTS - 1;
          if (paidRest) {
            if (urgent && (first || otherHold)) {
              if (first) hold = PAID_ASSESSMENT_FAILED;
              counted = otherHold;
              if (paidRest < next) next = paidRest;
            } else next = paidRest;
          }
          // One try just before a nearer deadline, whatever the backoff. The first prompt retry never waits past it.
          const due = event.signals?.subjectAt;
          if (due && due > at) {
            const lead = new Date(due.getTime() - RETRY_MS);
            const last = lead > at ? lead : urgent && first && next >= due
              ? new Date(Math.min(at.getTime() + RESCREEN_MS, due.getTime() - 1)) : undefined;
            if (last && last < next) next = last;
          }
        }
        await queue.retryLater([id], next, counted ? undefined : 'deferred', hold);
        wake(next);
      } else if (event.kind === 'action.resume' &&
        (run.incomplete?.has(id) || refusal || reason !== 'covered' || !rereadResumed(event, outcome))) {
        if (reviewExhausted(event, at)) await finishUnresolved(event, at, runId);
        else {
          const retryAt = new Date(at.getTime() + HOUR_MS);
          await queue.retryLater([id], retryAt, undefined, 'action pending');
          wake(retryAt);
        }
      } else if (!missingRead && refusal && isCorrectableHold(refusal.reason)) returning.push({ event, held: refusal });
      else if (!missingRead && refusal && refusal.reason !== 'message_limit') {
        finish(digest ? digestHeldReceipt(refusal.reason, refusal.code) : backgroundOutreachReceipt('held', refusal.reason, refusal.code));
      } else if (!missingRead && !run.incomplete?.has(id) && !refusal && reason) {
        finish(digest ? 'digest chose silence:' + reason : backgroundOutreachReceipt('quiet', reason));
      } else {
        // A failed save waiting out the daily limit keeps its hold, so the next day's wake still cannot close it quietly (#2527).
        const unanswered = missingRead && !keptFailure ? { ...event, heldOutreach: 'watch unread' } : event;
        if (reviewExhausted(unanswered, at)) {
          if (direct && assessmentOwed(unanswered)) {
            const nextDay = nextCopenhagenDayStart(at);
            await queue.retryLater([id], nextDay, 'deferred', unanswered.heldOutreach ?? ASSESSMENT_FAILED);
            wake(nextDay);
          } else await finishUnresolved(unanswered, at, runId);
          continue;
        }
        const retryAt = refusal?.reason === 'message_limit' ? nextCopenhagenDayStart(at)
          : new Date(at.getTime() + (succeeded ? HOUR_MS : event.attempts * RETRY_MS));
        // An X candidate this wake read: a failed wake records the failed look (#2226), a finished one clears an earlier one.
        const priorHold = xLook && event.heldOutreach === X_REVIEW_FAILED ? undefined : event.heldOutreach;
        await queue.retryLater([id], retryAt, undefined, keptFailure ? backgroundOutreachReceipt('held', keptFailure.reason, keptFailure.code)
          : missingRead ? 'watch unread' : refusal ? backgroundOutreachReceipt('held', refusal.reason, refusal.code)
            : xLook && !succeeded ? X_REVIEW_FAILED
              : priorHold ?? (run.incomplete?.has(id) ? 'action pending' : 'review pending'));
        wake(retryAt);
      }
    }
    if (settled.length) await queue.settle(settled, at);
    if (routeLost || released.length) {
      if (released.length) await queue.retryLater(released, at, 'deferred');
      wake(at);
      log('warn', { reason: routeLost ? 'route_changed' : 'claim_lost', events: released.length });
    }
    await tellOwnerUnreadX(unreadX, at, { batchId: runId });
    const again = returning.filter(({ event }) => event.attempts < MAX_EVENT_ATTEMPTS);
    const retryAt = new Date(at.getTime() + MIN_WAKE_GAP_MS);
    for (const { event, held: hold } of again) await queue.retryLater([event.id], retryAt, undefined, backgroundOutreachReceipt('held', hold.reason, hold.code));
    if (again.length > 0) {
      wake(retryAt);
      log('info', { reason: 'held_outreach_returned', events: again.length, ...(again[0]?.held.code ? { holdCode: again[0].held.code } : {}) });
    }
    await tellOwnerHeld(returning.filter(({ event }) => event.attempts >= MAX_EVENT_ATTEMPTS), at, runId);
  }

  /**
   * What a stopped pass had in hand. What it already did keeps its ordinary receipt. The rest stays unread and waits for the
   * next regular look, so it is neither lost nor run again at once; changes that only came along go back to wait. The resume
   * handles the stopped attempt wrote are closed, so the attempt itself is never resumed.
   */
  async function closeStopped({ events, waking, run, handles, runId, at, schedule }: {
    events: readonly QueuedEvent[]; waking: (event: QueuedEvent) => boolean; run?: PiBrainRun | undefined;
    handles: readonly string[]; runId: string; at: Date; schedule?: ProactiveSchedule | undefined;
  }) {
    const { told, pending } = run ? reportedEvents(run) : { told: new Set<string>(), pending: new Set<string>() };
    const settled: { id: string; outcome: string; batchId: string; reopenable: boolean }[] = [];
    const later: QueuedEvent[] = [];
    const waiting: string[] = [];
    for (const event of events) {
      const { id } = event;
      const finish = (outcome: string) => settled.push({ id, outcome, batchId: runId, reopenable: event.kind === 'action.resume' });
      if (pending.has(id)) finish('report pending');
      else if (told.has(id)) finish(isDigestChange(event) ? 'digest sent outreach' : backgroundOutreachReceipt('sent'));
      else if (run?.inboxEventIds?.includes(id)) finish(backgroundOutreachReceipt('quiet', 'inbox_only'));
      else if (run?.stoppedChanges?.has(id)) finish('watch stopped');
      else if (event.source === 'reminder' || event.source === 'followup' || run?.recovered?.has(id) || waking(event)) later.push(event);
      else waiting.push(id);
    }
    for (const id of handles) {
      if (!run?.reconciledHandles?.has(id) && !events.some(event => event.id === id)) {
        settled.push({ id, outcome: OWNER_STOPPED, batchId: runId, reopenable: true });
      }
    }
    if (settled.length) await queue.settle(settled, at);
    if (waiting.length) await queue.retryLater(waiting, at, 'deferred');
    await deferStopped(later, at, schedule);
  }

  /** A due watch a stopped pass did not finish with waits for the next regular look. */
  async function holdWatches(watches: BrainOptions['extras'], runId: string, due: readonly string[], signal: AbortSignal,
    schedule?: ProactiveSchedule): Promise<void> {
    await watches?.afterRun({
      runId, costDkk: 0, events: 0, run: { runId, sent: [], wrote: [], looked: [], actions: [] }, due,
      stoppedUntil: nextSlotAfter(now(), schedule).at,
    }, signal).catch(() => log('warn', { reason: 'watch_retry_failed' }));
  }

  /** What Dan's Stop left unread, claimed or not, waits for the next regular look. */
  async function deferStopped(events: readonly QueuedEvent[], at: Date, schedule?: ProactiveSchedule): Promise<void> {
    if (!events.length) return;
    const nextLook = nextSlotAfter(at, schedule).at;
    await queue.retryLater(events.map(({ id }) => id), nextLook, 'deferred');
    wake(nextLook);
  }

  /** PI's resume handles of one pass. One written after the Stop is closed at once. */
  function resumeHandles(owned: OwnerStoppable) {
    const ids: string[] = [];
    const startJob = jobQueue(queue, now, (id) => {
      ids.push(id);
      if (owned.stop.signal.aborted) void queue.settle([{ id, outcome: OWNER_STOPPED, reopenable: true }], now()).catch(() => undefined);
    });
    return { ids, startJob };
  }

  /**
   * The server's one notice for a batch, by the ordinary outreach path: stored with PI's other messages (so "Already told" shows it),
   * under the daily limit and repeat check. A repeat counts as told, a daily limit waits for tomorrow and other failures back off.
   */
  async function tellOwnerHeld(all: readonly HeldEvent[], at: Date, noticeWakeId?: string) {
    // An X watch match the owner did not choose to have pushed is never pushed by the server either: it settles with its hold.
    const quietX = all.filter(({ event }) => event.source === 'x' && event.detail.delivery !== 'push');
    if (quietX.length) await queue.settle(quietX.map(({ event, held }) => ({ id: event.id, ...(noticeWakeId ? { noticeWakeId } : {}), outcome: backgroundOutreachReceipt('held', held.reason, held.code) })), at);
    const active = await activeEvents(all.filter(item => !quietX.includes(item)).map(item => item.event), at, true, true);
    const items = all.filter(item => active.some(event => event.id === item.event.id));
    const events = active;
    if (!events[0] || !await stillHeld(events)) return;
    let refusal: string | undefined;
    try {
      await options.comms.send(heldEventNotice(events), { runId: events[0].id, sent: [], wrote: [], looked: [] }, AbortSignal.timeout(15_000));
    } catch (error) {
      refusal = error instanceof BrainCommsRefusal ? error.reason : 'failed';
    }
    log(refusal ? 'warn' : 'info', { reason: refusal ? 'held_notice_failed' : 'held_notice_sent', events: events.length });
    const retryAt = refusal === 'daily_limit' ? nextCopenhagenDayStart(at) : new Date(at.getTime() +
      (events[0].attempts > MAX_EVENT_ATTEMPTS ? HOUR_MS : RETRY_MS));
    for (const { event, held } of items) {
      if (refusal === undefined || refusal === 'duplicate') await queue.settle([{ id: event.id, ...(noticeWakeId ? { noticeWakeId } : {}), outcome: afterHoldReceipt('held_notice_sent', held) }], at);
      else await queue.retryLater([event.id], retryAt, undefined, backgroundOutreachReceipt('held', held.reason, held.code), noticeWakeId);
    }
    if (refusal && refusal !== 'duplicate') wake(retryAt);
  }

  /** A post from an X watch that needs PI's judgement against the owner's interest. */
  const xReviewCandidate = (event: QueuedEvent) => event.source === 'x' && event.kind === 'watch.matched' &&
    event.detail.semanticReviewCandidate === true;
  /** Such a post from a watch the owner wants pushed, with a verified link (#2226). */
  const lostXCandidate = (event: QueuedEvent) => xReviewCandidate(event) && event.detail.delivery === 'push' && xPostLink(event) !== undefined;

  /**
   * The server's one notice, by the ordinary outreach path, about X watch candidates whose look read the post and failed and whose
   * next look could no longer read it (#2226). Only a post with a watch that is still on and still set to push is named: the rest
   * settle as an unread gap, as before. A notice that fails waits for another try without PI (`X_UNREAD_NOTICE_PENDING`), until the
   * next day on the daily limit, and gives up a day after the post arrived (`notice_failed`). A repeat of a notice already stored
   * today is recorded as such, never as a new delivery.
   */
  async function tellOwnerUnreadX(events: readonly QueuedEvent[], at: Date, stamp: { batchId: string } | { noticeWakeId?: string }) {
    if (!events.length) return;
    const settle = (items: readonly QueuedEvent[], outcome: string) => items.length
      ? queue.settle(items.map(({ id }) => ({ id, outcome, ...stamp })), at) : undefined;
    const later = async (items: readonly QueuedEvent[], retryAt: Date) => {
      if (!items.length) return;
      await queue.retryLater(items.map(({ id }) => id), retryAt, undefined, X_UNREAD_NOTICE_PENDING,
        'noticeWakeId' in stamp ? stamp.noticeWakeId : undefined);
      wake(retryAt);
    };
    const expired = events.filter(event => at.getTime() - event.receivedAt.getTime() >= defaultMaxAgeMs);
    await settle(expired, 'unread:text_unavailable:notice_failed');
    let pending = events.filter(event => !expired.includes(event));
    if (!pending.length) return;
    let watches: XWatchlist['watches'];
    try {
      if (!options.readXWatchlist) { await settle(pending, 'unread:text_unavailable'); return; }
      ({ watches } = await bounded(options.readXWatchlist(), diagnosticReadMs));
    } catch {
      log('warn', { reason: 'x_unread_notice_failed', events: pending.length });
      await later(pending, new Date(at.getTime() + RETRY_MS));
      return;
    }
    // The owner's current choice decides: a watch turned off or set to Inbox since the post arrived gets no push.
    const pushed = (event: QueuedEvent) => currentMatches(watches, event.detail.watchIds, event.detail.watchRevision)
      ?.some(watch => watch.delivery === 'push') === true;
    await settle(pending.filter(event => !pushed(event)), 'unread:text_unavailable');
    pending = pending.filter(pushed);
    // One message holds what fits; the rest follow on the next try. Post order fixes the text and the message's run, so a retry of a
    // notice whose save committed but whose answer was lost finds the stored message instead of sending a second one.
    pending = [...pending].sort((a, b) => compareIds(String(a.detail.postId), String(b.detail.postId)));
    let named = pending;
    while (named.length > 1 && Array.from(unreadXNotice(named).text).length > MAX_BRAIN_MESSAGE_CHARACTERS) named = named.slice(0, -1);
    if (!named.length || !await stillHeld(named)) return;
    let refusal: string | undefined;
    try {
      await options.comms.send(unreadXNotice(named), { runId: named[0]!.id, sent: [], wrote: [], looked: [] }, AbortSignal.timeout(15_000));
    } catch (error) {
      refusal = error instanceof BrainCommsRefusal ? error.reason : 'failed';
    }
    if (refusal !== 'duplicate') {
      log(refusal ? 'warn' : 'info', { reason: refusal ? 'x_unread_notice_failed' : 'x_unread_notice_sent', events: named.length });
    }
    if (refusal === undefined) await settle(named, 'unread:text_unavailable:owner_notified');
    else if (refusal === 'duplicate') await settle(named, 'unread:text_unavailable:owner_already_notified');
    else {
      await later(named, refusal === 'daily_limit' ? nextCopenhagenDayStart(at)
        : new Date(at.getTime() + (named[0]!.attempts > MAX_EVENT_ATTEMPTS ? HOUR_MS : RETRY_MS)));
    }
    await later(pending.filter(event => !named.includes(event)), new Date(at.getTime() + RETRY_MS));
  }

  /** Never start another model turn to close a failed review or to retry a server notice. */
  async function finishUnresolved(event: QueuedEvent, at: Date, noticeWakeId?: string) {
    const { id } = event;
    const finish = (outcome: string) => queue.settle([{ id, outcome, ...(noticeWakeId ? { noticeWakeId } : {}), reopenable: event.kind === 'action.resume' }], at);
    if (event.heldOutreach === 'report pending') return finish('report pending');
    if (event.kind === 'action.resume') {
      const task = event.detail.tool === 'vault_task_create';
      const what = task ? 'the Vault task' : 'the calendar entry and travel';
      const where = eventSourceSwitches(event).includes('mail') ? 'the original mail' : 'the original record';
      const when = dayKey(event.receivedAt) + ' at ' + localTimeLabel(event.receivedAt);
      const text = 'I could not finish checking ' + what + ' I started on ' + when + '. Please check ' + where + '.';
      if (!await stillHeld([event])) return;
      try {
        await options.comms.send({ text, unfinishedAction: true, notificationTitle: 'Please check this', notificationBody: 'Open Chat for details.',
          evidence: activationEvidence([event]) }, { runId: id, sent: [], wrote: [], looked: [] }, AbortSignal.timeout(15_000));
      } catch (error) {
        if (!(error instanceof BrainCommsRefusal && error.reason === 'duplicate')) {
          const retryAt = error instanceof BrainCommsRefusal && error.reason === 'daily_limit' ? nextCopenhagenDayStart(at)
            : new Date(at.getTime() + HOUR_MS);
          await queue.retryLater([id], retryAt, undefined, 'action notice pending', noticeWakeId);
          wake(retryAt);
          return;
        }
      }
      return finish('action unfinished:owner notified');
    }
    if (event.heldOutreach === X_UNREAD_NOTICE_PENDING) return tellOwnerUnreadX([event], at, noticeWakeId ? { noticeWakeId } : {});
    const held = returnedHold(event.heldOutreach);
    if (held) return tellOwnerHeld([{ event, held }], at, noticeWakeId);
    return finish(isWatchChange(event) ? 'watch unread expired' : 'review exhausted');
  }

  async function finishExpiredClaims(events: QueuedEvent[], settings: Awaited<ReturnType<ProactiveStore['settings']['read']>>, at: Date,
    direct = false) {
    const pending: QueuedEvent[] = [];
    const unreadX: QueuedEvent[] = [];
    for (const event of await activeEvents(events, at, true)) {
      if (!reviewExhausted(event, at, true) || (direct && assessmentOwed(event))) pending.push(event);
      else if (eventSourceSwitches(event).some(source => !settings.sources[source])) {
        await queue.settle([{ id: event.id, outcome: 'source disabled', reopenable: true }], at);
      } else if (event.heldOutreach === X_UNREAD_NOTICE_PENDING) unreadX.push(event);
      else await finishUnresolved(event, at);
    }
    // The X posts of one waiting notice come back together and are tried as that one notice again.
    await tellOwnerUnreadX(unreadX, at, {});
    return pending;
  }

  function outreachResult(outcome: PiBrainRunResult, finalMessageSent = false): string {
    if (reachedOwner(outcome, finalMessageSent)) return backgroundOutreachReceipt('sent');
    const held = heldOutreach(outcome);
    if (held) return backgroundOutreachReceipt('held', held.reason, held.code);
    return backgroundOutreachReceipt('quiet');
  }

  /**
   * What a wake's log line needs to measure the mail rule (#2412): the new mails it was given, the changes it made (each told by
   * receipt) and the messages that declared what they need from Dan. A mail wake that sent with neither should be rare.
   */
  const mailRuleFields = (events: readonly QueuedEvent[], outcome: PiBrainRunResult): LogFields => ({
    mail: events.filter(event => event.source === 'mail' && event.kind === 'message.new').length,
    actions: outcome.run.actions?.length ?? 0,
    needs: outcome.run.sent.filter(message => message.needs).length,
  });

  /** The refusal code of an outreach this wake held, for the run's log line. */
  function holdLogFields(outcome: PiBrainRunResult, finalMessageSent = false): LogFields {
    const held = outcome.run.sent.length > 0 || finalMessageSent ? undefined : heldOutreach(outcome);
    return held?.code ? { holdCode: held.code } : {};
  }

  type ContinuationBudgetInput = Omit<Parameters<PiBackgroundSlotService['reserve']>[0],
    'continuationObservedDkk' | 'worstCaseDkk' | 'policyRevision'>;
  function authorizeContinuation(
    input: ContinuationBudgetInput,
    settings: Awaited<ReturnType<ProactiveStore['settings']['read']>>,
    pricingModel: string | null | undefined,
  ): NonNullable<BrainWakeInput['authorizeContinuation']> {
    return async (observed, bound) => {
      const observedDkk = observed.capAccountedDkk ?? verifiedPiCostDkk(observed, pricingModel);
      const worstCaseDkk = bound && pricingModel
        ? directRequestBoundDkk(pricingModel, bound)
        : verifiedPiWakePreflightDkk(pricingModel);
      if (observedDkk === null || worstCaseDkk === null) {
        log('info', { reason: 'unverified_model_pricing', continuation: true });
        return false;
      }
      const reserve = (amount: number) => slots.reserve({
        ...input,
        policyRevision: proactiveSettingsRevision(settings),
        worstCaseDkk: amount,
        continuationObservedDkk: observedDkk,
      });
      let topUp = await reserve(worstCaseDkk);
      // Only direct supplies a bound. Try the existing preflight output allowance under the same lock
      // before abandoning a paid turn. Keep the entire input and the worst-case served-model price.
      const outputTokens = PI_WAKE_PREFLIGHT_USAGE.outputTokens;
      if (!topUp.allowed && topUp.reason === 'budget_exhausted' && observedDkk > 0 && pricingModel && bound && bound.outputTokens > outputTokens) {
        topUp = await reserve(directRequestBoundDkk(pricingModel, { inputTokens: bound.inputTokens, outputTokens }));
        if (topUp.allowed) {
          log('info', { reason: 'response_budget_reduced', continuation: true });
          return { outputTokens };
        }
      }
      if (!topUp.allowed) {
        log('info', { reason: topUp.reason ?? 'continuation_budget_exhausted', continuation: true });
        if (bound && observedDkk > 0 && topUp.reason === 'budget_exhausted') {
          throw new PiGatewayError('pi_budget_exhausted', 'allowance_used', { detail: 'background_continuation_budget' });
        }
        return false;
      }
      return true;
    };
  }

  async function claimSweepDigest(
    at: Date,
    settings: Awaited<ReturnType<ProactiveStore['settings']['read']>>,
    screened: Screened,
    direct = false,
  ): Promise<QueuedEvent[]> {
    // Claims start when they are taken, not when the look began: screening can take a while.
    const digest = await queue.claim(now(), MAX_WAKE_EVENTS, LEASE_MS, nextDigestAt(at, settings.schedule));
    // A scheduled run also takes everything else that waits, in the screened order an event wake uses (waiting events
    // included), so background events never go unseen. Without screening the queue's owner-first order applies.
    const room = MAX_WAKE_EVENTS - digest.length;
    const digestIds = new Set(digest.map(({ id }) => id));
    const waiting = room <= 0 ? []
      : await queue.claimIds(now(), screened.events.filter(({ id }) => !digestIds.has(id)).slice(0, room).map(({ id }) => id), LEASE_MS);
    const survivors: QueuedEvent[] = [];
    const rejected: { id: string; outcome: string; reopenable?: boolean }[] = [];
    const taken = [...digest, ...waiting];
    if (taken.length && !await serverRoute()) {
      await queue.retryLater(taken.map(event => event.id), now(), 'deferred');
      return [];
    }
    for (const entry of await finishExpiredClaims(taken, settings, at, direct)) {
      const contextOnly = waiting.some(item => item.id === entry.id) ? contextOnlyReason(entry) : undefined;
      if (contextOnly) rejected.push({ id: entry.id, outcome: contextOnly });
      else if (eventSourceSwitches(entry).some(source => !settings.sources[source])) {
        rejected.push({ id: entry.id, outcome: 'source disabled', reopenable: true });
      }
      else if (foundTooLate(entry)) {
        rejected.push({ id: entry.id, outcome: 'stale', reopenable: true });
      } else survivors.push(entry);
    }
    if (rejected.length) await queue.settle(rejected, at);
    return survivors;
  }

  /** The one policy for the push of a receipt: it is sent at once, at any hour, unless the owner's brain is off or paused. The message itself is always stored. */
  async function brainEnabled(signal: AbortSignal): Promise<boolean> {
    const [state, settings] = await Promise.all([
      options.piStore.readBrainSwitch(options.owner, signal),
      options.proactive.settings.read(),
    ]);
    return state.enabled && !settings.paused;
  }
  async function receiptDelivery(): Promise<ReceiptDelivery | undefined> {
    try {
      return { push: await brainEnabled(AbortSignal.timeout(diagnosticReadMs)) };
    } catch { return undefined; }
  }
  const receiptMessage = (group: ActionReceiptMessage, delivery: ReceiptDelivery): BrainCommsSend => ({
    text: group.text, notificationTitle: group.title, notificationBody: actionReceiptPushBody(group.actions),
    actionReceipt: true, actionIds: group.actions.map(action => action.id), delivery,
  });

  // A failure that stays the same is logged once, not on every 30 s tick.
  let receiptStoreDown = false;
  let receiptPolicyDown = false;
  // Last delivered receipt per action in this process (supplements the persistent receipt store when it is absent or unreadable).
  const lastDelivered = new Map<string, DeliveredActionSnapshot>();

  async function priorDeliveredFor(
    actions: readonly { readonly tool: string; readonly certainty: PiActionCertainty }[],
  ): Promise<ReadonlyMap<string, DeliveredActionSnapshot>> {
    const merged = new Map<string, DeliveredActionSnapshot>(lastDelivered);
    const failedTools = [...new Set(actions.filter(action => action.certainty === 'failed').map(action => action.tool))];
    if (failedTools.length && options.actionReceipts?.latestDelivered) {
      const stored = await options.actionReceipts.latestDelivered(options.owner, failedTools).catch(() => undefined);
      if (stored) {
        for (const [key, snapshot] of stored) {
          const existing = merged.get(key);
          if (!existing || snapshot.createdAt.getTime() >= existing.createdAt.getTime()) {
            merged.set(key, snapshot);
          }
        }
      }
    }
    return merged;
  }

  function rememberDelivered(
    actions: readonly { readonly tool: string; readonly certainty: PiActionCertainty; readonly confirmation: string;
      readonly jobKey?: string; readonly operationKey?: string }[],
    at: Date = now(),
  ): void {
    for (const action of actions) {
      lastDelivered.set(deliveredActionKey(action), { certainty: action.certainty, confirmation: action.confirmation, createdAt: at });
    }
  }

  async function hasRecentDeliveredSuccess(at: Date): Promise<boolean> {
    const since = new Date(at.getTime() - RECENT_ACTION_WINDOW_MS);
    for (const entry of lastDelivered.values()) {
      if ((entry.certainty === 'confirmed' || entry.certainty === 'reported') && entry.createdAt.getTime() > since.getTime()) {
        return true;
      }
    }
    if (options.actionReceipts?.hasRecentSucceeded) {
      return options.actionReceipts.hasRecentSucceeded(options.owner, since).catch(() => false);
    }
    return false;
  }

  async function flushReadyActionReceipts(run?: PiBrainRun): Promise<void> {
    const store = options.actionReceipts;
    if (!store) return;
    for (let count = 0; count < 10; count += 1) {
      const claimToken = randomUUID();
      let claimed;
      let at: Date;
      try {
        at = now();
        claimed = await store.claimReady(options.owner, at, claimToken, new Date(at.getTime() + LEASE_MS));
      } catch {
        if (!receiptStoreDown) log('warn', { reason: 'action_receipt_delivery_failed', actions: 0, failure: 'store_unavailable' });
        receiptStoreDown = true;
        return;
      }
      receiptStoreDown = false;
      if (!claimed) return;
      const prior = await priorDeliveredFor(claimed.actions);
      const { kept, dropped } = reconcileWakeActions(claimed.actions, prior, at);
      if (dropped.length) {
        await Promise.all(dropped.map(action => store.discard(options.owner, action.id, claimToken).catch(() => undefined)));
      }
      if (!kept.length) continue;
      const delivery = await receiptDelivery();
      if (!delivery) {
        await store.release(options.owner, claimed.runId, claimToken).catch(() => undefined);
        if (!receiptPolicyDown) log('warn', { reason: 'action_receipt_delivery_failed', actions: kept.length, failure: 'policy_unavailable' });
        receiptPolicyDown = true;
        return;
      }
      receiptPolicyDown = false;
      let delivered = 0;
      try {
        for (const group of actionReceiptMessages(kept)) {
          // The message, the outbox row and the coverage of these receipts commit together, so a failure here leaves them all pending.
          const receipt = await options.comms.send({ ...receiptMessage(group, delivery), actionClaimToken: claimToken },
            { runId: claimed.runId, sent: [], actions: [...kept], wrote: [], looked: [] }, AbortSignal.timeout(15_000));
          if (receipt.delivery !== 'existing') await recordTurnDelivery(claimed.runId, 1);
          if (run && claimed.runId === run.runId) {
            for (const action of group.actions) {
              if (run.actions?.some(a => a.id === action.id && a.certainty === action.certainty)) (run.reported ??= new Set()).add(action.id);
            }
          }
          delivered += group.actions.length;
          rememberDelivered(group.actions);
          log('info', { reason: 'action_receipt_stored', actions: group.actions.length, notification: receipt.delivery });
        }
      } catch (error) {
        // A failing run waits outside the ready set, so it cannot block the runs behind it: the next claim skips it.
        const attempt = claimed.attempts + 1;
        const retryAt = new Date(now().getTime() + RECEIPT_RETRY_MS[Math.min(claimed.attempts, RECEIPT_RETRY_MS.length - 1)]!);
        try {
          await store.release(options.owner, claimed.runId, claimToken, { retryAt, abandon: false });
        } catch {
          if (!receiptStoreDown) log('warn', { reason: 'action_receipt_delivery_failed', actions: kept.length - delivered, failure: 'store_unavailable' });
          receiptStoreDown = true;
          return;
        }
        log('warn', { reason: 'action_receipt_delivery_failed',
          actions: kept.length - delivered, attempt,
          failure: error instanceof BrainCommsRefusal ? error.reason : 'delivery_error' });
      }
    }
  }

  async function recordTurnDelivery(activationId: string, addedPushes: number): Promise<void> {
    if (addedPushes <= 0 || !options.piStore.recordTurnDelivery) return;
    await options.piStore.recordTurnDelivery(activationId, addedPushes, AbortSignal.timeout(10_000))
      .catch(() => log('warn', { reason: 'turn_delivery_record_failed' }));
  }

  async function notifyDurableActions(outcome: PiBrainRunResult): Promise<void> {
    const covered = new Set((outcome.run.sent ?? []).flatMap(message => message.actionIds ?? []));
    const allActions = outcome.run.actions ?? [];
    rememberDelivered(allActions.filter(action => covered.has(action.id)));
    const uncovered = allActions.filter(action => !covered.has(action.id));
    if (!uncovered.length) return;
    if (options.actionReceipts && uncovered.every(action => action.receiptPersisted === true)) {
      try {
        await options.actionReceipts.ready(options.owner, outcome.run.runId);
        await flushReadyActionReceipts(outcome.run);
      } catch {
        log('warn', { reason: 'action_receipt_delivery_failed', actions: uncovered.length, failure: 'store_unavailable' });
      }
      return;
    }
    const prior = await priorDeliveredFor(uncovered);
    const { kept, dropped } = reconcileWakeActions(uncovered, prior, now());
    if (dropped.length && options.actionReceipts) {
      await Promise.all(dropped
        .filter(action => action.receiptPersisted === true)
        .map(action => options.actionReceipts!.discard(options.owner, action.id).catch(() => undefined)));
    }
    if (!kept.length) return;
    // Nothing is stored to recover from, so the message is stored now; a failed policy read must not drop it.
    const delivery = await receiptDelivery() ?? { push: true };
    for (const group of actionReceiptMessages(kept)) {
      let lastError: unknown;
      let stored = false;
      for (let attempt = 0; attempt < 3 && !stored; attempt += 1) {
        try {
          // Do not pass an aborted wake signal: the durable chat/outbox write must survive a model timeout after a tool committed.
          const receipt = await options.comms.send(receiptMessage(group, delivery), outcome.run, AbortSignal.timeout(15_000));
          log('info', { reason: 'action_receipt_stored', actions: group.actions.length, notification: receipt.delivery });
          rememberDelivered(group.actions);
          stored = true;
        } catch (error) {
          lastError = error;
          if (error instanceof BrainCommsRefusal && error.reason !== 'other') break;
          if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
        }
      }
      if (!stored) {
        log('warn', { reason: 'action_receipt_delivery_failed', actions: group.actions.length,
          failure: lastError instanceof BrainCommsRefusal ? lastError.reason : 'delivery_error' });
      }
    }
  }

  const policyNote = (settings: Awaited<ReturnType<ProactiveStore['settings']['read']>>): string => {
    const enabledCategories = Object.entries(settings.categories)
      .filter(([, enabled]) => enabled).map(([category]) => category);
    const enabledSources = sourceIds.filter((source) => settings.sources[source]);
    return [
      `enabled sources=${enabledSources.join(',') || 'none'}`,
      `enabled categories=${enabledCategories.join(',') || 'none'}`,
      `suggestion scope=${settings.suggestionScope}`,
      'Weather is stored calendar-trip context. Read its situation reference; only reach out for adverse conditions affecting that trip, with both sources as evidence.',
      'message_dan must carry category, Personal/Work/unknown scope and every evidence source.',
    ].join('; ');
  };

  async function flushLogs(signal: AbortSignal): Promise<void> {
    while (pendingLogs.length > 0) {
      try { await options.decisionLog.write(pendingLogs[0]!, signal); } catch {
        log('warn', { reason: 'decision_log_pending', pending: pendingLogs.length });
        return;
      }
      pendingLogs.shift();
    }
  }

  /** Every vote Dan cast, or null when they cannot be read. The wake picks what bears on its subjects. */
  async function votesForWake(signal: AbortSignal) {
    try {
      return await bounded(options.piStore.proactiveMessageVotes(
        options.owner, AbortSignal.any([signal, AbortSignal.timeout(diagnosticReadMs)]),
      ), diagnosticReadMs);
    } catch {
      log('warn', { reason: 'feedback_unavailable' });
      return null;
    }
  }

  /** One exact notice per month and state, as a chat message, so a stopped brain is never silent. */
  async function notifyBudget(state: 'warn' | 'exhausted', spent: number, limit: number, signal: AbortSignal, pin: BrainRoutePin): Promise<void> {
    const stamp = now();
    const month = monthKey(stamp);
    const key = `${month}:${state}`;
    const runId = pin.route === 'direct' ? 'budget:' + key : 'budget';
    if (notified.has(key)) return;
    notified.add(key);
    const text = state === 'warn'
      ? `My proactive spending and reserves have reached ${spent.toFixed(0)} of ${limit.toFixed(0)} DKK this month, so I'll be more sparing.`
      : `My remaining proactive budget for this month is too low for another check, so I've stopped looking on my own. Chat still works. You can raise the budget in the proactive settings, or I'll start again next month.`;
    try { await options.comms.send({
      text,
      notificationTitle: state === 'warn' ? 'Proactive budget nearing its limit' : 'Proactive budget used for this month',
      evidence: [{
        source: 'proactive-budget',
        ref: `budget:${month}`,
        identity: `proactive-budget:${month}`,
        label: 'Proactive budget ledger',
        observedAt: stamp.toISOString(),
        verifiedAt: stamp.toISOString(),
        origin: 'event',
      }],
      followUpIds: [],
    }, { runId, sent: [], wrote: [], looked: [] }, signal); } catch (error) {
      // Kept only once Dan has it (or already had exactly this today); any other refusal or failure is tried again on a later tick.
      if (error instanceof BrainCommsRefusal && error.reason === 'duplicate') {
        if (pin.route === 'direct') return;
      } else notified.delete(key);
      log('warn', { reason: 'budget_notice_failed', ...(pin.route === 'direct' && error instanceof BrainCommsRefusal &&
        error.reason === 'daily_limit' ? { holdCode: 'daily_limit' } : {}) });
    }
  }

  /** What Dan asks first about a tick: how many events wait, how many wakes today, what today and the month have cost. */
  async function tickSnapshot(): Promise<LogFields> {
    const [slotStatus, spent] = await bounded(Promise.allSettled([
      slots.status(), proactive.spend.monthTotal(monthKey(now()), 'reported'),
    ]), diagnosticReadMs);
    const slot = slotStatus.status === 'fulfilled' ? slotStatus.value : undefined;
    return {
      ...(slot ? { queued: slot.queue.pending, wakesToday: slot.used } : {}),
      ...(slot?.day ? { spendTodayDkk: slot.day.todayDkk, allowanceTodayDkk: slot.day.dailyAllowanceDkk } : {}),
      ...(spent.status === 'fulfilled' ? { spendMonthDkk: Number(spent.value.toFixed(4)) } : {}),
    };
  }

  /** One `pi.brain_tick` when the outcome differs from the pass before (the first pass after startup counts), never one per 30 s. */
  async function recordTick(outcome: BrainTickOutcome): Promise<void> {
    try {
      const changed = lastTick?.outcome !== outcome;
      lastTick = { at: now(), outcome };
      if (!changed) return;
      let snapshot: LogFields = {};
      try { snapshot = await tickSnapshot(); } catch { /* The outcome is worth a line without the numbers. */ }
      const dueInMs = nextWorkAt === null ? undefined : nextWorkAt.getTime() - now().getTime();
      const refusal = refusedBy(outcome);
      emit(outcome === 'failed' || outcome === 'watches_unavailable' || outcome === 'claim_lost' ? 'warn' : 'info', 'pi.brain_tick', {
        outcome, ...(refusal ? { refusedBy: refusal } : {}), ...snapshot, ...(dueInMs === undefined ? {} : { nextDueInSec: Math.max(0, Math.round(dueInMs / 1000)) }),
      });
    } catch { /* Logging cannot change a tick. */ }
  }

  /** Said once at startup, so "off" can be told from "on and idle" without waiting for an event. */
  async function logState(): Promise<void> {
    try {
      const signal = AbortSignal.timeout(diagnosticReadMs);
      const [state, settings] = await bounded(Promise.all([
        options.piStore.readBrainSwitch(options.owner, signal), options.proactive.settings.read(),
      ]), diagnosticReadMs);
      emit('info', 'pi.brain_state', { enabled: state.enabled, paused: settings.paused });
    } catch {
      emit('warn', 'pi.brain_state', { reason: 'unreadable' });
    }
  }

  async function runTick(signal: AbortSignal, stoppable: OwnerStoppable): Promise<RanTick> {
    const stopped = () => stoppable.stop.signal.aborted;
    const effects = AbortSignal.any([signal, stoppable.stop.signal]);
    const current = now();
    const reflectionReady = reflectionDue(current);
    if (reflectionReady) reflectionRetryAfter = current.getTime() + MIN_WAKE_GAP_MS;
    const result = (outcome: BrainTickOutcome, claimed = 0, runId?: string): RanTick =>
      ({ outcome, claimed, runId, ...(refusedBy(outcome) ? { refusedBy: refusedBy(outcome) } : {}) });
    await flushLogs(signal);
    const state = await options.piStore.readBrainSwitch(options.owner, signal);
    if (!state.enabled) return result('off');
    const settings = await proactive.settings.read();
    if (settings.paused) return result('paused');
    if (!Object.values(settings.sources).some(Boolean)) return result('no_sources');
    const pin = await claimableRoute();
    if (!pin) {
      wake(new Date(current.getTime() + RETRY_MS));
      return result('route_blocked');
    }
    const budgetLimit = effectiveProactiveBudget(settings.monthlyBudgetDkk);
    const { onRoute, dispatch } = pinEffects(pin, signal);
    if (reviewDueAt <= now().getTime()) {
      if (!await onRoute()) return result('route_blocked');
      await reviewInbox(signal, stoppable);
    }
    const direct = pin.route === 'direct';
    const screened = await waiting(current, budgetLimit, signal, pin.route, settings.schedule);
    if (screened.deferred && !screened.events.length) wake(new Date(current.getTime() + RETRY_MS));
    const expired = stopped() ? [] : screened.events.filter(event => reviewExhausted(event, current) && !(direct && assessmentOwed(event)));
    if (expired.length) {
      const taken = await queue.claimIds(now(), expired.map(event => event.id), LEASE_MS);
      if (!await onRoute()) {
        await queue.retryLater(taken.map(event => event.id), now(), 'deferred');
        wake(new Date(now().getTime() + RETRY_MS));
        return result('route_blocked', taken.length);
      }
      await finishExpiredClaims(taken, settings, current, direct);
      if (expired.length === MAX_WAKE_EVENTS) wake(current);
    }
    const pending = screened.events.filter(event => !expired.includes(event));
    // The first look: the queue wakes PI only when at least one event should wake it now. Once a wake runs, for that or for a
    // due watch, it claims the waiting events too, events that wake PI first within the limit.
    const waking = pending.filter((event) => wakesNow(screened, event));
    const onlyWaiting = pending.length > 0 && waking.length === 0;
    const queueDue = waking.length > 0;
    const watches = settings.sources.notes ? options.extras : undefined;
    let extraDue: Date | null = null;
    if (watches) {
      try { extraDue = await watches.nextDueAt(signal); } catch {
        // The vault could not be read, so what is due is unknown: look again in a few minutes, without a model call.
        wake(new Date(current.getTime() + RETRY_MS));
        log('warn', { reason: 'watches_unavailable' });
      }
    }
    let extraNow = extraDue !== null && extraDue <= current;
    // Dan stopped this pass before it claimed anything: what would wake it waits for the next regular look.
    const standDown = async (): Promise<RanTick> => {
      const at = now();
      await deferStopped(waking, at, settings.schedule);
      if (extraNow && watches) await watches.sections(current, signal).then(({ due }) =>
        holdWatches(watches, (options.newRunId ?? randomUUID)(), due, signal, settings.schedule))
        .catch(() => log('warn', { reason: 'watch_retry_failed' }));
      lastWakeAt = at.getTime();
      wake(new Date(lastWakeAt + MIN_WAKE_GAP_MS));
      return result('stopped');
    };
    if (stopped()) return standDown();
    if (!queueDue && !extraNow) {
      if (onlyWaiting) await waitForLook(current, screened.nextForcedAt ?? null, extraDue, screened.deferred ?? 0, settings.schedule);
      if (expired.length) return result('filtered', expired.length);
      if (!reflectionReady || !settings.sources.memory || !options.runReflection) return result(onlyWaiting ? 'waiting' : 'empty');
      stoppable.working = true;
      const reflection = await options.runReflection({ at: current, settings, slots, signal: effects }).catch(error => {
        if (effects.aborted) return 'deferred' as const;
        throw error;
      });
      if (stopped()) {
        // A stopped reflection waits for tomorrow, as a finished one does.
        stoppable.stands = reflection === 'done';
        reflectionRetryAfter = nextCopenhagenDayStart(current).getTime();
        return result('stopped');
      }
      if (signal.aborted) return result('claim_lost');
      if (reflection !== 'deferred') reflectionRetryAfter = nextCopenhagenDayStart(current).getTime();
      return result(reflection === 'done' ? 'reflected' : reflection === 'failed' ? 'failed' : 'empty');
    }
    const prepared = await prepareContext(settings, current, pending, signal);
    const slotStatus = await slots.status();
    const persistedLastWakeAt = slotStatus.lastAt === null ? 0 : Date.parse(slotStatus.lastAt);
    lastWakeAt = Math.max(lastWakeAt, persistedLastWakeAt);
    const sinceLast = current.getTime() - lastWakeAt;
    const readSnoozed = async (): Promise<ReadonlySet<string> | null> => {
      if (!options.readSnoozedIdentities) return new Set();
      try { return await options.readSnoozedIdentities(current, signal); } catch { return null; }
    };
    // Spacing is only lifted for an event Dan has not snoozed; when the snooze list cannot be read, nothing bypasses.
    const preClaimSnoozed = lastWakeAt > 0 && sinceLast < MIN_WAKE_GAP_MS ? await readSnoozed() : null;
    const preClaimUrgentBypass = preClaimSnoozed
      ? evaluateUrgentSpacingBypass(waking, current, settings, {
        nextPermissibleAt: new Date(lastWakeAt + MIN_WAKE_GAP_MS), snoozedIdentities: preClaimSnoozed,
      })
      : null;
    if (lastWakeAt > 0 && sinceLast < MIN_WAKE_GAP_MS && !preClaimUrgentBypass) {
      wake(new Date(lastWakeAt + MIN_WAKE_GAP_MS));
      return result('spaced');
    }
    if (slotStatus.used >= slotStatus.allowed) {
      wake(nextCopenhagenDayStart(current));
      return result('daily_cap');
    }
    const { pricingModel: wakePricingModel, directSelection } = wakeModel(pin.route);
    const wakePreflightDkk = verifiedPiWakePreflightDkk(wakePricingModel);
    if (wakePreflightDkk === null) {
      log('warn', { reason: 'unverified_model_pricing' });
      wake(new Date(current.getTime() + HOUR_MS));
      return result('failed');
    }
    const month = monthKey(current);
    const spent = await proactive.spend.monthTotal(month);
    if (budgetLimit <= 0 || !canRunWithinBudget(budgetLimit, spent, wakePreflightDkk)) {
      wake(new Date(current.getTime() + HOUR_MS));
      await notifyBudget('exhausted', spent, budgetLimit, signal, pin);
      return result('budget_exhausted');
    }
    const xWatchPromptAllowed = canForceXWatchPromptWake(
      slotStatus, current, settings.schedule, effectiveDailyXWatchChecksLimit(settings),
    );
    // Only background events woke PI. Prompt X watch matches may bypass today's daily allowance while within their bounded daily
    // allowance, above the daily turn reserve, and outside the pre-morning-wake spacing window. Once that allowance or
    // reserve is hit, X-watch-only wakes wait like ordinary background events for the next owner wake or scheduled look.
    if (queueDue && !extraNow && waking.every(isBackground)) {
      const xWatchPromptWaking = waking.some(isPromptXWatchEvent);
      const xWatchPromptOnly = waking.every(isPromptXWatchEvent);
      if (xWatchPromptWaking) {
        if (!xWatchPromptAllowed && (slotStatus.day?.spent || xWatchPromptOnly)) {
          await waitForLook(current, screened.nextForcedAt ?? null, extraDue, screened.deferred ?? 0, settings.schedule);
          return result(slotStatus.day?.spent ? 'daily_budget' : 'waiting');
        }
      } else if (slotStatus.day?.spent) {
        await waitForLook(current, screened.nextForcedAt ?? null, extraDue, screened.deferred ?? 0, settings.schedule);
        return result('daily_budget');
      }
    }
    // Ordinary work follows the day's pace. What is due now, a digest window and a permitted X check do not. The reservation
    // asks the same question about the X check, so a due watch riding along cannot turn a yes here into a refusal there.
    const permittedXCheck = (events: readonly QueuedEvent[]) =>
      xWatchPromptAllowed && events.every(isBackground) && events.some(isPromptXWatchEvent);
    const openWindow = digestWindow(current, settings.schedule);
    if (!permittedXCheck(waking) && !waking.some(event =>
      (openWindow && isDigestChange(event)) || dueNow(event, current, actByOf(screened, event))) &&
        slotStatus.used >= releasedBy(slotStatus.allowed, current,
          effectiveProactiveSchedule(settings.schedule).briefingTimes.morning)) {
      await waitForRelease(current, screened, pending, extraDue, slotStatus, settings.schedule);
      return result('paced');
    }
    const budgetNote = budgetState(budgetLimit, spent) === 'warn'
      ? `The proactive budget is ${Math.round((spent / budgetLimit) * 100)} percent used or reserved this month (${spent.toFixed(0)} of ${budgetLimit.toFixed(0)} DKK). Be sparing: look at what matters, skip what can wait.`
      : undefined;
    if (budgetNote) await notifyBudget('warn', spent, budgetLimit, signal, pin);

    if (stopped()) return standDown();
    // The screened order is the claim order; an event another reader took in the meantime is simply left out.
    // A lease acquired after a switch proves nothing about the old route. Require a positive
    // post-claim read, and keep an explicit loss terminal for this entire wake.
    const claimed = pending.length === 0 ? []
      : await queue.claimIds(now(), pending.map(({ id }) => id), LEASE_MS);
    stoppable.working ||= claimed.length > 0 || extraNow;
    if (!await onRoute()) {
      if (claimed.length) await queue.retryLater(claimed.map(event => event.id), now(), 'deferred');
      wake(new Date(now().getTime() + RETRY_MS));
      return result('route_blocked', claimed.length);
    }
    if (claimed.length === MAX_WAKE_EVENTS) wake(current);
    const survivors: QueuedEvent[] = [];
    const heldDigestIds: string[] = [];
    const currentDigestWindow = digestWindow(current, settings.schedule);
    const settled: { id: string; outcome: string; reopenable?: boolean }[] = [];
    for (const event of await finishExpiredClaims(claimed, settings, current, direct)) {
      const contextOnly = contextOnlyReason(event);
      if (contextOnly) settled.push({ id: event.id, outcome: contextOnly });
      else if (eventSourceSwitches(event).some((source) => !settings.sources[source])) {
        settled.push({ id: event.id, outcome: 'source disabled', reopenable: true });
      }
      else if (foundTooLate(event)) {
        settled.push({ id: event.id, outcome: 'stale', reopenable: true });
      }
      else if (isDigestChange(event) && !currentDigestWindow) heldDigestIds.push(event.id);
      // A claim re-reads the row, which can still hold obsolete urgency reasons after an outage or failed save.
      else survivors.push({ ...event, priority: pending.find(candidate => candidate.id === event.id)?.priority });
    }
    if (heldDigestIds.length > 0) {
      const retryAt = nextDigestAt(current, settings.schedule);
      await queue.retryLater(heldDigestIds, retryAt, 'deferred');
      wake(retryAt);
    }
    if (settled.length > 0) await queue.settle(settled, current);
    if (survivors.length === 0 && !extraNow) return result('filtered', claimed.length);

    let extra: WatchContext = { sections: [], lines: [], due: [] };
    if (watches) {
      try { extra = await watches.sections(current, signal); } catch {
        // Without the open watches a wake would miss what the events are about; keep the events and try again shortly.
        const retryAt = new Date(current.getTime() + RETRY_MS);
        if (survivors.length > 0) await queue.retryLater(survivors.map(({ id }) => id), retryAt);
        wake(retryAt);
        log('warn', { reason: 'watches_unavailable' });
        return result('watches_unavailable', claimed.length);
      }
    }
    const runId = (options.newRunId ?? randomUUID)();
    extra = await partition(survivors, runId, extra, async events => !stopped() && await dispatch(events)(),
      signal, false, preClaimUrgentBypass?.eventId);
    if (extra.excluded?.size) extraNow = extra.due.length > 0;
    if (!survivors.length && !extraNow) return result('filtered', claimed.length);
    const sourceNames = [...new Set(survivors.map(({ source }) => source))];
    const digest = currentDigestWindow && survivors.some(isDigestChange) ? currentDigestWindow : null;
    const digestOnly = digest !== null && survivors.every(isDigestChange) && !extraNow;
    const activationType = 'event' as const;
    // Only background events woke PI: such a wake also answers to today's allowance. The same events the pre-claim check
    // looks at: events that only came along waiting do not count, so a waiting owner event does not lift the allowance (it
    // forces its own wake when it has waited long).
    const triggering = survivors.filter((event) => wakesNow(screened, event));
    const wokenBy = triggering.length > 0 ? triggering : survivors;
    const allBackground = !extraNow && wokenBy.length > 0 && wokenBy.every(isBackground);
    // Beside a due watch, a permitted X check is still that check: it counts against the day's X allowance.
    const xWatchPromptWake = (extraNow && permittedXCheck(triggering)) || (allBackground && wokenBy.some(isPromptXWatchEvent) && (
      wokenBy.every(isPromptXWatchEvent) || xWatchPromptAllowed
    ));
    const backgroundOnly = allBackground && !xWatchPromptWake;
    const activationSource = digest ? 'digest' : sourceNames.length === 1
      ? sourceNames[0]!
      // Woken by nothing but a due watch: the ledger says so, since a watch look is not a ledger kind of its own.
      : sourceNames.length === 0 && extra.due.length > 0 ? 'watch' : 'mixed';
    // Past the spacing gap the reservation needs no bypass; inside it, the same lossy-wait test as the pre-claim check applies.
    const reserveSnoozed = lastWakeAt > 0 ? await readSnoozed() : new Set<string>();
    const urgentSpacingBypass = reserveSnoozed
      ? evaluateUrgentSpacingBypass(wokenBy, current, settings, lastWakeAt > 0
        ? { nextPermissibleAt: new Date(lastWakeAt + MIN_WAKE_GAP_MS), snoozedIdentities: reserveSnoozed }
        : { snoozedIdentities: reserveSnoozed })
      : null;
    // From here the wake answers to its claims: one that lost them before the model starts gives everything back.
    const lease = dispatch(survivors);
    let interrupted = false;
    const holdsLease = async () => {
      const current = await lease();
      if (!current) interrupted = true;
      return current;
    };
    const holdsEffects = async () => !stopped() && await holdsLease();
    const abandon = async (reserved: boolean): Promise<RanTick> => {
      const sameRoute = await onRoute();
      const at = now();
      if (survivors.length > 0) await queue.retryLater(survivors.map(({ id }) => id), at, 'deferred').catch(() => undefined);
      if (reserved) await slots.release(runId).catch(() => log('warn', { reason: 'reservation_release_failed' }));
      wake(new Date(at.getTime() + RETRY_MS));
      log('warn', { reason: signal.aborted ? 'aborted' : sameRoute ? 'claim_lost' : 'route_changed', events: survivors.length });
      return result(sameRoute ? 'claim_lost' : 'route_blocked', claimed.length);
    };
    const nextRegularLook = () => nextSlotAfter(now(), settings.schedule).at;
    const stopBeforeModel = async (reserved: boolean): Promise<RanTick> => {
      if (reserved) await slots.release(runId).catch(() => log('warn', { reason: 'reservation_release_failed' }));
      if (await holdsLease()) await holdWatches(watches, runId, extra.due, signal, settings.schedule);
      await closeStopped({
        events: survivors, waking: event => wakesNow(screened, event), handles: [], runId, at: now(), schedule: settings.schedule,
      });
      lastWakeAt = now().getTime();
      wake(new Date(lastWakeAt + MIN_WAKE_GAP_MS));
      log('info', { reason: 'owner_stopped', events: survivors.length });
      return result('stopped', claimed.length, runId);
    };
    if (stopped()) return stopBeforeModel(false);
    if (!await holdsLease()) return abandon(false);
    // Counted before the call, so a failing or crashing wake still uses up the combined daily allowance.
    const reservation = await slots.reserve({
      runId,
      eventCount: survivors.length,
      activationType,
      allowQuiet: !digestOnly,
      ...(backgroundOnly ? { backgroundOnly } : {}),
      ...(xWatchPromptWake ? { xWatchPromptWake: true } : {}),
      ...(urgentSpacingBypass ? { urgentSpacingBypass: { key: urgentSpacingBypass.key, reason: urgentSpacingBypass.reason } } : {}),
      ...(digest ? { digestWindow: digest } : {}),
      ...(!xWatchPromptWake && !digest && !triggering.some(event => dueNow(event, current, actByOf(screened, event)))
        ? { paced: true } : {}),
      policyRevision: proactiveSettingsRevision(settings),
      worstCaseDkk: wakePreflightDkk,
    });
    if (!reservation.allowed) {
      if (stopped()) return stopBeforeModel(false);
      if (reservation.reason === 'digest_reserved') {
        const nextDigest = nextDigestAt(current, settings.schedule);
        await queue.retryLater(survivors.filter(isDigestChange).map(({ id }) => id), nextDigest, 'deferred');
        const immediate = survivors.filter(event => !isDigestChange(event)).map(({ id }) => id);
        await queue.retryLater(immediate, current, 'deferred');
        wake(immediate.length > 0 || extraNow ? current : nextDigest);
        return result('digest_reserved', claimed.length);
      }
      // Today's allowance refused it after the claim (spend moved since the check): give the events back to wait as above.
      if (reservation.reason === 'daily_budget') {
        await queue.retryLater(survivors.map(({ id }) => id), current, 'deferred');
        await waitForLook(current, screened.nextForcedAt ?? null, extraDue, screened.deferred ?? 0, settings.schedule);
        return result('daily_budget', claimed.length);
      }
      // The pace moved between the check and the reservation: give the events back to wait as above.
      if (reservation.reason === 'paced') {
        await queue.retryLater(survivors.map(({ id }) => id), current, 'deferred');
        await waitForRelease(current, screened, survivors, extraDue, reservation.status, settings.schedule);
        return result('paced', claimed.length);
      }
      const retryAt = reservation.status.nextAllowedAt
        ? new Date(reservation.status.nextAllowedAt)
        : new Date(current.getTime() + HOUR_MS);
      await queue.retryLater(survivors.map(({ id }) => id), retryAt, 'deferred');
      wake(retryAt);
      return result(reservation.reason, claimed.length);
    }
    if (reservation.urgentSpacingBypassed) {
      log('info', {
        reason: 'urgent_spacing_bypass',
        bypassReason: reservation.urgentSpacingBypassed,
        events: survivors.length,
      });
    }
    const reservationMonth = monthKey(reservation.reservedAt);
    const priorityEvidence: PiProactiveEvidence[] = [];
    const briefingEvidence = options.briefing ? new BriefingEvidence() : undefined;
    const sections = await wakeSources(settings, current, signal, prepared, survivors, briefingEvidence, evidence => priorityEvidence.push(evidence));
    const reviewWatches = settings.sources.notes && reviewDue(survivors, extra);
    const votes = await votesForWake(signal);
    if (stopped()) return stopBeforeModel(true);
    if (!await holdsLease()) return abandon(true);
    lastWakeAt = current.getTime();
    const resume = resumeHandles(stoppable);
    const freshInput = (events: readonly QueuedEvent[], excluded: ReadonlySet<string> = new Set()): BrainWakeInput => {
      extra = excludeWatches(extra, excluded);
      const feedback = ownerFeedback(votes, events.slice(0, MAX_WAKE_EVENTS), settings.sources);
      return {
        freshInput, excludedWatches: extra.excluded,
        route: pin.route, directSelection,
        ...(direct ? feedback.trace : {}),
        briefing: options.briefing, briefingEvidence, dueWatch: extra.due.length > 0,
        changes: events, reviewWatches, mailContext: settings.sources.mail, startJob: resume.startJob,
        holdsLease: holdsEffects,
        runId,
        activationType,
        activationSource,
        evidence: [...activationEvidence(events), ...priorityEvidence, ...(extra.evidence ?? [])],
        body: formatWake({
          runId, activationType, activationSource, reviewWatches,
          now: current, timeZone: options.timeZone, events, sections: [...extra.sections, ...sections, ...(options.takeLiveSourceContext?.(events) ?? [])],
          brainInstructions: settings.brainInstructions,
          policyNote: policyNote(settings), budgetNote, feedback: feedback.lines,
        }),
        authorizeContinuation: authorizeContinuation({
          runId,
          eventCount: events.length,
          activationType,
          allowQuiet: !digestOnly,
          ...(digest ? { digestWindow: digest } : {}),
        }, settings, wakePricingModel),
      };
    };
    const outcome = await options.gateway.runBrain(freshInput(survivors), effects);
    // A pass the provider finished, or one that already acted or wrote to Dan, can only be stopped in part.
    stoppable.stands = outcome.ok || outcome.run.sent.length > 0 ||
      (outcome.run.actions ?? []).some(action => action.certainty !== 'failed');
    const sentBeforeDelivery = outcome.run.sent.length;
    await notifyDurableActions(outcome);
    await recordTurnDelivery(outcome.run.runId, outcome.run.sent.length - sentBeforeDelivery);
    const at = now();
    // Record what actually triggered the wake. Waiting changes can ride along without waking PI.
    const triggers = new Set(triggering.map(event => isDigestChange(event) ? 'digest' : event.source));
    if (extraNow) triggers.add('watch');
    const trigger = triggers.size > 1 ? 'mixed' : [...triggers][0] ?? activationSource;
    // Reconcile the provisional worst case even when the provider returned zero tokens.
    await proactive.spend.record({
      runId, month: reservationMonth, inputTokens: outcome.usage.inputTokens, outputTokens: outcome.usage.outputTokens,
      wake: wakeFacts(trigger, outcome.ok, outcome.run, survivors.length),
      ...piUsageDetails(outcome.usage), estimatedDkk: outcome.pricedSubtotalDkk ?? outcome.costDkk, capAccountedDkk: outcome.capAccountedDkk, createdAt: at,
    }).then(() => slots.reconcile(runId)).catch(() => log('warn', { reason: 'spend_record_failed' }));
    const routeLost = !await onRoute();
    const ownerStopped = stopped();
    // From here a Stop is too late to change what this pass did.
    if (!ownerStopped) stoppable.stands = true;
    if (!routeLost && await holdsLease()) await watches?.afterRun({
      runId, costDkk: outcome.costDkk, events: survivors.length, run: outcome.run, due: extra.due,
      ...(ownerStopped ? { stoppedUntil: nextRegularLook() } : {}),
    }, signal).catch(() => log('warn', { reason: 'watch_cost_not_recorded' }));
    if (ownerStopped) {
      await closeStopped({
        events: survivors, waking: event => triggering.some(({ id }) => id === event.id), run: outcome.run, handles: resume.ids,
        runId, at, schedule: settings.schedule,
      });
    } else {
      countDirect(pin.route, outcome.ok);
      await settleWake(survivors, outcome, runId, at, outcome.ok, routeLost, direct, interrupted, settings.schedule);
    }
    const record: DecisionRecord = {
      runId, at, events: survivors, extra: [...extra.lines, ...priorityEvidence.map(evidence =>
        'Current priority revision supplied: ' + evidence.ref)],
      result: ownerStopped ? { ...outcome, ok: false } : outcome, errorMessage: ownerStopped ? 'owner_stopped' : outcome.error?.code,
    };
    if (pendingLogs.length < maxPendingLogs) pendingLogs.push(record);
    await flushLogs(signal);
    const failedReason: BrainLogReason = ownerStopped ? 'owner_stopped'
      : outcome.error?.code ?? (outcome.outcome === 'ok' ? 'failed' : outcome.outcome);
    const done = outcome.ok && !ownerStopped;
    log(done || ownerStopped ? 'info' : 'warn', {
      reason: done ? 'done' : failedReason, events: survivors.length, sent: outcome.run.sent.length,
      tools: outcome.toolResults.length, costDkk: Number(outcome.costDkk.toFixed(4)), ...mailRuleFields(survivors, outcome),
      ...retriedFields(survivors),
      ...(reviewWatches ? { derived: outcome.run.derived?.size ?? 0 } : {}),
      ...(outcome.ok ? holdLogFields(outcome) : {}),
    });
    return result(ownerStopped ? 'stopped' : outcome.ok ? 'done' : 'failed', claimed.length, runId);
  }

  /** A sweep that ends without a wake: the run row says why, and so does one log line. */
  async function finishWithoutWake(claim: SweepClaim, status: 'failed' | 'skipped' | 'cancelled', reason: BrainLogReason): Promise<boolean> {
    const finished = await proactive.runs.finish(claim.run.id, claim.generation, status, reason, 0, now());
    log(status === 'failed' ? 'warn' : 'info', { reason, trigger: claim.run.trigger });
    return finished;
  }

  let reviewDueAt = Infinity;
  let preferRunReview = false;
  async function reviewInbox(signal: AbortSignal, stoppable: OwnerStoppable, claim?: SweepClaim, storedGreeting = false) {
    const stopped = () => stoppable.stop.signal.aborted;
    if (signal.aborted || stopped() || !options.afterScheduledWake) return;
    // A greeting owns its review from message commit. Other successful looks own it from
    // run finish. A lost take reply must retry only the same store and token.
    let greeting = (claim ? storedGreeting : !preferRunReview) && !!options.comms.takeReview;
    let alternate = !claim && !!options.comms.takeReview;
    const token = randomUUID();
    const take = async () => {
      for (let attempt = 1; ; attempt += 1) {
        signal.throwIfAborted();
        try {
          const read = () => greeting ? options.comms.takeReview!(token, claim?.run.id) : proactive.runs.takeReview(token, claim?.run.id);
          const review = await read();
          if (review || !alternate) return review;
          alternate = false;
          greeting = !greeting;
          return await read();
        } catch (error) {
          if (attempt > RECHECKS || signal.aborted) throw error;
          await pause(attempt);
        }
      }
    };
    try {
      const pending = await take();
      // Only a scan of all pending reviews can clear the startup scan.
      if (!pending) { if (!claim) reviewDueAt = Infinity; return; }
      signal.throwIfAborted();
      // Alternate the two sources so one temporarily unavailable judgment cannot
      // exhaust all its deferrals while a different successful look is still owed.
      preferRunReview = greeting;
      stoppable.working = true;
      let result: InboxReviewResult | void = undefined;
      try {
        result = await options.afterScheduledWake({
          ...pending, now: now(), signal: AbortSignal.any([signal, stoppable.stop.signal]), ownerStop: stoppable.stop.signal,
          facts: [], sources: [], findings: [],
        });
      } catch (error) {
        if (!stopped()) throw error;
      }
      if (result === 'uncertain' && !stopped()) throw new Error('Inbox outcome unknown');
      // 'deferred' means nothing was applied, so it stays owed; after Dan's Stop it waits for the next regular look.
      // Anything else a stopped review left is finished, so what it applied is never replayed.
      const deferred = result === 'deferred';
      if (greeting) await options.comms.finishReview!(token, pending.runId, deferred);
      else await proactive.runs.finishReview(token, pending.runId, deferred);
      if (deferred && stopped()) {
        reviewDueAt = nextSlotAfter(now(), (await proactive.settings.read()).schedule).at.getTime();
        wake(new Date(reviewDueAt));
        return;
      }
      const next = now().getTime() + (deferred ? RETRY_MS : 0);
      reviewDueAt = claim ? Math.min(reviewDueAt, next) : next;
    } catch {
      // Never replay a callback that may have started. Route status exposes its outstanding claim.
      const retryAt = now().getTime() + RETRY_MS;
      reviewDueAt = claim ? Math.min(reviewDueAt, retryAt) : retryAt;
      log('warn', { reason: 'inbox_review_failed' });
    }
  }

  async function runScheduledOnce(claim: SweepClaim, signal: AbortSignal, hold: RunHold, stoppable: OwnerStoppable): Promise<ScheduledRunResult> {
    const stopped = () => stoppable.stop.signal.aborted;
    const effects = AbortSignal.any([signal, stoppable.stop.signal]);
    // A look Dan stopped is spent: cancelled, not released, so its slot is not run again.
    const cancelLook = () => finishWithoutWake(claim, 'cancelled', 'owner_stopped');
    const state = await options.piStore.readBrainSwitch(options.owner, signal);
    if (!state.enabled) { await finishWithoutWake(claim, 'skipped', 'background_off'); return; }
    const settings = await options.proactive.settings.read();
    if (settings.paused) { await finishWithoutWake(claim, 'skipped', 'paused'); return; }
    if (!Object.values(settings.sources).some(Boolean)) { await finishWithoutWake(claim, 'skipped', 'no_sources'); return; }
    const current = now();
    const budgetLimit = effectiveProactiveBudget(settings.monthlyBudgetDkk);
    const sweep = Boolean(claim.run.slot) && claim.run.trigger !== 'manual';
    const pin = await claimableRoute();
    const releaseUntouched = (): ScheduledRunResult => {
      // Nothing has happened yet, so the run is released rather than spent. The caller makes this write again and keeps at it,
      // so it is not awaited: one that never answers would keep the release from ever reaching the caller.
      claim.freeReclaimed = true;
      void proactive.runs.finish(claim.run.id, claim.generation, 'skipped', RELEASED_RUN_REASON, 0, now(), true).catch(() => false);
      return RELEASED_RUN_REASON;
    };
    if (!pin) return releaseUntouched();
    const { onRoute, dispatch } = pinEffects(pin, signal, claim);
    const slot = await slots.status();
    // A preparing successor may already own the final unused turn. The locked reservation
    // returns that turn and repeats all admission checks at the current time and price.
    if (slot.used >= slot.allowed && !(sweep && claim.generation > 1)) { await finishWithoutWake(claim, 'skipped', 'daily_cap'); return; }
    const { pricingModel: wakePricingModel, directSelection } = wakeModel(pin.route);
    const wakePreflightDkk = verifiedPiWakePreflightDkk(wakePricingModel);
    if (wakePreflightDkk === null) {
      await finishWithoutWake(claim, 'failed', 'unverified_model_pricing');
      return;
    }
    const spent = await options.proactive.spend.monthTotal(monthKey(current));
    if (budgetLimit <= 0 || !canRunWithinBudget(budgetLimit, spent, wakePreflightDkk)) {
      await notifyBudget('exhausted', spent, budgetLimit, signal, pin);
      await finishWithoutWake(claim, 'skipped', 'budget_exhausted');
      return;
    }
    const budgetNote = budgetState(budgetLimit, spent) === 'warn'
      ? `The proactive budget is ${Math.round((spent / budgetLimit) * 100)} percent used or reserved this month. Be sparing.`
      : undefined;
    // Only a look that will run pays for screening. A sweep takes the digest changes held for it and then the screened queue, closures and waiting events as in an event wake.
    const held = sweep ? await queue.peekDue(current, MAX_WAKE_EVENTS, nextDigestAt(current, settings.schedule)) : [];
    const screened: Screened = sweep ? await waiting(current, budgetLimit, signal, pin.route, settings.schedule) : { events: [] };
    const pending = [...held, ...screened.events.filter(({ id }) => !held.some((event) => event.id === id))].slice(0, MAX_WAKE_EVENTS);
    const prepared = await prepareContext(settings, current, pending, signal);
    const watches = settings.sources.notes ? options.extras : undefined;
    let extra: WatchContext = {
      sections: [], lines: [], due: [],
    };
    if (watches) {
      try { extra = await watches.sections(current, signal); }
      catch {
        await finishWithoutWake(claim, 'failed', 'situation_sources_unavailable');
        return;
      }
    }
    // Changes that only came along, digest changes among them, would not have woken PI by themselves.
    const waking = (event: QueuedEvent) => !isDigestChange(event) && wakesNow(screened, event);
    if (stopped()) {
      await deferStopped(screened.events.filter(waking), now(), settings.schedule);
      if (await dispatch([], hold)()) await holdWatches(watches, claim.run.id, extra.due, signal, settings.schedule);
      await cancelLook();
      return;
    }
    const morningCheckIn = isMorningSlotKey(claim.run.slot);
    const folded = sweep ? await claimSweepDigest(current, settings, screened, pin.route === 'direct') : [];
    // Each effect also renews this look's run and claims; once either is gone, this one starts nothing more.
    extra = await partition(folded, claim.run.id, extra, async events => !stopped() && await dispatch(events, hold)(), signal, true);
    const lease = dispatch(folded, hold);
    let interrupted = false;
    const holdsLease = async () => {
      const current = await lease();
      if (!current) interrupted = true;
      return current;
    };
    const holdsEffects = async () => !stopped() && await holdsLease();
    const lostTo = async (): Promise<BrainLogReason> => await onRoute() ? 'claim_lost' : signal.aborted ? 'aborted' : 'route_changed';
    // Before the wake nothing has happened: a look that lost its claim or its route gives everything back and frees its slot.
    const abandon = async (reserved: boolean): Promise<ScheduledRunResult> => {
      const reason = await lostTo();
      if (folded.length) await queue.retryLater(folded.map(({ id }) => id), now(), 'deferred').catch(() => undefined);
      if (reserved) await slots.release(claim.run.id, claim.generation).catch(() => log('warn', { reason: 'reservation_release_failed' }));
      log('warn', { reason, trigger: claim.run.trigger, events: folded.length });
      return releaseUntouched();
    };
    const stopBeforeModel = async (reserved: boolean): Promise<void> => {
      if (reserved) await slots.release(claim.run.id, claim.generation).catch(() => log('warn', { reason: 'reservation_release_failed' }));
      if (await holdsLease()) await holdWatches(watches, claim.run.id, extra.due, signal, settings.schedule);
      await closeStopped({ events: folded, waking, handles: [], runId: claim.run.id, at: now(), schedule: settings.schedule });
      await cancelLook();
    };
    if (stopped()) return stopBeforeModel(false);
    if (!await holdsLease()) return abandon(false);
    const reservation = await slots.reserve({
      runId: claim.run.id, generation: claim.generation,
      eventCount: folded.length,
      activationType: 'scheduled',
      allowQuiet: claim.run.trigger === 'manual',
      policyRevision: proactiveSettingsRevision(settings),
      worstCaseDkk: wakePreflightDkk,
    });
    if (!reservation.allowed) {
      if (stopped()) return stopBeforeModel(false);
      if (folded.length) await queue.retryLater(folded.map(({ id }) => id), current, 'deferred');
      await finishWithoutWake(claim, 'skipped', reservation.reason);
      return;
    }
    const reservationMonth = monthKey(reservation.reservedAt);
    const previousCheckIns = morningCheckIn && options.piStore.recentMorningCheckIns
      ? bounded(options.piStore.recentMorningCheckIns(options.owner, current,
        AbortSignal.any([signal, AbortSignal.timeout(diagnosticReadMs)])), diagnosticReadMs).catch(() => undefined)
      : undefined;
    const profileSeed = morningCheckIn && options.readMorningProfileSeed
      ? bounded(options.readMorningProfileSeed(settings,
        AbortSignal.any([signal, AbortSignal.timeout(diagnosticReadMs)])), diagnosticReadMs).catch(() => '')
      : undefined;
    const briefingEvidence = options.briefing ? new BriefingEvidence() : undefined;
    const [context, recentMorning, seed] = await Promise.all([
      wakeSources(settings, current, signal, prepared, folded, briefingEvidence, undefined, await previousLookStart(current, claim.run.id)), previousCheckIns, profileSeed,
    ]);
    const morningHistory = morningCheckIn
      ? recentMorning === undefined
        ? ['Previous morning check-ins are unavailable. Skip any profile question today.']
        : [`Recent morning check-ins (past messages, for deduplication only): ${JSON.stringify(recentMorning.filter(text => !hasCredentialMarker(text)))}`]
      : [];
    const reviewWatches = settings.sources.notes && (morningCheckIn || reviewDue(folded, extra));
    const votes = await votesForWake(signal);
    if (stopped()) return stopBeforeModel(true);
    if (!await holdsLease()) return abandon(true);
    // A restart may free a preparing slot only until this generation commits its intent to invoke the model.
    if (sweep && !await holding(() => proactive.runs.beginWake(claim.run.id, claim.generation, now()), signal)()) {
      return abandon(true);
    }
    const resume = resumeHandles(stoppable);
    const freshInput = (events: readonly QueuedEvent[], excluded: ReadonlySet<string> = new Set()): BrainWakeInput => {
      extra = excludeWatches(extra, excluded);
      // A scheduled look reviews the sources too, so ratings about what they list count.
      const feedback = ownerFeedback(votes, events.slice(0, MAX_WAKE_EVENTS), settings.sources, context.join('\n'));
      return {
        freshInput, excludedWatches: extra.excluded,
        route: pin.route, directSelection,
        ...(pin.route === 'direct' ? feedback.trace : {}),
        briefing: options.briefing, briefingEvidence, dueWatch: extra.due.length > 0,
        changes: events, reviewWatches, mailContext: settings.sources.mail, startJob: resume.startJob, holdsLease: holdsEffects,
        runId: claim.run.id,
        evidence: [...activationEvidence(events), ...(extra.evidence ?? [])],
        activationType: 'scheduled',
        activationSource: claim.run.trigger === 'manual' ? 'manual' : 'timer',
        slotKey: claim.run.slot,
        body: formatWake({
          runId: claim.run.id,
          activationType: 'scheduled',
          activationSource: claim.run.trigger === 'manual' ? 'manual' : 'timer',
          now: current,
          timeZone: options.timeZone,
          events,
          sections: [...extra.sections, ...context, ...(options.takeLiveSourceContext?.(events) ?? []), ...morningHistory, ...(seed ? [seed] : [])],
          brainInstructions: morningCheckIn
            ? [settings.brainInstructions ?? defaultBrainInstructions, morningRitualInstructionFor(settings.schedule)].join('\n')
            : settings.brainInstructions,
          policyNote: policyNote(settings),
          feedback: feedback.lines,
          budgetNote,
          morningCheckIn, reviewWatches,
        }),
        authorizeContinuation: authorizeContinuation({
          runId: claim.run.id, generation: claim.generation,
          eventCount: events.length,
          activationType: 'scheduled',
          allowQuiet: claim.run.trigger === 'manual',
        }, settings, wakePricingModel),
      };
    };
    const outcome = await options.gateway.runBrain(freshInput(folded), effects);
    stoppable.stands = outcome.run.sent.length > 0 || (outcome.run.actions ?? []).some(action => action.certainty !== 'failed') ||
      outcome.ok;
    const sentBeforeDelivery = outcome.run.sent.length;
    const at = now();
    let morningFailure: BrainLogReason | undefined;
    let morningMessageSent = false;
    const recoveredSlot = outcome.run.recovered?.get('slot');
    if (stopped()) {
      // Dan stopped this look: it sends no check-in and no report.
    } else if (recoveredSlot && !await reportRecovery(recoveredSlot, holdsEffects)) {
      morningFailure = 'failed';
    } else if (recoveredSlot && !morningCheckIn) {
      // A notice alone must not advance the previous-look cutoff.
      morningFailure = 'failed';
    } else if (morningCheckIn && outcome.run.sent.length === 1) {
      // message_dan is refused for the 07:00 slot; keep this guard to prevent accidental double delivery if that changes.
    } else if (morningCheckIn && outcome.run.sent.length > 1) {
      morningFailure = 'morning_delivery_failed';
    } else if (morningCheckIn && outcome.ok && !await holdsLease()) {
      // Another process has taken this look over (its check-in is the one Dan gets), or the route changed.
      morningFailure = await lostTo();
    } else if (morningCheckIn && outcome.ok) {
      const message = parseMorningCheckIn(outcome.text);
      if (message.text) {
        // What the look changed goes into the check-in, as message_dan does elsewhere: one message that covers the receipts. When
        // the two do not fit or cannot be sent together, the check-in goes alone and the receipts follow on their own.
        const rawActions = outcome.run.actions ?? [];
        const { cited: named } = wakeDecisions(outcome.text);
        const partial = outcome.run.mixedActions || outcome.run.unsettledFindings?.has('slot') ||
          [...named].some(id => outcome.run.mixedFindings?.has(id) || outcome.run.unsettledFindings?.has(id)) ||
          rawActions.some(action => action.certainty === 'failed' || action.certainty === 'unconfirmed');
        const prior = await priorDeliveredFor(rawActions);
        const { kept: actions, dropped } = reconcileWakeActions(rawActions, prior, at);
        if (dropped.length) {
          const droppedIds = new Set(dropped.map(action => action.id));
          if (outcome.run.actions) {
            for (let index = outcome.run.actions.length - 1; index >= 0; index -= 1) {
              if (droppedIds.has(outcome.run.actions[index]!.id)) outcome.run.actions.splice(index, 1);
            }
          }
          if (options.actionReceipts) {
            await Promise.all(dropped
              .filter(action => action.receiptPersisted === true)
              .map(action => options.actionReceipts!.discard(options.owner, action.id).catch(() => undefined)));
          }
        }
        const hasSucceededAction = actions.some(action => action.certainty === 'confirmed' || action.certainty === 'reported');
        const unbackedClaim = !hasSucceededAction && claimsUnbackedAction(message.text) && !(await hasRecentDeliveredSuccess(at));
        let baseText = partial ? 'Good morning. Please check the action results below.' : message.text;
        if (unbackedClaim && !partial) {
          const trimmed = message.text.trim();
          const note = unconfirmedActionNote(trimmed);
          const flagged = `${trimmed}\n\n${note}`;
          const noteAppended = Array.from(flagged).length <= MAX_BRAIN_MESSAGE_CHARACTERS;
          // Never clip model text to make room for the note: if it does not fit, send unchanged and only log.
          if (noteAppended) baseText = flagged;
          emit('warn', 'pi.unbacked_action_claim', { surface: 'morning_checkin', noteAppended });
        }
        const cited = folded.filter(e => {
          if (!isWatchChange(e)) return named.has(e.id) && e.source !== 'x';
          const link = outcome.run.readChanges?.get(e.id);
          return link && message.text.includes(link);
        });
        const citedWatchEvidence = (extra.evidence ?? []).filter(entry =>
          entry.origin === 'event' && entry.ref !== null && named.has(entry.ref),
        );
        let morningEvidence = [...activationEvidence(cited), ...citedWatchEvidence];
        if (partial) {
          const greeting = 'Good morning.\n\n';
          const receipts = actions.length ? '\n\n' + actionReceiptText(actions) : '';
          const facts = citedFacts(outcome.run, morningEvidence,
            MAX_BRAIN_MESSAGE_CHARACTERS - Array.from(greeting + receipts).length);
          morningEvidence = facts.evidence;
          if (facts.text) baseText = greeting + facts.text;
        }
        const reviewAfter = options.afterScheduledWake && claim.run.trigger !== 'manual' ? claim.run.trigger : undefined;
        if (reviewAfter) reviewDueAt = Math.min(reviewDueAt, now().getTime() + RETRY_MS);
        const baseMessage = { ...message, ...(partial ? { notificationTitle: 'Morning check-in', notificationBody: 'Open Chat for details.' } : {}), ...(reviewAfter ? { reviewAfter } : {}), text: baseText, ...(morningEvidence.length ? { evidence: morningEvidence } : {}) };
        const told = actions.length ? `${baseText}\n\n${actionReceiptText(actions)}` : '';
        const withActions = told && Array.from(told).length <= MAX_BRAIN_MESSAGE_CHARACTERS
          // The lock screen keeps the check-in's own words; what was changed stays in Chat (as with message_dan).
          ? { ...baseMessage, text: told, checkInText: baseText, actionIds: actions.map(action => action.id),
            notificationBody: partial ? 'Open Chat for details.' : safeProactiveNotificationBody(baseText) ?? 'Open Chat for details.' } : undefined;
        try {
          // What the check-in rested on, a derived watch's basis included, for replaying Dan's rating of it.
          const underlyingSources = new Set(morningEvidence.map(entry => entry.source));
          if (cited.length || citedWatchEvidence.length) {
            const [latest, sourceStatuses] = await Promise.all([
              proactive.settings.read(),
              proactive.sources ? proactive.sources.list() : Promise.resolve([]),
            ]);
            const statusBySource = new Map(sourceStatuses.map(status => [status.id, status]));
            if (latest.paused ||
                cited.some(e => eventSourceSwitches(e).some(source => !latest.sources[source])) ||
                citedWatchEvidence.some(e => !latest.sources[e.source as SourceId]))
              throw new Error('Supporting source disabled');
            for (const e of cited) {
              if (!isWatchChange(e)) continue;
              const watchId = typeof e.detail.watchId === 'string' ? e.detail.watchId : '';
              if (!watchId || !watches?.picture) throw new Error('Supporting watch unavailable');
              const check = await watches.picture.verifyCitation(watchId, e.receivedAt.toISOString(), signal, statusBySource);
              if (!check.ok) throw new Error(check.reason);
            }
            for (const entry of citedWatchEvidence) {
              const invalidatedAt = statusBySource.get(entry.source as SourceId)?.invalidatedAt;
              if (invalidatedAt && Date.parse(entry.verifiedAt) <= Date.parse(invalidatedAt)) {
                throw new Error('Supporting source switched off since verification');
              }
              if (entry.identity !== picturePath || !entry.ref?.startsWith('watch:')) continue;
              const watchId = entry.ref.slice('watch:'.length);
              if (!watches?.picture) throw new Error('Supporting watch unavailable');
              const check = await watches.picture.verifyCitation(watchId, entry.verifiedAt, signal, statusBySource);
              if (!check.ok) throw new Error(check.reason);
              for (const source of check.sources) underlyingSources.add(source);
            }
          }
          const sourced = (send: BrainCommsSend): BrainCommsSend => morningEvidence.length
            ? { ...send, evidence: morningEvidence.map(entry => ({ ...entry, underlyingSources: [...underlyingSources] })) }
            : send;
          // The checks above take time, so the claim is checked again right before the check-in is sent. A send that fails is
          // repeated under the same identity, which finds a message that was stored before its answer was lost.
          const deliver = async (send: BrainCommsSend) => {
            for (let attempt = 1; ; attempt += 1) {
              if (!await holdsEffects()) return undefined;
              try { return await options.comms.send(send, outcome.run, effects); } catch (error) {
                if (error instanceof BrainCommsRefusal || effects.aborted || attempt > RECHECKS) throw error;
                await pause(attempt);
              }
            }
          };
          let words = baseMessage.text;
          let sent: BrainCommsSent | undefined;
          if (withActions && await holdsEffects()) {
            words = withActions.text;
            sent = await options.comms.send(sourced(withActions), outcome.run, effects).catch(() => undefined);
          }
          if (!sent) {
            words = baseMessage.text;
            sent = await deliver(sourced(baseMessage));
          }
          if (!sent) morningFailure = await lostTo();
          else {
            words = sent.storedText ?? words;
            // The stored words say which send it was: one with the receipts covers them.
            const covers = withActions !== undefined && words.trim() === withActions.text.trim();
            if (sent.delivery === 'existing' && !outcome.run.sent.some(entry => entry.messageId === sent!.messageId)) {
              outcome.run.sent.push({ messageId: sent.messageId, text: words, title: baseMessage.notificationTitle ?? null,
                ...(covers ? { actionIds: withActions.actionIds } : {}),
                eventRefs: morningEvidence.flatMap(entry => entry.ref && !outcome.run.pendingFindings?.has(entry.ref) ? [entry.ref] : []) });
            }
            if (covers) rememberDelivered(actions);
            morningMessageSent = true;
          }
        } catch { morningFailure = 'morning_delivery_failed'; }
      } else morningFailure = 'morning_message_missing';
    } else if (morningCheckIn) {
      morningFailure = outcome.text.trim() ? 'morning_delivery_failed' : 'morning_message_missing';
    }
    await notifyDurableActions(outcome);
    await recordTurnDelivery(outcome.run.runId, outcome.run.sent.length - sentBeforeDelivery);
    const routeLost = !await onRoute();
    // A check-in already sent is past stopping: that look finishes as usual.
    const ownerStopped = stopped() && !morningMessageSent;
    if (!ownerStopped) stoppable.stands = true;
    const missingFinding = folded.some(event => outcome.run.pendingFindings?.has(event.id) &&
      !outcome.run.sent.some(message => message.eventRefs?.includes(event.id)));
    const succeeded = !ownerStopped && !routeLost && outcome.ok && morningFailure === undefined && !missingFinding;
    const failedReason: BrainLogReason = ownerStopped ? 'owner_stopped'
      : signal.aborted ? 'aborted' : morningFailure ?? (routeLost ? 'route_changed' : undefined) ??
        (missingFinding ? 'finding_pending' : undefined) ??
        outcome.error?.code ?? (outcome.outcome === 'ok' ? 'failed' : outcome.outcome);
    if (ownerStopped) {
      await closeStopped({
        events: folded, waking, run: outcome.run, handles: resume.ids, runId: claim.run.id, at, schedule: settings.schedule,
      });
    } else {
      countDirect(pin.route, outcome.ok);
      if (folded.length) await settleWake(folded, outcome, claim.run.id, at, succeeded, routeLost, pin.route === 'direct', interrupted, settings.schedule);
    }
    // As on the tick path: a ledger write that fails is logged, it does not turn a wake that happened into a failed run.
    await options.proactive.spend.record({
      runId: claim.run.id,
      wake: wakeFacts(claim.run.trigger === 'manual' ? 'manual' : morningCheckIn ? 'morning' : 'evening', succeeded, outcome.run, folded.length),
      month: reservationMonth,
      inputTokens: outcome.usage.inputTokens,
      outputTokens: outcome.usage.outputTokens,
      ...piUsageDetails(outcome.usage), estimatedDkk: outcome.pricedSubtotalDkk ?? outcome.costDkk, capAccountedDkk: outcome.capAccountedDkk,
      createdAt: at,
    }).then(() => slots.reconcile(claim.run.id)).catch(() => log('warn', { reason: 'spend_record_failed' }));
    // A look that lost its claim leaves the watches to the worker that holds them now.
    if (await holdsLease()) await watches?.afterRun({
      runId: claim.run.id, costDkk: outcome.costDkk, events: folded.length, run: outcome.run, due: extra.due,
      ...(ownerStopped ? { stoppedUntil: nextSlotAfter(now(), settings.schedule).at } : {}),
    }, signal).catch(() => log('warn', { reason: 'watch_cost_not_recorded' }));
    if (pendingLogs.length < maxPendingLogs) {
      pendingLogs.push({
        runId: claim.run.id,
        at,
        events: folded,
        extra: extra.lines,
        result: { ...outcome, ok: succeeded },
        errorMessage: succeeded ? undefined : failedReason,
      });
    }
    await flushLogs(signal);
    const storedOutreach = succeeded && !folded.some(isDigestChange) ? outreachResult(outcome, morningMessageSent) : null;
    const greetingReview = morningMessageSent && claim.run.trigger !== 'manual' && !!options.comms.takeReview;
    const oweReview = succeeded && !!options.afterScheduledWake;
    // Keep recovery scheduled even if the successful finish response is lost.
    if (oweReview) reviewDueAt = Math.min(reviewDueAt, now().getTime() + RETRY_MS);
    const finished = await proactive.runs.finish(claim.run.id, claim.generation,
      succeeded ? 'done' : ownerStopped ? 'cancelled' : 'failed', succeeded ? storedOutreach : failedReason, 0, now(), false,
      oweReview && !greetingReview);
    if (finished && oweReview) await reviewInbox(signal, stoppable, claim, greetingReview);
    // A look that outlived its run is stored as failed: whoever holds the run now does the rest.
    const lapsed = succeeded && !finished;
    log(succeeded && !lapsed || ownerStopped ? 'info' : 'warn', {
      reason: lapsed ? 'claim_lost' : succeeded ? 'scheduled_done' : failedReason,
      trigger: claim.run.trigger,
      events: folded.length,
      sent: outcome.run.sent.length,
      tools: outcome.toolResults.length,
      costDkk: Number(outcome.costDkk.toFixed(4)),
      ...mailRuleFields(folded, outcome),
      ...retriedFields(folded),
      ...(reviewWatches ? { derived: outcome.run.derived?.size ?? 0 } : {}),
      ...(succeeded ? holdLogFields(outcome, morningMessageSent) : {}),
    });
  }

  // Take this before selecting the route. A process arriving after the pause cannot start work,
  // and a process already inside stays visible through the last Inbox or reflection write.
  async function asWorker<T>(signal: AbortSignal, busy: () => T, work: (owned: AbortSignal) => Promise<T>): Promise<T> {
    const token = randomUUID();
    const runs = proactive.runs;
    const at = now();
    try {
      if (!await runs.acquireWorker(token, at)) return busy();
    } catch {
      // Only acquisition is untouched. Its commit may have succeeded despite the missing reply.
      await runs.releaseWorker(token).catch(() => undefined);
      return busy();
    }
    const revoked = new AbortController();
    const owned = AbortSignal.any([signal, revoked.signal]);
    let expiry: ReturnType<typeof setTimeout>;
    let renewedAt = at;
    const arm = (start: Date) => {
      renewedAt = start;
      clearTimeout(expiry);
      const remaining = start.getTime() + RUN_LEASE_MS - CLAIM_MARGIN_MS - now().getTime();
      if (remaining <= 0) revoked.abort();
      else {
        expiry = setTimeout(() => revoked.abort(), remaining);
        expiry.unref();
      }
    };
    arm(at);
    const renew = async () => {
      if (owned.aborted) return false;
      const start = now();
      if (!await runs.renewWorker(token, start)) { revoked.abort(); return false; }
      if (!owned.aborted && start >= renewedAt) arm(start);
      return !owned.aborted;
    };
    try {
      return await keeping(renew, () => piWorker.run({
        owner: options.owner, token, signal: owned,
        refresh: async () => now().getTime() - renewedAt.getTime() < RUN_LEASE_MS / 2 || renew(),
        current: () => runs.ownsWorker?.(token, now()) ?? true,
      }, work, owned));
    } finally {
      revoked.abort();
      clearTimeout(expiry!);
      await runs.releaseWorker(token).catch(() => log('warn', { reason: 'claim_lost' }));
    }
  }

  async function runScheduled(claim: SweepClaim, signal: AbortSignal = new AbortController().signal): Promise<ScheduledRunResult> {
    if (running || scheduledActive) {
      await finishWithoutWake(claim, 'skipped', 'satisfied_by_active_activation');
      return;
    }
    scheduledActive = true;
    const claims = queue = holdingClaims(options.queue);
    // Preparation can outlast the ten-minute run lease and the six-minute claims, so both are kept while the look runs.
    let runUntil = claim.run.startedAt ? Date.parse(claim.run.startedAt) + RUN_LEASE_MS : 0;
    let lost = false;
    const hold: RunHold = {
      until: () => runUntil,
      beat: async () => {
        const at = now();
        if (lost || signal.aborted) return false;
        const held = await proactive.runs.heartbeat(claim.run.id, claim.generation, at);
        lost ||= !held;
        runUntil = lost ? 0 : Math.max(runUntil, at.getTime() + RUN_LEASE_MS);
        return !lost && !signal.aborted;
      },
    };
    const keep = async () => {
      if (!await hold.beat()) return false;
      await claims.renew(now(), LEASE_MS);
      return true;
    };
    const stoppable = startPass();
    stoppable.working = true;
    try {
      return await asWorker<ScheduledRunResult>(signal, () => {
        claim.freeReclaimed = true;
        return RELEASED_RUN_REASON;
      }, owned => keeping(keep, () => calendarDiscovery.run({}, runScheduledOnce, claim, owned, hold, stoppable)));
    }
    finally { scheduledActive = false; stoppable.end(); }
  }

  return {
    /** A producer queued something, or the owner turned the switch on: look at the queue on the next tick. */
    wake: () => wake(now()),
    /** The exact same PI path for a 07:00/18:00 sweep or an owner-requested Check now. */
    runScheduled,
    async deferScheduledSlot(_slot: string, at: Date): Promise<boolean> {
      if (!await claimableRoute()) return true;
      const currentSlots = await slots.status();
      return currentSlots.lastAt !== null && at.getTime() - Date.parse(currentSlots.lastAt) < MIN_WAKE_GAP_MS;
    },
    /** False while the route blocks claims; an owner's Check now is then refused before it claims a run. */
    async canClaim(): Promise<boolean> {
      return Boolean(await claimableRoute());
    },
    async enabled(signal: AbortSignal): Promise<boolean> {
      return brainEnabled(signal);
    },
    async status() { return slots.status(); },
    /** Reads the queue once at startup, so work left by a restart is picked up, and says whether the owner's switch is on. */
    async start(): Promise<void> {
      await proactive.spend.recoverSpend?.().catch(() => log('warn', { reason: 'spend_record_failed' }));
      if (options.afterScheduledWake) reviewDueAt = now().getTime();
      await logState();
      await flushReadyActionReceipts();
      const due = await queue.nextDueAt();
      if (due) wake(due);
      const extraDue = await nextWatchDue(AbortSignal.timeout(15_000)).catch(() => 'retry' as const);
      if (extraDue === 'retry') wake(new Date(now().getTime() + RETRY_MS));
      else if (extraDue) wake(extraDue);
    },
    /** One pass. It first delivers recovered action receipts (one store read, a policy read only when one is ready), then reads the queue only when something is due. */
    async tick(signal: AbortSignal): Promise<BrainTick> {
      // Recovered durable action receipts use only the ordinary chat/outbox path, never a new model turn.
      await flushReadyActionReceipts();
      if (scheduledActive) return Promise.resolve({ outcome: 'active_activation', claimed: 0 });
      if (running) return running;
      const current = now();
      if ((nextWorkAt === null || nextWorkAt > current) && reviewDueAt > current.getTime() && !reflectionDue(current)) {
        return Promise.resolve({ outcome: 'idle', claimed: 0 });
      }
      if (nextWorkAt !== null && nextWorkAt <= current) nextWorkAt = null;
      const claims = queue = holdingClaims(options.queue);
      const keep = async () => { await claims.renew(now(), LEASE_MS); return true; };
      const stoppable = startPass();
      running = asWorker<RanTick>(signal, () => {
        wake(new Date(now().getTime() + RETRY_MS));
        return { outcome: 'route_blocked', claimed: 0 };
      }, owned => keeping(keep, () => calendarDiscovery.run({}, runTick, owned, stoppable))).then(async (tick): Promise<BrainTick> => {
        if (reviewDueAt <= current.getTime() && ['off', 'paused', 'route_blocked'].includes(tick.outcome)) {
          reviewDueAt = current.getTime() + RETRY_MS;
        }
        // Another wake may have replaced a later deadline; read the queue again so no event is lost. Blocked outcomes keep their own deadline.
        if (!['off', 'paused', 'budget_exhausted', 'daily_cap', 'spaced', 'daily_budget', 'paced', 'waiting', 'route_blocked', 'claim_lost']
          .includes(tick.outcome)) {
          const due = await queue.nextDueAt().catch(() => null);
          if (due) wake(new Date(Math.max(due.getTime(), lastWakeAt + MIN_WAKE_GAP_MS)));
          const extraDue = await nextWatchDue(signal).catch(() => 'retry' as const);
          if (extraDue === 'retry') wake(new Date(now().getTime() + RETRY_MS));
          else if (extraDue) wake(new Date(Math.max(extraDue.getTime(), lastWakeAt + MIN_WAKE_GAP_MS)));
        }
        await recordTick(tick.outcome);
        return tick;
      }, (error: unknown) => {
        // An interrupted pass leaves its claims leased; look again once the lease has lapsed.
        wake(new Date(now().getTime() + LEASE_MS + 1_000));
        throw error;
      }).finally(() => { running = undefined; stoppable.end(); });
      return running;
    },
    get pendingLogs() { return pendingLogs.length; },
    /** The last pass that read the queue since this backend started, or null. */
    get lastTick(): BrainTickRecord | null { return lastTick; },
    lastDigest: () => queue.lastDigest(),
    async lastOutreach(): Promise<BackgroundOutreachDecision | null> {
      const [event, run] = await Promise.all([queue.lastOutreach(), options.proactive.runs.latest()]);
      const scheduled = run?.status === 'done' && run.finishedAt
        ? backgroundOutreachDecision(new Date(run.finishedAt), run.reason) : null;
      return !scheduled || event && event.at > scheduled.at ? event : scheduled;
    },
    /** When the brain looks again, or null when nothing is scheduled. */
    get nextDueAt(): Date | null { return nextWorkAt; },
  };
}

export type Brain = ReturnType<typeof createBrain>;
