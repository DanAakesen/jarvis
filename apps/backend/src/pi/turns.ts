import { currentPiWorker, piWorker } from '../proactive/worker-context.js';
import { randomBytes } from 'node:crypto';
import { calendarDiscovery, type CalendarDiscovery } from '../proactive/sources/calendar-reader.js';
import type { RemoteMcpStatus } from './remote-mcp.js';
import type { PiActivationType } from './situation.js';
import type { PiProactiveEvidence } from './store.js';
import type { OutreachHoldReason, OutreachRefusalCode } from '../proactive/events/event-queue.js';
import type { ToolExecutionMetadata } from '../core/tool-registry.js';
import type { PiActionCertainty } from '../database/pi-action-receipts.js';
import type { PaidLookup } from '../core/paid-lookup.js';

/**
 * Per-turn authority for the PI agent.
 *
 * The harness reaches Jarvis tools over MCP with one static credential, so that credential only proves the caller is
 * our PI agent. What a tool call may do is decided here: the gateway opens a grant for exactly one owner message,
 * hands the model an unguessable reference, and every MCP call must present it. The grant names the stored owner
 * message and session server-side; nothing the model sends can change either. A grant ends with its turn, so a
 * reference replayed later, forged, or lifted from another session resolves to nothing.
 */
/** What a message from a wake asks of Dan, as `message_dan` declares it (#2412): a decision, an action, or PI was unsure whether to act. */
export const messageNeeds = ['decision', 'action', 'unsure'] as const;
export type MessageNeed = (typeof messageNeeds)[number];

/** A look made only for Home: web and X lookups are held against Home's caps before they are sent. */
export interface PiHomeLookups {
  hold(worstCaseDkk: number): Promise<PaidLookup | undefined>;
  /** Makes a lookup's results citable on a card. */
  found(tool: string, result: unknown): void;
}

/** What the brain did in one wake, recorded by the tools themselves (never taken from model text). */
export interface PiBrainRun {
  stageBriefing?: (input: unknown) => boolean;
  /** Screens this wake's own mail and calendar reads, so no Home card can quote them. */
  screenRead?: (tool: string, result: unknown) => void;
  /** A look made only for Home: it reads and stages Home cards, and changes or sends nothing else. */
  readonly home?: PiHomeLookups;
  readonly startJob?: ReturnType<typeof import('./brain/job.js').jobQueue> | undefined;
  /** False once the wake no longer holds its claimed work: it then starts no effect and publishes nothing. */
  readonly holdsLease?: (() => Promise<boolean>) | undefined;
  /**
   * What this wake judges: claimed row ids and stable hashes of their source versions and due watches (`actionSources`).
   * An action records them, so a later wake judging the same thing does not repeat it.
   */
  readonly sources?: readonly string[];
  readonly reviewWatches?: boolean;
  readonly excludedWatches?: ReadonlySet<string> | undefined;
  readonly mailContext?: boolean;
  taskConflicts?: Map<string, { source: string; complete: () => Promise<string> }>;
  reconciledHandles?: Set<string>;
  readonly watchChanges?: readonly import('../proactive/events/types.js').QueuedEvent[];
  readonly changes?: ReadonlyMap<string, import('../proactive/events/types.js').QueuedEvent>;
  basis?: Map<string, import('./watch/picture.js').Basis>;
  readChanges?: Map<string, string>;
  stoppedChanges?: Set<string>;
  /** An action or notice still due for a particular change. */
  incomplete?: Set<string>;
  reported?: Set<string>;
  previouslyTold?: Set<string>;
  /** A cited change omitted from a rebuilt message still needs assessment. */
  pendingFindings?: Set<string>;
  /** A delivered receipt no longer needs sending, but still constrains later reports. */
  mixedActions?: boolean;
  /** Reassessment of these versions is still constrained by earlier action results. */
  mixedFindings?: Set<string>;
  /** As `mixedFindings`, for a single earlier action that failed or could not be confirmed. */
  unsettledFindings?: Set<string>;
  workKeys?: ReadonlyMap<string, string>;
  work?: import('./brain/work.js').WakeProgress;
  markNotified?: import('./brain/work.js').WakeWorkStore['notified'];
  recovered?: Map<string, import('./brain/work.js').WorkReference[]>;
  reconciliationRequired?: Set<string>;
  uncertain?: Set<string>;
  derived?: Set<string>;
  readonly runId: string;
  /** Chat messages sent to Dan in this run. */
  readonly sent: {
    readonly title: string | null;
    readonly text: string;
    readonly messageId: string;
    readonly eventRefs?: readonly string[];
    /** Server-created durable-action receipts included in this message. */
    readonly actionIds?: readonly string[];
    /** What the message asks of Dan, when `message_dan` declared it. */
    readonly needs?: MessageNeed;
  }[];
  /** Durable actions made by this wake; confirmations come from tool handlers, never model text. */
  actions?: {
    readonly id: string;
    readonly tool: string;
    readonly confirmation: string;
    readonly certainty: PiActionCertainty;
    readonly receiptPersisted?: boolean;
    readonly eventRef?: string;
    readonly jobKey?: string;
    /** Replay key for the call that opened this receipt, used to reconcile retries of an unconfirmed wake write. */
    readonly asked?: string;
  }[];
  /** Notes written to the vault area in this run: path only, never content. */
  readonly wrote: string[];
  /** Wake event IDs delivered to the owner's Inbox only without a Chat message (for example an Inbox-only X watch finding). */
  inboxEventIds?: string[];
  /** Standing watches this run recorded a look at. */
  readonly looked: string[];
  /** Server-derived wake and fresh-state evidence the background tools may cite. */
  evidence?: PiProactiveEvidence[];
  /** Why the latest `message_dan` call was refused, as its hold reason and the refusal code; both are cleared when a later call succeeds. */
  outreachHeld?: OutreachHoldReason;
  holdCode?: OutreachRefusalCode;
  /** The wake's event IDs the latest refused call was about (named, cited by tuple or cited by the server); empty when it named none. */
  heldEventIds?: string[];
  /** Every wake event a refused call was about, with the code that held it, kept across the wake's calls; a later refusal PI cannot correct drops it. */
  heldEvents?: Record<string, OutreachRefusalCode>;
  /** Every refusal code of this wake in order, kept for the run log after a retry has cleared the hold. */
  refusalCodes?: OutreachRefusalCode[];
  /**
   * Set only by the gateway's rehearsal path (`rehearseBrain`), never by a real wake. The MCP door then runs only tools that are
   * positively read-only and stubs every other one, and `message_dan` runs its checks but delivers nothing; both record here instead.
   */
  readonly rehearsal?: PiRehearsalLog;
}

/** What a rehearsed wake did instead of acting. It holds arguments and message text: it goes to the rehearsal's own terminal only. */
export interface PiRehearsalLog {
  readonly calls: {
    readonly tool: string;
    readonly arguments: unknown;
    /** `ran`: a read-only tool ran for real; `stubbed`: it would have changed something and did not run; `message`: message_dan. */
    readonly handling: 'ran' | 'stubbed' | 'message';
    readonly outcome: 'ok' | 'refused' | 'error';
    readonly note?: string;
  }[];
  readonly messages: {
    readonly channel: 'chat' | 'x_watch';
    readonly text: string;
    readonly pushTitle: string | null;
    readonly pushBody: string | null;
  }[];
}

/** What one call of a tool gave the model: how it ended, the exact text, and whether that text was cut short. */
export interface PiToolAnswer {
  readonly outcome: 'ok' | 'refused' | 'error';
  readonly text: string;
  readonly isError: boolean;
  readonly truncated: boolean;
  /** An error whose own text says the call may or may not have done its work (or only part of it): see `ToolFailure.outcomeUnknown`. */
  readonly outcomeUnknown?: boolean;
}

/** One action call of a turn that went to its tool: what it asked for, which request carried it, and how it went. */
export interface PiActionRun {
  /** SHA-256 of the tool name and its canonical JSON arguments. */
  readonly asked: string;
  /** The call id the harness gave the request that carried it (see mcp.ts), when it gave one. */
  readonly identity: string | undefined;
  /** The first answer once the run succeeded or may have gone through; undefined when it did not (a refusal, or an error that says nothing happened). */
  readonly answer: Promise<PiToolAnswer | undefined>;
  /**
   * `running` until it settles. `unknown` is an error that says the call may have done its work: it is kept like a success, so a
   * replay is answered with it and the effect is not run a second time. A failed run is never replayed and does not count as having executed.
   */
  state: 'running' | 'ok' | 'unknown' | 'failed';
}

/**
 * Whether a repeated call id can be taken for a replay in this turn: not when the request carried no call id (`no_id`; the JSON-RPC
 * id does not count, see mcp.ts), nor once a call id has asked for something else (`id_reused`). A call id that asks for something
 * else is not unique to a request, so it proves nothing. A call id reused for the *same* thing cannot be told from a replay.
 */
export type PiReplayCheck = 'on' | 'no_id' | 'id_reused';

/**
 * Server-observed outcome of one tool call executed through PI's MCP door, used to verify
 * whether an authorized write actually succeeded against the intended target without trusting
 * model text or inferring a commit from reads or unrelated tools.
 */
export interface PiTurnWriteOutcome {
  readonly tool: string;
  readonly effect: 'read' | 'action' | 'unclassified';
  readonly outcome: 'ok' | 'refused' | 'error';
  readonly outcomeUnknown?: boolean;
  /** True only when the server observed a concrete write commit (false for unchanged/pending/refused/reads). */
  readonly changed?: boolean;
  /** Normalized operation/action argument when a multi-operation tool (such as owner_reminders) runs. */
  readonly operation?: string;
  /** Server-extracted target identifiers from the tool arguments and result (ids, paths, keys, messageIds, etc.). */
  readonly targetIds?: readonly string[];
  /**
   * The record a refused, failed or unanswered draft-capable call was aimed at. Never a confirmed identity: it can only keep a
   * write that may have happened from being mistaken for no write.
   */
  readonly attemptedTargetIds?: readonly string[];
  /** SHA-256 of each persisted-content argument (keyed by argument name) of a draft-capable write tool, to bind a write to reviewed text. */
  readonly contentDigests?: Readonly<Record<string, string>>;
}

export interface PiTurnGrant {
  readonly calendarDiscovery: CalendarDiscovery;
  chatTravel?: import('../core/chat-travel.js').ChatTravel;
  pcTurn?: import('../pc/pc-tools.js').PcTurn;
  readonly turn: string;
  readonly ownerObjectId: string;
  readonly sessionId: string;
  /** The stored owner message every tool call of this turn is attributed to. */
  readonly messageId: string;
  /** The deploy smoke: tools run under the existing read-only smoke role, with no owner message. */
  readonly smoke?: boolean;
  /** A brain wake: there is no owner message. It has the chat tools plus the brain's own (message to Dan, notes, trail, looks). */
  readonly brain?: PiBrainRun;
  /** Tools already returned by find_tools in this turn. */
  readonly discovered: Set<string>;
  /** What each tool this turn actually ran returned, recorded by the MCP server itself, never taken from model text. */
  readonly results: { readonly tool: string; readonly outcome: 'ok' | 'refused' | 'error' }[];
  /** Structured server-observed tool call outcomes for verified write-receipt reconciliation. */
  readonly writeOutcomes: PiTurnWriteOutcome[];
  /**
   * What each call this turn made left behind, recorded by the MCP server itself from the dispatcher's own outcome and never from model
   * text, for a reply the model could not finish. `confirmation` is the dispatcher's sentence (diagnostics and fallbacks; it can be a
   * stock phrase). The three fields after `presentationOnly` are the owner-facing facts, set by `pi/tool-telling.ts`.
   */
  readonly receipts: { readonly confirmation: string; readonly action: boolean; readonly failed?: boolean; readonly visual?: boolean; readonly presentationOnly?: boolean;
    /** Verified words that complete this call for the owner: a read's own readout (`JarvisTool.readout`) or the receipt of an action that changed something. */
    readonly answer?: string;
    /** Verified words that are true but not the answer, such as "Found 5 notes." A reply that only has these still needs its closing text. */
    readonly partial?: string;
    /** Keep this readout beside other answers even though it describes only part of its result. */
    readonly partialReadout?: boolean;
    /** A sentence holding a link that makes `answer` actionable (`JarvisTool.readoutLink`). Chat shows it after the answer; Voice never speaks it. */
    readonly link?: string;
    /** An action that may have changed something the server could not confirm. `intent` completes "I tried to …" when the tool declares one. */
    readonly unresolved?: { readonly intent?: string };
    /** A failed batch still proved that specific items completed. The entire action never counts as successful. */
    readonly partialChange?: true;
    /**
     * A calendar event saved while its travel block was not: unconfirmed or missing. `saved` is the receipt of the event alone, used
     * once a later call of this turn settles the block. Unlike `partialChange` it never replaces the model's own answer.
     */
    readonly travelGap?: { readonly state: 'unverified' | 'missing'; readonly eventId: string; readonly saved?: string };
    /** A Calendar batch stopped without a confirmed item. This is evidence of failure, never of a change. */
    readonly bookingFailure?: true;
    /** A failed attempt that a later call of this turn provably replaced (`pi/mcp.ts`). It is neither told nor counted. */
    readonly superseded?: true;
    /** Typed Chat: what this call read or showed is not all of it, said in one sentence. A visual then never stands alone. */
    readonly gap?: string;
    /** Typed Chat: a visual of this call is in the reply and leaves something out. */
    readonly partialVisual?: true;
    /** Typed Chat: the name of this read's result, and the results a visual call says it is drawn from (`call_tool` `shows`). */
    readonly ref?: string;
    readonly shows?: readonly string[];
    /** Ordered calendar write targets scoped to this request. A replay carries no new effect. */
    readonly bookingTargets?: string;
    readonly bookingReplay?: true;
    /** The door saw a positive sign that this action changed something. An `answer` alone is not that proof. */
    readonly changed?: boolean;
    /** The module the tool belongs to, so a read can be told apart from a change in another module. Absent when the tool has none. */
    readonly area?: string;
  }[];
  /**
   * Typed Chat calls that leave no receipt: a bridge read, or a call the route never answered. No visual speaks for them; only a
   * failed or incomplete one is ever told.
   */
  readonly unreceipted: PiTurnGrant['receipts'];
  /** Bridge calls still in flight or with an unknown outcome (not cleanly answered by the remote service). */
  readonly remote: { unverified: number };
  /** Content-free diagnostics from the latest completed discovery and from authenticated Azure call attempts. */
  readonly azure: {
    catalogue: RemoteMcpStatus['state'] | 'empty' | 'not_configured' | 'not_searched';
    attempts: number;
    undiscoveredRefusals: number;
  };
  readonly signal: AbortSignal;
  /** One exact PI activation. It is server-created and shared by context, tools and ledger telemetry. */
  readonly activation?: {
    readonly id: string;
    readonly type: PiActivationType;
    readonly source: string | null;
    readonly slotKey: string | null;
    readonly stateRevision: number;
    readonly stateHash: string | null;
    readonly policyRevision: string;
    readonly staleSources: number;
    readonly disabledSources: readonly string[];
  } | undefined;
  /** Successful action calls recorded from the authenticated local tool catalogue. */
  readonly actions: { count: number };
  /** The action calls of this turn that went to their tool, in order. mcp.ts tells a replayed request from a repeated action with them. */
  readonly actionRuns: PiActionRun[];
  /** Execution semantics from the remote catalogue already loaded for this turn. */
  readonly remoteTools: Map<string, ToolExecutionMetadata | undefined>;
  /**
   * What each door request of this turn asked for (SHA-256 of the tool name and canonical arguments), by the call id the harness
   * gave it. A call id that ever asks for something else does not identify requests: `reused` is set and from then on no request
   * of this turn is taken for a replay.
   */
  readonly identities: { readonly asked: Map<string, string>; reused: boolean };
  /** Successful chat pushes from message_dan, recorded by the wake itself. */
  readonly pushes: { count: number };
  /** MCP requests entered and replies ready, including discovery, replays and refusals that produce no tool result. */
  readonly requests: { count: number; completed: number };
  /**
   * Told when this server starts and finishes running a `find_tools` or `call_tool` request of the turn, so a caller that shows
   * work (the voice orb) sees the real call, not a guess. `id` is opaque and pairs the two. Set by the gateway only for a caller
   * that asked; it must not throw or wait.
   */
  onToolRun?: (state: 'started' | 'finished', id: string) => void;
  /** Live speech provenance only. Independent of audit storage, reply delivery and cancellation. */
  onIncompleteCalendarBatch?: () => void;
  /** Called once per dispatched batch. The returned observer ends the pending interval at the provider outcome. */
  onCalendarBatchDispatch?: () => (confirmed: boolean) => void;
  /** Told whenever the MCP server records a structured tool outcome on this turn. Must not throw or wait. */
  onWriteOutcome?: (outcome: PiTurnWriteOutcome) => void;
  /** The language of the owner's words this turn, for the fixed words of a read's readout. Unset means English. Set by the gateway. */
  language?: 'da' | 'en';
}

export interface PiTurnRegistry {
  open(input: Omit<PiTurnGrant, 'calendarDiscovery' | 'turn' | 'discovered' | 'results' | 'writeOutcomes' | 'receipts' | 'unreceipted' | 'remote' | 'azure' | 'actions' | 'actionRuns' | 'remoteTools' | 'identities' | 'pushes' | 'requests'>): PiTurnGrant;
  resolve(turn: unknown): PiTurnGrant | undefined;
  resolveActivation(id: unknown): PiTurnGrant | undefined;
  /** The live grant of a brain wake, by run id. Brain-only tools prove they run inside a real wake with it. */
  findBrain(runId: unknown): PiTurnGrant | undefined;
  close(turn: string): void;
  readonly size: number;
}

export const piTurnPattern = /^jt-[A-Za-z0-9_-]{22}$/u;
const maxOpenTurns = 8;

/**
 * Notes what a door request asks for under the call id the harness gave it, and says whether a repeat of that call id can be taken
 * for a replay in this turn. It cannot without a call id, and it cannot once a call id has asked for something else: then call ids do
 * not identify requests, and the safe answer is to run every request. This only catches a call id reused for different requests;
 * one reused for identical requests looks exactly like a replay, so recognition rests on the harness's call ids being unique.
 */
export function noteRequest(grant: PiTurnGrant, identity: string | undefined, asked: string): PiReplayCheck {
  if (identity === undefined) return 'no_id';
  const earlier = grant.identities.asked.get(identity);
  if (earlier === undefined) grant.identities.asked.set(identity, asked);
  else if (earlier !== asked) grant.identities.reused = true;
  return grant.identities.reused ? 'id_reused' : 'on';
}

// Hosted MCP arrives on a different async chain. Keep the originating authority off the
// serializable grant and bind every await (including a retry) to that same worker.
const wakeWorkers = new WeakMap<PiTurnGrant, NonNullable<ReturnType<typeof currentPiWorker>>>();

export function withGrantWorker<T>(grant: PiTurnGrant | undefined, dispatch: () => T): T {
  const worker = grant && wakeWorkers.get(grant);
  return worker ? piWorker.run(worker, dispatch) : piWorker.exit(dispatch);
}

export function createPiTurnRegistry(): PiTurnRegistry {
  const grants = new Map<string, PiTurnGrant>();
  return {
    open(input) {
      // One owner, one live conversation: a runaway caller cannot pile up authority.
      if (grants.size >= maxOpenTurns) throw new Error('Too many open PI turns');
      const turn = `jt-${randomBytes(16).toString('base64url')}`;
      const grant: PiTurnGrant = {
        ...input, turn, calendarDiscovery: calendarDiscovery.getStore() ?? {}, discovered: new Set(), results: [], writeOutcomes: [], receipts: [], unreceipted: [], remote: { unverified: 0 },
        azure: { catalogue: 'not_searched', attempts: 0, undiscoveredRefusals: 0 },
        actions: { count: 0 }, actionRuns: [], remoteTools: new Map(), identities: { asked: new Map(), reused: false },
        pushes: { count: 0 }, requests: { count: 0, completed: 0 },
      };
      const worker = input.brain && currentPiWorker();
      if (worker) {
        if (worker.owner.toLowerCase() !== grant.ownerObjectId.toLowerCase()) throw new Error('PI worker owner mismatch');
        wakeWorkers.set(grant, worker);
      }
      grants.set(turn, grant);
      return grant;
    },
    resolve(turn) {
      if (typeof turn !== 'string' || !piTurnPattern.test(turn)) return undefined;
      const grant = grants.get(turn);
      return grant && !grant.signal.aborted ? grant : undefined;
    },
    resolveActivation(id) {
      if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/iu.test(id)) return undefined;
      for (const grant of grants.values()) {
        if (grant.activation?.id === id && !grant.signal.aborted) return grant;
      }
      return undefined;
    },
    findBrain(runId) {
      if (typeof runId !== 'string') return undefined;
      for (const grant of grants.values()) if (grant.brain?.runId === runId && !grant.signal.aborted) return grant;
      return undefined;
    },
    close(turn) { grants.delete(turn); },
    get size() { return grants.size; },
  };
}
