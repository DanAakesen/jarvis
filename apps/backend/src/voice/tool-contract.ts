import type { RetainedResult } from '../pi/tool-telling.js';
import type { VisualContext } from '../core/visual-context.js';
import type { MailSnapshot } from '../google/mail-selection.js';
import type { BriefingTurn } from '../home/briefing.js';
import type { WindowsTurnOrigin } from '../core/windows-origin.js';
import type { StopMotion } from '../core/work-context.js';

/*
 * The Voice execution boundary. A Voice model (Realtime today, any other family later) asks Jarvis to act by naming one of the
 * tools below; its adapter verifies Dan's own words, builds a VoiceToolRequest and hands it to a VoiceToolExecutor
 * (tool-execution.ts). Everything after that (one tool kind per utterance, PI and Windows control running at most once per
 * utterance, the Windows fast path, PI with its iPhone/Windows/CarPlay routing, UI navigation, draft-save settlement) is the same
 * for every family. What comes back is the result to hand to the model, or "abandoned": the identity the request was issued under
 * (revocation, a newer turn superseding it, an explicit stop, session end) is gone, so nothing may be handed off. Cutting the
 * audio of a spoken answer is not one of these: it ends permission to play a response, never the authorized job. A call that
 * cannot run, whether its arguments are malformed or the tool is not offered, is answered with a refusal under its own identity
 * (`refuseVoiceToolCall`) and never dispatched. Only an actual structured function call enters here: a bare delegation, a transcript
 * fragment or commentary names no
 * call and is never a request. The identity is the provider's call id plus the response id and the outer delegation id when it
 * supplies them; each result carries it back, and the adapter checks it against the call it is about to answer
 * (`voiceToolIdentityMatches`). The boundary only withholds a stale result; stopping work that is still running (PI, Windows control)
 * is the adapter's, through the handles it already owns. Wire formats, audio, response scheduling and the provider's own call
 * framing stay in the adapter. This file holds no runtime dependencies (only pure helpers) so any adapter can import it.
 */

export const VOICE_TOOL_ASK_JARVIS = 'ask_jarvis';
export const VOICE_TOOL_CONTROL_WINDOWS = 'control_windows';
export const VOICE_TOOL_NAVIGATE_JARVIS_UI = 'navigate_jarvis_ui';
export type VoiceServerToolName =
  | typeof VOICE_TOOL_ASK_JARVIS
  | typeof VOICE_TOOL_CONTROL_WINDOWS
  | typeof VOICE_TOOL_NAVIGATE_JARVIS_UI;

export function isVoiceServerToolName(name: string): name is VoiceServerToolName {
  return name === VOICE_TOOL_ASK_JARVIS || name === VOICE_TOOL_CONTROL_WINDOWS || name === VOICE_TOOL_NAVIGATE_JARVIS_UI;
}

/**
 * How a tool call is named. Only an actual structured function call has an identity: the call identity is the provider's and is
 * what the result is handed back under. A response identity and an outer delegation identity ride along when the provider supplies
 * them (a Live-family model wraps a function call in a Responses delegation); neither replaces the call identity, and none is ever
 * invented.
 *
 * How the providers' ids map onto it. GPT-Live ids are from Microsoft Learn, "Delegate work in GPT-Live" (2026-12-16); no Live
 * adapter exists yet, and Realtime is unchanged.
 * - Realtime (today): `callId` and `responseId` of the function call, no `delegationId`. The result is a `function_call_output`
 *   under `callId`.
 * - GPT-Live Responses delegation: each nested function call is one request. `delegationId` is the outer `delegation_id` of the
 *   `response.event` envelope, `callId` the nested function call's `call_id`, `responseId` the delegation's `response_id`. The
 *   result is a `response.item.create` `function_call_output` under `callId`. One delegation may hold several calls that share a
 *   `delegationId`, or none.
 * - GPT-Live client delegation: not a tool call, and outside this type. A delegation may involve no tool or several, and
 *   `session.delegation.created` names none, so it has no `callId` to take from the delegation id: it is never a request, never
 *   dispatched and never answered with a `function_call_output`. Its commentary and thinking go straight from the adapter to
 *   `session.commentary.append` and `session.thinking.append` under its own `delegation_id`, and never through the executor.
 * A function result is addressed by `callId`. A running lookup's progress note (`VoiceToolRun.progress`) is session-level commentary
 * (`delegation_id` null), because only a client delegation may be named there.
 * `PiVoiceTurn.delegationId` is `delegationId ?? callId`: the `callId` fallback is Realtime's own call correlation (it has no outer
 * delegation, and its PI commentary is never spoken), so a Live adapter must always supply `delegationId` for a call inside one.
 */
export interface VoiceToolIdentity {
  readonly callId: string;
  readonly responseId?: string;
  readonly delegationId?: string;
}

/** One tool call from a Voice model after the adapter verified the owner's own words. Nothing here names a provider or transport. */
export interface VoiceToolRequest extends VoiceToolIdentity {
  readonly tool: VoiceServerToolName;
  /**
   * The spoken utterance. One tool kind may act on it (a second kind is refused), and `ask_jarvis` and `control_windows` run at
   * most once per utterance, so a resumed response with a new call id never repeats them. `navigate_jarvis_ui` may legitimately
   * repeat within its own utterance. For a fresh `ask_jarvis` call in a resume, the adapter names the utterance it answers: Realtime
   * uses Dan's one later ask that was answered without a tool, never ran and came after the last turn that did run, unless its
   * words (or the call's `request`) repeat words already served, ignoring case and sentence punctuation. Otherwise the call keeps
   * the same turn, which this guard then refuses.
   */
  readonly turnId: string;
  /** Dan's own final words, never the model's paraphrase and never partial text. */
  readonly text: string;
  /**
   * Set by an adapter whose `text` can end before Dan's sentence does (GPT-Live's transcript up to the delegation). Read once, as
   * a handed-off control request reaches PI: the sentence with what he has said since, or nothing when there is no more.
   */
  readonly wholeWords?: () => string | undefined;
  /** The stored owner message of this utterance. */
  readonly messageId: string;
  readonly sessionId: string;
  readonly carPlay: boolean;
  readonly typed: boolean;
  readonly mail?: MailSnapshot;
  /** Set only when the surface is an authenticated Windows session; its absence is what routes a turn to an iPhone. */
  readonly windowsOrigin?: WindowsTurnOrigin;
  /**
   * The scroll on the turn's shared tab when Dan began to speak or his typed Send was accepted (`scrollMotionAtCue`), read once by the
   * adapter and never refreshed when the tool runs, so a stop he asks for seconds later answers to that scroll and never a newer one.
   * A `StopMotion` names the scroll; `null` means the tab was known idle (any scroll found later is newer, so it is never stopped);
   * absent means unknown and is never read as `null`. It is passed unchanged as `startWindowsVoiceFastPath`'s `expectedMotion`.
   */
  readonly expectedMotion?: StopMotion | null;
}

/** A request with the adapter's liveness view of it. */
export interface VoiceToolRun {
  readonly request: VoiceToolRequest;
  /**
   * Aborted by the adapter when this request is superseded. It reaches the tools that take a signal (UI navigation, the Windows
   * fast path, screen capture). A PI turn does not take it: the adapter stops that through `piTurns.cancel()`.
   */
  readonly signal: AbortSignal;
  /**
   * False once the authorized job is gone (revoked, superseded by a newer turn, explicitly stopped, session ended); nothing may
   * then be handed off, and nothing new is started. It never depends on whether the response may still be played: an adapter
   * keeps that decision (its audio epoch) apart, so a cut-off answer does not discard a lookup still running.
   */
  isCurrent(): boolean;
  /** Live can receive Stop for this exact call after its work settled, while its answer is still saving. */
  replyStopped?(): boolean;
  /** Reuse the saved typed press's own writer if Live ends before the model returns its booking result. */
  keepTypedBooking?(text: string): Promise<void>;
  /** Called exactly where an effect may first exist, so an interruption after it is reported as uncertain, never as "not started". */
  dispatched(): void;
  /** A control call is going on to PI, so the host may treat it as a lookup from here: stoppable and not cut by talking over Jarvis. */
  handedToPi?(): void;
  /** PI's words before its first tool, for a host that can say them while the work runs. Never part of the answer. */
  progress?(note: string): void;
  /**
   * The adapter session's Home briefing step, run at the point of the PI turn where it has always run.
   * Resolves the turn's briefing, or 'abandon' when the adapter has ended the turn itself.
   */
  resolveBriefing?(signal: AbortSignal): Promise<BriefingTurn | 'abandon'>;
  /**
   * The picture Dan's typed turn was sent with (Live), already captured. It replaces the host's own screen capture for this turn and
   * resolves to an explicit unavailable context, never to a different frame.
   */
  resolveVisual?(signal: AbortSignal): Promise<VisualContext>;
  /**
   * Asked as that picture is handed to the Jarvis turn: what may still be handed, which is unavailable once its share has ended
   * or when the caller withholds it.
   */
  confirmVisual?(context: VisualContext, withheld?: boolean): VisualContext;
}

export type VoiceToolOutput = Readonly<Record<string, unknown>>;

/** `kind` names how the executor settled a call. It is not the tool's own result, which is `output` and carries its own `status`. */
export interface VoiceToolOutputSettlement {
  readonly kind: 'output';
  /** The identity the request carried, so the result is handed back under the provider's own call, response and delegation. */
  readonly identity: VoiceToolIdentity;
  readonly output: VoiceToolOutput;
  /** A visual on Dan's screen was the whole answer, so the model has nothing to say. */
  readonly visualAnswer: boolean;
  /** Internal evidence for History. Never part of the output sent to the model. */
  readonly retainedResult?: RetainedResult;
  /** Server-side evidence that the answer was built from a partially completed booking, independent of provider speech. */
  readonly itemizedBooking?: true;
  /** Present when the PC confirmed every step behind this answer. Never part of the output sent to the model. */
  readonly verifiedAction?: VerifiedPcAction;
  /** Set only on a control call that did nothing and is owed to PI; `handOffToPi` consumes it, so no adapter sends it. */
  readonly handOff?: typeof VOICE_TOOL_ASK_JARVIS;
}

/** What the PC proved it did for one request, from its own receipts. */
export interface VerifiedPcAction {
  /** Apps proven open. */
  readonly apps: readonly string[];
  /** Present only when typing this exact text was the one input of the request, with the application it went into. */
  readonly typed?: { readonly text: string; readonly app: string };
}

export type VoiceToolSettlement = VoiceToolOutputSettlement | { readonly kind: 'abandoned' };

export interface VoiceToolExecutor {
  execute(run: VoiceToolRun): Promise<VoiceToolSettlement>;
  /** Told of a request before a lane makes it wait, so it keeps its place and what it was said about. */
  arrive?(run: VoiceToolRun): void;
}

export type VoiceToolRefusal = 'invalid_arguments' | 'unsupported_tool';

/**
 * The answer to a call that cannot run: arguments the tool does not accept, or a tool Jarvis does not offer. The call still gets
 * its own answer under its own identity, so the model is never left waiting, and nothing is dispatched.
 */
export function refuseVoiceToolCall(
  call: VoiceToolIdentity & { readonly name: string },
  reason: VoiceToolRefusal,
): VoiceToolOutputSettlement {
  return {
    kind: 'output',
    identity: voiceToolIdentity(call),
    output: reason === 'invalid_arguments'
      ? { ok: false, status: 'invalid_arguments', error: `Invalid arguments for voice tool: ${call.name}` }
      : { ok: false, error: `Unsupported voice tool: ${call.name}` },
    visualAnswer: false,
  };
}

export function voiceToolIdentity(source: VoiceToolIdentity): VoiceToolIdentity {
  return {
    callId: source.callId,
    ...(source.responseId ? { responseId: source.responseId } : {}),
    ...(source.delegationId ? { delegationId: source.delegationId } : {}),
  };
}

/** Whether a result names exactly the call, response and delegation the adapter issued the request under. */
export function voiceToolIdentityMatches(result: VoiceToolIdentity, issued: VoiceToolIdentity): boolean {
  const a = voiceToolIdentity(result);
  const b = voiceToolIdentity(issued);
  return a.callId === b.callId && a.responseId === b.responseId && a.delegationId === b.delegationId;
}
