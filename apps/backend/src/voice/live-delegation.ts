import { completedFunctionCallEntry, type CompletedResponseFunctionCallEntry } from './realtime-protocol.js';
import {
  isVoiceServerToolName,
  refuseVoiceToolCall,
  voiceToolIdentityMatches,
  type VoiceToolExecutor,
  type VoiceToolIdentity,
  type VoiceToolOutput,
  type VoiceToolRequest,
} from './tool-contract.js';
import { MIXED_OR_MULTIPLE_TOOL_REFUSAL, planVoiceToolBatch, serializeAskJarvis, type AskJarvisLaneOptions } from './tool-policy.js';

/*
 * Foundry GPT-Live (Azure) to the Voice execution boundary. Offline and unwired: no socket, no session config, no model. It
 * reads the documented Responses-delegation events of Microsoft Learn "Delegate work in GPT-Live" (2026-12-16), hands the
 * completed nested function calls of a segment to the same executor Realtime uses once the set is closed, and builds the frames
 * that answer them. Realtime's own path (relay.ts) is untouched. Azure only: direct OpenAI differs and is not read here.
 *
 * What is an actionable signal: only `session.delegation.created` (registers a delegation) and a `response.event` envelope whose
 * nested `response.output_item.done` carries a `function_call`. A client delegation names no call, so it is never dispatched and
 * never answered with a `function_call_output`. A transcript fragment, a text delta or a top-level `response.*` is never a call
 * and is never matched on its words. The outer `delegation_id`, the call's `call_id` and the delegation's `response_id` stay three
 * separate identities (tool-contract.ts): a result is addressed by `call_id`, commentary by the outer `delegation_id`.
 *
 * Unverified assumptions, each isolated at the place it is used (tagged `Gn` in the code) so a real capture decides it:
 *  G1 Dan's own final words. Live gives no association between a delegation or a call and a final owner utterance (client
 *     delegation carries no task text, `offset_ms` is not documented to share the transcript timeline). `resolveOwnerWords` is
 *     the port; this module never derives it and never uses the model's `request` argument as Dan's words.
 *  G2 `response.create` names no delegation and no response, so which backend response it continues is undocumented.
 *     `continuation` chooses: 'session' (default, the documented reading: every pending result is in) or 'delegation'.
 *  G3 A call set is taken as closed by the nested `response.completed` of its segment, as Realtime's `response.done` closes its
 *     batch. No call is dispatched before then, so a mixed or multiple set is refused whole before any side effect, with the
 *     same wording Realtime gives (tool-policy.ts), and parallel calls all get their result before the one continue. If the
 *     provider does not emit it before it waits for results, the calls stay held and the delegation awaits: `snapshot()` shows
 *     `heldCallIds`. There is no timer, so nothing is ever dispatched on a guess that a set is complete.
 *  G4 No cancel-delegation event exists. A superseded call is answered with a cancelled output (so it is not left missing).
 *     `afterSupersede` isolates what happens next: 'withhold' (default, as Realtime after an interruption) never continues that
 *     delegation and gives it no commentary; 'resume' continues it once its calls are answered so the model can say so. What the
 *     backend does with either is unknown.
 *  G5 Commentary is documented for a client delegation only; here it is also accepted for a Responses delegation.
 *  G6 Event order. A call may arrive for a delegation never seen: it is accepted without a response id (never invented).
 *  G7 A visual-only answer cannot stay silent at the protocol: the backend must still be continued.
 *  G8 Video is not modelled; this adapter is media-agnostic.
 *  G9 Independent request or supersession. Live names no relation between a new delegation and one still running. Two
 *     delegations are independent by structure (their own delegation ids and, from G1, their own owner turns): a new request
 *     never aborts a running one, and `ask_jarvis` calls of different delegations are queued behind one another (PI runs one turn
 *     at a time), not refused or replaced. Supersession is only an explicit `supersede()` by the host, with no classifier,
 *     keyword or timer here. Which host signal calls it (Dan's barge-in, a stop, the session ending) is the host's; that Live lets
 *     the host see Dan's barge-in while a delegation runs is itself unverified.
 *  G10 Urgent input. `receive()` never awaits tool work, so an `ended` event, `supersede()` or `close()` acts in the same tick
 *     however slow a read is: each stopped call is answered at once and its late result is dropped (withheld, never stored,
 *     never spoken). What still waits, and why: (a) a new `ask_jarvis`, whether an unrelated request or Dan's steering words
 *     arriving as a new delegation, queues behind a running one because PI holds one turn per session, and this module cannot
 *     tell steering from a new request without a relatedness decision it must not make; steering a running turn belongs to the
 *     shared task-steering owner. (b) After a stop, the next request waits for the stopped work to unwind unless `freeLaneOn` is
 *     'aborted'. (c) The model voices a quick result only at a `response.create`; under G2's default that waits for every other
 *     result owed, so a quick tool's answer sits behind a slow read unless `continuation` is 'delegation'. (d) `resolveOwnerWords`
 *     and the executor's own pre-dispatch captures (Windows screen, iPhone vision, briefing) are the host's and are abortable
 *     only if the host honours the signal.
 *  G11 Side tools. The host may name a few Live-only function tools (`LiveDelegationAdapterOptions.sideTools`) that never reach
 *     the executor: they are answered here, in the same call set, under the same call id and continuation. They are not Voice
 *     tools (`VoiceServerToolName` is unchanged), a call set still refuses a mixed or multiple batch of Voice tools only, and a side
 *     tool never starts work that outlives the session (`executing` stays false, so `detach` stops it). A side tool reads its own
 *     arguments from the call (the one place a call carries data beyond `request`), and it takes Dan's words only from
 *     `resolveOwnerWords`, and only when it says it needs them. It is told what the host saw the moment its call ARRIVED
 *     (`arrive`), not when the set closed, so a report can be matched to the scene it was made in.
 */

export type LiveFrame = Readonly<Record<string, unknown>>;

export type LiveIgnoredReason =
  | 'not_delegation_event'
  | 'malformed'
  | 'not_a_tool_call'
  | 'unaddressable_call'
  | 'not_actionable'
  | 'client_delegation_has_no_tool_calls'
  | 'delegation_ended'
  | 'duplicate_call'
  | 'adapter_closed';

export type LiveDelegationSignal =
  | { readonly kind: 'delegation'; readonly delegationId: string; readonly target: 'client' | 'responses'; readonly responseId?: string }
  | {
    readonly kind: 'tool_call';
    readonly delegationId: string;
    readonly call: CompletedResponseFunctionCallEntry;
    /** The call's own `arguments` string as the provider sent it, for a side tool whose arguments are not a `request` (G11). */
    readonly argumentsText?: string;
  }
  | { readonly kind: 'call_set_closed'; readonly delegationId: string }
  | { readonly kind: 'ended'; readonly delegationId: string; readonly reason: string }
  | { readonly kind: 'ignored'; readonly reason: LiveIgnoredReason };

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
// Nested events that end a delegation's backend response without a result to hand on.
const ENDING_EVENTS: ReadonlySet<string> = new Set(['response.failed', 'response.incomplete', 'error']);

const ignored = (reason: LiveIgnoredReason): LiveDelegationSignal => ({ kind: 'ignored', reason });
const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const validId = (value: unknown): string | undefined => (typeof value === 'string' && ID_PATTERN.test(value) ? value : undefined);

/** The pure reading of one inbound event. It matches on structure and event types only, never on words. */
export function readLiveDelegationEvent(event: Record<string, unknown>): LiveDelegationSignal {
  if (event.type === 'session.delegation.created') {
    const delegation = record(event.delegation);
    const delegationId = validId(delegation?.id);
    const target = delegation?.target;
    if (!delegation || !delegationId || (target !== 'client' && target !== 'responses')) return ignored('malformed');
    const responseId = validId(delegation.response_id);
    return { kind: 'delegation', delegationId, target, ...(responseId ? { responseId } : {}) };
  }
  if (event.type !== 'response.event') return ignored('not_delegation_event');
  const delegationId = validId(event.delegation_id);
  const nested = record(event.event);
  if (!delegationId || !nested || typeof nested.type !== 'string') return ignored('malformed');
  if (nested.type === 'response.output_item.done') {
    const call = completedFunctionCallEntry(nested.item);
    if (call) {
      const argumentsText = record(nested.item)?.arguments;
      return { kind: 'tool_call', delegationId, call, ...(typeof argumentsText === 'string' ? { argumentsText } : {}) };
    }
    return ignored(record(nested.item)?.type === 'function_call' ? 'unaddressable_call' : 'not_a_tool_call');
  }
  if (nested.type === 'response.completed') return { kind: 'call_set_closed', delegationId };
  if (ENDING_EVENTS.has(nested.type)) return { kind: 'ended', delegationId, reason: nested.type };
  return ignored('not_actionable');
}

/** What the adapter's host must supply for a call: Dan's own words and where they came from (G1). */
export type LiveOwnerWords = Omit<VoiceToolRequest, keyof VoiceToolIdentity | 'tool'>;

/**
 * The host's answer to "whose words are these?". It is a transport state between the host and this adapter, never a tool result:
 * it has no `status`, because a `status` is what the tool-conformance scan and `classifyResultStatus` hold to a tool outcome, and
 * `final` is not one. What Dan hears or the model reads comes from the `VoiceToolOutput` the adapter answers with.
 */
export type LiveOwnerWordsResult =
  | { readonly kind: 'final'; readonly words: LiveOwnerWords }
  /** Dan said "Stop" after the request: nothing of it runs and the delegation is not continued. */
  | { readonly kind: 'stopped' }
  /** The call may come from the model reading a typed answer, with no new spoken words. */
  | { readonly kind: 'typed_answer' }
  /** No spoken request is associated with the call. */
  | { readonly kind: 'uncorrelated' }
  /** Those words already went with an earlier request; `by` names the delegations that got them. */
  | { readonly kind: 'taken'; readonly by: readonly string[] }
  /** An utterance exists but no final words; `recognitionDown` when speech recognition itself is unavailable. */
  | { readonly kind: 'unavailable'; readonly recognitionDown: boolean };

export interface LiveToolCall {
  readonly identity: VoiceToolIdentity & { readonly delegationId: string };
  readonly tool: string;
}

/** What a side tool is given when its call runs (G11). */
export interface LiveSideToolRun {
  readonly identity: VoiceToolIdentity & { readonly delegationId: string };
  /** The call's own JSON arguments, an object. */
  readonly arguments: Readonly<Record<string, unknown>>;
  /** What `arrive` returned when the call arrived. */
  readonly arrived: unknown;
  /** Dan's verified words, only when the tool said it needs them. */
  readonly owner?: LiveOwnerWords;
  readonly signal: AbortSignal;
  /** False once the call was answered, stopped or its session ended. */
  readonly isCurrent: () => boolean;
  /** Says the tool is about to act outside the adapter, so a stop after it is answered as an uncertain effect. */
  readonly dispatched: () => void;
}

/**
 * A Live-only function tool answered by the host and never by the Voice executor (G11). The adapter parses the arguments, takes
 * Dan's words only when `needsOwnerWords` and never invents a request for a tool that has none.
 */
export interface LiveSideTool {
  readonly name: string;
  readonly needsOwnerWords: boolean;
  /** Read synchronously when the call arrives, before the call set closes. A throw is treated as nothing seen. */
  readonly arrive?: (identity: VoiceToolIdentity & { readonly delegationId: string }, args: Readonly<Record<string, unknown>>) => unknown;
  readonly run: (input: LiveSideToolRun) => Promise<VoiceToolOutput> | VoiceToolOutput;
}

export interface LiveDelegationAdapterOptions {
  readonly executor: VoiceToolExecutor;
  readonly send: (frame: LiveFrame) => void;
  /** G1. Never given the model's paraphrase of the request. */
  readonly resolveOwnerWords: (call: LiveToolCall, signal: AbortSignal) => Promise<LiveOwnerWordsResult> | LiveOwnerWordsResult;
  /** G11: Live-only tools the host answers itself. A name that is a Voice tool is refused at construction. */
  readonly sideTools?: readonly LiveSideTool[];
  /** G2. */
  readonly continuation?: 'session' | 'delegation';
  /** G4: what follows a superseded call's cancelled output. 'withhold' (default) never continues that delegation. */
  readonly afterSupersede?: 'withhold' | 'resume';
  /**
   * G9: `ask_jarvis` runs one at a time behind the executor (default true), because PI holds one turn per session and a second
   * would replace the first. Set false only when the executor already does it.
   */
  readonly serializeAskJarvis?: boolean;
  /**
   * G10: what frees the `ask_jarvis` lane for the next request once the running one is stopped. 'settled' (default) waits for its
   * work to end; 'aborted' frees the lane at the stop, so Dan's next request does not wait for work that is slow to honour it.
   */
  readonly freeLaneOn?: AskJarvisLaneOptions['freeLaneOn'];
  /**
   * Stops work the executor cannot stop on its own (PI, Windows control), as relay.ts does through its own handles. Called only
   * for a call that was dispatched, with its tool, so stopping `ask_jarvis` never reaches another kind of work.
   */
  readonly stopRunningWork?: (identity: VoiceToolIdentity, tool: string) => void;
  readonly onError?: (error: unknown, identity: VoiceToolIdentity) => void;
  /**
   * A call kept running by `detach` has finished. Its output is handed here and never sent: the Foundry session it was asked in
   * is gone, and a new one has no memory of its call id.
   */
  readonly onDetached?: (identity: VoiceToolIdentity & { readonly delegationId: string }, tool: string, output: VoiceToolOutput) => void;
  /** Adds an `event_id` to every frame this adapter sends; omitted when absent, as Realtime's frames are. */
  readonly eventId?: () => string;
}

/** A call that outlived its session. Only `stop` acts on it; the adapter sends nothing for it any more. */
export interface LiveDetachedCall {
  readonly identity: VoiceToolIdentity & { readonly delegationId: string };
  readonly tool: string;
  /** Aborts it and stops its running work. False when it had already finished or been stopped. Its late result is dropped. */
  stop(): boolean;
}

export interface LiveDelegationSnapshot {
  readonly delegationId: string;
  /** Undefined when a call arrived for a delegation whose `session.delegation.created` was never seen (G6). */
  readonly target: 'client' | 'responses' | undefined;
  readonly responseId?: string;
  readonly pendingCallIds: readonly string[];
  /** Calls received and not yet run because their call set is not closed (G3). Stuck here is the provider not closing it. */
  readonly heldCallIds: readonly string[];
  /** Results sent and not yet continued. Stuck here with `callSetClosed` false is G3. */
  readonly answered: number;
  readonly callSetClosed: boolean;
  readonly withheld: boolean;
  readonly ended: boolean;
}

export interface LiveDelegationAdapter {
  /** Reads one provider event, acts on an actionable call and returns what it was. */
  receive(event: Record<string, unknown>): LiveDelegationSignal;
  /** Speech (`spoken`) or quiet context under the delegation's own id. False when it was not sent. */
  commentary(delegationId: string, content: string, mode?: 'spoken' | 'quiet'): boolean;
  /** Stops the calls of one delegation, or of every delegation without a target. Others are left alone. Returns the call ids. */
  supersede(target?: { readonly delegationId: string }): readonly string[];
  snapshot(): readonly LiveDelegationSnapshot[];
  /** Resolves when every call being handled has been answered or dropped. */
  idle(): Promise<void>;
  /** Session end: nothing more is handed on, and every unfinished call is stopped. */
  close(): void;
  /**
   * Session end that keeps work. A call whose words were verified and which reached the executor stays running when `keep` says
   * so; its output goes to `onDetached`, never to the session. Every other call is stopped as `close` stops it: a call still
   * waiting for its call set or for Dan's words never started, so there is nothing to keep.
   */
  detach(keep: (identity: VoiceToolIdentity & { readonly delegationId: string }, tool: string) => boolean): readonly LiveDetachedCall[];
}

// Live only. The model must not fill the air after the typed answer, so this never asks for a repeat on its own.
const TYPED_ANSWER: VoiceToolOutput = {
  ok: false,
  status: 'typed_answer_only',
  doNotRetry: true,
  message: 'Nothing was run: the typed message is already answered. Add nothing to that answer. Only if Dan also asked aloud for something that is not done, ask him to say it again.',
};
// The same refusals Realtime gives (relay.ts), so the model hears one wording on both families.
const UNCORRELATED: VoiceToolOutput = {
  ok: false,
  status: 'uncorrelated_turn',
  message: 'No spoken request was associated with that tool call. Please repeat what you wanted.',
};

type EarlierStatus = 'pending' | 'completed' | 'failed' | 'stopped';
// What the model is told when a call's words went with an earlier request. The words never run again by themselves.
const TAKEN_PENDING = 'Dan\'s words for this call went with an earlier request that has not finished. Nothing more is run for them. Do not say it is done: wait for that result, and do not ask Dan to repeat them.';
const TAKEN_COMPLETED = 'Dan\'s words for this call went with an earlier request, which has returned its result. Do not run them again. Say only what that result confirms: anything it leaves out is not confirmed, and a question in it still needs Dan\'s answer.';
const TAKEN_UNKNOWN = 'Dan\'s words for this call went with an earlier request and what became of it is not known. Do not say it was done. Do not run them again yourself.';
const takenUnfinished = (status: 'failed' | 'stopped', mayHaveRun: boolean): string => {
  const ended = status === 'failed' ? 'that failed' : 'that was stopped';
  return mayHaveRun
    ? `Dan's words for this call went with an earlier request ${ended}. Some of it may already have happened, so say neither that it was done nor that nothing was. Tell Dan ${status === 'failed' ? 'it did not complete' : 'it was stopped'} and to check before asking again. Do not run them again yourself.`
    : `Dan's words for this call went with an earlier request ${ended} before anything was started, so nothing was done for them. Tell Dan, who can ask again. Do not run them yourself.`;
};
const unavailableWords = (recognitionDown: boolean): VoiceToolOutput => (recognitionDown
  ? {
    ok: false,
    status: 'transcription_unavailable',
    unavailable: true,
    doNotRetry: true,
    actionTaken: false,
    message: 'Speech recognition is unavailable, so nothing was done. Tell Dan plainly that you could not act on his request. Do not say it was done.',
  }
  : {
    ok: false,
    status: 'transcription_unavailable',
    message: 'I did not capture your spoken words clearly enough to run that. Please say it again.',
  });
const cancelledBeforeDispatch: VoiceToolOutput = {
  ok: false,
  status: 'cancelled_before_dispatch',
  interrupted: true,
  message: 'Cancelled by owner interruption before execution started.',
};
const interruptedAfterDispatch: VoiceToolOutput = {
  ok: false,
  status: 'interrupted_after_dispatch',
  interrupted: true,
  uncertainEffect: true,
  message: 'Interrupted after the request was dispatched; an effect may already have been sent. Do not retry automatically.',
};

interface DelegationState {
  readonly id: string;
  target: 'client' | 'responses' | undefined;
  responseId: string | undefined;
  readonly pending: Set<string>;
  /** Calls of the current segment, run or refused together when it closes (G3). */
  held: Array<{ readonly slot: CallSlot; readonly call: CompletedResponseFunctionCallEntry }>;
  answered: number;
  callSetClosed: boolean;
  withheld: boolean;
  ended: boolean;
}

interface CallSlot {
  readonly identity: VoiceToolIdentity & { readonly delegationId: string };
  readonly tool: string;
  readonly controller: AbortController;
  readonly delegation: DelegationState;
  dispatched: boolean;
  settled: boolean;
  /** Dan's words were verified and the call was handed to the executor (it may still be queued in the lane). */
  executing: boolean;
  /** Kept running past the session by `detach`. */
  detached: boolean;
  /** Asked for Dan's words and was not turned away, so its outcome speaks for any words it took. */
  tookWords: boolean;
  /** The output it was answered with; absent when its response ended first. */
  result?: VoiceToolOutput;
  /** Set for a call of a side tool (G11): its arguments and what the host saw when the call arrived. */
  readonly side?: { readonly tool: LiveSideTool; readonly args: Readonly<Record<string, unknown>> | undefined; readonly arrived: unknown };
}

const earlierStatus = (slot: CallSlot): EarlierStatus => {
  if (!slot.settled) return 'pending';
  const result = slot.result;
  // Settled with no result is work that went with its ended response.
  if (!result || result.interrupted === true || result.outcome === 'cancelled' || result.outcome === 'superseded') return 'stopped';
  // A failed turn whose changes were all verified has done what was asked, so a repeat of its words is not run again.
  return result.ok === true || result.changeConfirmed === true ? 'completed' : 'failed';
};

/** The answer to a call whose words the calls in `took` were given. */
const takenAnswer = (took: readonly CallSlot[]): VoiceToolOutput => {
  // A resumed response's call that was refused before it started says nothing about the one that ran.
  const ran = took.filter(slot => slot.dispatched || !slot.settled || slot.result?.ok === true);
  const slots = ran.length > 0 ? ran : took;
  const statuses = slots.map(earlierStatus);
  const status = (['pending', 'failed', 'stopped', 'completed'] as const).find(candidate => statuses.includes(candidate));
  const mayHaveRun = slots.some(slot => slot.dispatched || slot.result?.ok === true);
  const outcomeUnknown = status === 'completed'
    ? slots.some(slot => slot.result?.uncertainEffect === true)
    : status === undefined || status === 'pending' || mayHaveRun;
  return {
    ok: false,
    status: 'already_executed',
    doNotRetry: true,
    ...(status ? { earlierStatus: status } : {}),
    ...(outcomeUnknown ? { outcomeUnknown: true } : {}),
    message: status === undefined ? TAKEN_UNKNOWN
      : status === 'pending' ? TAKEN_PENDING
        : status === 'completed' ? TAKEN_COMPLETED
          : takenUnfinished(status, mayHaveRun),
  };
};

const parseObject = (text: string | undefined): Readonly<Record<string, unknown>> | undefined => {
  if (text === undefined) return undefined;
  try {
    return record(JSON.parse(text));
  } catch {
    return undefined;
  }
};

export function createLiveDelegationAdapter(options: LiveDelegationAdapterOptions): LiveDelegationAdapter {
  const sideTools = new Map<string, LiveSideTool>();
  for (const tool of options.sideTools ?? []) {
    if (isVoiceServerToolName(tool.name) || sideTools.has(tool.name)) throw new Error('live_side_tool_name_invalid');
    sideTools.set(tool.name, tool);
  }
  const delegations = new Map<string, DelegationState>();
  const calls = new Map<string, CallSlot>();
  const inFlight = new Set<Promise<void>>();
  const executor = options.serializeAskJarvis === false
    ? options.executor
    : serializeAskJarvis(options.executor, options.freeLaneOn ? { freeLaneOn: options.freeLaneOn } : {});
  let closed = false;

  const send = (frame: Record<string, unknown>) => options.send({ ...(options.eventId ? { event_id: options.eventId() } : {}), ...frame });

  const delegationFor = (id: string): DelegationState => {
    let delegation = delegations.get(id);
    if (!delegation) {
      delegation = { id, target: undefined, responseId: undefined, pending: new Set(), held: [], answered: 0, callSetClosed: false, withheld: false, ended: false };
      delegations.set(id, delegation);
    }
    return delegation;
  };

  const maybeContinue = () => {
    const ready = [...delegations.values()].filter(d =>
      d.target !== 'client' && d.callSetClosed && d.pending.size === 0 && d.answered > 0 && !d.withheld && !d.ended);
    if (ready.length === 0) return;
    // UNVERIFIED(G2): `response.create` names no delegation, so by default nothing is continued while any result is still owed.
    const scope = options.continuation ?? 'session';
    if (scope === 'session' && [...delegations.values()].some(d => !d.ended && d.pending.size > 0)) return;
    for (const batch of scope === 'session' ? [ready] : ready.map(d => [d])) {
      send({ type: 'response.create' });
      for (const d of batch) { d.callSetClosed = false; d.answered = 0; }
    }
  };

  const answer = (slot: CallSlot, payload: VoiceToolOutput, resume = true) => {
    if (slot.settled) return;
    if (closed) {
      // A detached call's one and only hand-off; any other call of a closed session says nothing.
      if (!slot.detached) return;
      slot.settled = true;
      options.onDetached?.(slot.identity, slot.tool, payload);
      return;
    }
    slot.settled = true;
    slot.result = payload;
    slot.delegation.pending.delete(slot.identity.callId);
    slot.delegation.answered += 1;
    send({
      type: 'response.item.create',
      item: { type: 'function_call_output', call_id: slot.identity.callId, output: JSON.stringify(payload) },
    });
    if (resume) maybeContinue();
  };

  const answerStopped = (slot: CallSlot) => answer(slot, slot.dispatched ? interruptedAfterDispatch : cancelledBeforeDispatch, false);

  const ownerWords = async (slot: CallSlot, tool: string): Promise<LiveOwnerWordsResult> => {
    slot.tookWords = true;
    const owner = await options.resolveOwnerWords({ identity: slot.identity, tool }, slot.controller.signal);
    if (owner.kind !== 'final') slot.tookWords = false;
    return owner;
  };
  const taken = (by: readonly string[]) => takenAnswer([...calls.values()].filter(slot => slot.tookWords && by.includes(slot.identity.delegationId)));
  const answerAfterStop = (slot: CallSlot) => {
    slot.delegation.withheld = true;
    answer(slot, cancelledBeforeDispatch);
  };

  const stop = (slot: CallSlot) => {
    slot.controller.abort();
    if (slot.dispatched) options.stopRunningWork?.(slot.identity, slot.tool);
  };

  /** A side tool call (G11): arguments parsed on arrival, Dan's words only when it needs them, answered in the same call set. */
  const handleSide = async (slot: CallSlot, side: NonNullable<CallSlot['side']>) => {
    try {
      if (!side.args) return answer(slot, refuseVoiceToolCall({ ...slot.identity, name: slot.tool }, 'invalid_arguments').output);
      let owner: LiveOwnerWords | undefined;
      if (side.tool.needsOwnerWords) {
        const resolved = await ownerWords(slot, slot.tool);
        if (slot.settled) return;
        if (resolved.kind === 'stopped') return answerAfterStop(slot);
        if (resolved.kind === 'typed_answer') return answer(slot, TYPED_ANSWER);
        if (resolved.kind === 'uncorrelated') return answer(slot, UNCORRELATED);
        if (resolved.kind === 'taken') return answer(slot, taken(resolved.by));
        if (resolved.kind === 'unavailable') return answer(slot, unavailableWords(resolved.recognitionDown));
        owner = resolved.words;
      }
      const output = await side.tool.run({
        identity: slot.identity,
        arguments: side.args,
        arrived: side.arrived,
        ...(owner ? { owner } : {}),
        signal: slot.controller.signal,
        isCurrent: () => !slot.settled && !slot.controller.signal.aborted,
        dispatched: () => { slot.dispatched = true; },
      });
      answer(slot, output);
    } catch (error) {
      options.onError?.(error, slot.identity);
      answer(slot, {
        ok: false,
        status: 'failed',
        ...(slot.dispatched ? { uncertainEffect: true, doNotRetry: true } : {}),
        message: 'The action did not complete and nothing was confirmed. Do not say it was done.',
      });
    }
  };

  const handle = async (slot: CallSlot, call: CompletedResponseFunctionCallEntry) => {
    if (slot.side) return handleSide(slot, slot.side);
    try {
      if (!call.valid || !call.requestText) return answer(slot, refuseVoiceToolCall({ ...slot.identity, name: call.name }, 'invalid_arguments').output);
      if (!isVoiceServerToolName(call.name)) return answer(slot, refuseVoiceToolCall({ ...slot.identity, name: call.name }, 'unsupported_tool').output);
      const owner = await ownerWords(slot, call.name);
      if (slot.settled) return;
      if (owner.kind === 'stopped') return answerAfterStop(slot);
      if (owner.kind === 'typed_answer') return answer(slot, TYPED_ANSWER);
      if (owner.kind === 'uncorrelated') return answer(slot, UNCORRELATED);
      if (owner.kind === 'taken') return answer(slot, taken(owner.by));
      if (owner.kind === 'unavailable') return answer(slot, unavailableWords(owner.recognitionDown));
      slot.executing = true;
      const settlement = await executor.execute({
        request: { ...owner.words, tool: call.name, ...slot.identity },
        signal: slot.controller.signal,
        isCurrent: () => !slot.settled && !slot.controller.signal.aborted,
        dispatched: () => { slot.dispatched = true; },
      });
      if (slot.settled) return;
      if (settlement.kind === 'abandoned') {
        slot.delegation.withheld = true;
        return answerStopped(slot);
      }
      if (!voiceToolIdentityMatches(settlement.identity, slot.identity)) throw new Error('voice_tool_identity_mismatch');
      // UNVERIFIED(G7): a visual-only answer still has to continue the backend response, so it cannot stay silent here.
      answer(slot, settlement.output);
    } catch (error) {
      options.onError?.(error, slot.identity);
      answer(slot, {
        ok: false,
        status: 'failed',
        ...(slot.dispatched ? { uncertainEffect: true, doNotRetry: true } : {}),
        message: 'The action did not complete and nothing was confirmed. Do not say it was done.',
      });
    }
  };

  const acceptCall = (delegationId: string, call: CompletedResponseFunctionCallEntry, argumentsText?: string): LiveDelegationSignal | undefined => {
    const delegation = delegationFor(delegationId);
    if (delegation.target === 'client') return ignored('client_delegation_has_no_tool_calls');
    if (delegation.ended) return ignored('delegation_ended');
    if (calls.has(call.callId)) return ignored('duplicate_call');
    // The response id is the delegation's own (`session.delegation.created`); it is never invented for an unseen delegation (G6).
    const identity = {
      callId: call.callId,
      ...(delegation.responseId ? { responseId: delegation.responseId } : {}),
      delegationId,
    };
    const sideTool = sideTools.get(call.name);
    let side: CallSlot['side'];
    if (sideTool) {
      const args = parseObject(argumentsText);
      let arrived: unknown;
      // What the host saw at this moment, read before the call set closes (G11).
      if (args && sideTool.arrive) {
        try { arrived = sideTool.arrive(identity, args); } catch (error) { options.onError?.(error, identity); }
      }
      side = { tool: sideTool, args, arrived };
    }
    const slot: CallSlot = {
      identity,
      tool: call.name,
      controller: new AbortController(),
      delegation,
      dispatched: false,
      settled: false,
      executing: false,
      detached: false,
      tookWords: false,
      ...(side ? { side } : {}),
    };
    calls.set(call.callId, slot);
    delegation.pending.add(call.callId);
    if (delegation.withheld) {
      answerStopped(slot);
      return undefined;
    }
    // G3: nothing runs, not even a refusal, until the segment's whole call set is known.
    delegation.held.push({ slot, call });
    return undefined;
  };

  /** The segment closed: refuse the whole set, or run each call, before any of them has an effect. */
  const releaseHeld = (delegation: DelegationState) => {
    const held = delegation.held.filter(({ slot }) => !slot.settled);
    delegation.held = [];
    if (held.length === 0) return;
    if (planVoiceToolBatch(held.map(({ call }) => call)) === 'refuse_all') {
      for (const { slot } of held) answer(slot, MIXED_OR_MULTIPLE_TOOL_REFUSAL, false);
      return;
    }
    for (const { slot, call } of held) {
      const task: Promise<void> = handle(slot, call).finally(() => inFlight.delete(task));
      inFlight.add(task);
    }
  };

  const detach: LiveDelegationAdapter['detach'] = keep => {
    closed = true;
    const kept: LiveDetachedCall[] = [];
    for (const slot of calls.values()) {
      if (slot.settled) continue;
      if (slot.executing && keep(slot.identity, slot.tool)) {
        slot.detached = true;
        kept.push({
          identity: slot.identity,
          tool: slot.tool,
          stop() {
            if (slot.settled) return false;
            slot.settled = true;
            stop(slot);
            return true;
          },
        });
        continue;
      }
      slot.settled = true;
      stop(slot);
    }
    return kept;
  };

  return {
    receive(event) {
      if (closed) return ignored('adapter_closed');
      const signal = readLiveDelegationEvent(event);
      switch (signal.kind) {
        case 'delegation': {
          const delegation = delegationFor(signal.delegationId);
          delegation.target ??= signal.target;
          if (signal.responseId) delegation.responseId ??= signal.responseId;
          return signal;
        }
        case 'tool_call':
          return acceptCall(signal.delegationId, signal.call, signal.argumentsText) ?? signal;
        case 'call_set_closed': {
          // UNVERIFIED(G3).
          const delegation = delegationFor(signal.delegationId);
          delegation.callSetClosed = true;
          releaseHeld(delegation);
          maybeContinue();
          return signal;
        }
        case 'ended': {
          const delegation = delegationFor(signal.delegationId);
          delegation.ended = true;
          delegation.held = [];
          // Nothing is answered to a response that has ended: the work is stopped and its result is never handed on.
          for (const slot of calls.values()) {
            if (slot.delegation !== delegation || slot.settled) continue;
            slot.settled = true;
            stop(slot);
          }
          delegation.pending.clear();
          return signal;
        }
        case 'ignored':
          return signal;
      }
    },

    commentary(delegationId, content, mode = 'spoken') {
      const delegation = delegations.get(delegationId);
      const text = content.trim();
      // A superseded delegation says nothing more (G4); an unknown one is never addressed (G5).
      if (closed || !delegation || delegation.ended || delegation.withheld || !text) return false;
      send({
        type: mode === 'spoken' ? 'session.commentary.append' : 'session.thinking.append',
        delegation_id: delegationId,
        content: text,
      });
      return true;
    },

    supersede(target) {
      // After the session closed a kept call is the owner of its own stop (`LiveDetachedCall.stop`), never this.
      if (closed) return [];
      const affected: string[] = [];
      const resume = options.afterSupersede === 'resume';
      for (const delegation of delegations.values()) {
        if (target && delegation.id !== target.delegationId) continue;
        if (delegation.target !== 'client' && !resume) delegation.withheld = true;
      }
      for (const slot of calls.values()) {
        if (slot.settled || (target && slot.identity.delegationId !== target.delegationId)) continue;
        affected.push(slot.identity.callId);
        stop(slot);
        answerStopped(slot);
      }
      // UNVERIFIED(G4): only here is a stopped delegation handed back to its backend.
      if (resume && affected.length > 0) maybeContinue();
      return affected;
    },

    snapshot() {
      return [...delegations.values()].map(d => ({
        delegationId: d.id,
        target: d.target,
        ...(d.responseId ? { responseId: d.responseId } : {}),
        pendingCallIds: [...d.pending],
        heldCallIds: d.held.filter(({ slot }) => !slot.settled).map(({ slot }) => slot.identity.callId),
        answered: d.answered,
        callSetClosed: d.callSetClosed,
        withheld: d.withheld,
        ended: d.ended,
      }));
    },

    async idle() {
      while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
    },

    close() {
      detach(() => false);
    },

    detach,
  };
}
