import type { MailSnapshot } from '../google/mail-selection.js';
import type { BriefingTurn } from '../home/briefing.js';
import type { WindowsTurnOrigin } from '../core/windows-origin.js';

/*
 * The Voice execution boundary. A Voice model (Realtime today, any other family later) asks Jarvis to act by naming one of the
 * tools below; its adapter verifies Dan's own words, builds a VoiceToolRequest and hands it to a VoiceToolExecutor
 * (tool-execution.ts). Everything after that (once-per-utterance ownership, the Windows fast path, PI with its
 * iPhone/Windows/CarPlay routing, UI navigation, draft-save settlement) is the same for every family. What comes back is the
 * result to hand to the model, or "abandoned": the identity the request was issued under (interruption, supersession, session
 * end) is gone, so nothing may be handed off. A call that cannot run, whether its arguments are malformed or the tool is not
 * offered, is answered with a refusal under its own identity (`refuseVoiceToolCall`) and never dispatched. The identity is the
 * provider's call id plus the response id and the outer delegation id when it supplies them; each result carries it back. Wire
 * formats, audio, response scheduling and the provider's own call framing stay
 * in the adapter. This file holds no runtime dependencies (only two pure helpers) so any adapter can import it.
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
 * How a tool call is named. The call identity is the provider's and is what the result is handed back under. A response identity
 * and an outer delegation identity ride along when the provider supplies them (a Live-family model wraps its calls in a delegation);
 * neither replaces the call identity, and none is ever invented.
 */
export interface VoiceToolIdentity {
  readonly callId: string;
  readonly responseId?: string;
  readonly delegationId?: string;
}

/** One tool call from a Voice model after the adapter verified the owner's own words. Nothing here names a provider or transport. */
export interface VoiceToolRequest extends VoiceToolIdentity {
  readonly tool: VoiceServerToolName;
  /** The spoken utterance. Once-per-turn ownership (PI, Windows, UI navigation) is keyed by it, so a resumed call never runs twice. */
  readonly turnId: string;
  /** Dan's own final words, never the model's paraphrase and never partial text. */
  readonly text: string;
  /** The stored owner message of this utterance. */
  readonly messageId: string;
  readonly sessionId: string;
  readonly carPlay: boolean;
  readonly typed: boolean;
  readonly mail?: MailSnapshot;
  /** Set only when the surface is an authenticated Windows session; its absence is what routes a turn to an iPhone. */
  readonly windowsOrigin?: WindowsTurnOrigin;
}

/** A request with the adapter's liveness view of it. */
export interface VoiceToolRun {
  readonly request: VoiceToolRequest;
  /** Cancels this request's own work when the adapter supersedes it. */
  readonly signal: AbortSignal;
  /** False once the identity the request was issued under is gone; a result must then not be handed off. */
  isCurrent(): boolean;
  /** Called exactly where an effect may first exist, so an interruption after it is reported as uncertain, never as "not started". */
  dispatched(): void;
  /**
   * The adapter session's Home briefing step, run at the point of the PI turn where it has always run.
   * Resolves the turn's briefing, or 'abandon' when the adapter has ended the turn itself.
   */
  resolveBriefing?(signal: AbortSignal): Promise<BriefingTurn | 'abandon'>;
}

export type VoiceToolOutput = Readonly<Record<string, unknown>>;

export interface VoiceToolOutputSettlement {
  readonly status: 'output';
  /** The identity the request carried, so the result is handed back under the provider's own call, response and delegation. */
  readonly identity: VoiceToolIdentity;
  readonly output: VoiceToolOutput;
  /** A visual on Dan's screen was the whole answer, so the model has nothing to say. */
  readonly visualAnswer: boolean;
}

export type VoiceToolSettlement = VoiceToolOutputSettlement | { readonly status: 'abandoned' };

export interface VoiceToolExecutor {
  execute(run: VoiceToolRun): Promise<VoiceToolSettlement>;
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
    status: 'output',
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
