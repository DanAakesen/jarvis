import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { readWindowsStoppedPassage, windowsPassageRequestSchema, type WindowsPassageReference } from '@jarvis/contracts';
import { ToolFailure, ToolRefusal } from './tool-registry.js';
import type { BrowserActionInput } from './browser-agent.js';
import { assertWindowsActionsAllowed, type LiveWorkName } from './windows-origin.js';
import { readStoppedPassage, type StopEvidence, type StopMotion } from './work-context.js';
import { acceptResolvedPassage, type PassageRead, type StoppedPassageText } from './windows-passage.js';

/** Another operation holds this tab (or the internal browser is full): nothing was sent and the other operation was not touched. */
export class BrowserTabBusyRefusal extends ToolRefusal {}

export type WindowsBrowserRequest =
  | { kind: 'open'; tabId: string; url: string; create: boolean }
  | { kind: 'inspect'; tabId: string }
  | { kind: 'act'; tabId: string; input: BrowserActionInput }
  /** Asks the Windows app for the text of a passage a stop came to rest on; it answers only after rechecking share, tab, load, anchor and digest. */
  | { kind: 'passage'; tabId: string; reference: Omit<WindowsPassageReference, 'source'> };
export type WindowsBrowserFrame = WindowsBrowserRequest & { id: string; expiresAt: number; grant?: string };
type Sender = (frame: WindowsBrowserFrame | { id: string; kind: 'cancel' }) => boolean;
type Pending = {
  owner: string;
  session: string;
  tabId: string;
  kind: WindowsBrowserRequest['kind'];
  grant?: string;
  continuousScrollStart?: boolean;
  continuousScrollStop?: boolean;
  /**
   * Resolves when the command ends, however it ends and within its own deadline, after what it changed is recorded: true
   * when the app confirmed that it stopped a scroll.
   */
  finished: Promise<boolean>;
  overtaken?: () => boolean;
  settle: (success: boolean, value?: unknown, ended?: Ended) => void;
  cancel: () => void;
};
/** A continuous scroll start sent to the app and not answered yet. The app answers every command, also one given up on here. */
type UnansweredStart = {
  readonly owner: string;
  readonly session: string;
  readonly tabId: string;
  readonly grant: string;
  readonly snapshotId: string;
  readonly sentAtMs: number;
  /** Whether it moves, by the app's receipt or what has ended it since; `undefined` once nothing can tell. */
  readonly answer: Promise<boolean | undefined>;
  readonly answered: (moving: boolean | undefined) => void;
};
/** True when a receipt says a scroll command left the page in this state. */
const receiptSays = (value: unknown, scrollState: 'running' | 'stopped'): boolean => {
  const record = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  return record?.acted === true && record.action === 'scroll' && record.scrollState === scrollState;
};
/** One shared read of a stopped passage: how many callers wait for it, the signal that ends the app's work, and its one answer. */
type PassageReadInFlight = { waiters: number; controller: AbortController; answer: Promise<StoppedPassageText> };
export interface SharedTabScrollState {
  readonly supportsContinuousScroll: boolean;
  readonly snapshotId: string;
  readonly url: string;
  readonly lastScrollDirection?: 'up' | 'down';
  readonly continuousScrollActive: boolean;
  /** The running continuous scroll a stop would end, named by the broker: its session, tab and start operation. Absent until the start receipt is recorded. */
  readonly motion?: StopMotion;
}
type StoredScrollState = Omit<SharedTabScrollState, 'motion'> & {
  owner: string;
  session: string;
  tabId: string;
  grant: string;
  lastScrollDirectionAtMs?: number | undefined;
  activeScrollOpId?: string | undefined;
  lastContinuousStartOpId?: string | undefined;
  continuousScrollStartedAtMs?: number | undefined;
};

/**
 * A continuous scroll the broker saw end, whoever asked for it: its motion, the stop command that ended it, and the page evidence the
 * app reported for it, checked against those ids. The page address and text never travel here.
 */
export interface ObservedScrollStop {
  readonly owner: string;
  readonly motion: StopMotion;
  readonly stopId: string;
  readonly evidence?: StopEvidence;
}

/** What the broker keeps of the latest confirmed stop on a tab while that page stands: its ids, the evidence and the share it was accepted under. */
interface ConfirmedStop {
  readonly owner: string;
  readonly session: string;
  readonly tabId: string;
  readonly grant: string;
  readonly motionId: string;
  readonly stopId: string;
  readonly evidence?: StopEvidence;
}

/** One confirmed stop the owner can later ask to carry out of Windows: the share it was made under and what its receipt named. */
export interface StoppedPassage {
  readonly stopId: string;
  readonly grant: string;
  readonly reference: WindowsPassageReference;
}

/**
 * What the app's accepted receipts say about one continuous motion, told only after the channel accepted the receipt: for
 * the owner and session it was issued to, once, while its share stood. `started` names the motion (the start command's id) and
 * the Live call that started it, if any. `stopped` names the motion the server recorded for that tab and share, which the
 * receipt, if it names one, agrees with, and the stop command's own id. A refusal, a timeout, a cancel, a closed session or
 * an ended share announces nothing, because none of them says what the motion is doing.
 */
export type WindowsMotionReceipt =
  | { readonly kind: 'started'; readonly owner: string; readonly session: string; readonly tabId: string; readonly grant: string;
      readonly motionId: string; readonly work?: LiveWorkName }
  | { readonly kind: 'stopped'; readonly owner: string; readonly session: string; readonly tabId: string; readonly grant: string;
      readonly motionId: string; readonly stopId: string };

/** How an operation ended without its receipt, for the bounded diagnostic line. */
type Ended = 'receipt' | 'timeout' | 'cancelled' | 'revoked' | 'disconnected';
/**
 * Whether a stop receipt's passage, when it names a motion, names the one the server recorded. A receipt that names no motion
 * leaves the recorded one; one that names another, or names it in a form that cannot be read, is not that motion's stop.
 */
function namesMotion(claimed: unknown, motionId: string): boolean {
  if (!claimed || typeof claimed !== 'object' || Array.isArray(claimed) || !('motionId' in claimed)) return true;
  return (claimed as Record<string, unknown>).motionId === motionId;
}
/**
 * Fixed client receipt reason codes (`browser-reasons.mjs`) mapped to their `windows_browser.operation` outcome.
 * Client `cancelled` maps to `client_cancelled` so it stays distinguishable from server-side `cancelled`, and
 * client `expired` stays distinct from server `timeout`; anything else is logged only as `failed`.
 * Only diagnostic logging uses `expired`, `load_failed`, `superseded` and `cancelled`; `notPerformedReasonError`
 * stays unchanged so action outcomes, retries and user wording do not shift.
 */
const receiptReasons = new Map<string, string>([
  ['sharing_ended', 'sharing_ended'],
  ['widget_mode', 'widget_mode'],
  ['tab_limit', 'tab_limit'],
  ['pane_unavailable', 'pane_unavailable'],
  ['tab_unavailable', 'tab_unavailable'],
  ['invalid_address', 'invalid_address'],
  ['action_unavailable', 'action_unavailable'],
  ['tab_exists', 'tab_exists'],
  ['page_changed', 'page_changed'],
  ['confirmation_required', 'confirmation_required'],
  ['covered', 'covered'],
  ['blocked', 'blocked'],
  ['expired', 'expired'],
  ['load_failed', 'load_failed'],
  ['superseded', 'superseded'],
  ['cancelled', 'client_cancelled'],
]);
/**
 * Bounded cache of per-(owner, session, tabId, grant) shared-tab snapshots that move nothing. An entry whose motion runs, or
 * that has a command in flight, is the authoritative record of real work and is never evicted to make room: it ends with the
 * motion (a stop, the app's own end, a newer start on the tab, a revoked share, a closed session, 24 hours), so what is
 * exempt is bounded by what really moves, at most one motion per physical tab, and not by a number.
 */
const maxScrollStates = 64;
/**
 * Confirmed stops that named a passage, per owner. Only a provisional memory ceiling, far above what one person stops in a
 * session, not a product rule: past it that owner's own oldest stop is forgotten first, never another owner's, and a
 * forgotten stop reads as unavailable with a new share offered, never as another passage.
 */
const maxStoppedPassagesPerOwner = 64;
/** Bounded set of continuous-scroll operation IDs already ended by client notification (handles start-receipt race). */
const maxEndedScrollOps = 64;
/** Upper bound on assumed active continuous scroll matching the desktop's bounded 24-hour continuous watcher for lost notifications. */
export const DEFAULT_CONTINUOUS_SCROLL_MAX_MS = 24 * 60 * 60 * 1000;
/** Upper bound on remembered `lastScrollDirection` for brief directionless follow-ups since the last confirmed scroll. */
export const DEFAULT_LAST_SCROLL_DIRECTION_MAX_MS = 3 * 60 * 1000;

export const internalBrowserActionUnavailableMessage = 'That action is not available in this internal browser tab.';
const staleMotionStopMessage = 'That motion is no longer the one moving on its tab, so no stop was sent.';

function notPerformedReasonError(value: unknown): ToolRefusal | ToolFailure | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const reason = (value as Record<string, unknown>).reason;
  if (typeof reason !== 'string') return undefined;
  switch (reason) {
    case 'sharing_ended':
      return new ToolRefusal('Sharing ended for this tab. Ask Dan to share the tab again.');
    case 'widget_mode':
      return new ToolRefusal('The compact Windows widget has no internal browser pane. Offer Chrome or desktop Chat instead.');
    case 'tab_limit':
      return new ToolRefusal('The internal browser has reached its tab limit. Ask Dan to close a tab or use the external browser (Chrome).');
    case 'pane_unavailable':
      return new ToolFailure('The internal browser pane is currently unavailable.');
    case 'tab_unavailable':
      return new ToolRefusal('That internal browser tab is no longer available, so nothing was opened there. Do not open a new tab instead unless Dan asks for one.');
    case 'invalid_address':
      return new ToolRefusal('The internal browser rejected that web address.');
    case 'action_unavailable':
      return new ToolRefusal(internalBrowserActionUnavailableMessage);
    case 'tab_exists':
      return new ToolRefusal('That internal browser tab already exists.');
    case 'page_changed':
      return new ToolFailure('The page changed before the action could run.');
    case 'confirmation_required':
      return new ToolRefusal('That action needs Dan’s confirmation before it can run in the internal browser, so nothing was performed.');
    case 'covered':
      return new ToolRefusal('That control is covered by another element on the page, so it was not clicked.');
    case 'blocked':
      return new ToolRefusal('The internal browser blocked this action because it targets a password, payment-card, or verification-code field or value, or a restricted frame.');
    default:
      return undefined;
  }
}

/** DOM results stay in memory only for the authenticated call awaiting this receipt. */
export class WindowsBrowserChannel {
  private readonly connections = new Map<string, { owner: string; send: Sender }>();
  private readonly pending = new Map<string, Pending>();
  /**
   * Grants a Voice call revoked (unshared, switched, refused or ended). Never evicted: a turn still holding one is refused
   * however many shares end after it. One ID per ended share for this process's lifetime.
   */
  private readonly revoked = new Set<string>();
  private readonly scrollStates = new Map<string, StoredScrollState>();
  /**
   * The latest confirmed stop per (owner, session, tab), as ids and the page evidence only (never page text), kept only while
   * nothing has moved or changed that page since: a newer stop, a page act, a reopened or changed page, a revoked share and a
   * closed session each remove it, and a tab holds one record. It answers "is Dan still where he stopped", never a handoff.
   */
  private readonly confirmedStops = new Map<string, ConfirmedStop>();
  /**
   * By owner (lower case), then by stop id, oldest first, so one owner's stops can never push out another's. A record outlives
   * the share, the page and the session it was made in on purpose: it holds no address and no text, only what the receipt
   * named, and the fallbacks after a revocation or a reload need exactly that. Whether the old share or session may still be
   * read is decided per request, never by keeping or dropping the record.
   */
  private readonly stoppedPassages = new Map<string, Map<string, StoppedPassage>>();
  /** Passage reads the app is answering right now, by owner, session, grant and stop; gone the moment the app has answered. */
  private readonly passageReads = new Map<string, PassageReadInFlight>();
  private readonly motionListeners = new Set<(receipt: WindowsMotionReceipt) => void>();
  private readonly endedScrollOps = new Set<string>();
  /** By start command id. */
  private readonly unansweredStarts = new Map<string, UnansweredStart>();
  private readonly startReceiptWaitMs: number;
  private readonly now: () => number;
  private readonly continuousScrollMaxMs: number;
  private readonly lastScrollDirectionMaxMs: number;
  /**
   * Set to the app's logger when the app builds the broker. One line per operation: its fixed kind, how it ended (`ok`, a fixed client receipt code
   * including `expired`, `load_failed`, `superseded`, or `client_cancelled`, `failed`, `timeout`, `cancelled`, `revoked`, `disconnected` or `unsent`)
   * and how long it took; never an address, tab, grant, page content or free text (#2553, #2563).
   */
  log?: Pick<FastifyBaseLogger, 'info'>;
  /**
   * Called once for each confirmed continuous-scroll stop of a motion this broker named, however the stop was asked for (Chat, Voice or
   * a PI tool call), before the motion is cleared. A scroll that already ended, a stop for a session that closed, and a repeated stop
   * name no motion and are never reported. It cannot change how the stop settles.
   */
  onScrollStopped?: (stop: ObservedScrollStop) => void;

  constructor(options?: {
    readonly now?: () => number;
    readonly continuousScrollMaxMs?: number;
    readonly lastScrollDirectionMaxMs?: number;
    /** How long Dan's "Stop" waits for the receipt of a start the PC has not answered. */
    readonly startReceiptWaitMs?: number;
  }) {
    this.now = options?.now ?? (() => Date.now());
    this.startReceiptWaitMs = options?.startReceiptWaitMs ?? 3_000;
    const maxMs = options?.continuousScrollMaxMs ?? DEFAULT_CONTINUOUS_SCROLL_MAX_MS;
    this.continuousScrollMaxMs = Number.isFinite(maxMs) && maxMs > 0 ? maxMs : DEFAULT_CONTINUOUS_SCROLL_MAX_MS;
    const directionMaxMs = options?.lastScrollDirectionMaxMs ?? DEFAULT_LAST_SCROLL_DIRECTION_MAX_MS;
    this.lastScrollDirectionMaxMs = Number.isFinite(directionMaxMs) && directionMaxMs > 0
      ? directionMaxMs
      : DEFAULT_LAST_SCROLL_DIRECTION_MAX_MS;
  }

  private hasFreshScrollDirection(entry: StoredScrollState): boolean {
    return entry.lastScrollDirection !== undefined &&
      entry.lastScrollDirectionAtMs !== undefined &&
      this.now() - entry.lastScrollDirectionAtMs < this.lastScrollDirectionMaxMs;
  }

  private withoutScrollDirection(entry: StoredScrollState): StoredScrollState {
    const copy: { -readonly [K in keyof StoredScrollState]: StoredScrollState[K] } = { ...entry };
    delete copy.lastScrollDirection;
    delete copy.lastScrollDirectionAtMs;
    return copy;
  }

  private scrollStateKey(owner: string, session: string, tabId: string, grant: string): string {
    return `${owner}\u0000${session}\u0000${tabId}\u0000${grant}`;
  }

  private motionExpired(entry: StoredScrollState): boolean {
    return entry.continuousScrollActive &&
      entry.continuousScrollStartedAtMs !== undefined &&
      this.now() - entry.continuousScrollStartedAtMs >= this.continuousScrollMaxMs;
  }

  /**
   * Drops the oldest entries that move nothing once more than `maxScrollStates` of them are held, so a snapshot of some other
   * tab or share never makes the channel forget a motion that still runs, or the command still on its way for one.
   */
  private evictIdleScrollStates(): void {
    const inFlight = new Set<string>();
    for (const call of this.pending.values()) {
      if (call.grant) inFlight.add(this.scrollStateKey(call.owner, call.session, call.tabId, call.grant));
    }
    for (const start of this.unansweredStarts.values()) {
      inFlight.add(this.scrollStateKey(start.owner, start.session, start.tabId, start.grant));
    }
    const held = (key: string, entry: StoredScrollState) =>
      inFlight.has(key) || (entry.continuousScrollActive && !this.motionExpired(entry));
    let idle = 0;
    for (const [key, entry] of this.scrollStates) if (!held(key, entry)) idle += 1;
    for (const [key, entry] of this.scrollStates) {
      if (idle <= maxScrollStates) return;
      if (held(key, entry)) continue;
      this.scrollStates.delete(key);
      idle -= 1;
    }
  }

  /**
   * A tab moves one motion at a time, whichever share started it, so the start the app just confirmed ends the motion any other
   * share still holds on that physical tab (owner, session and tab), the way the app's own end notice does. The older share can
   * then neither be stopped as moving nor claim what moves now; its own stop and a late call of its start change nothing.
   */
  private endOtherSharesMotion(owner: string, session: string, tabId: string, grant: string): void {
    for (const [key, entry] of this.scrollStates) {
      if (entry.owner !== owner || entry.session !== session || entry.tabId !== tabId || entry.grant === grant) continue;
      if (!entry.continuousScrollActive) continue;
      if (entry.activeScrollOpId) this.rememberEndedScrollOp(owner, session, tabId, entry.grant, entry.activeScrollOpId);
      const base = this.hasFreshScrollDirection(entry) ? entry : this.withoutScrollDirection(entry);
      this.scrollStates.set(key, {
        ...base,
        continuousScrollActive: false,
        activeScrollOpId: undefined,
        continuousScrollStartedAtMs: undefined,
      });
    }
  }

  private endedScrollOpKey(owner: string, session: string, tabId: string, grant: string, opId: string): string {
    return `${owner.toLowerCase()}\u0000${session}\u0000${tabId}\u0000${grant}\u0000${opId}`;
  }

  private rememberEndedScrollOp(owner: string, session: string, tabId: string, grant: string, opId: string): void {
    const key = this.endedScrollOpKey(owner, session, tabId, grant, opId);
    this.endedScrollOps.delete(key);
    this.endedScrollOps.add(key);
    while (this.endedScrollOps.size > maxEndedScrollOps) {
      this.endedScrollOps.delete(this.endedScrollOps.values().next().value!);
    }
  }

  private hasEndedScrollOp(owner: string, session: string, tabId: string, grant: string, opId: string): boolean {
    return this.endedScrollOps.has(this.endedScrollOpKey(owner, session, tabId, grant, opId));
  }

  private confirmedStopKey(owner: string, session: string, tabId: string): string {
    return `${owner.toLowerCase()}\u0000${session}\u0000${tabId}`;
  }

  private forgetConfirmedStop(owner: string, session: string, tabId: string): void {
    this.confirmedStops.delete(this.confirmedStopKey(owner, session, tabId));
  }

  private rememberConfirmedStop(record: ConfirmedStop): void {
    const key = this.confirmedStopKey(record.owner, record.session, record.tabId);
    this.confirmedStops.set(key, record);
  }

  /**
   * The ids and page evidence of the stop that ended `motionId` on this tab under this share, when the broker still holds them.
   * Never the share itself, and `undefined` for another motion, another share or a stop that was since superseded.
   */
  confirmedStop(
    owner: string, session: string, tabId: string, grant: string | undefined, motionId: string,
  ): { readonly stopId: string; readonly evidence?: StopEvidence } | undefined {
    if (!grant || this.revoked.has(grant)) return undefined;
    const record = this.confirmedStops.get(this.confirmedStopKey(owner, session, tabId));
    if (!record || record.grant !== grant || record.motionId !== motionId) return undefined;
    return { stopId: record.stopId, ...(record.evidence ? { evidence: record.evidence } : {}) };
  }

  private answerStart(id: string, moving: boolean | undefined): void {
    const start = this.unansweredStarts.get(id);
    if (!start) return;
    this.unansweredStarts.delete(id);
    start.answered(moving);
  }

  private answerStarts(matches: (start: UnansweredStart) => boolean, moving: boolean | undefined): void {
    for (const [id, start] of [...this.unansweredStarts]) if (matches(start)) this.answerStart(id, moving);
  }

  private clearScrollState(owner: string, session: string, tabId: string, grant?: string): void {
    this.forgetConfirmedStop(owner, session, tabId);
    // A reopened or changed page ended whatever an earlier start moved.
    this.answerStarts(start => start.owner === owner && start.session === session && start.tabId === tabId &&
      (!grant || start.grant === grant), false);
    if (grant) {
      this.scrollStates.delete(this.scrollStateKey(owner, session, tabId, grant));
      return;
    }
    for (const [key, entry] of this.scrollStates) {
      if (entry.owner === owner && entry.session === session && entry.tabId === tabId) {
        this.scrollStates.delete(key);
      }
    }
  }

  /**
   * The app refused a command as "sharing ended" for this share, as it does for any share that is no longer the tab's current
   * one. That says nothing of the page, so only this share's state and the stop it confirmed go: the motion and confirmed
   * stop of the share that holds the tab now stay.
   */
  private forgetShare(owner: string, session: string, tabId: string, grant: string): void {
    this.scrollStates.delete(this.scrollStateKey(owner, session, tabId, grant));
    this.answerStarts(start => start.session === session && start.tabId === tabId && start.grant === grant, false);
    if (this.confirmedStops.get(this.confirmedStopKey(owner, session, tabId))?.grant === grant) {
      this.forgetConfirmedStop(owner, session, tabId);
    }
  }

  scrollState(owner: string, session: string, tabId: string, grant: string | undefined): SharedTabScrollState | undefined {
    if (!grant || this.revoked.has(grant)) return undefined;
    const connection = this.connections.get(session);
    if (connection?.owner !== owner) return undefined;
    const key = this.scrollStateKey(owner, session, tabId, grant);
    const entry = this.scrollStates.get(key);
    if (!entry) return undefined;
    let continuousScrollActive = entry.continuousScrollActive;
    const continuousExpired = continuousScrollActive &&
      entry.continuousScrollStartedAtMs !== undefined &&
      this.now() - entry.continuousScrollStartedAtMs >= this.continuousScrollMaxMs;
    if (continuousExpired) continuousScrollActive = false;
    const directionFresh = this.hasFreshScrollDirection(entry);
    const directionExpired = entry.lastScrollDirection !== undefined && !directionFresh;
    if (continuousExpired || directionExpired) {
      const base = directionExpired ? this.withoutScrollDirection(entry) : entry;
      const updated: StoredScrollState = {
        ...base,
        continuousScrollActive,
        ...(continuousExpired ? { activeScrollOpId: undefined, continuousScrollStartedAtMs: undefined } : {}),
      };
      this.scrollStates.set(key, updated);
    }
    return {
      supportsContinuousScroll: entry.supportsContinuousScroll,
      snapshotId: entry.snapshotId,
      url: entry.url,
      ...(directionFresh && entry.lastScrollDirection ? { lastScrollDirection: entry.lastScrollDirection } : {}),
      continuousScrollActive,
      ...(continuousScrollActive && entry.activeScrollOpId
        ? { motion: { workspaceSessionId: entry.session, tabId: entry.tabId, motionId: entry.activeScrollOpId } } : {}),
    };
  }

  recordSnapshot(
    owner: string,
    session: string,
    tabId: string,
    grant: string | undefined,
    snapshot: { readonly snapshotId: string; readonly url: string; readonly supportsContinuousScroll?: boolean },
  ): void {
    if (!grant || this.revoked.has(grant)) return;
    const connection = this.connections.get(session);
    if (connection?.owner !== owner) return;
    const key = this.scrollStateKey(owner, session, tabId, grant);
    const existing = this.scrollStates.get(key);
    const sameUrl = existing !== undefined && existing.url === snapshot.url;
    const supportsContinuousScroll = snapshot.supportsContinuousScroll === true;
    const notExpired = existing?.continuousScrollStartedAtMs === undefined ||
      this.now() - existing.continuousScrollStartedAtMs < this.continuousScrollMaxMs;
    const keepContinuous = supportsContinuousScroll && sameUrl && existing.continuousScrollActive && notExpired;
    const keepDirection = sameUrl && existing !== undefined && this.hasFreshScrollDirection(existing);
    this.scrollStates.delete(key);
    this.scrollStates.set(key, {
      owner,
      session,
      tabId,
      grant,
      supportsContinuousScroll,
      snapshotId: snapshot.snapshotId,
      url: snapshot.url,
      ...(keepDirection && existing.lastScrollDirection
        ? { lastScrollDirection: existing.lastScrollDirection, lastScrollDirectionAtMs: existing.lastScrollDirectionAtMs }
        : {}),
      continuousScrollActive: keepContinuous,
      ...(keepContinuous && existing.activeScrollOpId ? { activeScrollOpId: existing.activeScrollOpId } : {}),
      ...(keepContinuous && existing.lastContinuousStartOpId ? { lastContinuousStartOpId: existing.lastContinuousStartOpId } : {}),
      ...(keepContinuous && existing.continuousScrollStartedAtMs !== undefined
        ? { continuousScrollStartedAtMs: existing.continuousScrollStartedAtMs }
        : {}),
    });
    this.evictIdleScrollStates();
  }

  /**
   * Keeps what a confirmed stop's receipt said about the passage it stopped on, so the owner can later ask for that exact
   * stop. It is read, never trusted: the passage must name this session, tab and the motion this server started, and
   * anything else (no passage, an old app, another tab or motion, a malformed one) records nothing and leaves the stop
   * confirmed. Runs once per stop, when the receipt settles it, so a replayed or late receipt can neither add nor rewrite one.
   * The server holds no document source yet, so a source the app claims is dropped.
   */
  private recordStoppedPassage(owner: string, session: string, tabId: string, grant: string, stopId: string, claimed: unknown): void {
    if (claimed === undefined) return;
    const motionId = this.scrollStates.get(this.scrollStateKey(owner, session, tabId, grant))?.lastContinuousStartOpId;
    if (!motionId) return;
    const reference = readWindowsStoppedPassage(claimed, { sessionId: session, stopId, tabId, motionId });
    if (!reference) return;
    const key = owner.toLowerCase();
    const mine = this.stoppedPassages.get(key) ?? new Map();
    this.stoppedPassages.set(key, mine);
    mine.set(stopId, { stopId, grant, reference });
    while (mine.size > maxStoppedPassagesPerOwner) mine.delete(mine.keys().next().value!);
  }

  /** The stop the owner named, or nothing: another owner's, an unconfirmed one and a forgotten one are all unknown. */
  stoppedPassage(owner: string, stopId: string): StoppedPassage | undefined {
    const record = this.stoppedPassages.get(owner.toLowerCase())?.get(stopId);
    if (!record) return undefined;
    const { grant, reference } = record;
    return { stopId, grant, reference };
  }

  /**
   * The newest confirmed stop that named a passage on this tab under this share. The stop's own caller never sees the stop
   * id the app answered, so this is how it learns which stop to name later; a stop the owner chose earlier stays reachable by its id.
   */
  latestStoppedPassage(owner: string, session: string, tabId: string, grant: string): StoppedPassage | undefined {
    let latest: StoppedPassage | undefined;
    for (const record of this.stoppedPassages.get(owner.toLowerCase())?.values() ?? []) {
      if (record.grant === grant && record.reference.sessionId === session && record.reference.tabId === tabId) latest = record;
    }
    return latest && { stopId: latest.stopId, grant: latest.grant, reference: latest.reference };
  }

  /** True when the start was recorded and its motion is still running: not refused, and not already ended by the app's own notice. */
  private recordContinuousStartReceipt(
    owner: string,
    session: string,
    tabId: string,
    grant: string,
    opId: string,
    direction: 'up' | 'down',
  ): boolean {
    if (this.revoked.has(grant)) return false;
    const connection = this.connections.get(session);
    if (connection?.owner !== owner) return false;
    // A new motion leaves the page the last stop came to rest on.
    this.forgetConfirmedStop(owner, session, tabId);
    const key = this.scrollStateKey(owner, session, tabId, grant);
    const existing = this.scrollStates.get(key);
    if (!existing) return false;
    this.endOtherSharesMotion(owner, session, tabId, grant);
    const alreadyEnded = this.hasEndedScrollOp(owner, session, tabId, grant, opId);
    const now = this.now();
    this.scrollStates.set(key, {
      ...existing,
      lastScrollDirection: direction,
      lastScrollDirectionAtMs: now,
      lastContinuousStartOpId: opId,
      continuousScrollActive: !alreadyEnded,
      activeScrollOpId: alreadyEnded ? undefined : opId,
      continuousScrollStartedAtMs: alreadyEnded ? undefined : now,
    });
    return !alreadyEnded;
  }

  /**
   * Hears every continuous motion the app confirmed started or stopped, in the order its receipts were accepted, so a caller
   * that tracks the work it started (Live's) can learn what the device itself did. A listener that throws never changes
   * what the app answered: the receipt, the motion and the stored passage are settled before it is told.
   */
  observeMotions(listener: (receipt: WindowsMotionReceipt) => void): () => void {
    this.motionListeners.add(listener);
    return () => { this.motionListeners.delete(listener); };
  }

  private announceMotion(receipt: WindowsMotionReceipt): void {
    for (const listener of [...this.motionListeners]) {
      try { listener(receipt); } catch { /* The listener owns its own failure; the app's answer stands. */ }
    }
  }

  /**
   * Whether the motion the start command `motionId` began is, right now, the one moving on this tab under this share: not
   * stopped, not ended by the app, not run out, not replaced by a newer start (from any caller), and its share not ended.
   */
  isMotionRunning(owner: string, session: string, tabId: string, grant: string, motionId: string): boolean {
    if (this.scrollState(owner, session, tabId, grant)?.continuousScrollActive !== true) return false;
    return this.scrollStates.get(this.scrollStateKey(owner, session, tabId, grant))?.lastContinuousStartOpId === motionId;
  }

  /**
   * Sends the stop for one motion, and only if that motion is still the one moving at the moment of sending, even when the call
   * that started it settled long ago. A stop frame names no motion, only the tab and the share, so a stop for older motion would
   * stop the newer one: the check and the send are one step, with nothing awaited between them. Sending is all this does: it
   * confirms nothing, and only the app's accepted receipt for the stop does (`observeMotions`).
   */
  async stopMotion(
    owner: string,
    target: { readonly session: string; readonly tabId: string; readonly grant: string; readonly motionId: string },
    signal: AbortSignal,
  ): Promise<unknown> {
    const { session, tabId, grant, motionId } = target;
    const entry = this.scrollStates.get(this.scrollStateKey(owner, session, tabId, grant));
    if (!entry || !this.isMotionRunning(owner, session, tabId, grant, motionId)) {
      throw new ToolRefusal(staleMotionStopMessage);
    }
    return this.request(owner, session, {
      kind: 'act', tabId, input: { tabId, snapshotId: entry.snapshotId, action: 'scroll', mode: 'stop' },
    }, signal, grant);
  }

  /**
   * Stops every continuous scroll of this owner that moves or may move now (Dan's "Stop", #2762), whoever started it,
   * including a start the app has not answered yet. A tab with a stop already on its way gets no second one: that stop is
   * waited for. A scroll counts as stopped only when the app confirms it or it no longer runs on the connection it ran on;
   * any other may still be scrolling and is named by its motion.
   */
  async stopRunningMotions(
    owner: string, signal: AbortSignal = AbortSignal.timeout(10_000),
  ): Promise<{ readonly stopped: number; readonly unconfirmed: readonly string[] }> {
    const who = owner.toLowerCase();
    const moving = [...this.scrollStates.values()]
      .filter(entry => entry.owner.toLowerCase() === who &&
        this.scrollState(entry.owner, entry.session, entry.tabId, entry.grant)?.continuousScrollActive === true)
      .map(entry => ({ ...entry, connection: this.connections.get(entry.session) }));
    const starting = [...this.unansweredStarts]
      .filter(([, start]) => start.owner.toLowerCase() === who && this.now() - start.sentAtMs < this.continuousScrollMaxMs)
      .map(([motionId, start]) => ({ ...start, motionId, connection: this.connections.get(start.session) }));
    // Turns stopped beside this one cancel their pending commands first, which frees the tab.
    await Promise.resolve();
    const onItsWay = (session: string, tabId: string) => [...this.pending.values()]
      .find(call => call.continuousScrollStop && call.session === session && call.tabId === tabId);
    /** Sends the stop for a tab, or waits for the one on its way; true when the app confirms a stop. */
    const halt = (entry: { owner: string; session: string; tabId: string; grant: string }, snapshotId: string) =>
      onItsWay(entry.session, entry.tabId)?.finished ?? this.request(entry.owner, entry.session, {
        kind: 'act', tabId: entry.tabId, input: { tabId: entry.tabId, snapshotId, action: 'scroll', mode: 'stop' },
      }, signal, entry.grant).then(value => receiptSays(value, 'stopped'), () => false);
    const unconfirmed: string[] = [];
    let stopped = 0;
    await Promise.all([...moving.map(async entry => {
      const { session, tabId, grant, lastContinuousStartOpId: motionId } = entry;
      // Only the motion that ran when Dan said Stop: a newer one on the tab is new work.
      const running = () => this.scrollState(entry.owner, session, tabId, grant)?.continuousScrollActive === true &&
        this.scrollStates.get(this.scrollStateKey(entry.owner, session, tabId, grant))?.lastContinuousStartOpId === motionId;
      if (running() || onItsWay(session, tabId)) await halt(entry, entry.snapshotId);
      // A closed connection forgets its motions without saying that the PC stopped.
      if (running() || this.connections.get(session) !== entry.connection) unconfirmed.push(motionId ?? tabId);
      else stopped += 1;
    }), ...starting.map(async start => {
      const { session, tabId, grant, motionId } = start;
      const wait = AbortSignal.any([signal, AbortSignal.timeout(this.startReceiptWaitMs)]);
      const moves = await Promise.race([start.answer, new Promise<undefined>(resolve => {
        if (wait.aborted) resolve(undefined);
        else wait.addEventListener('abort', () => resolve(undefined), { once: true });
      })]);
      if (moves === false) return;
      // The app moves one motion a tab: a newer one there has ended this one, and is not this Stop's to end.
      if ([...this.scrollStates.values()].some(entry => entry.session === session && entry.tabId === tabId &&
        entry.lastContinuousStartOpId !== motionId &&
        this.scrollState(entry.owner, session, tabId, entry.grant)?.continuousScrollActive === true)) return;
      if (this.connections.get(session) !== start.connection) { unconfirmed.push(motionId); return; }
      // It moves, or nothing can tell: either way it is stopped, and only the app's answer counts.
      const key = this.scrollStateKey(start.owner, session, tabId, grant);
      const confirmed = await halt(start, this.scrollStates.get(key)?.snapshotId ?? start.snapshotId);
      // A start answered in time was recorded here, and may since have ended on its own.
      const ended = this.scrollStates.get(key)?.lastContinuousStartOpId === motionId &&
        !this.isMotionRunning(start.owner, session, tabId, grant, motionId);
      if (confirmed || ended) stopped += 1;
      else unconfirmed.push(motionId);
    })]);
    return { stopped, unconfirmed };
  }

  recordScrollAct(
    owner: string,
    session: string,
    tabId: string,
    grant: string | undefined,
    update: { readonly mode?: 'continuous' | 'stop'; readonly direction?: 'up' | 'down'; readonly scrollState?: 'running' | 'stopped' },
  ): void {
    if (!grant || this.revoked.has(grant)) return;
    const connection = this.connections.get(session);
    if (connection?.owner !== owner) return;
    if (update.mode !== 'stop') this.forgetConfirmedStop(owner, session, tabId);
    const key = this.scrollStateKey(owner, session, tabId, grant);
    const existing = this.scrollStates.get(key);
    if (!existing) return;
    const now = this.now();
    if (update.mode === 'continuous' && update.scrollState === 'running' && update.direction) {
      // Receipt settlement already recorded the start op ID (and honored any early scroll-ended race).
      if (
        existing.lastContinuousStartOpId !== undefined &&
        (existing.activeScrollOpId === existing.lastContinuousStartOpId ||
          this.hasEndedScrollOp(owner, session, tabId, grant, existing.lastContinuousStartOpId))
      ) {
        this.scrollStates.set(key, {
          ...existing,
          lastScrollDirection: update.direction,
          lastScrollDirectionAtMs: now,
        });
        return;
      }
      this.scrollStates.set(key, {
        ...existing,
        lastScrollDirection: update.direction,
        lastScrollDirectionAtMs: now,
        continuousScrollActive: true,
        continuousScrollStartedAtMs: now,
      });
      return;
    }
    if (update.mode === 'stop' && update.scrollState === 'stopped') {
      const base = this.hasFreshScrollDirection(existing) ? existing : this.withoutScrollDirection(existing);
      this.scrollStates.set(key, {
        ...base,
        continuousScrollActive: false,
        activeScrollOpId: undefined,
        lastContinuousStartOpId: undefined,
        continuousScrollStartedAtMs: undefined,
      });
      return;
    }
    if (!update.mode && update.direction) {
      this.scrollStates.set(key, {
        ...existing,
        lastScrollDirection: update.direction,
        lastScrollDirectionAtMs: now,
        continuousScrollActive: false,
        activeScrollOpId: undefined,
        lastContinuousStartOpId: undefined,
        continuousScrollStartedAtMs: undefined,
      });
    }
  }

  recordNonScrollAct(owner: string, session: string, tabId: string, grant: string | undefined): void {
    if (!grant || this.revoked.has(grant)) return;
    this.forgetConfirmedStop(owner, session, tabId);
    const key = this.scrollStateKey(owner, session, tabId, grant);
    const existing = this.scrollStates.get(key);
    if (!existing) return;
    this.scrollStates.set(key, {
      owner: existing.owner,
      session: existing.session,
      tabId: existing.tabId,
      grant: existing.grant,
      supportsContinuousScroll: existing.supportsContinuousScroll,
      snapshotId: existing.snapshotId,
      url: existing.url,
      continuousScrollActive: false,
    });
  }

  /**
   * Client-initiated continuous-scroll end notification (`POST /now/windows/browser/:id/scroll-ended`).
   * Clears active continuous scroll ONLY for the exact initiating owner, session, tab, active grant, and start operation UUID,
   * preserving `lastScrollDirection`. Stale, duplicate, or superseded-scroll notifications are strict no-ops.
   */
  scrollEnded(owner: string, session: string, id: string, tabId: string): boolean {
    const connection = this.connections.get(session);
    if (!connection || connection.owner.toLowerCase() !== owner.toLowerCase()) return false;
    const pendingCall = this.pending.get(id);
    if (
      pendingCall &&
      pendingCall.continuousScrollStart &&
      pendingCall.grant &&
      !this.revoked.has(pendingCall.grant) &&
      pendingCall.owner.toLowerCase() === owner.toLowerCase() &&
      pendingCall.session === session &&
      pendingCall.tabId === tabId
    ) {
      this.rememberEndedScrollOp(pendingCall.owner, session, tabId, pendingCall.grant, id);
      return true;
    }
    for (const [key, entry] of this.scrollStates) {
      if (
        entry.owner.toLowerCase() === owner.toLowerCase() &&
        entry.session === session &&
        entry.tabId === tabId &&
        !this.revoked.has(entry.grant) &&
        entry.activeScrollOpId === id &&
        entry.continuousScrollActive
      ) {
        this.rememberEndedScrollOp(entry.owner, entry.session, entry.tabId, entry.grant, id);
        const base = this.hasFreshScrollDirection(entry) ? entry : this.withoutScrollDirection(entry);
        this.scrollStates.set(key, {
          ...base,
          continuousScrollActive: false,
          activeScrollOpId: undefined,
          continuousScrollStartedAtMs: undefined,
        });
        return true;
      }
    }
    return false;
  }

  /**
   * Ends a share grant at once (#2553): every pending read or action under it stops as "sharing ended" and is cancelled
   * on the client, and any later request that still carries it is refused before it is sent.
   */
  revokeGrant(grant: string): void {
    this.revoked.add(grant);
    for (const [key, entry] of this.scrollStates) {
      if (entry.grant === grant) this.scrollStates.delete(key);
    }
    for (const [key, record] of this.confirmedStops) {
      if (record.grant === grant) this.confirmedStops.delete(key);
    }
    for (const key of this.endedScrollOps) {
      if (key.includes(`\u0000${grant}\u0000`)) this.endedScrollOps.delete(key);
    }
    for (const call of [...this.pending.values()]) if (call.grant === grant) call.cancel();
    // A revoked share ends its motion in the app.
    this.answerStarts(start => start.grant === grant, false);
  }

  isRevoked(grant: string): boolean {
    return this.revoked.has(grant);
  }

  hasPendingForSession(session: string): boolean {
    for (const call of this.pending.values()) {
      if (call.session === session) return true;
    }
    return false;
  }

  /** Whether this owner's Windows app is still connected on this workspace session. */
  hasSession(owner: string, session: string): boolean {
    return this.connections.get(session)?.owner === owner;
  }

  /**
   * A session id has one connection. One that connects again replaces the first and takes nothing of it: what the first started,
   * was shown and had in flight ends as if it had closed, so the newer connection can neither stop, claim nor answer it, and no
   * motion comes back unless the newer connection starts one. The disposer ends only the connection it was made for, once: a late
   * or repeated close of a replaced connection changes nothing of the newer one.
   */
  connect(owner: string, session: string, send: Sender): () => void {
    const connection = { owner, send };
    if (this.connections.has(session)) this.dropSession(session);
    this.connections.set(session, connection);
    return () => {
      if (this.connections.get(session) === connection) this.dropSession(session);
    };
  }

  private dropSession(session: string): void {
    this.connections.delete(session);
    for (const [key, entry] of this.scrollStates) {
      if (entry.session === session) this.scrollStates.delete(key);
    }
    for (const [key, record] of this.confirmedStops) {
      if (record.session === session) this.confirmedStops.delete(key);
    }
    for (const key of this.endedScrollOps) {
      if (key.includes(`\u0000${session}\u0000`)) this.endedScrollOps.delete(key);
    }
    for (const call of [...this.pending.values()]) if (call.session === session) call.settle(false, undefined, 'disconnected');
    this.answerStarts(start => start.session === session, undefined);
  }

  /**
   * `work` names the Live call the command runs for: a continuous scroll it starts is then reported by `observeMotions` against
   * that call. It is never taken from the app, and without it the motion is simply not tied to any call. `overtaken` turns true
   * once a later request has had the PC; a newer open is then sent although this command is still pending on the tab.
   */
  async request(
    owner: string,
    session: string,
    request: WindowsBrowserRequest,
    signal: AbortSignal,
    grant?: string,
    work?: LiveWorkName,
    overtaken?: () => boolean,
  ): Promise<unknown> {
    assertWindowsActionsAllowed(owner);
    signal.throwIfAborted();
    if (grant && this.isRevoked(grant)) {
      throw new ToolRefusal('Sharing ended for this tab. Ask Dan to share the tab again.');
    }
    const connection = this.connections.get(session);
    if (connection?.owner !== owner) throw new ToolRefusal('The originating internal browser is disconnected.');
    if (this.pending.size >= 16) throw new BrowserTabBusyRefusal('The internal browser is busy.');
    for (const existing of this.pending.values()) {
      // The app gives a tab to the newer address (or queues it behind a read), so an overtaken command never blocks an open.
      if (existing.session === session && existing.tabId === request.tabId && !(request.kind === 'open' && existing.overtaken?.())) {
        throw new BrowserTabBusyRefusal(existing.kind === 'open'
          ? 'This internal browser tab is still loading. Wait for navigation to finish before starting another action.'
          : 'This internal browser tab is busy with another operation. Wait for it to finish and try again.');
      }
    }
    if (request.kind === 'open') {
      this.clearScrollState(owner, session, request.tabId, grant);
    }
    const continuousScrollStart = request.kind === 'act' &&
      request.input.action === 'scroll' &&
      'mode' in request.input &&
      request.input.mode === 'continuous';
    const continuousScrollDirection = continuousScrollStart && request.kind === 'act' &&
      request.input.action === 'scroll' && 'direction' in request.input
      ? request.input.direction
      : undefined;
    const continuousScrollStop = request.kind === 'act' &&
      request.input.action === 'scroll' &&
      'mode' in request.input &&
      request.input.mode === 'stop';
    const id = randomUUID();
    const expiresAt = Date.now() + 10_000;
    // A passage request is only ever for a stop made under a share, and never carries an address, text or document source.
    if (request.kind === 'passage' && !(grant && windowsPassageRequestSchema.safeParse({ ...request, id, expiresAt, grant }).success)) {
      throw new ToolRefusal('That passage cannot be read again.');
    }
    const startedAt = performance.now();
    let finish!: (stoppedScroll: boolean) => void;
    const finished = new Promise<boolean>(done => { finish = done; });
    return new Promise((resolve, reject) => {
      let sent = false;
      const stopAs = (ended: Ended) => () => {
        if (!this.pending.has(id)) return;
        settle(false, undefined, ended);
        try { connection.send({ id, kind: 'cancel' }); } catch { /* The disconnected client also drops its pending work. */ }
      };
      const stop = stopAs('cancelled');
      const timer = setTimeout(stopAs('timeout'), expiresAt - Date.now());
      const settle = (success: boolean, value?: unknown, ended: Ended = 'receipt') => {
        if (!this.pending.delete(id)) return;
        // Whoever waits for this runs only once the receipt below is recorded.
        finish(success && receiptSays(value, 'stopped'));
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
        const valueRecord = value && typeof value === 'object' && !Array.isArray(value)
          ? (value as Record<string, unknown>) : undefined;
        const reason = !success && ended === 'receipt' ? valueRecord?.reason : undefined;
        if (reason === 'sharing_ended' && grant) {
          this.forgetShare(owner, session, request.tabId, grant);
        } else if (reason === 'page_changed' || reason === 'sharing_ended' || reason === 'tab_unavailable') {
          this.clearScrollState(owner, session, request.tabId, grant);
        }
        let moves = false;
        if (
          success &&
          grant &&
          continuousScrollStart &&
          continuousScrollDirection &&
          receiptSays(value, 'running')
        ) {
          moves = this.recordContinuousStartReceipt(owner, session, request.tabId, grant, id, continuousScrollDirection);
          if (moves) {
            this.announceMotion({
              kind: 'started', owner, session, tabId: request.tabId, grant, motionId: id, ...(work ? { work } : {}),
            });
          }
        } else if (
          success &&
          grant &&
          continuousScrollStop &&
          valueRecord?.acted === true &&
          valueRecord.action === 'scroll' &&
          valueRecord.scrollState === 'stopped'
        ) {
          const running = this.scrollState(owner, session, request.tabId, grant);
          // The app's stop also cancels every start of this share it has not confirmed.
          this.answerStarts(start => start.session === session && start.tabId === request.tabId && start.grant === grant, false);
          // The stop clears the motion it ends, so the passage is read against it first.
          this.recordStoppedPassage(owner, session, request.tabId, grant, id, valueRecord.stoppedPassage);
          this.recordScrollAct(owner, session, request.tabId, grant, { mode: 'stop', scrollState: 'stopped' });
          if (running?.motion) {
            // The stop is accepted whatever the app reported: its evidence is checked against the ids the broker named, and a
            // stop whose evidence is missing or wrong is still recorded, claiming no passage.
            const { motionId } = running.motion;
            const evidence = readStoppedPassage(valueRecord.stoppedPassage, { tabId: request.tabId, motionId, stopId: id });
            this.rememberConfirmedStop({
              owner, session, tabId: request.tabId, grant, motionId, stopId: id,
              ...(evidence ? { evidence } : {}),
            });
            try {
              this.onScrollStopped?.({ owner, motion: running.motion, stopId: id, ...(evidence ? { evidence } : {}) });
            } catch { /* An observer never changes how the stop settled. */ }
            // Live is told only when the receipt does not name another motion than the one the broker recorded.
            if (namesMotion(valueRecord.stoppedPassage, motionId)) {
              this.announceMotion({ kind: 'stopped', owner, session, tabId: request.tabId, grant, motionId, stopId: id });
            }
          }
        }
        if (continuousScrollStart && (ended === 'receipt' || !sent)) this.answerStart(id, moves);
        this.log?.info({
          kind: request.kind,
          outcome: !sent ? 'unsent' : ended !== 'receipt' ? ended : success ? 'ok'
            : typeof reason === 'string' ? (receiptReasons.get(reason) ?? 'failed') : 'failed',
          ms: Math.round(performance.now() - startedAt),
        }, 'windows_browser.operation');
        if (success) resolve(value);
        else if (!sent) reject(new ToolFailure('The internal browser could not accept the requested operation.'));
        else {
          const notPerformed = notPerformedReasonError(value);
          if (notPerformed) {
            reject(notPerformed);
          } else if (request.kind === 'open') {
            reject(new ToolFailure(
              'The internal browser did not confirm navigation; the page may have loaded. Check the tab before repeating it.',
              { outcomeUnknown: true },
            ));
          } else if (request.kind === 'act') {
            reject(new ToolFailure(
              'The internal browser did not confirm the page action; it may already have taken effect. Check the page before repeating it.',
              { outcomeUnknown: true },
            ));
          } else if (request.kind === 'passage') {
            reject(new ToolFailure('The internal browser did not return the passage.'));
          } else {
            reject(new ToolFailure('The internal browser did not return the page snapshot.'));
          }
        }
      };
      const revoke = () => {
        if (!this.pending.has(id)) return;
        // A read simply stops; an open or action already sent may have taken effect, so its outcome stays unknown.
        settle(false, request.kind === 'inspect' || request.kind === 'passage' ? { reason: 'sharing_ended' } : undefined, 'revoked');
        try { connection.send({ id, kind: 'cancel' }); } catch { /* The disconnected client also drops its pending work. */ }
      };
      this.pending.set(id, {
        owner,
        session,
        tabId: request.tabId,
        kind: request.kind,
        ...(grant ? { grant } : {}),
        ...(overtaken ? { overtaken } : {}),
        ...(continuousScrollStart ? { continuousScrollStart: true } : {}),
        ...(continuousScrollStop ? { continuousScrollStop: true } : {}),
        finished,
        settle,
        cancel: revoke,
      });
      if (request.kind === 'act' && continuousScrollDirection && grant) {
        let answered!: UnansweredStart['answered'];
        const answer = new Promise<boolean | undefined>(done => { answered = done; });
        this.unansweredStarts.set(id, {
          owner, session, tabId: request.tabId, grant, snapshotId: request.input.snapshotId, sentAtMs: this.now(), answer, answered,
        });
        if (this.unansweredStarts.size > maxScrollStates) this.answerStart(this.unansweredStarts.keys().next().value!, undefined);
      }
      signal.addEventListener('abort', stop, { once: true });
      try {
        sent = connection.send({ ...request, id, expiresAt, ...(grant ? { grant } : {}) });
        if (!sent) stop();
      } catch { stop(); }
    });
  }

  receipt(owner: string, session: string, id: string, tabId: string, success: boolean, value: unknown): boolean {
    const call = this.pending.get(id);
    if (!call) return this.lateStartReceipt(owner, session, id, tabId, success, value);
    if (call.owner !== owner || call.session !== session || call.tabId !== tabId) return false;
    call.settle(success, value);
    return true;
  }

  /**
   * A start given up on here may have moved the page before the cancel reached the app, and only its receipt says so. The
   * receipt is still refused and reported to no one; a start that moves is kept for Dan's "Stop" to end.
   */
  private lateStartReceipt(owner: string, session: string, id: string, tabId: string, success: boolean, value: unknown): boolean {
    const start = this.unansweredStarts.get(id);
    if (!start || start.owner !== owner || start.session !== session || start.tabId !== tabId) return false;
    if (success && receiptSays(value, 'running')) start.answered(true);
    else this.answerStart(id, false);
    return false;
  }

  /**
   * One read of a stopped passage through the Windows session that made the stop, under the share the stop was made under. The
   * session is the reference's own: another session, a later share of the tab or a revoked grant never reaches the app. What
   * comes back is the text only when it hashes to the digest the stop receipt named; every other outcome (a refusal, a timeout, a
   * receipt that says anything else, an app that does not know the request) is `unavailable`, never an error with a reason. An
   * abort of the caller's own signal is the one thing that is thrown.
   *
   * Identical requests that are in flight at the same moment, for the same owner, session, grant and stop (and so the same
   * tab, load, anchor and digest), share one frame to the app, so an ask the owner repeats does not find the tab busy and
   * does not come back as a share to renew. Each caller still decides for itself: its own signal, its own revocation check
   * (whatever the shared read returns, a share that has ended since gets nothing) and, as the caller, its own delivery. The
   * read lives only while the app is answering it and keeps nothing, so a later ask is a new read. A tab busy with anything
   * else, or a browser at its limit, answers `in_progress` and sends nothing: the share stands, ask again shortly.
   */
  async readPassage(owner: string, grant: string, reference: WindowsPassageReference, signal: AbortSignal): Promise<PassageRead> {
    signal.throwIfAborted();
    try { assertWindowsActionsAllowed(owner); } catch { return { status: 'unavailable' }; }
    if (this.isRevoked(grant)) return { status: 'unavailable' };
    const { sessionId, stopId, motionId, tabId, load, anchor, digest } = reference;
    const key = JSON.stringify([owner, sessionId, grant, stopId, motionId, tabId, load, anchor.id, digest]);
    let read = this.passageReads.get(key);
    if (!read) {
      const reachable = this.connections.get(sessionId)?.owner === owner;
      if (reachable && (this.pending.size >= 16 || this.tabBusy(sessionId, tabId))) return { status: 'in_progress' };
      read = this.startPassageRead(key, owner, grant, reference);
    }
    return this.joinPassageRead(read, key, grant, signal);
  }

  private tabBusy(session: string, tabId: string): boolean {
    for (const call of this.pending.values()) if (call.session === session && call.tabId === tabId) return true;
    return false;
  }

  private startPassageRead(key: string, owner: string, grant: string, reference: WindowsPassageReference): PassageReadInFlight {
    const { sessionId, stopId, motionId, tabId, load, anchor, digest } = reference;
    const controller = new AbortController();
    const answer = this.request(owner, sessionId, {
      kind: 'passage', tabId, reference: { sessionId, stopId, motionId, tabId, load, anchor: { id: anchor.id }, digest },
    }, controller.signal, grant)
      .then((received): StoppedPassageText => acceptResolvedPassage(reference, received), (): StoppedPassageText => ({ status: 'unavailable' }))
      // Forgotten before anyone waiting hears the answer, so nothing is ever served from it afterwards.
      .finally(() => { if (this.passageReads.get(key)?.controller === controller) this.passageReads.delete(key); });
    const read = { waiters: 0, controller, answer };
    this.passageReads.set(key, read);
    return read;
  }

  private joinPassageRead(read: PassageReadInFlight, key: string, grant: string, signal: AbortSignal): Promise<StoppedPassageText> {
    read.waiters += 1;
    return new Promise((resolve, reject) => {
      const leave = () => {
        signal.removeEventListener('abort', onAbort);
        read.waiters -= 1;
      };
      const onAbort = () => {
        leave();
        // The read goes on for whoever still waits for it; the last one to leave ends it and the app is told.
        if (read.waiters === 0) {
          if (this.passageReads.get(key) === read) this.passageReads.delete(key);
          read.controller.abort(signal.reason);
        }
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      void read.answer.then(found => {
        if (signal.aborted) return;
        leave();
        resolve(this.isRevoked(grant) ? { status: 'unavailable' } : found);
      });
    });
  }
}

export function registerWindowsBrowserReceipt(app: FastifyInstance) {
  type Receipt = { sessionId: string; tabId: string; success: boolean; result?: unknown };
  app.post<{ Params: { id: string }; Body: Receipt }>('/now/windows/browser/:id/receipt', {
    bodyLimit: 160 * 1024,
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } },
      body: { type: 'object', additionalProperties: false, required: ['sessionId', 'tabId', 'success'],
        properties: { sessionId: { type: 'string', format: 'uuid' }, tabId: { type: 'string', pattern: '^web-[a-fA-F0-9-]{36}$' },
          success: { type: 'boolean' }, result: {} } },
    },
  }, async (request, reply) => {
    const owner = request.principal?.objectId;
    if (!owner || owner.toLowerCase() !== app.ownerObjectId.toLowerCase()) return reply.code(403).send();
    const { sessionId, tabId, success, result } = request.body;
    const accepted = app.workspaceCommands.windowsBrowser.receipt(owner, sessionId, request.params.id, tabId, success, result);
    return reply.code(accepted ? 204 : 409).send();
  });

  type ScrollEnded = { sessionId: string; tabId: string };
  app.post<{ Params: { id: string }; Body: ScrollEnded }>('/now/windows/browser/:id/scroll-ended', {
    bodyLimit: 4 * 1024,
    preValidation: async (request, reply) => {
      const body = request.body;
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        return reply.code(400).send({ error: 'Invalid scroll-ended payload' });
      }
      const keys = Object.keys(body);
      if (keys.length !== 2 || !keys.includes('sessionId') || !keys.includes('tabId')) {
        return reply.code(400).send({ error: 'scroll-ended body must contain exact {sessionId, tabId}' });
      }
    },
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } },
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['sessionId', 'tabId'],
        properties: {
          sessionId: { type: 'string', format: 'uuid' },
          tabId: { type: 'string', pattern: '^web-[a-fA-F0-9-]{36}$' },
        },
      },
    },
  }, async (request, reply) => {
    const owner = request.principal?.objectId;
    if (!owner || owner.toLowerCase() !== app.ownerObjectId.toLowerCase()) return reply.code(403).send();
    const { sessionId, tabId } = request.body;
    app.workspaceCommands.windowsBrowser.scrollEnded(owner, sessionId, request.params.id, tabId);
    return reply.code(204).send();
  });
}
