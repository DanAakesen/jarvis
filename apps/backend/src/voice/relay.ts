import { briefingTurn } from '../home/briefing.js';
import { homeBriefingRefSchema, type HomeBriefingRef, type HomeBriefingVoiceStatus, mailSelectionSchema, voiceInputTextMaxChars } from '@jarvis/contracts';
import type { MailSnapshot } from '../google/mail-selection.js';
import { WindowsVoiceVision } from './windows-vision.js';
import {
  createWindowsVoiceControlTiming,
  WINDOWS_VOICE_CONTROL_TIMING_VERSION,
} from './windows-control-timing.js';
import { IphoneVoiceVision, type VoiceFrameCaptioner } from './iphone-vision.js';
import {
  isWindowsClientId,
  isWindowsOriginInput,
  withVoiceTab,
  type WindowsOriginInput,
  type WindowsTurnOrigin,
} from '../core/windows-origin.js';
import type { RequestView, StopMotion } from '../core/work-context.js';
import { createHash, randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import WebSocket, { type RawData } from 'ws';
import type { BackendModule } from '../modules.js';
import type { ConversationMessage } from '../core/conversation-store.js';
import { markVoicePressUndispatched, saveTypedAnswer, saveVoicePress, voicePressContext, type VoicePressSave } from '../core/voice-press.js';
import type { VisionWatchService } from '../vision/watch.js';
import { createVoiceDiagnostics, VOICE_STARTUP_CLOSE_CODE } from './diagnostics.js';
import { createVoiceCredentialCache } from './credential-cache.js';
import { createSessionLimits, SESSION_LIMIT_CHECK_MS, type SessionEndReason } from './session-limits.js';
import { createVoiceStatusAnnouncer } from './status-updates.js';
import { createVoiceStartupGreeting, type VoiceStartupGreetingController } from './startup-greeting.js';
import {
  parseCallVoiceSettings,
  readEffectiveVoiceSettings,
  resolveVoiceScopeFromRequest,
  resolveVoiceSettings,
  toRealtimeVoiceSettings,
  type ResolvedVoiceSettings,
} from './settings.js';
import { isVoiceSettingsScope, uiNavigationCancelReasons, type UiNavigationCancelReason } from '@jarvis/contracts';
import { createPiVoiceTurns, type PiVoiceAgent } from './pi-voice.js';
import type { OwnerGreetingContinuity, SpokenGreetingBrief } from '../pi/greeting-continuity.js';
import { isVoiceServerToolName, refuseVoiceToolCall, voiceToolIdentity, voiceToolIdentityMatches } from './tool-contract.js';
import { scrollMotionAtCue } from '../core/reflex.js';
import { conversationNotice, stopOtherOwnerWork, unclearStopNotice, type OwnerWork } from '../core/owner-work.js';
import { holdCallPresence } from '../core/call-presence.js';
import { createVoiceCorrections } from './correction.js';
import { createVoiceToolExecutor } from './tool-execution.js';
import { handOffToPi } from './tool-policy.js';
import { createVoiceHistory, VOICE_PROACTIVE_CONTEXT_MS } from './voice-context.js';
import {
  buildRealtimeSessionMutableUpdate,
  buildRealtimeSessionUpdate,
  buildSpokenAnnouncementEvent,
  buildTypedOwnerTextEvents,
  dataSize,
  decodePcm24Base64,
  endLateVoiceSession,
  extractCompletedResponseFunctionCalls,
  FOUNDRY_VOICE_SCOPE,
  GPT_REALTIME_DEPLOYMENT,
  hasAudiblePcm,
  isCompatibleRealtimeSessionFormat,
  MAI_TRANSCRIBE_DEPLOYMENT,
  MAI_TRANSCRIPTION_SCOPE,
  parseVoiceEvent,
  RealtimeUsageTracker,
  type RealtimeStartupGreetingNote,
  settleVoiceSessionCreation,
  validPcm24Base64,
  VOICE_SAMPLE_RATE,
  VOICE_TOOL_ASK_JARVIS,
  VOICE_TOOL_CONTROL_WINDOWS,
  VOICE_TOOL_NAVIGATE_JARVIS_UI,
  VoiceTerminationStateMachine,
  type CompletedResponseFunctionCallEntry,
  type VoiceConnectionFactory,
  type VoiceFailureCloseCode,
  type VoiceTerminationEffect,
} from './realtime-protocol.js';
import {
  createMaiTranscriptionClient,
  type MaiTranscriptionClient,
} from './mai-transcription.js';
import { maiProviderErrorLogFields } from './mai-error-classification.js';
import { mayEchoStop, spokenStops } from './spoken-stop.js';
import { LIVE_SENTENCE_PAUSE_MS } from './live-spoken-words.js';
export { VOICE_SUBPROTOCOL } from '../websocket.js';

const MAX_CLIENT_MESSAGE_BYTES = 1_048_576;
const MAX_QUEUED_AUDIO_BYTES = 512_000;
const MAX_TRANSCRIPT_CHARACTERS = 20_000;
const MAX_TRANSCRIPTS_PER_SESSION = 1_000;
const TOOL_TRANSCRIPT_WAIT_MS = 1_500;
export const MAI_UNAVAILABLE_ANNOUNCEMENT =
  "Speech recognition isn't available right now, so I can't act on new voice requests. " +
  'Talegenkendelsen er ikke tilgængelig lige nu, så jeg kan ikke handle på nye stemmeanmodninger.';
const OUTPUT_PERSIST_BOUND_MS = 3_000;
const TOKEN_TIMEOUT_MS = 10_000;
const VOICE_REPLY_WAIT_MS = 10_000;
// A live microphone streams a frame every few hundred ms, silence included. A gap this long with the mic not muted means the
// client stopped sending (an iPhone audio interruption, Apple Maps speaking), so the provider will not hear speech end.
const MIC_STREAM_GAP_MS = 3_000;
// Slack on the estimated end of queued playback, for the device's own buffering. Cancelling an already silent player is harmless.
const PLAYBACK_TAIL_GRACE_MS = 1_500;
const MAX_PLAYBACK_SPANS = 16;
const CLEAN_END_TIMEOUT_MS = 5_000;
const VALID_ITEM_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const MAX_PROVIDER_EVENT_IDS = 4_096;
const MAX_RESPONSE_BINDINGS = 1_024;

/**
 * Dan's words as a sameness key: case, spacing and sentence punctuation drop out (apostrophes vanish, other marks become a space).
 * Digits, a decimal point or a colon between digits, and symbols such as $ % # - + / stay, so "-5" and "5" or "$5" and "5" differ.
 */
const spokenWords = (text: string): string => text
  .normalize('NFKC')
  .toLowerCase()
  .replace(/[.,:;!?"'`´’‘“”()[\]{}«»¿¡]/g, (mark, at: number, whole: string) => {
    if ("'`´’‘".includes(mark)) return '';
    return '.,:'.includes(mark) && /\d/.test(whole[at - 1] ?? '') && /\d/.test(whole[at + 1] ?? '') ? mark : ' ';
  })
  .replace(/\s+/g, ' ')
  .trim();

type ActivityReason =
  | 'response_started' | 'response_completed' | 'pi_started' | 'pi_finished'
  | 'tool_started' | 'tool_settled' | 'announcement_sent' | 'output_audio'
  | 'microphone_active' | 'speech_started' | 'speech_stopped' | 'typed_input'
  | 'session_ended' | 'session_failed' | 'session_reconnecting' | 'work_stopped';

interface InputGroup {
  readonly id: string;
  /** The order of Dan's turns: a spoken "Stop" ends the work of its turn and earlier ones, never of a later one. */
  readonly sequence: number;
  /** When its speech began, and whether Jarvis was saying "stop" then, so its own voice heard back is not taken for Dan's. */
  speechAt?: number;
  overStopSpeech?: boolean;
  providerItemId?: string;
  createdEpoch: number;
  readonly carPlay: boolean;
  readonly windowsOrigin?: WindowsTurnOrigin;
  readonly mail?: MailSnapshot;
  /** The owner's work context as it stood when this spoken turn began, bound to its message at first persistence and never retaken. */
  readonly requestView?: RequestView;
  /**
   * The scroll on this turn's shared tab when its speech began (`scrollMotionAtCue`): a motion, `null` when the tab was known idle,
   * left out when unknown. Set once where the group is made and never refreshed, so a duplicate speech callback keeps the first cue.
   */
  expectedMotion?: StopMotion | null;
  readonly briefing?: { ref: HomeBriefingRef; origin: unknown; bound: Promise<boolean> };
  text: string;
  lastDeltaAt: number;
  /** Provider speech is open for this turn: set by speech_started, ended by speech_stopped, a commit or a muted mic. */
  speechOpen?: boolean;
  /** When the provider committed the audio; the reply the turn is owed is measured from here. */
  committedAt?: number;
  completedSent: boolean;
  committed: boolean;
  transcriptionFinalized: boolean;
  transcriptionFailed: boolean;
  transcriptionWaiters: Array<() => void>;
  boundToResponse: boolean;
  locked: boolean;
  /** Typed in a Windows Voice session: finalized and persisted at acceptance, never sent to transcription. */
  readonly typed?: boolean;
  /** Canonical stored id once the accepted receipt has gone out; the unavailable signal needs it. */
  receiptMessageId?: string;
  /** Final abandonment of this typed turn: set once, sent once, and only after the accepted receipt. */
  replyUnavailable?: { reason: 'timeout' | 'ambiguous'; sent: boolean };
  persisted?: ConversationMessage;
  persistence?: Promise<ConversationMessage>;
  /** The model's completed reply to this turn called no tool: nothing has run for it, and a later call may still be Dan's ask for it. */
  answeredWithoutTool?: boolean;
  /** The `request` argument of the PI or Windows call dispatched for this turn. The executor runs each of them at most once per turn. */
  ranRequest?: string;
  answered?: boolean;
  /** A typed press's one stored answer has been written or found: any later reply of this press is its own message. */
  answerSaved?: boolean;
  /** Waiting for the response.create that answers this group: a provider-started response must not take it. */
  claimed?: boolean;
  nextEventSequence: number;
}

interface ResponseBinding {
  readonly responseId: string;
  readonly owner?: InputGroup;
  readonly epoch: number;
  readonly kind: 'owner_turn' | 'tool_resume' | 'announcement';
  cancelled: boolean;
  /** A resume only: results that were already in the conversation when it was created, and so were in front of the model. */
  covers?: readonly ActiveToolBatch[];
}

interface PendingToolCallSlot {
  readonly entry: CompletedResponseFunctionCallEntry;
  dispatched: boolean;
  effectSent: boolean;
  settled: boolean;
  /** A control call that went on to PI. From then on it is a lookup: announced, stoppable and not cut by talking over Jarvis. */
  handedToPi?: boolean;
}

const isLookupSlot = (slot: PendingToolCallSlot): boolean =>
  slot.entry.name === VOICE_TOOL_ASK_JARVIS || slot.handedToPi === true;

interface ActiveToolBatch {
  readonly responseId: string;
  readonly owner: InputGroup;
  /** The barge-in epoch of the response that made the calls; older than the current one once Dan has cut the audio since. */
  readonly epoch: number;
  /** Ends the batch: a stop that names its lookup, a superseding control, revocation or the session. Cutting the audio never aborts a lookup or draft. */
  readonly controller: AbortController;
  readonly slots: PendingToolCallSlot[];
  /** When its outputs were all in the conversation, on the clock of resume creates (see `resultClock`). */
  outputsAt?: number;
  /** PI's own answer, before any speaker readback or coalescing with another request. */
  piAnswer?: { readonly facts: string; readonly booking: boolean };
}

interface OutputGroup {
  readonly id: string;
  readonly providerResponseId?: string;
  readonly toolCallId: string | null;
  readonly announcementSource: 'greeting' | 'status' | null;
  readonly isOpeningOutput: boolean;
  text: string;
  readonly startedAt: number;
  lastDeltaAt: number;
  readonly answers?: InputGroup;
  /** Only a single-owner tool resume can stand for this verified action answer. */
  readonly booking?: string;
  /** Each original request has its own PI result. The combined speech has no single owner. */
  readonly jointReadback?: true;
  messageId?: string;
  /** The latest text a write was requested for, so an unchanged text is not written again. */
  requestedText: string;
  /** The text the store holds for this group. */
  storedText?: string;
  /** The press already had its answer: that stored message stands, and this reply never overwrites it. */
  adopted?: boolean;
  /** The provider ended this reply with `response.done` completed and no tool call: the only proof it is a finished answer. */
  finalReply?: boolean;
  /** Only a completed response bound to one spoken input may own its receipts. */
  spokenAnswer?: InputGroup;
  linked?: boolean;
  /** The tail of this group's write chain: writes of one group run in request order and always store the latest text. */
  persisting?: Promise<void>;
  lastPersistedAt: number;
  completed: boolean;
  hasAudio: boolean;
  nextEventSequence: number;
}

/**
 * Audio of one reply the client has been sent and is estimated to still be playing. The provider generates speech
 * faster than it is spoken, so a reply is usually fully generated (response.done) while seconds of it are still queued
 * on the device, and a second reply can queue behind it. Each reply keeps its own span, in the order the device plays them.
 */
interface PlaybackSpan {
  responseId: string;
  startedAt: number;
  /** When the queued audio runs out, counting each chunk as playing right after the one before it. */
  until: number;
  /** The exact decoded duration sent, never an estimate. */
  queuedMs: number;
}

export interface VoiceRelayOptions {
  readonly getToken: (scope: string, signal: AbortSignal) => Promise<string>;
  readonly connect?: VoiceConnectionFactory;
  readonly connectTranscription?: VoiceConnectionFactory;
  readonly vision?: VoiceFrameCaptioner;
  readonly visionWatch?: Pick<VisionWatchService, 'registerVoice'>;
  readonly greetingContinuity?: OwnerGreetingContinuity;
  readonly startupGreetingEnabled?: boolean;
  readonly drainTimeoutMs?: number;
  readonly clock?: VoiceRelayClock;
  /** Optional local opt-in for P0 Windows Voice control timing v1 (#2581). Default false. */
  readonly windowsControlTimingEnabled?: boolean;
  /** Optional MAI-Transcribe-2-Streaming deployment override. */
  readonly transcriptionModel?: string;
  /**
   * The provider is known to echo `response.metadata.jarvis_create` on `response.created` and `response.done`, so a
   * matching tag is authoritative from the first turn. Verified live on the configured Azure `gpt-realtime-2.1`
   * `/openai/v1/realtime` endpoint; any other upstream leaves it off and learns the echo from its first response.
   */
  readonly metadataEchoVerified?: boolean;
  /**
   * Lets a host that owns the call's controls (the Windows app, the iPhone, Live) cut the audio or stop one piece of independent
   * work. Told when a call's session exists and given the way back in; it must unregister when the call ends. Unset, nothing
   * outside the relay can stop a lookup, and only the session ending or its own authorization ending does.
   */
  readonly workControl?: VoiceWorkControlHost;
  /**
   * Lets a typed Send name the running lookup it corrects (`joins`) and advertises that on `control.ready`. Default false, and no
   * production host sets it: the running turn can take a correction only at a follow-up request, which a managed Voice tool call
   * has none of, so every correction would end `too_late`. A client must never be told to offer it until a turn that consumes
   * one is verified.
   */
  readonly typedCorrections?: boolean;
}

/**
 * One piece of independent work, named by the identifiers the relay and the client already share (the execution boundary's
 * `VoiceToolIdentity`). Every field that is supplied must name the same lookup: a call that belongs to another response, or a
 * delegation that is not the call's own, matches nothing, and a target with no field at all matches nothing.
 */
export interface VoiceWorkTarget {
  /** The Realtime function call; for a lookup or draft this is also its delegation ID. Names exactly one lookup. */
  readonly callId?: string;
  /** The response that made the call. On its own it names every lookup that response made. */
  readonly responseId?: string;
  readonly delegationId?: string;
}

export interface VoiceWorkControl {
  /** Lookups and drafts Jarvis is still working on, or has answered and not yet spoken, with the identifiers a stop can name. */
  readonly activeWork: () => readonly VoiceWorkTarget[];
  /**
   * Stops the lookups and drafts the target names, or all of them, and returns how many it stopped (work that has already
   * answered and waits to be spoken counts). Each stopped call gets its one tool output with the effect reported as uncertain
   * once a dispatch may have happened, and what a lookup already wrote stays as it was written. Anything else keeps running. A
   * Windows control, a scroll or the audio is never stopped here: Dan's own stop of a motion and cutting the sound are separate.
   */
  readonly stopWork: (target: VoiceWorkTarget | 'all') => number;
}

export interface VoiceWorkControlHost {
  /**
   * `owner` is the authenticated owner of the call, as the relay resolved it: a host verifies that the caller of a stop is that
   * owner and addresses the call by its session ID, never by an identifier the client alone supplies.
   */
  readonly register: (sessionId: string, control: VoiceWorkControl, owner: { readonly ownerId: string }) => () => void;
}

/** Time source for waits and timers in the voice relay. Tests supply one they advance by hand. */
export interface VoiceRelayClock {
  readonly now: () => number;
  readonly setTimeout: (callback: () => void, milliseconds: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeout: (timer: ReturnType<typeof setTimeout> | undefined) => void;
}

const realClock: VoiceRelayClock = {
  now: () => performance.now(),
  setTimeout: (callback, milliseconds) => setTimeout(callback, milliseconds),
  clearTimeout: (timer) => clearTimeout(timer),
};

function closeSocket(socket: WebSocket, code: number, reason: string): void {
  if (socket.readyState === WebSocket.OPEN) socket.close(code, reason);
  else if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
}

// Refusals are explicit store results. Only a transient SQL failure or an indeterminate
// acknowledgement can justify a second attempt of the same keyed write.
function mayRetryAnswer(error: unknown): boolean {
  if (!(error instanceof Error) || error instanceof TypeError || error.name === 'AbortError') return false;
  if ('number' in error && typeof error.number === 'number') {
    return [547, 1205, 1222, 40197, 40501, 40613].includes(error.number);
  }
  if ('code' in error && typeof error.code === 'string') {
    return ['ETIMEOUT', 'ETIMEDOUT', 'ECONNRESET', 'ECONNCLOSED', 'ESOCKET'].includes(error.code);
  }
  return error.name === 'Error';
}

function safeFailure(error: unknown): string {
  return error instanceof Error
    ? error.message.replace(/[^A-Za-z0-9 .:,'()_-]/gu, ' ').slice(0, 120) || 'unknown'
    : 'unknown';
}

const ERROR_TOKEN_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/u;
const ERROR_PARAM_PATTERN = /^[A-Za-z0-9_.[\]-]{1,120}$/u;

/** Metadata key on every response.create the relay sends; the provider echoes it on that response's response.created. */
const CREATE_TAG_KEY = 'jarvis_create';
const MAX_REMEMBERED_TOKENS = 32;

interface CreateFlight {
  token: string;
  send: SendResponseCreate;
  stale: boolean;
  /** The owner turn this create answers; its response binds to it and to no other turn. */
  owner?: InputGroup;
  timer?: ReturnType<typeof setTimeout>;
  /** Clears the state armed for this create when it is abandoned without a response. */
  onAbandon?: () => void;
  /** The provider started a response of its own while this create was unanswered: the cause of a refusal. */
  providerResponseSeen?: boolean;
  /** A resume only: the results already in the conversation when it was sent, on the clock of `scheduleSingleToolResume`. */
  resultsInView?: number;
}

type SendResponseCreate = (flight: CreateFlight) => boolean;

function rememberToken(tokens: Set<string>, token: string): void {
  if (tokens.size >= MAX_REMEMBERED_TOKENS) {
    const oldest = tokens.values().next().value;
    if (oldest) tokens.delete(oldest);
  }
  tokens.add(token);
}

/** The relay's create tag echoed on a response.created, if the provider returned one. */
function createdTag(event: Record<string, unknown>): string | undefined {
  const response = event.response;
  if (typeof response !== 'object' || response === null || Array.isArray(response)) return undefined;
  const metadata = (response as Record<string, unknown>).metadata;
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) return undefined;
  const tag = (metadata as Record<string, unknown>)[CREATE_TAG_KEY];
  return typeof tag === 'string' && tag.length > 0 && tag.length <= 128 ? tag : undefined;
}

/** The ID of the client event an upstream error answers, if the provider returned one. */
function upstreamErrorEventId(event: Record<string, unknown>): string | undefined {
  const body = typeof event.error === 'object' && event.error !== null && !Array.isArray(event.error)
    ? event.error as Record<string, unknown> : event;
  // The client event an error answers is named inside the error body; a client that only sees it on the frame still matches.
  const id = typeof body.event_id === 'string' ? body.event_id : event.event_id;
  return typeof id === 'string' && id.length <= 128 ? id : undefined;
}

/** The upstream error's type, code and param as short tokens; its message can echo Dan's words and is never logged. */
function upstreamErrorFields(event: Record<string, unknown>): Record<string, string> {
  const body = typeof event.error === 'object' && event.error !== null && !Array.isArray(event.error)
    ? event.error as Record<string, unknown> : event;
  const token = (value: unknown, pattern: RegExp): string | undefined => {
    const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
    return typeof text === 'string' && pattern.test(text) ? text : undefined;
  };
  const errorType = token(body.type, ERROR_TOKEN_PATTERN);
  const errorCode = token(body.code, ERROR_TOKEN_PATTERN);
  const param = token(body.param, ERROR_PARAM_PATTERN);
  return {
    ...(errorType ? { errorType } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(param ? { param } : {}),
  };
}

function extractResponseId(event: Record<string, unknown>): string | undefined {
  if (typeof event.response_id === 'string' && VALID_ITEM_PATTERN.test(event.response_id)) {
    return event.response_id;
  }
  const response = typeof event.response === 'object' && event.response !== null && !Array.isArray(event.response)
    ? event.response as Record<string, unknown> : undefined;
  return typeof response?.id === 'string' && VALID_ITEM_PATTERN.test(response.id)
    ? response.id : undefined;
}

async function credential(
  getToken: VoiceRelayOptions['getToken'],
  signal: AbortSignal,
): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const token = await Promise.race([
      getToken(FOUNDRY_VOICE_SCOPE, signal),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Voice authentication timed out')), TOKEN_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
    if (typeof token !== 'string' || !token.trim() || /[\r\n]/u.test(token)) {
      throw new Error('Invalid voice authentication');
    }
    return token;
  } finally {
    clearTimeout(timer);
  }
}

function registerVoiceRoute(
  app: Parameters<BackendModule['registerRoutes']>[0],
  connect: VoiceConnectionFactory,
  getToken: VoiceRelayOptions['getToken'],
  connectTranscription?: VoiceConnectionFactory,
  getTranscriptionToken?: VoiceRelayOptions['getToken'],
  vision?: VoiceRelayOptions['vision'],
  visionWatch?: VoiceRelayOptions['visionWatch'],
  drainTimeoutMs = CLEAN_END_TIMEOUT_MS,
  clock: VoiceRelayClock = realClock,
  greetingContinuity?: VoiceRelayOptions['greetingContinuity'],
  startupGreetingEnabled = false,
  windowsControlTimingEnabled = false,
  transcriptionModel?: string,
  metadataEchoVerified = false,
  workControl?: VoiceRelayOptions['workControl'],
  typedCorrections = false,
): void {
  app.get('/voice', { websocket: true }, (browser, request) => {
    const controller = new AbortController();
    const language = 'en' as const;
    const log = request.log as FastifyBaseLogger;
    const diagnostics = createVoiceDiagnostics(log, language, controller.signal, request.requestStartedAt);

    if (app.isStopping) {
      diagnostics.summary('shutdown', 1012);
      closeSocket(browser, 1012, 'Service restarting; reconnect');
      return;
    }
    if (request.principal === null) {
      diagnostics.summary('relay', 1008);
      closeSocket(browser, 1008, 'Unauthorized');
      return;
    }
    const query = (request.query ?? {}) as Record<string, unknown>;
    const queryKeys = Object.keys(query);
    if (queryKeys.some((key) => key !== 'scope' && key !== 'callSettings')) {
      diagnostics.summary('relay', 1008);
      closeSocket(browser, 1008, 'Unsupported voice query parameter');
      return;
    }
    const rawScope = query.scope;
    if (rawScope !== undefined && !isVoiceSettingsScope(rawScope)) {
      diagnostics.summary('relay', 1008);
      closeSocket(browser, 1008, 'Invalid voice scope');
      return;
    }
    const firstHeaderValue = (raw: string | readonly string[] | undefined): string | undefined => {
      if (typeof raw === 'string') return raw;
      if (Array.isArray(raw)) return raw.find((entry) => typeof entry === 'string' && entry.trim().length > 0);
      return undefined;
    };
    const windowsHeader = firstHeaderValue(request.headers['x-jarvis-windows-client']);
    const voiceScope = resolveVoiceScopeFromRequest({
      explicitScope: rawScope,
      headerScope: firstHeaderValue(request.headers['x-jarvis-voice-scope']),
      windowsClient: typeof windowsHeader === 'string' && windowsHeader.trim().length > 0,
      deviceLabel: request.ownerSession?.deviceLabel,
      userAgent: firstHeaderValue(request.headers['user-agent']),
    });
    const callSettings = query.callSettings === undefined
      ? undefined
      : parseCallVoiceSettings(query.callSettings, voiceScope);
    if (callSettings === null) {
      diagnostics.summary('relay', 1008);
      closeSocket(browser, 1008, 'Invalid voice call settings');
      return;
    }
    const optedIn = request.headers['x-jarvis-home-briefing'] === '1' && voiceScope === 'windows';
    let requireBriefingTurn = optedIn;
    let pendingBriefing: InputGroup['briefing'];
    let resolvedVoiceSettings: Pick<ResolvedVoiceSettings, 'scope' | 'effective'> = resolveVoiceSettings(
      { shared: {}, windows: {}, iphone: {}, updatedAt: null },
      voiceScope,
      startupGreetingEnabled,
    );
    const store = app.conversationStore;
    if (!store) {
      diagnostics.summary('relay', 1011);
      closeSocket(browser, 1011, 'Conversation storage unavailable');
      return;
    }
    const piAgent = app.piAgent as PiVoiceAgent | null;
    if (!piAgent) {
      diagnostics.summary('relay', 1011);
      closeSocket(browser, 1011, 'PI is not set up on this backend yet. No other engine was used.');
      return;
    }
    if (request.principal.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
      diagnostics.summary('relay', 1008);
      closeSocket(browser, 1008, 'Forbidden');
      return;
    }

    let sessionRevoked = false;
    const unregisterSessionConnection = request.ownerSession
      ? app.ownerSessionConnections?.register(request.ownerSession.id, () => {
        sessionRevoked = true;
        closeSession(1008, 'Session ended');
      }) ?? (() => {})
      : () => {};
    const effectiveTranscriptionModel = transcriptionModel === undefined
      ? MAI_TRANSCRIBE_DEPLOYMENT
      : (transcriptionModel.trim() || undefined);
    const limits = createSessionLimits();
    const activityId = randomUUID();
    const uiNavSessionId = activityId;
    const ownerObjectId = request.principal.objectId;
    const ownerSessionId = request.ownerSession?.id;
    // Registered for as long as this call runs, so a Live recovery is not started beside it (#2910).
    const presence = holdCallPresence(app.callPresence, ownerObjectId,
      error => log.warn({ where: 'relay', failure: error instanceof Error ? error.name : 'unknown' }, 'voice.call_presence_failed'));
    browser.once('close', () => { void presence.release(); });
    let uiNavBindingToken: string | undefined;
    let uiNavDeviceInstanceId: string | undefined;
    let detachUiNavConnection: (() => void) | undefined;
    let upstream: WebSocket | undefined;
    let maiTranscription: MaiTranscriptionClient<InputGroup> | undefined;
    let maiUsageSeq = 0;
    const maiUsageTasks = new Set<Promise<void>>();
    let sessionCreated = false;
    let initialSessionUpdateSent = false;
    let providerReady = false;
    let lastSessionConfigKey: string | undefined;
    let sessionId: string | undefined;
    let carPlay = false;
    let windowsOrigin: WindowsTurnOrigin | undefined;
    // The origin exactly as the client named it (it carries the app session the resolved origin drops), for the press's one context.
    let windowsOriginInput: WindowsOriginInput | undefined;
    let mail: MailSnapshot | undefined;
    let mailSession: string | undefined;
    function updateMail(value: unknown, origin: unknown, same: boolean) {
      const session = (origin as {sessionId?:string} | undefined)?.sessionId;
      if (value === undefined && same && session === mailSession) return true;
      mail = undefined;
      mailSession = undefined;
      if (value === undefined || value === null) return true;
      const parsed = mailSelectionSchema.safeParse(value);
      const bound = windowsOrigin;
      if (!session || !bound || !parsed.success || !app.mailService) return false;
      const snapshot: MailSnapshot = {selection:parsed.data,active:() =>
        mail === snapshot && termination.isActive && !!app.workspaceCommands.resolveWindowsContextUpdate(bound,origin)};
      mail = snapshot;
      mailSession = session;
      return true;
    }
    let windowsContextRevision = 0;
    const windowsGrants = new Set<string>();
    const revokeWindowsGrant = (grant: string | undefined) => {
      if (grant) app.workspaceCommands.windowsBrowser.revokeGrant(grant);
    };
    const windowsVision = new WindowsVoiceVision();
    const windowsControlTiming = createWindowsVoiceControlTiming({
      enabled: windowsControlTimingEnabled,
      now: () => clock.now(),
      sendClient: (event) => sendClient(event),
      log,
    });
    let receivedAudio = false;
    let microphoneActive = false;
    let microphoneMuted = true;
    let piBusy = false;
    let bargeInEpoch = 0;
    // Independent lookups and drafts keep running while Dan cuts the audio; only a stop that names them, an authorization that
    // ends or the session ends them. How many run at once is not limited here.
    const activeToolBatches = new Set<ActiveToolBatch>();
    // Batches whose tool output went to the provider but whose spoken answer has not been requested yet. Cutting the audio
    // leaves them here, so a result Dan talked over is spoken at the next quiet moment and never lost.
    let owedResumes: ActiveToolBatch[] = [];
    // Counts the batches whose outputs reached the conversation, so a resume knows which results it had in front of it.
    let resultClock = 0;
    const runningTools = new Set<string>();
    let finalization: Promise<void> | undefined;
    let latestProactiveContext: string | undefined;
    let proactiveRead: Promise<string | undefined> | undefined;
    let proactiveReadFor: string | undefined;
    let proactiveRefreshRequested = false;
    let unsubscribeProactiveContext: (() => void) | undefined;
    let currentInput: InputGroup | undefined;
    let latestInput: InputGroup | undefined;
    // Last event the provider sent; with nothing running on our side it shows whether a reply can still be coming.
    let lastProviderEventAt = clock.now();
    // Last sign the client's microphone was delivering audio: an audio frame, or the provider hearing speech begin.
    let micStreamAt = clock.now();
    const inputByProviderItemId = new Map<string, InputGroup>();
    const unansweredInputQueue: InputGroup[] = [];
    const responseBindings = new Map<string, ResponseBinding>();
    const recordResponseBinding = (binding: ResponseBinding): ResponseBinding => {
      const existing = responseBindings.get(binding.responseId);
      if (existing) return existing;
      if (responseBindings.size >= MAX_RESPONSE_BINDINGS) {
        const oldestKey = responseBindings.keys().next().value;
        if (oldestKey !== undefined) responseBindings.delete(oldestKey);
      }
      responseBindings.set(binding.responseId, binding);
      return binding;
    };
    const markResponseCancelled = (responseId: string): void => {
      const existing = responseBindings.get(responseId);
      if (existing) {
        existing.cancelled = true;
        return;
      }
      recordResponseBinding({
        responseId,
        epoch: bargeInEpoch,
        kind: 'owner_turn',
        cancelled: true,
      });
    };
    const completedOutputResponseIds = new Set<string>();
    const {
      record: recordVoiceHistory,
      stored: recordStoredVoiceTurn,
      format: formatVoiceConversationContext,
      quotedMessageIds: quotedVoiceMessageIds,
    } = createVoiceHistory();
    let activeOutput: OutputGroup | undefined;
    const playbackSpans: PlaybackSpan[] = [];
    // Dan's turns in order, the last one a spoken "Stop" ended, the replies whose "stop" could come back as his and his latest
    // spoken turn.
    let turnSequence = 0;
    let stoppedThrough = 0;
    const repliesSayingStop = new Set<string>();
    // Judged on the words so far: "the bus stop" no longer counts once "is closed" follows.
    const noteStopWords = (responseId: string, words: string) => {
      if (mayEchoStop(words)) repliesSayingStop.add(responseId);
      else repliesSayingStop.delete(responseId);
    };
    let lastSpokenTurn: { readonly text: string; readonly committedAt: number } | undefined;
    let activeResponseId: string | undefined;
    let responseCancelSentForId: string | undefined;
    let pendingToolResponseCallId: string | null = null;
    let pendingToolResumeOwner: InputGroup | undefined;
    let pendingToolResumeEpoch: number | undefined;
    // A send returns false when it decided not to (or could not) put a response.create on the wire.
    const pendingResponseCreates: SendResponseCreate[] = [];
    // The one response.create sent whose response.created has not arrived yet; `stale` once Dan interrupted meanwhile.
    let createInFlight: CreateFlight | undefined;
    // Tags of creates given up on (watchdog expiry): a response created for one later is an orphan to cancel.
    const abandonedCreateTokens = new Set<string>();
    // True once the provider has echoed a create's metadata tag; an untagged response.created is then provider-initiated.
    // A provider whose echo was verified in advance starts out true; evidence in this call can still withdraw that.
    let createTagEchoed = metadataEchoVerified;
    let createTagObserved = false;
    let createTagMissingLogged = false;
    // Expiry times of typed creates the watchdog abandoned before any tag was echoed: each may still be answered late by
    // an untagged response. Only used while no tag has been echoed; after an echo every response names its own create.
    let strayResponseExpiries: number[] = [];
    // Leftover candidates of an ambiguous response that was set aside: their untagged replies are set aside too.
    let quarantinedResponseExpiries: number[] = [];
    // Targeted cancels sent for orphan responses, so their not-active errors never clear the active response.
    const orphanCancelEventIds = new Set<string>();
    const retriedResponseCreates = new WeakSet<SendResponseCreate>();
    let pendingAnnouncementSource: 'greeting' | 'status' | null = null;
    let pendingAnnouncementTimer: ReturnType<typeof setTimeout> | undefined;
    let openedOutputGroups = 0;
    let endTimer: ReturnType<typeof setTimeout> | undefined;
    let endDeadline = Infinity;
    let deliberateEnd = false;
    let settleTerminal!: () => void;
    const terminalDone = new Promise<void>(resolve => { settleTerminal = resolve; });
    let persistenceQueue = Promise.resolve();
    const toolTasks = new Set<Promise<void>>();
    const seenProviderEventIds = new Set<string>();
    const handledToolCalls = new Set<string>();
    const settledToolCallIds = new Set<string>();
    let persistedOutputGroups = 0;
    let persistenceFailed = false;
    let queuedAudioBytes = 0;
    const queuedProviderEvents: Record<string, unknown>[] = [];
    const seenEventTypes = new Set<string>();
    const providerUsage = new RealtimeUsageTracker();
    const voiceSessionUsage = (allowWallClockFallback: boolean) => ({
      allowWallClockFallback,
    });
    let unregisterVisionVoice: (() => void) | undefined;
    let unregisterWorkControl: (() => void) | undefined;
    let leaveOwnerWork: (() => void) | undefined;
    const ownerKey = ownerObjectId.toLowerCase();
    let activityFinished = false;
    let lastActivityPublishAt: number | undefined;
    let activityState: 'listening' | 'thinking' | 'speaking' | 'interrupted' | 'reconnecting' | null = null;
    const termination = new VoiceTerminationStateMachine();
    let terminalTeardownStarted = false;

    const refreshProactiveContext = async (currentMessageId?: string): Promise<string | undefined> => {
      const reader = app.proactiveConversationContext;
      if (!reader) return undefined;
      // Reads share a result only when they leave out the same current message.
      if (proactiveRead && proactiveReadFor === currentMessageId) {
        proactiveRefreshRequested = true;
        return proactiveRead;
      }
      const runRead = (): Promise<string | undefined> => {
        proactiveRefreshRequested = false;
        proactiveReadFor = currentMessageId;
        const pending: Promise<string | undefined> = diagnostics.bound('proactive_context', VOICE_PROACTIVE_CONTEXT_MS,
          () => reader.read(request.principal!.objectId, undefined, currentMessageId)).then(text => {
          diagnostics.stage('proactive_context_loaded');
          // A slower, older read keeps its own caller's result but never puts stale context back into the session.
          if (proactiveRead !== pending) return text;
          latestProactiveContext = text;
          if (sessionCreated && !controller.signal.aborted && termination.isActive) {
            syncRealtimeSessionConfig();
          }
          return text;
        }, (error: unknown) => {
          if (!controller.signal.aborted) {
            diagnostics.stage('proactive_context_unavailable');
            log.warn({ failure: safeFailure(error), language }, 'voice.proactive_context_unavailable');
          }
          return undefined;
        }).finally(() => {
          if (proactiveRead !== pending) return;
          proactiveRead = undefined;
          if (proactiveRefreshRequested && !controller.signal.aborted && termination.isActive) {
            void refreshProactiveContext(currentMessageId);
          }
        });
        proactiveRead = pending;
        return pending;
      };
      return runRead();
    };

    const publishActivity = (
      type: 'listening' | 'thinking' | 'speaking' | 'interrupted' | 'reconnecting' | 'failed' | 'ended',
      reason: ActivityReason,
    ) => {
      if (activityFinished && type !== 'reconnecting') return;
      if (type === 'failed' || type === 'ended' || type === 'reconnecting') activityFinished = type !== 'reconnecting';
      if (type === activityState) return;
      activityState = type === 'failed' || type === 'ended' ? null : type;
      const publishedAt = clock.now();
      log.info({
        state: type,
        reason,
        ...(lastActivityPublishAt === undefined ? {} : { sinceLastMs: Math.round(publishedAt - lastActivityPublishAt) }),
        outputActive: activeOutput !== undefined,
        piBusy,
        toolBusy: activeToolBatches.size > 0,
        language,
      }, 'voice.activity_published');
      lastActivityPublishAt = publishedAt;
      app.jarvisActivityHub.publish({ type, activityId, source: 'voice' });
      if (type !== 'interrupted') {
        sendClient({ type: 'jarvis.voice.activity', state: type });
      }
    };

    const refreshActivity = (reason: ActivityReason) => {
      if (!providerReady || !termination.isActive || controller.signal.aborted) return;
      if (activeOutput?.hasAudio) publishActivity('speaking', reason);
      else if (activeOutput || piBusy || activeToolBatches.size > 0) publishActivity('thinking', reason);
      else if (microphoneActive || activityState !== null) publishActivity('listening', reason);
    };

    const sendClient = (event: Record<string, unknown>, callback?: (error?: Error) => void) => {
      if (browser.readyState !== WebSocket.OPEN) return;
      const serialized = JSON.stringify(event);
      if (Buffer.byteLength(serialized) > MAX_CLIENT_MESSAGE_BYTES) {
        closeSession(1009, 'Voice event too large');
        return;
      }
      browser.send(serialized, (error) => callback?.(error));
    };

    // A frame to the client, never a tool result: its `status` is the wire contract's own word for the Home briefing step.
    const sendBriefingStatus = (status: HomeBriefingVoiceStatus['status']) => {
      sendClient({ type: 'jarvis.voice.home_briefing', status });
    };

    const rejectBriefing = (status: 'stale' | 'unavailable') => {
      if (!termination.isActive) return;
      sendBriefingStatus(status);
      closeSession(1008, 'Home briefing unavailable', false);
    };

    const iphoneVision = vision
      ? new IphoneVoiceVision({
        captioner: vision,
        ownerObjectId: request.principal.objectId,
        getSessionId: () => sessionId,
        sendClient,
        clock,
        log: (level, fields) => log[level](fields, 'visual.path'),
      })
      : undefined;

    const sendUpstreamRaw = (event: Record<string, unknown>): boolean => {
      if (upstream?.readyState !== WebSocket.OPEN) {
        if (!controller.signal.aborted && termination.isActive) closeSession(1011, 'Voice connection failed');
        return false;
      }
      const serialized = JSON.stringify(event);
      if (Buffer.byteLength(serialized) > MAX_CLIENT_MESSAGE_BYTES) {
        closeSession(1009, 'Voice event too large');
        return false;
      }
      try {
        upstream.send(serialized, (error) => {
          if (error && !controller.signal.aborted && !termination.isTerminal) {
            log.warn({ failure: 'upstream_send_failed', language }, 'voice.connection_failed');
            closeSession(1011, 'Voice connection failed');
          }
        });
        return true;
      } catch {
        if (!controller.signal.aborted && !termination.isEnding) {
          closeSession(1011, 'Voice connection failed');
        }
        return false;
      }
    };

    const sendUpstream = (event: Record<string, unknown>): boolean => {
      if (!providerReady) {
        if (!controller.signal.aborted && termination.isActive) closeSession(1011, 'Voice connection failed');
        return false;
      }
      return sendUpstreamRaw(event);
    };

    const getActiveUiNavSession = () => {
      if (!uiNavBindingToken || !uiNavDeviceInstanceId) return undefined;
      const checked = app.uiNavigation.validateSessionBinding(
        ownerObjectId,
        uiNavSessionId,
        uiNavDeviceInstanceId,
        uiNavBindingToken,
        ownerSessionId,
      );
      if (!checked) {
        uiNavBindingToken = undefined;
        uiNavDeviceInstanceId = undefined;
        return undefined;
      }
      return checked;
    };

    // What Realtime may truthfully say about its own opening line; set once the greeting has rendered.
    let startupGreetingNote: RealtimeStartupGreetingNote | undefined;

    const syncRealtimeSessionConfig = (force = false): void => {
      if (!sessionCreated || controller.signal.aborted || !termination.isActive) return;
      const windowsControlAvailable = Boolean(windowsOrigin);
      const pcAppsAvailable = windowsOrigin !== undefined && app.workspaceCommands.desktopPc.opensAppsFor(windowsOrigin);
      const boundUiSession = getActiveUiNavSession();
      const uiNavigationAvailable = Boolean(boundUiSession);
      const uiNavigationCapabilities = boundUiSession
        ? {
            supportsFillDraft: boundUiSession.capability.supportedCommands.includes('fill_draft'),
            supportsUndoDraft: boundUiSession.capability.supportedCommands.includes('undo_draft'),
            ...(boundUiSession.capability.supportedEditableFields
              ? { supportedEditableFields: boundUiSession.capability.supportedEditableFields }
              : {}),
          }
        : undefined;
      const uiCapKey = uiNavigationCapabilities
        ? `${uiNavigationCapabilities.supportsFillDraft ? (uiNavigationCapabilities.supportedEditableFields ?? []).join(',') : 'nav'}:${uiNavigationCapabilities.supportsUndoDraft ? 'undo' : 'noundo'}`
        : 'nouinav';
      const proactiveText = latestProactiveContext?.trim();
      const proactiveRevision = proactiveText
        ? createHash('sha256').update(proactiveText).digest('hex').slice(0, 16)
        : 'none';
      const greetingKey = startupGreetingNote
        ? `${startupGreetingNote.completed ? 'done' : 'cut'}:${startupGreetingNote.sources.join(',')}`
        : 'nogreet';
      const key = `${requireBriefingTurn}:${carPlay ? 'carplay' : 'std'}:${windowsControlAvailable ? 'win' : 'nowin'}${pcAppsAvailable ? '+apps' : ''}:${uiCapKey}:${proactiveRevision}:${greetingKey}`;
      if (!force && key === lastSessionConfigKey) return;
      lastSessionConfigKey = key;
      const options = {
        language,
        carPlay,
        requireBriefingTurn,
        windowsControlAvailable,
        pcAppsAvailable,
        uiNavigationAvailable,
        ...(uiNavigationCapabilities ? { uiNavigationCapabilities } : {}),
        voiceSettings: toRealtimeVoiceSettings(resolvedVoiceSettings.effective),
        ...(proactiveText ? { proactiveContext: proactiveText } : {}),
        ...(startupGreetingNote ? { startupGreeting: startupGreetingNote } : {}),
      };
      if (!initialSessionUpdateSent) {
        initialSessionUpdateSent = true;
        sendUpstreamRaw(buildRealtimeSessionUpdate(options));
      } else {
        sendUpstreamRaw(buildRealtimeSessionMutableUpdate(options));
      }
    };

    const receiveUiNavigationClientEvent = (event: Record<string, unknown>): boolean => {
      if (event.type === 'jarvis.ui_navigation.capability') {
        const wsSender = (frame: import('../ui-navigation/broker.js').UiNavigationTransportFrame) => {
          if (browser.readyState !== WebSocket.OPEN || controller.signal.aborted || !termination.isActive) return false;
          if (frame.kind === 'command') {
            sendClient({ type: 'jarvis.ui_navigation.command', command: frame.command });
          } else {
            sendClient({ type: 'jarvis.ui_navigation.cancel', cancel: frame.cancel });
          }
          return true;
        };
        if (!detachUiNavConnection) {
          detachUiNavConnection = app.uiNavigation.registerStreamConnection(
            ownerObjectId,
            uiNavSessionId,
            wsSender,
            ownerSessionId,
          );
        }
        const result = app.uiNavigation.registerSession(
          ownerObjectId,
          uiNavSessionId,
          event.capability,
          wsSender,
          ownerSessionId,
        );
        if (!result.ok) {
          uiNavBindingToken = undefined;
          uiNavDeviceInstanceId = undefined;
          sendClient({ type: 'jarvis.ui_navigation.error', reason: result.reason });
          syncRealtimeSessionConfig();
          return true;
        }
        uiNavBindingToken = result.session.bindingToken;
        uiNavDeviceInstanceId = result.session.deviceInstanceId;
        sendClient({
          type: 'jarvis.ui_navigation.ready',
          sessionId: uiNavSessionId,
          deviceInstanceId: result.session.deviceInstanceId,
          bindingToken: result.session.bindingToken,
          version: result.session.capability.version,
          ...(result.session.capability.supportedEditableFields
            ? { supportedEditableFields: result.session.capability.supportedEditableFields }
            : {}),
        });
        syncRealtimeSessionConfig();
        return true;
      }
      if (event.type === 'jarvis.ui_navigation.context') {
        const raw = event.context;
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
          sendClient({ type: 'jarvis.ui_navigation.error', reason: 'invalid_context_snapshot' });
          return true;
        }
        const candidate = raw as Record<string, unknown>;
        if (candidate.sessionId !== undefined && candidate.sessionId !== uiNavSessionId) {
          sendClient({ type: 'jarvis.ui_navigation.error', reason: 'session_mismatch' });
          return true;
        }
        if (candidate.bindingToken !== undefined && candidate.bindingToken !== uiNavBindingToken) {
          sendClient({ type: 'jarvis.ui_navigation.error', reason: 'binding_mismatch' });
          return true;
        }
        const result = app.uiNavigation.publishContext(
          ownerObjectId,
          { ...candidate, sessionId: uiNavSessionId },
          uiNavBindingToken,
          ownerSessionId,
        );
        if (!result.ok) {
          sendClient({ type: 'jarvis.ui_navigation.error', reason: result.reason });
          return true;
        }
        sendClient({
          type: 'jarvis.ui_navigation.context.ack',
          sessionId: uiNavSessionId,
          revision: result.snapshot.revision,
          sequence: result.snapshot.sequence,
          expiresAt: new Date(result.snapshot.expiresAtMs).toISOString(),
        });
        return true;
      }
      if (event.type === 'jarvis.ui_navigation.receipt') {
        const raw = event.receipt;
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
          sendClient({ type: 'jarvis.ui_navigation.error', reason: 'invalid_receipt' });
          return true;
        }
        const candidate = raw as Record<string, unknown>;
        if (candidate.sessionId !== undefined && candidate.sessionId !== uiNavSessionId) {
          sendClient({ type: 'jarvis.ui_navigation.error', reason: 'session_mismatch' });
          return true;
        }
        if (candidate.bindingToken !== undefined && candidate.bindingToken !== uiNavBindingToken) {
          sendClient({ type: 'jarvis.ui_navigation.error', reason: 'binding_mismatch' });
          return true;
        }
        const ack = app.uiNavigation.acknowledgeReceipt(
          ownerObjectId,
          { ...candidate, sessionId: uiNavSessionId },
          uiNavBindingToken,
          ownerSessionId,
        );
        if (!ack.ok) {
          sendClient({ type: 'jarvis.ui_navigation.error', reason: ack.reason });
        }
        return true;
      }
      if (event.type === 'jarvis.ui_navigation.cancel') {
        const active = getActiveUiNavSession();
        if (!active) return true;
        const rawReason = event.reason;
        const reason: UiNavigationCancelReason = typeof rawReason === 'string' &&
          (uiNavigationCancelReasons as readonly string[]).includes(rawReason)
          ? rawReason as UiNavigationCancelReason
          : 'manual_navigation';
        const turnId = typeof event.turnId === 'string' && event.turnId.trim() ? event.turnId.trim() : undefined;
        app.uiNavigation.cancelPendingForSession(ownerObjectId, uiNavSessionId, reason, turnId);
        return true;
      }
      return false;
    };

    /** Sends an abandoned or refused create again, once. */
    const retryFlight = (flight: CreateFlight): boolean => {
      if (flight.stale || retriedResponseCreates.has(flight.send)) return false;
      retriedResponseCreates.add(flight.send);
      pendingResponseCreates.unshift(flight.send);
      return true;
    };

    /** Tells the client, once and after the accepted receipt, that a saved typed turn will get no reply. */
    const flushReplyUnavailable = (group: InputGroup): void => {
      const pending = group.replyUnavailable;
      if (!pending || pending.sent || group.receiptMessageId === undefined) return;
      pending.sent = true;
      sendClient({
        type: 'jarvis.voice.reply.unavailable',
        messageId: group.receiptMessageId,
        reason: pending.reason,
      });
    };

    /** The create that answers this turn is gone for good: the turn stops blocking Send and no reply is invented for it. */
    const releaseFlightOwner = (flight: CreateFlight, reason: 'timeout' | 'ambiguous' = 'timeout'): void => {
      const owner = flight.owner;
      if (!owner) return;
      owner.claimed = false;
      owner.boundToResponse = true;
      const index = unansweredInputQueue.indexOf(owner);
      if (index >= 0) unansweredInputQueue.splice(index, 1);
      log.warn({ channel: 'voice', language }, 'voice.response_create_released');
      // A create Dan's own input superseded is not an abandonment, and a turn already answered never is.
      if (owner.typed && !flight.stale && !owner.answered && !owner.replyUnavailable) {
        owner.replyUnavailable = { reason, sent: false };
        flushReplyUnavailable(owner);
      }
    };

    // At most one response.create is outstanding: the provider rejects a second one, and a response created for an
    // earlier create must never be bound to a later one.
    const dispatchResponseCreate = (send: SendResponseCreate): void => {
      const flight: CreateFlight = { token: `jv_${randomUUID().replaceAll('-', '')}`, send, stale: false };
      createInFlight = flight;
      if (!send(flight)) {
        if (createInFlight === flight) createInFlight = undefined;
        return;
      }
      // A create the provider never answers must not hold every later reply back for the rest of the call.
      flight.timer = clock.setTimeout(() => {
        if (createInFlight !== flight) return;
        createInFlight = undefined;
        rememberToken(abandonedCreateTokens, flight.token);
        // A create nobody answered in a call that never saw the tag echoed: the verified capability does not hold here,
        // so later untagged responses are attributed as unknown again instead of as provider speech.
        if (flight.owner && !createTagObserved) createTagEchoed = false;
        if (flight.owner && !createTagEchoed) strayResponseExpiries.push(clock.now() + VOICE_REPLY_WAIT_MS);
        flight.onAbandon?.();
        log.warn({ channel: 'voice', language }, 'voice.response_create_unanswered');
        if (flight.owner) releaseFlightOwner(flight);
        flushNextResponseCreate();
      }, VOICE_REPLY_WAIT_MS);
      flight.timer.unref();
    };

    /** Tags the create so its response.created can be told apart from a response the provider started itself. */
    const tagResponseCreate = (event: Record<string, unknown>, flight: CreateFlight): Record<string, unknown> => {
      const response = typeof event.response === 'object' && event.response !== null && !Array.isArray(event.response)
        ? event.response as Record<string, unknown> : {};
      return {
        ...event,
        event_id: flight.token,
        response: { ...response, metadata: { [CREATE_TAG_KEY]: flight.token } },
      };
    };

    /** Cancels one named response, so an orphan never takes down the response Dan is hearing. */
    const cancelResponseById = (responseId: string): void => {
      const eventId = `jv_${randomUUID().replaceAll('-', '')}`;
      rememberToken(orphanCancelEventIds, eventId);
      sendUpstream({ type: 'response.cancel', response_id: responseId, event_id: eventId });
    };

    /** A cancelled response whose terminal event never comes must not hold every later reply back for the rest of the call. */
    const armCancelledTerminalWatchdog = (responseId: string): void => {
      const timer = clock.setTimeout(() => {
        if (activeResponseId !== responseId) return;
        markResponseCancelled(responseId);
        activeResponseId = undefined;
        responseCancelSentForId = undefined;
        if (activeOutput && (!activeOutput.providerResponseId || activeOutput.providerResponseId === responseId)) {
          finishOutputGroup(activeOutput, 'cancelled');
        }
        log.warn({ channel: 'voice', language }, 'voice.response_terminal_missing');
        flushNextResponseCreate();
      }, VOICE_REPLY_WAIT_MS);
      timer.unref();
    };

    const enqueueResponseCreate = (send: SendResponseCreate): void => {
      if (controller.signal.aborted || !termination.isActive || !providerReady) return;
      if (!activeResponseId && !createInFlight) {
        dispatchResponseCreate(send);
      } else {
        pendingResponseCreates.push(send);
      }
    };

    const flushNextResponseCreate = (): void => {
      while (!activeResponseId && !createInFlight && !controller.signal.aborted && termination.isActive && providerReady) {
        const next = pendingResponseCreates.shift();
        if (!next) break;
        dispatchResponseCreate(next);
      }
      // The queue is empty and the provider is idle: a result parked behind Dan's newer turn may be spoken now if he is quiet.
      if (owedResumes.some(batch => batch.epoch !== bargeInEpoch)) requestToolResume();
    };

    const serializePersistence = <T>(operation: () => Promise<T>): Promise<T> => {
      const result = persistenceQueue.then(operation);
      persistenceQueue = result.then(() => undefined, () => undefined);
      return result;
    };

    let sessionStartupAbandoned = false;
    const sessionCreation = settleVoiceSessionCreation(
      store.createSession({ channel: 'voice', language }),
      controller.signal,
      () => sessionStartupAbandoned,
      (session) => {
        sessionId = session.id;
        diagnostics.stage('session_created');
      },
      async (lateSessionId) => {
        try {
          await endLateVoiceSession(
            lateSessionId,
            async (id) => await store.endSession(id, voiceSessionUsage(false)),
          );
          log.warn('voice.late_session_ended');
        } catch {
          log.warn('voice.late_session_cleanup_failed');
          throw new Error('Late voice session could not be ended');
        }
      },
    );
    const sessionReady = diagnostics.bound('session_creation', 10_000, () => sessionCreation);
    void sessionReady.catch(() => { sessionStartupAbandoned = true; });

    const clearPendingAnnouncementWait = () => {
      clock.clearTimeout(pendingAnnouncementTimer);
      pendingAnnouncementTimer = undefined;
    };

    const rememberCompletedOutput = (id: string) => {
      if (completedOutputResponseIds.size >= MAX_PROVIDER_EVENT_IDS) {
        const oldest = completedOutputResponseIds.values().next().value;
        if (oldest) completedOutputResponseIds.delete(oldest);
      }
      completedOutputResponseIds.add(id);
    };

    const finishOutputGroup = (group: OutputGroup, terminal: 'completed' | 'cancelled' = 'completed', finalReply = false) => {
      if (group.completed) return;
      group.completed = true;
      if (terminal === 'completed' && finalReply) group.finalReply = true;
      // The speaker can paraphrase or contradict PI. Never label PI's facts as a transcript.
      // A silent, interrupted or unfinished response still has its original End fallback.
      if (group.booking) group.text = group.finalReply && group.text.trim() ? group.booking : '';
      if (group.jointReadback) group.text = '';
      if (group.providerResponseId) rememberCompletedOutput(group.providerResponseId);
      if (activeOutput === group) activeOutput = undefined;
      // Only this reply leaves the ledger: a cancel names one reply, and another reply's queued audio is still owed a cut.
      if (terminal === 'cancelled') {
        for (let index = playbackSpans.length - 1; index >= 0; index -= 1) {
          if (playbackSpans[index]!.responseId === group.id) playbackSpans.splice(index, 1);
        }
      }
      if (terminal === 'completed' && group.answers) group.answers.answered = true;
      if (terminal === 'completed' && group.text.trim()) {
        recordVoiceHistory('jarvis', group.id, group.text, group.answers?.id);
        // A long reply is stored while it still streams; otherwise the write below ties it.
        if (group.messageId) recordStoredVoiceTurn('jarvis', group.id, group.messageId);
      }
      refreshActivity('response_completed');
      if (termination.isActive && !controller.signal.aborted) {
        sendClient({
          type: terminal === 'completed' ? 'jarvis.voice.response.completed' : 'jarvis.voice.response.cancelled',
          responseId: group.id,
        });
      }
      if (group.toolCallId === null && !group.booking) {
        const renderedGreeting = group.announcementSource === 'greeting' && sessionId && group.text.trim()
          ? startupGreeting.onRenderedSpeech(sessionId, group.text, terminal)
          : false;
        if (group.announcementSource === 'greeting' && !renderedGreeting) {
          startupGreeting.cancel();
        }
        if (!renderedGreeting && sessionId && group.text.trim()) {
          greetingContinuity?.recordDirectVoiceSpeech(sessionId, group.text, {
            isGreeting: group.announcementSource !== 'status' && group.isOpeningOutput && !group.answers,
          });
        }
      }
      void persistOutput(group);
      if (termination.isActive && !controller.signal.aborted) statusAnnouncer?.flush();
    };

    // Every output write in flight, so session end stores them before it closes the session.
    const pendingOutputWrites = new Set<Promise<void>>();
    // The verified answer stays with the original request until a linked write succeeds.
    const bookingAnswers = new Map<InputGroup, { facts: string; batch?: ActiveToolBatch; attempted?: boolean; stopped?: boolean }>();
    const jointAnswers = new WeakSet<InputGroup>();
    // Every typed press save in flight, with the never-dispatched record it may owe, so session end waits for both.
    const pendingPressWrites = new Set<Promise<void>>();

    const persistOutput = (group: OutputGroup): Promise<void> => {
      if (group.jointReadback || (group.booking && !group.finalReply) || !group.text.trim() || (group.requestedText === group.text && (!group.spokenAnswer || group.linked))) {
        return group.persisting ?? Promise.resolve();
      }
      group.requestedText = group.text;
      const write = (group.persisting ?? Promise.resolve())
        .then(() => settleOwnerTurnBefore(group))
        .then(() => serializePersistence(async () => {
          // Read at write time: a write queued behind an older one stores the newest text and never reverts it.
          const text = group.text;
          // A long reply can already have been saved as partial text before response.done.
          const replyToTurnId = group.spokenAnswer?.persisted?.id;
          if ((group.storedText === text && (!replyToTurnId || group.linked)) || group.adopted) return;
          if (!sessionId) throw new Error('Voice session was not created');
          if (group.messageId && store.updateMessage) {
            const updated = await store.updateMessage({
              messageId: group.messageId,
              sessionId,
              role: 'jarvis',
              text,
              ...(replyToTurnId ? { replyToTurnId } : {}),
            });
            if (!updated) throw new Error('Voice transcript was not updated');
          } else {
            if (persistedOutputGroups >= MAX_TRANSCRIPTS_PER_SESSION) {
              throw new Error('Voice transcript limit reached');
            }
            const press = group.answers;
            const model = group.booking ? 'pi' : GPT_REALTIME_DEPLOYMENT;
            // A typed press has one stored answer, derived from its stored message: a second write for it, from a retry or another
            // adapter, finds that answer instead of adding one. Only a reply the provider ended as completed with no tool call can be
            // it: a spoken preamble before a lookup, a partial one, a cancelled or disconnected one and a wall-clock close are earlier
            // output and are stored as their own messages. Any later reply of the same press (a spoken lookup result) is its own
            // message. A store that cannot derive it (no such method) keeps the relay's own write.
            const pressAnswer = group.finalReply && press?.typed && press.persisted && !press.answerSaved && group.announcementSource === null
              ? await saveTypedAnswer(store, {
                owner: ownerObjectId,
                sessionId,
                requestMessageId: press.persisted.id,
                text,
                model,
                language,
              })
              : undefined;
            if (pressAnswer?.status === 'unavailable' && pressAnswer.reason !== 'no_store') {
              throw new Error('Voice answer was refused for this press');
            }
            const stored = pressAnswer && pressAnswer.status !== 'unavailable' ? pressAnswer : undefined;
            const message = stored?.message ?? await store.addMessage({
              sessionId,
              role: 'jarvis',
              text,
              model,
              sourceItemId: group.booking && replyToTurnId ? `realtime-answer:${replyToTurnId}` : group.id,
              ...(replyToTurnId ? { replyToTurnId } : {}),
            });
            if (!message) throw new Error('Voice transcript was not stored');
            if (stored && press) press.answerSaved = true;
            if (stored?.status === 'existing') {
              group.adopted = true;
              group.messageId = message.id;
              group.storedText = message.text;
              return;
            }
            persistedOutputGroups += 1;
            group.messageId = message.id;
          }
          group.storedText = text;
          if (group.finalReply && group.answers && (replyToTurnId || group.answers.answerSaved)) bookingAnswers.delete(group.answers);
          if (replyToTurnId) group.linked = true;
          app.nowEventHub.publish({ type: 'refresh' });
        })).then(() => {
          if (group.messageId) recordStoredVoiceTurn('jarvis', group.id, group.messageId);
        }).catch((error: unknown) => {
          persistenceFailed = true;
          log.warn({ failure: safeFailure(error), language }, 'voice.transcript_persistence_failed');
          if (termination.isActive && !controller.signal.aborted) closeSession(1011, 'Voice transcript could not be saved');
        });
      group.persisting = write;
      pendingOutputWrites.add(write);
      void write.finally(() => pendingOutputWrites.delete(write));
      return write;
    };

    const drainOutputWrites = async (): Promise<void> => {
      do {
        await Promise.allSettled([...pendingOutputWrites]);
        await persistenceQueue;
      } while (pendingOutputWrites.size > 0);
    };

    const ensureOutputGroup = (providerResponseId?: string): OutputGroup | undefined => {
      if (providerResponseId && completedOutputResponseIds.has(providerResponseId)) {
        return undefined;
      }
      const effectiveResponseId = providerResponseId ?? activeResponseId;
      const existingBinding = effectiveResponseId ? responseBindings.get(effectiveResponseId) : undefined;
      if (existingBinding && (existingBinding.cancelled || existingBinding.epoch !== bargeInEpoch)) {
        return undefined;
      }
      startupGreeting.cancelPendingSend();
      if (activeOutput && !activeOutput.completed) {
        if (!providerResponseId || !activeOutput.providerResponseId || activeOutput.providerResponseId === providerResponseId) {
          return activeOutput;
        }
        finishOutputGroup(activeOutput, 'completed');
      }
      clearPendingAnnouncementWait();
      const toolCallId = pendingToolResponseCallId;
      pendingToolResponseCallId = null;
      const announcementSource = toolCallId === null ? pendingAnnouncementSource : null;
      pendingAnnouncementSource = null;
      const isOpeningOutput = openedOutputGroups === 0;
      openedOutputGroups += 1;
      const boundOwner = effectiveResponseId
        ? existingBinding?.owner
        : (announcementSource === null && toolCallId === null ? shiftNextUnansweredInput(bargeInEpoch) : undefined);
      const owner = announcementSource !== null ? undefined : boundOwner;
      const booking = owner && existingBinding?.kind === 'tool_resume' && !existingBinding.covers?.some(batch => batch.owner !== owner)
        ? bookingAnswers.get(owner)?.facts : undefined;
      const group: OutputGroup = {
        ...(owner && existingBinding?.kind === 'tool_resume' && jointAnswers.has(owner) ? { jointReadback: true } : {}),
        ...(booking ? { booking } : {}),
        id: `voice_${randomUUID().replaceAll('-', '')}`,
        ...(effectiveResponseId ? { providerResponseId: effectiveResponseId } : {}),
        toolCallId,
        announcementSource,
        isOpeningOutput,
        text: '',
        startedAt: clock.now(),
        lastDeltaAt: clock.now(),
        ...(owner ? { answers: owner } : {}),
        requestedText: '',
        lastPersistedAt: clock.now(),
        completed: false,
        hasAudio: false,
        nextEventSequence: 0,
      };
      activeOutput = group;
      sendClient({
        type: 'jarvis.voice.response.started',
        responseId: group.id,
        ...(toolCallId ? { delegationId: toolCallId } : {}),
      });
      refreshActivity('response_started');
      return group;
    };

    const expirePendingAnnouncement = () => {
      const source = pendingAnnouncementSource;
      clearPendingAnnouncementWait();
      if (source === null) return;
      pendingAnnouncementSource = null;
      if (source === 'greeting') startupGreeting.cancel();
      if (termination.isActive && !controller.signal.aborted) statusAnnouncer?.flush();
    };

    /** An announcement response that ended without any output must not leave its marker to capture the next owner response. */
    const settleEndedAnnouncement = (responseId: string | undefined) => {
      if (!responseId || pendingAnnouncementSource === null || pendingResponseCreates.length > 0) return;
      if (responseBindings.get(responseId)?.kind !== 'announcement') return;
      expirePendingAnnouncement();
    };

    const armPendingAnnouncementWait = (source: 'greeting' | 'status') => {
      clearPendingAnnouncementWait();
      pendingAnnouncementSource = source;
      pendingAnnouncementTimer = clock.setTimeout(() => {
        pendingAnnouncementTimer = undefined;
        if (pendingAnnouncementSource !== source) return;
        expirePendingAnnouncement();
      }, VOICE_REPLY_WAIT_MS);
      pendingAnnouncementTimer.unref();
    };

    const sendAnnouncement = (text: string, source: 'greeting' | 'status', brief?: SpokenGreetingBrief): boolean => {
      if (!providerReady || controller.signal.aborted || !termination.isActive || !text.trim()) return false;
      armPendingAnnouncementWait(source);
      enqueueResponseCreate((flight) => {
        if (!sendUpstream(tagResponseCreate(buildSpokenAnnouncementEvent(text, brief), flight))) return false;
        refreshActivity('announcement_sent');
        return true;
      });
      return true;
    };

    const createStartupGreetingController = (enabled: boolean): VoiceStartupGreetingController =>
      createVoiceStartupGreeting({
        enabled,
        continuity: greetingContinuity,
        language,
        carPlay: () => carPlay,
        signal: controller.signal,
        canSpeak: () => providerReady && !piBusy && activeToolBatches.size === 0 &&
          !activeOutput && !activeResponseId && pendingAnnouncementSource === null &&
          !(statusAnnouncer?.hasPending() ?? false) && !currentInput && !latestInput && termination.isActive &&
          !unansweredInputQueue.some(group => group.typed),
        speak: (text, brief) => sendAnnouncement(text, 'greeting', brief),
        log: (event, fields) => log.info({ ...fields, channel: 'voice' }, event),
        onDelivered: ({ sources, terminal }) => {
          startupGreetingNote = { sources, completed: terminal === 'completed' };
          syncRealtimeSessionConfig();
        },
      });

    // Instantiated once persisted voice settings load before upstream connects; no-op until then.
    let startupGreeting: VoiceStartupGreetingController = createStartupGreetingController(false);

    const finishRunningTools = () => {
      for (const toolCallId of [...runningTools]) {
        runningTools.delete(toolCallId);
        sendClient({ type: 'jarvis.voice.tool.finished', toolCallId, running: runningTools.size });
      }
    };

    const emitToolState = (state: 'started' | 'finished', toolCallId: string) => {
      if (state === 'started') {
        if (!termination.isActive || controller.signal.aborted || runningTools.has(toolCallId)) return;
        runningTools.add(toolCallId);
        sendClient({ type: 'jarvis.voice.tool.started', toolCallId, running: runningTools.size });
      } else if (runningTools.delete(toolCallId)) {
        sendClient({ type: 'jarvis.voice.tool.finished', toolCallId, running: runningTools.size });
      }
    };

    const piTurns = createPiVoiceTurns({
      agent: piAgent,
      now: () => clock.now(),
      signal: controller.signal,
      speak: () => true,
      tool: ({ state, toolCallId }) => emitToolState(state, toolCallId),
      busy: (active) => {
        piBusy = active;
        refreshActivity(active ? 'pi_started' : 'pi_finished');
        if (!active) statusAnnouncer?.flush();
      },
      log: (turn) => {
        log.info({ ...turn, channel: 'voice' }, 'voice.pi_turn');
        app.systemStatusReader.recordEvidence('foundry.voice', {
          status: turn.outcome === 'ok' ? 'ok'
            : turn.outcome === 'failed' || turn.outcome === 'timeout' ? 'down' : 'unknown',
          checkedAt: new Date().toISOString(),
          details: {
            configured: true,
            engine: 'realtime',
            deployment: GPT_REALTIME_DEPLOYMENT,
            evidence: 'pi-tool-turn',
            outcome: turn.outcome,
          },
        });
      },
    });

    const corrections = createVoiceCorrections({ app, ownerId: ownerObjectId, ownerSessionId, voiceScope, piTurns });

    const requestGracefulEnd = (reason: string, notifyClient = true) => {
      if (!termination.isActive) return;
      for (const grant of windowsGrants) revokeWindowsGrant(grant);
      for (const batch of activeToolBatches) batch.controller.abort();
      activeToolBatches.clear();
      owedResumes = [];
      piTurns.cancel();
      clearPendingAnnouncementWait();
      startupGreeting.cancelPendingSend();
      statusAnnouncer?.close();
      if (!providerReady) {
        closeSession(1011, reason, notifyClient);
        return;
      }
      handleTerminationEffect(termination.apply({
        type: 'end-requested',
        reason,
        notifyClient,
      }));
    };

    const bindProviderItemId = (group: InputGroup, providerItemId: string) => {
      if (group.providerItemId === providerItemId) return;
      group.providerItemId = providerItemId;
      inputByProviderItemId.set(providerItemId, group);
    };

    const enqueueUnansweredInput = (group: InputGroup) => {
      if (group.boundToResponse || unansweredInputQueue.includes(group)) return;
      unansweredInputQueue.push(group);
    };

    /** Binds the group named by `owner` (a create's own turn), or else the oldest group no create is waiting to answer. */
    const shiftNextUnansweredInput = (requiredEpoch?: number, owner?: InputGroup): InputGroup | undefined => {
      const usable = (group: InputGroup): boolean =>
        !group.boundToResponse && (requiredEpoch === undefined || group.createdEpoch === requiredEpoch);
      if (owner) {
        if (!usable(owner)) return undefined;
        const index = unansweredInputQueue.indexOf(owner);
        if (index >= 0) unansweredInputQueue.splice(index, 1);
        owner.boundToResponse = true;
        owner.claimed = false;
        return owner;
      }
      for (let index = 0; index < unansweredInputQueue.length;) {
        const candidate = unansweredInputQueue[index]!;
        if (candidate.claimed && !candidate.boundToResponse) {
          index += 1;
          continue;
        }
        unansweredInputQueue.splice(index, 1);
        if (usable(candidate)) {
          candidate.boundToResponse = true;
          return candidate;
        }
      }
      if (currentInput && currentInput.committed && !currentInput.claimed && usable(currentInput)) {
        currentInput.boundToResponse = true;
        return currentInput;
      }
      return undefined;
    };

    /** A spoken or typed turn waiting for a reply that no create has been given to answer. */
    const peekUnclaimedInput = (): InputGroup | undefined => {
      const waiting = unansweredInputQueue.find(group =>
        !group.boundToResponse && !group.claimed && group.createdEpoch === bargeInEpoch);
      if (waiting) return waiting;
      return currentInput && currentInput.committed && !currentInput.claimed && !currentInput.boundToResponse &&
        currentInput.createdEpoch === bargeInEpoch ? currentInput : undefined;
    };

    const canInterruptActiveResponse = (): boolean => resolvedVoiceSettings.effective.interruptResponse;
    const hasInFlightAssistantWork = (): boolean =>
      activeOutput !== undefined ||
      activeResponseId !== undefined ||
      activeToolBatches.size > 0 ||
      piBusy ||
      pendingAnnouncementSource !== null ||
      createInFlight !== undefined ||
      pendingResponseCreates.length > 0;
    // Work a reply could legitimately be waiting behind: a response, a tool or PI turn, an announcement or a queued create.
    const hasAssistantWorkAhead = (): boolean => hasInFlightAssistantWork() || pendingToolResumeOwner !== undefined;

    // A committed spoken turn is owed a reply until a response binds it. Age never ends that. Only explicit evidence
    // does: the transcriber heard no words, or the provider has gone quiet for a whole reply wait since the commit with
    // nothing running on our side that the reply could be waiting behind (a long PI turn or a response ahead of it keeps
    // the turn owed for as long as it runs).
    const spokenTurnRelease = (group: InputGroup): 'no_speech' | 'provider_quiet' | undefined => {
      if (group.typed || !group.committed || group.boundToResponse) return undefined;
      if (group.transcriptionFinalized && !group.text.trim()) return 'no_speech';
      const since = Math.max(group.committedAt ?? group.lastDeltaAt, lastProviderEventAt);
      return !hasAssistantWorkAhead() && clock.now() - since >= VOICE_REPLY_WAIT_MS ? 'provider_quiet' : undefined;
    };
    // Speech the provider holds open ends when it hears silence (speech_stopped), when it commits, or when the mic is muted.
    // A client that stops streaming without muting never lets it end, so speech counts as live only while audio still
    // arrives; if frames resume, the same speech is live again. Age alone never ends it.
    const speechIsLive = (): boolean =>
      currentInput?.speechOpen === true && clock.now() - micStreamAt < MIC_STREAM_GAP_MS;
    // Why Dan's typed text must wait for his own speech, from lifecycle state alone: his speech is live, or a committed
    // turn is still owed its reply. A client that says its own capture is paused right now (Maps speech, a system
    // interruption; not a mute) is streaming no more speech, so open speech does not hold that one Send. The claim is
    // read per frame and kept nowhere, so it cannot go stale or outlive a reconnect.
    // A typed press being saved is a turn already owed its reply, before its group exists: nothing else waits behind it as idle.
    let typedPressSaving = false;
    const ownerInputBusyReason = (captureSuspended = false): 'mic_input' | 'unanswered_turn' | undefined =>
      !captureSuspended && speechIsLive() ? 'mic_input' :
      typedPressSaving || unansweredInputQueue.some(group =>
        !group.boundToResponse && (group.typed === true || spokenTurnRelease(group) === undefined)) ? 'unanswered_turn' :
      undefined;

    const newInputGroup = (providerItemId?: string): InputGroup => {
      startupGreeting.cancelPendingSend();
      if (canInterruptActiveResponse() || !hasInFlightAssistantWork()) {
        clearPendingAnnouncementWait();
        pendingAnnouncementSource = null;
        startupGreeting.onOwnerInput();
      }
      if (handledToolCalls.size >= MAX_TRANSCRIPTS_PER_SESSION) {
        closeSession(1008, 'Too many voice turns');
      }
      // The view is taken here, where the spoken turn begins and before it awaits anything (transcription, the persistence queue,
      // its own save), so a stop that lands while it is being saved is never taken for one it had in view. The scroll on the shared tab
      // is read at the same moment and kept for this turn alone: a stop Dan asks for answers to that scroll, never to a newer one.
      // Left out when unknown; a duplicate speech_started never replaces it.
      const requestView = app.workContext?.acceptRequest(ownerObjectId);
      const expectedMotion = windowsOrigin ? scrollMotionAtCue(request, windowsOrigin) : undefined;
      const group: InputGroup = {
        carPlay,
        createdEpoch: bargeInEpoch,
        ...(windowsOrigin ? { windowsOrigin } : {}),
        ...(mail ? {mail} : {}),
        ...(requestView ? { requestView } : {}),
        ...(expectedMotion !== undefined ? { expectedMotion } : {}),
        ...(pendingBriefing ? { briefing: pendingBriefing } : {}),
        ...(providerItemId ? { providerItemId } : {}),
        id: `input_${randomUUID().replaceAll('-', '')}`,
        sequence: ++turnSequence,
        text: '',
        lastDeltaAt: clock.now(),
        completedSent: false,
        committed: false,
        transcriptionFinalized: false,
        transcriptionFailed: false,
        transcriptionWaiters: [],
        boundToResponse: false,
        locked: false,
        nextEventSequence: 0,
      };
      pendingBriefing = undefined;
      if (!windowsOrigin) iphoneVision?.beginScreenTurn(group.id);
      currentInput = group;
      latestInput = group;
      if (providerItemId) inputByProviderItemId.set(providerItemId, group);
      return group;
    };

    const sendInputCompletion = (group: InputGroup) => {
      if (group.completedSent || !group.transcriptionFinalized || group.transcriptionFailed || !group.text.trim()) return;
      group.completedSent = true;
      const shareId = iphoneVision?.screenShareForTurn(group.id);
      sendClient({
        type: 'jarvis.voice.input_transcript.completed',
        itemId: group.id,
        ...(shareId ? { shareId } : {}),
        transcript: group.text,
      });
    };

    const persistOwnerGroup = (
      group: InputGroup,
      reason: 'transcription_completed' | 'tool_call' | 'before_output' | 'session_end' | 'typed_input',
    ): Promise<ConversationMessage> => {
      if (group.persisted) return Promise.resolve(group.persisted);
      if (group.persistence) return group.persistence;
      const turnText = group.text.trim();
      const allowSessionEndFlush = reason === 'session_end' && !group.committed && !group.transcriptionFailed;
      if ((!group.transcriptionFinalized && !allowSessionEndFlush) || group.transcriptionFailed || !turnText) {
        return Promise.reject(new Error('Cannot persist unfinalized owner transcription'));
      }
      if (group.transcriptionFinalized) sendInputCompletion(group);
      group.locked = true;
      log.info({
        groupId: group.id,
        textLength: turnText.length,
        reason,
        language,
      }, 'voice.owner_group_persisted');
      const persistence = (async () => {
        await sessionReady;
        if (!sessionId) throw new Error('Voice session was not created');
        const activeSessionId = sessionId;
        const message = await serializePersistence(async () => await store.addMessage({
          sessionId: activeSessionId,
          role: 'dan',
          text: turnText,
          model: null,
          sourceItemId: group.id,
        }));
        if (!message) throw new Error('Voice owner message was not stored');
        // The view taken when this turn began is bound to this message at its first storage, before any tool call can resolve a stop
        // for it. The group's memoised persistence means a retry never binds again, a later message never reuses it, and a turn with
        // no view stays unknown.
        if (group.requestView) app.workContext?.noteRequest(ownerObjectId, message.id, group.requestView);
        group.persisted = message;
        recordStoredVoiceTurn('dan', group.id, message.id);
        app.nowEventHub.publish({ type: 'refresh' });
        return message;
      })();
      group.persistence = persistence;
      return persistence;
    };

    // A direct reply can finish before MAI finalises the words it answers. The reply is stored and shown after them, for at most one bounded wait and never on the audio path.
    // The wait ends at once when the session is tearing down: MAI is closed then and no final can still arrive.
    const awaitOwnerFinal = (owner: InputGroup): Promise<void> => {
      if (
        owner.transcriptionFinalized || owner.transcriptionFailed || owner.persisted || owner.persistence ||
        !maiTranscription || !maiTranscription.isAvailable() || controller.signal.aborted
      ) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const done = () => {
          clock.clearTimeout(timer);
          controller.signal.removeEventListener('abort', done);
          const idx = owner.transcriptionWaiters.indexOf(done);
          if (idx >= 0) owner.transcriptionWaiters.splice(idx, 1);
          resolve();
        };
        const timer = clock.setTimeout(done, TOOL_TRANSCRIPT_WAIT_MS);
        timer.unref();
        owner.transcriptionWaiters.push(done);
        controller.signal.addEventListener('abort', done, { once: true });
      });
    };

    const settleOwnerTurnBefore = async (output: OutputGroup): Promise<void> => {
      const owner = output.answers;
      if (!owner) return;
      if (owner.persisted) return;
      await awaitOwnerFinal(owner);
      if (owner.persisted) return;
      if (owner.persistence) {
        await owner.persistence.catch(() => undefined);
        return;
      }
      if (owner.transcriptionFinalized && !owner.transcriptionFailed && owner.text.trim()) {
        await persistOwnerGroup(owner, 'before_output').catch(() => undefined);
      }
    };

    type MaiWaitOutcome = 'finalized' | 'failed' | 'timeout' | 'unavailable' | 'aborted';
    const maiCounters = { groupsBound: 0, groupsCommitted: 0, groupsFinalized: 0, groupsFailed: 0, toolWaits: 0, dispatches: 0 };
    let lastMaiWaitOutcome: MaiWaitOutcome | undefined;
    let maiUnavailableNoticeSent = false;
    let maiTranscriptionFailedOnce = false;
    let maiLastFailure: Record<string, string | number> | undefined;
    // Content-free sidecar position and counters: never a transcript, token, URL or provider message.
    const maiDiagnosticFields = (): Record<string, unknown> => {
      if (!maiTranscription) return {};
      const d = maiTranscription.diagnostics();
      return {
        stage: d.stage,
        attempts: d.attempts,
        elapsedMs: d.elapsedMs,
        sessionCreated: d.sessionCreated,
        sessionUpdated: d.sessionUpdated,
        audioSent: d.audioSent,
        appendsSent: d.appendsSent,
        appendsQueued: d.appendsQueued,
        commitsSent: d.commitsSent,
        commitAcks: d.commitAcks,
        finalsReceived: d.finalsReceived,
        finalsUnmatched: d.finalsUnmatched,
        pendingCommits: d.pendingCommits,
        ...maiCounters,
        ...(maiLastFailure ?? {}),
        ...(lastMaiWaitOutcome ? { waitOutcome: lastMaiWaitOutcome } : {}),
        language,
      };
    };
    // Said once instead of listening silently, in both session languages because the owner may be speaking Danish.
    // No claim about earlier or in-flight commands: only this request is known to be blocked.
    const announceMaiUnavailable = (): boolean => {
      if (!maiTranscriptionFailedOnce || maiUnavailableNoticeSent) return false;
      maiUnavailableNoticeSent = sendAnnouncement(MAI_UNAVAILABLE_ANNOUNCEMENT, 'status');
      return maiUnavailableNoticeSent;
    };
    const awaitFinalTranscription = (group: InputGroup, signal: AbortSignal): Promise<boolean> => {
      maiCounters.toolWaits += 1;
      if (group.transcriptionFailed) {
        lastMaiWaitOutcome = 'failed';
        return Promise.resolve(false);
      }
      if (group.transcriptionFinalized) {
        const finalized = Boolean(group.text.trim());
        lastMaiWaitOutcome = finalized ? 'finalized' : 'failed';
        return Promise.resolve(finalized);
      }
      if (maiTranscription && !maiTranscription.isAvailable()) {
        lastMaiWaitOutcome = 'unavailable';
        return Promise.resolve(false);
      }
      if (signal.aborted) {
        lastMaiWaitOutcome = 'aborted';
        return Promise.resolve(false);
      }
      return new Promise<boolean>((resolve) => {
        let settled = false;
        let timedOut = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clock.clearTimeout(timer);
          signal.removeEventListener('abort', done);
          const idx = group.transcriptionWaiters.indexOf(done);
          if (idx >= 0) group.transcriptionWaiters.splice(idx, 1);
          const finalized = group.transcriptionFinalized && !group.transcriptionFailed && Boolean(group.text.trim());
          lastMaiWaitOutcome = finalized ? 'finalized'
            : group.transcriptionFailed ? 'failed'
              : timedOut ? 'timeout'
                : signal.aborted ? 'aborted' : 'failed';
          resolve(finalized);
        };
        const timer = clock.setTimeout(() => {
          timedOut = true;
          done();
        }, TOOL_TRANSCRIPT_WAIT_MS);
        timer.unref();
        group.transcriptionWaiters.push(done);
        signal.addEventListener('abort', done, { once: true });
      });
    };
    // A wait that ends without an owner final is diagnosable even when the socket never failed.
    const waitForFinalTranscription = async (group: InputGroup, signal: AbortSignal): Promise<boolean> => {
      const startedAt = clock.now();
      const finalized = await awaitFinalTranscription(group, signal);
      if (!finalized && lastMaiWaitOutcome && maiTranscription) {
        log.warn({
          ...maiDiagnosticFields(),
          waitMs: Math.max(0, Math.round(clock.now() - startedAt)),
          groupFinalized: group.transcriptionFinalized,
          groupFailed: group.transcriptionFailed,
        }, 'voice.mai_wait_outcome');
      }
      return finalized;
    };

    /**
     * Revalidates a group's pinned Windows origin at dispatch against the latest authorized same-owner/same-client
     * session state. Never retargets an in-flight utterance to a new surface or tab, never escalates or substitutes
     * a grant, and drops any revoked, dropped, or replaced starting grant unconditionally.
     */
    const resolveDispatchWindowsOrigin = (bound: WindowsTurnOrigin | undefined): WindowsTurnOrigin | undefined => {
      if (!bound) return undefined;
      const stripGrant = (origin: WindowsTurnOrigin): WindowsTurnOrigin => ({
        clientId: origin.clientId,
        ownerId: origin.ownerId,
        surface: origin.surface,
        ...(origin.tabId ? { tabId: origin.tabId } : {}),
      });
      if (!bound.grant) return stripGrant(bound);
      // A share that ends before or during the request leaves it no Windows access, as in Chat and Live, never the
      // access an unshared request has.
      const startingGrant = bound.grant;
      const held = () => !app.workspaceCommands.windowsBrowser.isRevoked(startingGrant);
      const live = windowsOrigin;
      if (!live || live.ownerId !== bound.ownerId || live.clientId !== bound.clientId) {
        return { ...stripGrant(bound), held };
      }
      const boundGrantValid =
        live.grant === bound.grant &&
        live.surface === bound.surface &&
        live.tabId === bound.tabId &&
        held();
      return { ...(boundGrantValid ? bound : stripGrant(bound)), held };
    };

    const wakeTranscriptionWaiters = (group: InputGroup) => {
      const waiters = group.transcriptionWaiters.splice(0);
      for (const wake of waiters) wake();
    };

    const recordMaiAudioUsage = () => {
      if (!maiTranscription || !effectiveTranscriptionModel || !app.usageStore?.recordAudioTranscriptionUsage) return;
      const audioSeconds = maiTranscription.takeUnmeteredAudioSeconds();
      if (audioSeconds <= 0) return;
      const seq = ++maiUsageSeq;
      const recordUsage = app.usageStore.recordAudioTranscriptionUsage;
      const task = sessionReady.then(async () => {
        if (!sessionId) return;
        await recordUsage({
          model: effectiveTranscriptionModel,
          audioSeconds,
          eventId: `voice_mai:${sessionId}:${seq}`,
        });
      }).catch(() => {
        log.warn({ language }, 'voice.mai_usage_recording_failed');
      }).finally(() => {
        maiUsageTasks.delete(task);
      });
      maiUsageTasks.add(task);
    };

    const resolveMaiActiveInput = (): InputGroup => {
      if (currentInput && !currentInput.persisted && !currentInput.locked &&
          !currentInput.transcriptionFinalized && !currentInput.transcriptionFailed) {
        return currentInput;
      }
      return newInputGroup();
    };

    if (connectTranscription && effectiveTranscriptionModel) {
      maiTranscription = createMaiTranscriptionClient<InputGroup>({
        getToken: getTranscriptionToken ?? getToken,
        connect: connectTranscription,
        deploymentName: effectiveTranscriptionModel,
        signal: controller.signal,
        getActiveTurn: () => (
          currentInput && !currentInput.committed && !currentInput.transcriptionFinalized && !currentInput.transcriptionFailed
            ? currentInput
            : undefined
        ),
        onDelta: ({ turn, delta, finalizedText, eventId }) => {
          if (!termination.isActive || controller.signal.aborted) return;
          const group = turn ?? resolveMaiActiveInput();
          if (group.transcriptionFinalized || group.transcriptionFailed || group.completedSent) return;
          if (finalizedText.length > MAX_TRANSCRIPT_CHARACTERS) return;
          group.text = finalizedText;
          group.lastDeltaAt = clock.now();
          windowsControlTiming.recordDelta(group.id, group.lastDeltaAt);
          limits.touch();
          sendClient({
            type: 'jarvis.voice.input_transcript.delta',
            itemId: group.id,
            delta,
            eventId: eventId ?? `${group.id}:${group.nextEventSequence++}`,
          });
        },
        onIntermediate: ({ turn, intermediate, finalizedText, hypothesis, eventId }) => {
          if (!termination.isActive || controller.signal.aborted) return;
          const group = turn ?? resolveMaiActiveInput();
          if (group.transcriptionFinalized || group.transcriptionFailed || group.completedSent) return;
          if (hypothesis.length > MAX_TRANSCRIPT_CHARACTERS) return;
          group.lastDeltaAt = clock.now();
          limits.touch();
          sendClient({
            type: 'jarvis.voice.input_transcript.intermediate',
            itemId: group.id,
            finalized: finalizedText,
            intermediate,
            transcript: hypothesis,
            eventId: eventId ?? `${group.id}:${group.nextEventSequence++}`,
          });
        },
        onCompleted: ({ turn: group, transcript }) => {
          recordMaiAudioUsage();
          if (group.transcriptionFinalized || group.transcriptionFailed) return;
          const trimmed = transcript.trim();
          group.text = trimmed;
          group.transcriptionFinalized = true;
          if (trimmed) maiCounters.groupsFinalized += 1;
          group.lastDeltaAt = clock.now();
          wakeTranscriptionWaiters(group);
          if (!trimmed) return;
          recordVoiceHistory('dan', group.id, trimmed);
          limits.touch();
          if (!termination.isActive || controller.signal.aborted) return;
          const unclear = group.overStopSpeech === true && standaloneStop(group, trimmed) !== undefined;
          if (!group.overStopSpeech) stopOnSpokenStop(group, trimmed);
          lastSpokenTurn = { text: trimmed, committedAt: group.committedAt ?? clock.now() };
          void persistOwnerGroup(group, 'transcription_completed').then(() => { if (unclear) tellUnclearStop(); }, (error: unknown) => {
            if (controller.signal.aborted) return;
            log.warn({ failure: safeFailure(error), language }, 'voice.direct_transcript_failed');
            closeSession(1011, 'Voice turn could not be saved');
          });
        },
        onFailed: ({ reason, pendingTurns, diagnostics }) => {
          recordMaiAudioUsage();
          maiCounters.groupsFailed += pendingTurns.filter((turn) => !turn.transcriptionFinalized).length;
          const providerFields = maiProviderErrorLogFields(diagnostics.providerError);
          maiLastFailure = {
            cause: reason,
            ...(diagnostics.httpStatus !== undefined ? { httpStatus: diagnostics.httpStatus } : {}),
            ...(diagnostics.closeCode !== undefined ? { closeCode: diagnostics.closeCode } : {}),
            ...providerFields,
          };
          log.warn({
            stage: diagnostics.stage,
            cause: reason,
            ...(diagnostics.httpStatus !== undefined ? { httpStatus: diagnostics.httpStatus } : {}),
            ...(diagnostics.closeCode !== undefined ? { closeCode: diagnostics.closeCode } : {}),
            ...providerFields,
            attempts: diagnostics.attempts,
            elapsedMs: diagnostics.elapsedMs,
            sessionCreated: diagnostics.sessionCreated,
            sessionUpdated: diagnostics.sessionUpdated,
            audioSent: diagnostics.audioSent,
            retryable: diagnostics.retryable,
            appendsSent: diagnostics.appendsSent,
            appendsQueued: diagnostics.appendsQueued,
            commitsSent: diagnostics.commitsSent,
            commitAcks: diagnostics.commitAcks,
            finalsReceived: diagnostics.finalsReceived,
            finalsUnmatched: diagnostics.finalsUnmatched,
            pendingCommits: diagnostics.pendingCommits,
            ...maiCounters,
            ...(lastMaiWaitOutcome ? { waitOutcome: lastMaiWaitOutcome } : {}),
            language,
          }, 'voice.mai_transcription_failed');
          for (const turn of pendingTurns) {
            if (!turn.transcriptionFinalized) {
              turn.transcriptionFailed = true;
              wakeTranscriptionWaiters(turn);
            }
          }
          if (currentInput && !currentInput.transcriptionFinalized) {
            currentInput.transcriptionFailed = true;
            wakeTranscriptionWaiters(currentInput);
          }
          // Say it once instead of listening silently; no voice request can run without Dan's actual transcript.
          maiTranscriptionFailedOnce = true;
          announceMaiUnavailable();
        },
      });
    }

    const receiveInputBufferCommitted = (event: Record<string, unknown>) => {
      const validItemId = typeof event.item_id === 'string' && VALID_ITEM_PATTERN.test(event.item_id)
        ? event.item_id : undefined;
      let group: InputGroup;
      if (validItemId && inputByProviderItemId.has(validItemId)) {
        group = inputByProviderItemId.get(validItemId)!;
      } else if (currentInput && !currentInput.committed &&
          (!validItemId || !currentInput.providerItemId || currentInput.providerItemId === validItemId)) {
        group = currentInput;
        if (validItemId) bindProviderItemId(group, validItemId);
      } else {
        group = newInputGroup(validItemId);
      }
      group.committed = true;
      group.speechOpen = false;
      group.committedAt = clock.now();
      group.lastDeltaAt = clock.now();
      maiCounters.groupsBound += 1;
      enqueueUnansweredInput(group);
      if (currentInput === group) currentInput = undefined;
      const committedToMai = maiTranscription?.commitTurn(group) ?? false;
      if (committedToMai) maiCounters.groupsCommitted += 1;
      if (!committedToMai && !group.transcriptionFinalized) {
        group.transcriptionFailed = true;
        wakeTranscriptionWaiters(group);
      }
      limits.touch();
    };

    const playbackLive = (): boolean => {
      // Spans are in playing order, so the last one runs out last.
      const last = playbackSpans.at(-1);
      return last !== undefined && last.until + PLAYBACK_TAIL_GRACE_MS > clock.now();
    };

    const queuePlayback = (responseId: string, sentAt: number, durationMs: number): void => {
      while (playbackSpans.length > 0 && playbackSpans[0]!.until + PLAYBACK_TAIL_GRACE_MS <= sentAt) playbackSpans.shift();
      const last = playbackSpans.at(-1);
      // The client plays each chunk right after the one before it, and one reply after the other.
      if (last && last.responseId === responseId && last.until > sentAt) {
        last.until += durationMs;
        last.queuedMs += durationMs;
        return;
      }
      const startedAt = last && last.until > sentAt ? last.until : sentAt;
      playbackSpans.push({ responseId, startedAt, until: startedAt + durationMs, queuedMs: durationMs });
      if (playbackSpans.length > MAX_PLAYBACK_SPANS) playbackSpans.shift();
    };

    // The provider can finish a reply while its audio is still playing on the device, so there is no response left to
    // cancel upstream. Both clients stop playing only for a cancelled reply, so every reply that still has audio queued
    // at this moment is cancelled: Dan spoke over all of it. A reply with nothing playing is never named, not even to
    // reach a client that matches only its newest reply, and a reply that starts after this call is never in the list.
    const interruptQueuedPlayback = (
      reason: 'speech_started' | 'typed_input', queued: readonly PlaybackSpan[], alreadyCancelledId: string | undefined,
    ): boolean => {
      const cut = queued.filter(span => span.responseId !== alreadyCancelledId);
      if (cut.length === 0 || !termination.isActive || controller.signal.aborted) return false;
      const now = clock.now();
      const replies = new Set(cut.map(span => span.responseId));
      for (const responseId of replies) sendClient({ type: 'jarvis.voice.response.cancelled', responseId });
      const queuedMs = cut.reduce((total, span) => total + span.queuedMs, 0);
      const remainingMs = Math.max(0, cut[cut.length - 1]!.until - now);
      log.info({
        reason,
        queuedMs: Math.round(queuedMs),
        playedMs: Math.round(Math.max(0, queuedMs - remainingMs)),
        remainingMs: Math.round(remainingMs),
        replies: replies.size,
        language,
      }, 'voice.playback_interrupted');
      return true;
    };

    // A lookup or draft that has already started outlives the audio, whatever else its response called: a Windows control or
    // navigation is refused next to a lookup and never dispatched with it, so a dispatched lookup is the only thing the batch
    // can still be doing. A control that acts on the screen is tied to what Dan was looking at when he spoke, and a request
    // still waiting for its transcript was never confirmed, so both stop when he talks over Jarvis.
    const survivesPlaybackInterrupt = (batch: ActiveToolBatch): boolean =>
      batch.slots.some(slot => slot.dispatched && isLookupSlot(slot));

    // Work Dan can interrupt by speaking or typing: what is playing, queued or being created, and any control batch. A lookup or
    // draft is not part of it.
    const hasAudioWorkAhead = (): boolean =>
      activeOutput !== undefined ||
      activeResponseId !== undefined ||
      pendingAnnouncementSource !== null ||
      createInFlight !== undefined ||
      pendingResponseCreates.length > 0 ||
      pendingToolResumeOwner !== undefined ||
      [...activeToolBatches].some(batch => !survivesPlaybackInterrupt(batch));

    // A resume send keeps the batches it is speaking for, so a create that Dan cut before its response existed gives them back.
    const resumeSends = new WeakMap<SendResponseCreate, { taken: ActiveToolBatch[] | undefined }>();
    const restoreResume = (send: SendResponseCreate): void => {
      const state = resumeSends.get(send);
      if (!state?.taken) return;
      const taken = state.taken.filter(batch => !batch.controller.signal.aborted);
      state.taken = undefined;
      owedResumes = [...taken, ...owedResumes.filter(batch => !taken.includes(batch))];
    };

    // Dan speaking or typing over Jarvis cuts the audio: what is playing, queued or being created. It does not end a lookup or
    // draft, which keeps running; its result is spoken once the conversation is quiet again (see requestToolResume).
    const interruptPlayback = (reason: 'speech_started' | 'typed_input'): void => {
      for (const binding of responseBindings.values()) {
        binding.cancelled = true;
      }
      if (activeResponseId) markResponseCancelled(activeResponseId);
      bargeInEpoch += 1;
      // Discard pre-barge-in unanswered turns so a late or next response cannot bind an interrupted turn.
      while (unansweredInputQueue.length > 0 && unansweredInputQueue[0]!.createdEpoch < bargeInEpoch) {
        const stale = unansweredInputQueue.shift()!;
        stale.boundToResponse = true;
      }
      startupGreeting.cancelPendingSend();
      clearPendingAnnouncementWait();
      pendingAnnouncementSource = null;
      pendingResponseCreates.length = 0;
      // A create already on the wire cannot be recalled: its response is cancelled the moment it is created.
      if (createInFlight) {
        createInFlight.stale = true;
        restoreResume(createInFlight.send);
      }
      pendingToolResponseCallId = null;
      pendingToolResumeOwner = undefined;
      pendingToolResumeEpoch = undefined;
      let stoppedControl = false;
      for (const batch of [...activeToolBatches]) {
        if (survivesPlaybackInterrupt(batch)) continue;
        stoppedControl = true;
        stopBatch(batch);
      }
      const queuedPlayback = playbackSpans.filter(span => span.until + PLAYBACK_TAIL_GRACE_MS > clock.now());
      playbackSpans.length = 0;
      const cancelledOutput = activeOutput;
      if (cancelledOutput) finishOutputGroup(cancelledOutput, 'cancelled');
      // A cancelled active reply makes the clients flush the audio it was playing; replies finished earlier may still be queued.
      const interruptedPlayback = interruptQueuedPlayback(reason, queuedPlayback, cancelledOutput?.id);
      if (activeResponseId && responseCancelSentForId !== activeResponseId) {
        responseCancelSentForId = activeResponseId;
        sendUpstream({ type: 'response.cancel' });
        armCancelledTerminalWatchdog(activeResponseId);
      }
      if (cancelledOutput || interruptedPlayback || activeResponseId || createInFlight || stoppedControl) {
        publishActivity('interrupted', reason);
      }
    };

    // Typed owner text (Windows and iPhone scopes): one accepted turn per client message ID for this connection. `origin` and `mail` are
    // the pieces of the press's context (as `voicePressContext` shapes them) that the press was stored with.
    const typedTurns = new Map<string, { hash: string; messageId?: string; joins?: string; origin?: string; mail?: string }>();
    // IDs whose last attempt on this call ended without a stored outcome (refused, conflicting, unavailable or lost). The same ID again
    // is a retry reconciling an old receipt, which never cuts the sound of a newer response: only an attempt that stores the press does.
    const unsettledPresses = new Set<string>();
    const TYPED_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
    const TYPED_EVENT_KEYS = new Set([
      'type', 'clientMessageId', 'text', 'windowsOrigin', 'windowsTabGrant', 'mailSelection', 'microphoneSuspended',
      ...(typedCorrections ? ['joins'] : []),
    ]);
    // The iPhone has no Windows origin, tab grant or Mail selection to bind, so any of them is an invalid frame.
    const IPHONE_TYPED_EVENT_KEYS = new Set(['type', 'clientMessageId', 'text', 'microphoneSuspended', ...(typedCorrections ? ['joins'] : [])]);
    // `joins` is the stored message ID of the running lookup the owner chose to correct. It is never filled in by the relay.
    const TYPED_JOINS_PATTERN = /^[1-9]\d{0,18}$/u;
    const contextPiece = (context: ReturnType<typeof voicePressContext>, key: 'windowsOrigin' | 'mailSelection'): string | undefined =>
      context?.[key] === undefined ? undefined : JSON.stringify(context[key]);
    // A retry of a known ID that names the context again must name the one the press was stored with: the text hash alone does not
    // identify a press, and the store refuses the same change as a payload conflict across connections. A retry that names none
    // asserts nothing and is the same press.
    const retryChangesContext = (event: Record<string, unknown>, known: { origin?: string; mail?: string }): boolean => {
      if (event.windowsOrigin !== undefined) {
        const origin = isWindowsOriginInput(event.windowsOrigin) ? event.windowsOrigin : undefined;
        if (!origin || contextPiece(voicePressContext({ windowsOrigin: origin }), 'windowsOrigin') !== known.origin) return true;
      }
      if (event.mailSelection === null) return known.mail !== undefined;
      if (event.mailSelection !== undefined) {
        const parsed = mailSelectionSchema.safeParse(event.mailSelection);
        if (!parsed.success || contextPiece(voicePressContext({ mailSelection: parsed.data }), 'mailSelection') !== known.mail) return true;
      }
      return false;
    };
    // A Home call first needs its spoken request and the final briefing read at PI handoff.
    let controlsReady = (voiceScope === 'windows' || voiceScope === 'iphone') && !optedIn;
    // True once an accepted typed turn carried the binding; the first audio then must not bind again.
    let typedBound = false;

    const receiveTypedInput = (event: Record<string, unknown>): void => {
      if (voiceScope !== 'windows' && voiceScope !== 'iphone') {
        closeSession(1008, 'Unsupported voice event');
        return;
      }
      const rawId = event.clientMessageId;
      if (typeof rawId !== 'string' || !TYPED_UUID_PATTERN.test(rawId.toLowerCase())) {
        closeSession(1008, 'Invalid voice event');
        return;
      }
      const clientMessageId = rawId.toLowerCase();
      const receipt = (
        reason: 'invalid' | 'not_ready' | 'busy' | 'unavailable' | 'conflict',
        busyReason?: 'mic_input' | 'unanswered_turn' | 'assistant_work',
      ): void => {
        log.info({
          outcome: reason, ...(busyReason ? { busyReason } : {}), channel: 'voice', scope: voiceScope, language,
        }, 'voice.typed_input');
        sendClient({
          type: 'jarvis.voice.input_text.receipt',
          clientMessageId: rawId,
          status: 'rejected',
          reason,
        });
      };
      if (!controlsReady || (optedIn && (event.mailSelection !== undefined || event.windowsOrigin !== undefined || event.windowsTabGrant !== undefined || event.joins !== undefined))) return receipt('unavailable');
      const rawText = event.text;
      const awaitingReceipt = typedTurns.get(clientMessageId)?.messageId === undefined && typedTurns.has(clientMessageId);
      const allowedKeys = voiceScope === 'iphone' ? IPHONE_TYPED_EVENT_KEYS : TYPED_EVENT_KEYS;
      if (
        typeof rawText !== 'string' || rawText.length > voiceInputTextMaxChars || /\p{Surrogate}/u.test(rawText) ||
        !rawText.trim() || !Object.keys(event).every(key => allowedKeys.has(key)) ||
        (event.microphoneSuspended !== undefined && typeof event.microphoneSuspended !== 'boolean') ||
        (event.joins !== undefined && !(typeof event.joins === 'string' && TYPED_JOINS_PATTERN.test(event.joins)))
      ) {
        if (awaitingReceipt) {
          closeSession(1008, 'Invalid voice event');
          return;
        }
        return receipt('invalid');
      }
      const text = rawText.trim();
      const hash = createHash('sha256').update(text).digest('hex');
      const joins = typeof event.joins === 'string' ? event.joins : undefined;
      const known = typedTurns.get(clientMessageId);
      if (known) {
        // A retry that names another lookup, or that adds or drops the lookup its ID was first sent with, is not the same press.
        if (known.hash !== hash || retryChangesContext(event, known) || known.joins !== joins) {
          // While the first turn is still being saved its receipt is pending for this id; a rejection under the
          // same id could be taken for that receipt, so the outcome is left unknown by closing the call.
          if (known.messageId === undefined) {
            closeSession(1008, 'Invalid voice event');
            return;
          }
          return receipt('conflict');
        }
        // A duplicate of a turn still being saved is dropped: the original receipt follows.
        if (known.messageId !== undefined) {
          sendClient({
            type: 'jarvis.voice.input_text.receipt',
            clientMessageId: rawId,
            status: 'accepted',
            messageId: known.messageId,
          });
        }
        return;
      }
      // CarPlay is a hands-free surface, and a Windows origin bound to an iPhone-scoped call is not a phone: neither
      // takes typed text, and the refusal consumes nothing.
      if (voiceScope === 'iphone' && (carPlay || windowsOrigin !== undefined)) return receipt('unavailable');
      if (!providerReady || !sessionId) return receipt('not_ready');
      // Live mic speech and committed turns still owed their reply are never discarded by typed text; only explicit
      // lifecycle evidence (see ownerInputBusyReason) lets a turn go. In-flight assistant work is cancelled first only
      // when the owner allows interrupting; otherwise the draft is refused.
      const assistantWork = hasAssistantWorkAhead();
      const captureSuspended = event.microphoneSuspended === true;
      const busyReason = ownerInputBusyReason(captureSuspended) ??
        (assistantWork && !canInterruptActiveResponse() ? 'assistant_work' : undefined);
      if (busyReason) return receipt('busy', busyReason);
      // Speech still open past the busy gate is speech no audio is arriving for: the provider cannot hear it end. Speech
      // released because the client said its capture is paused (and a frame was still arriving) is reported as that alone.
      const suspendedSpeech = captureSuspended && speechIsLive();
      const stalledSpeech = currentInput?.speechOpen === true && !suspendedSpeech;
      if (typedTurns.size >= MAX_TRANSCRIPTS_PER_SESSION) return receipt('unavailable');
      if (event.windowsTabGrant !== undefined && (
        receivedAudio || event.windowsOrigin === undefined || windowsOrigin !== undefined
      )) {
        closeSession(1008, 'Invalid Windows tab context');
        return;
      }
      // The first typed frame is the binding frame only while nothing is bound and no audio has arrived.
      const bindingFrame = !receivedAudio && !windowsOrigin;
      if (event.mailSelection !== undefined && (!bindingFrame || event.windowsOrigin === undefined)) {
        closeSession(1008, 'Invalid Mail context');
        return;
      }
      if (event.windowsOrigin !== undefined && !windowsOrigin) {
        const bound = withVoiceTab(
          app.workspaceCommands.resolveWindowsOrigin(request.principal!.objectId, event.windowsOrigin),
          event.windowsTabGrant,
        );
        if (!bound || (bound.grant && app.workspaceCommands.windowsBrowser.isRevoked(bound.grant))) {
          closeSession(1008, 'Windows workspace connection changed');
          return;
        }
        windowsOrigin = bound;
        windowsOriginInput = isWindowsOriginInput(event.windowsOrigin) ? event.windowsOrigin : undefined;
        if (windowsOrigin.grant) windowsGrants.add(windowsOrigin.grant);
        typedBound = true;
        if (event.mailSelection !== undefined && !updateMail(event.mailSelection, event.windowsOrigin, false)) {
          closeSession(1008, 'Invalid Mail context');
          return;
        }
        syncRealtimeSessionConfig();
      }

      // The server's view of the owner's stops is taken here, at acceptance: after every gate that can refuse the frame, before the
      // cut, the persistence queue or anything else this press awaits, and kept for this request alone. It is bound to the stored
      // message only where this attempt stores it.
      const requestView = app.workContext?.acceptRequest(ownerObjectId);
      // Its place in Dan's turns is taken now too, so a "Stop" said before it was stored ends it and one said after does not.
      const pressSequence = ++turnSequence;
      // The scroll on the shared tab is read at this same moment, before anything this press awaits.
      const motionAtAcceptance = windowsOrigin ? scrollMotionAtCue(request, windowsOrigin) : undefined;
      // Whatever spoken turn is still queued here is one the gate released (nothing was heard, or the provider has gone
      // quiet): drop it so no later provider reply is taken for an answer to it. The cut follows with it: a new Send stops the
      // sound at once and never waits for storage, while a retry of an ID that earlier ended without a stored outcome only
      // reconciles an old receipt and cuts nothing unless this attempt is the one that stores the press.
      const released = { no_speech: 0, provider_quiet: 0 };
      const abandonedAtPress = [...unansweredInputQueue];
      const cutForPress = (): void => {
        for (const abandoned of abandonedAtPress) {
          const index = unansweredInputQueue.indexOf(abandoned);
          if (index < 0) continue;
          unansweredInputQueue.splice(index, 1);
          const why = spokenTurnRelease(abandoned);
          if (why) released[why] += 1;
          abandoned.boundToResponse = true;
        }
        if (hasAudioWorkAhead() || (canInterruptActiveResponse() && playbackLive())) interruptPlayback('typed_input');
        // Speech that was not open (stopped, muted or never real) but commits later still belongs to the new epoch.
        if (currentInput && !currentInput.committed && !currentInput.boundToResponse) currentInput.createdEpoch = bargeInEpoch;
        startupGreeting.cancelPendingSend();
        startupGreeting.onOwnerInput();
      };
      const reconciling = unsettledPresses.has(clientMessageId);
      if (!reconciling) cutForPress();
      // Stopping the sound above never waits for storage. What follows is the press itself: the confirmed owner and this
      // conversation, resolved once here, with the same client message ID and the words and the stable context that give them meaning.
      // The origin and Mail selection are the ones this frame was authorized with; a later change to either never edits this press.
      const pressSessionId = sessionId;
      const originAtPress = windowsOrigin;
      const originInputAtPress = windowsOriginInput;
      const mailAtPress = mail;
      // A correction is bound here, at acceptance, to the one advertised lookup its root started and to the origin this connection resolves
      // now; storage may take a while, and `correctStoredPress` offers the words only if all of it still holds.
      const correction = joins === undefined ? undefined : {
        binding: corrections.bind(joins, (callId, responseId) => announcedTargets.has(targetKey(callId, responseId))),
        windowsOriginAtPress: resolveDispatchWindowsOrigin(originAtPress),
      };
      const groupId = `input_${randomUUID().replaceAll('-', '')}`;
      const pressContext = voicePressContext({
        ...(originInputAtPress ? { windowsOrigin: originInputAtPress } : {}),
        ...(mailAtPress ? { mailSelection: mailAtPress.selection } : {}),
      });
      const originPiece = contextPiece(pressContext, 'windowsOrigin');
      const mailPiece = contextPiece(pressContext, 'mailSelection');
      typedTurns.set(clientMessageId, {
        hash,
        ...(joins === undefined ? {} : { joins }),
        ...(originPiece === undefined ? {} : { origin: originPiece }),
        ...(mailPiece === undefined ? {} : { mail: mailPiece }),
      });
      const press = {
        owner: ownerObjectId,
        id: clientMessageId,
        sessionId: pressSessionId,
        text,
        ...(pressContext ? { context: pressContext } : {}),
        ...(joins === undefined ? {} : { joins }),
        sourceItemId: groupId,
      };
      const pressFailed = (outcome: 'conflict' | 'unavailable', failure?: unknown): void => {
        // The draft is kept and nothing is sent to the model: no retry here, no independent dispatch and no success is claimed.
        // What storage holds for this ID is not known, so the same ID again reconciles it before it may cut anything.
        typedTurns.delete(clientMessageId);
        unsettledPresses.add(clientMessageId);
        if (unsettledPresses.size > MAX_TRANSCRIPTS_PER_SESSION) unsettledPresses.delete(unsettledPresses.values().next().value!);
        if (failure !== undefined) log.warn({ failure: safeFailure(failure), language }, 'voice.typed_press_unsaved');
        receipt(outcome);
      };
      const dispatchStoredPress = (message: ConversationMessage): void => {
        unsettledPresses.delete(clientMessageId);
        if (reconciling) cutForPress();
        // A retry after an earlier attempt of this ID ended without a stored outcome cannot say what scrolled at Dan's first press: unknown.
        const expectedMotion = reconciling ? undefined : motionAtAcceptance;
        const group: InputGroup = {
          carPlay,
          createdEpoch: bargeInEpoch,
          ...(originAtPress ? { windowsOrigin: originAtPress } : {}),
          ...(mailAtPress ? { mail: mailAtPress } : {}),
          ...(expectedMotion !== undefined ? { expectedMotion } : {}),
          id: groupId,
          sequence: pressSequence,
          text,
          lastDeltaAt: clock.now(),
          completedSent: true,
          committed: true,
          transcriptionFinalized: true,
          transcriptionFailed: false,
          transcriptionWaiters: [],
          boundToResponse: false,
          locked: true,
          typed: true,
          persisted: message,
          persistence: Promise.resolve(message),
          nextEventSequence: 0,
        };
        // The stop in view is bound here, once, where this attempt stored the press and before anything can act on it, to the view
        // taken when the press was accepted and never one taken after storage. A press found already saved, or that failed or was
        // refused, never reaches this function, so it binds nothing and stays unknown.
        if (requestView) app.workContext?.noteRequest(ownerObjectId, message.id, requestView);
        latestInput = group;
        enqueueUnansweredInput(group);
        recordVoiceHistory('dan', group.id, text);
        recordStoredVoiceTurn('dan', group.id, message.id);
        limits.touch();
        const [itemCreate, responseCreate] = buildTypedOwnerTextEvents(text);
        // The item joins the conversation now so a later spoken turn is aware of it even if the reply is superseded;
        // the response waits for any cancelled response to finish.
        const sent = sendUpstream(itemCreate!);
        if (sent) {
          group.claimed = true;
          enqueueResponseCreate((flight) => {
            flight.owner = group;
            return sendUpstream(tagResponseCreate(responseCreate!, flight));
          });
        } else {
          // The turn is stored and will be shown, but the provider never received it: no reply is coming.
          group.boundToResponse = true;
          const index = unansweredInputQueue.indexOf(group);
          if (index >= 0) unansweredInputQueue.splice(index, 1);
          group.replyUnavailable = { reason: 'timeout', sent: false };
        }
        log.info({
          outcome: 'accepted', textLength: text.length, channel: 'voice', scope: voiceScope, language,
          ...(released.no_speech > 0 ? { releasedNoSpeech: released.no_speech } : {}),
          ...(released.provider_quiet > 0 ? { releasedProviderQuiet: released.provider_quiet } : {}),
          ...(stalledSpeech ? { releasedStalledSpeech: true } : {}),
          ...(suspendedSpeech ? { releasedSuspendedSpeech: true } : {}),
        }, 'voice.typed_input');
        typedTurns.get(clientMessageId)!.messageId = message.id;
        app.nowEventHub.publish({ type: 'refresh' });
        sendClient({
          type: 'jarvis.voice.input_text.receipt',
          clientMessageId: rawId,
          status: 'accepted',
          messageId: message.id,
        });
        group.receiptMessageId = message.id;
        flushReplyUnavailable(group);
      };
      /**
       * The one case the relay can prove a newly stored press was never handed to the model: the call had ended when the save finished, so
       * `dispatchStoredPress` and `sendUpstream` were not attempted. This attempt is the first writer, which is why it may record it. Nothing is
       * told to the device (the connection is gone) and nothing is sent or retried. Every failure leaves the press unknown, which a
       * replay and History report as no evidence; it never becomes a close, a retry or a claim that the press was or was not heard.
       */
      const recordNeverDispatched = (message: ConversationMessage): Promise<void> =>
        serializePersistence(() => markVoicePressUndispatched(store, {
          owner: ownerObjectId, sessionId: message.sessionId, requestMessageId: message.id,
        })).then(
          (result) => log.info({
            outcome: result.status === 'unavailable' ? result.reason : result.status, language,
          }, 'voice.typed_press_undispatched'),
          () => log.warn({ outcome: 'unrecorded', language }, 'voice.typed_press_undispatched'),
        );
      /**
       * A stored correction is Dan's words about a lookup that is still running; it is never a new turn. Nothing is sent to the model, no
       * response is created and nothing is spoken for it. The receipt says the words are stored, the same fact as for any press, and no
       * more: whether the lookup took them is decided later by the consumer and is never waited on here, so the sound of an answer
       * and Stop are untouched by it. The words stay in History whatever that outcome is.
       */
      const correctStoredPress = (
        message: ConversationMessage,
        bound: NonNullable<typeof correction>,
      ): void => {
        unsettledPresses.delete(clientMessageId);
        if (reconciling) cutForPress();
        try {
          // Only this first stored attempt reaches here, and `correct` itself takes each message once. A refusal here is the relay's own
          // (what the press was bound to has changed, or nothing was advertised); it is never a reason to say the press was not dispatched.
          const attempt = 'refused' in bound.binding
            ? { refused: bound.binding.refused }
            : corrections.correct({
              messageId: message.id,
              slot: bound.binding.slot,
              advertised: (callId, responseId) => announcedTargets.has(targetKey(callId, responseId)),
              sessionId: pressSessionId,
              currentSessionId: sessionId,
              text,
              windowsOriginAtPress: bound.windowsOriginAtPress,
              windowsOrigin: resolveDispatchWindowsOrigin(originAtPress),
              carPlay,
              mail: mailAtPress,
            });
          if ('refused' in attempt) {
            log.info({ admission: 'refused', outcome: 'refused', reason: attempt.refused, language }, 'voice.typed_correction');
          } else {
            const { ticket } = attempt;
            log.info({ admission: ticket.admission, language }, 'voice.typed_correction');
            void ticket.outcome.then(
              (outcome) => log.info({
                outcome: outcome.status,
                ...('reason' in outcome ? { reason: outcome.reason } : {}),
                ...('round' in outcome ? { round: outcome.round } : {}),
                language,
              }, 'voice.typed_correction'),
              () => log.warn({ outcome: 'unknown', language }, 'voice.typed_correction'),
            );
          }
        } catch (error) {
          log.warn({ failure: safeFailure(error), outcome: 'unknown', language }, 'voice.typed_correction');
        }
        log.info({ outcome: 'accepted', textLength: text.length, channel: 'voice', scope: voiceScope, language }, 'voice.typed_input');
        typedTurns.get(clientMessageId)!.messageId = message.id;
        app.nowEventHub.publish({ type: 'refresh' });
        sendClient({
          type: 'jarvis.voice.input_text.receipt',
          clientMessageId: rawId,
          status: 'accepted',
          messageId: message.id,
        });
      };
      const settlePress = (saved: VoicePressSave): Promise<void> | void => {
        // A `sendUpstream` that returned false, a socket that failed later, a `saved` replay, a save that threw (the commit may have
        // happened) and a reply that never came are none of this case: they are not marked. A correction is never handed to the model
        // by design, so it is not marked either.
        if (controller.signal.aborted || !termination.isActive) {
          return saved.status === 'stored' && joins === undefined ? recordNeverDispatched(saved.message) : undefined;
        }
        if (saved.status === 'stored') return correction === undefined ? dispatchStoredPress(saved.message) : correctStoredPress(saved.message, correction);
        if (saved.status === 'saved') {
          // The press is already stored (a lost ack, or a retry on another connection of this conversation). Storage is the only
          // thing that is known: the stored ids are echoed, and nothing is sent upstream, because whether the model heard or
          // answered it is not something the store can say. It cuts nothing and binds no view: it is a receipt, not a new request.
          unsettledPresses.delete(clientMessageId);
          const known = typedTurns.get(clientMessageId);
          if (known) known.messageId = saved.saved.messageId;
          sendClient({
            type: 'jarvis.voice.input_text.receipt',
            clientMessageId: rawId,
            status: 'accepted',
            messageId: saved.saved.messageId,
          });
          log.info({ outcome: 'already_saved', channel: 'voice', scope: voiceScope, language }, 'voice.typed_input');
          return;
        }
        // A correction that named a lookup the store does not back (not this owner's unanswered press here) stores nothing and frees the ID.
        pressFailed(saved.status === 'conflict' || saved.status === 'join_refused' ? 'conflict' : 'unavailable');
      };
      typedPressSaving = true;
      const pressWrite = (async () => {
        try {
          // The press is committed before any model or tool effect, in order behind every earlier write of this conversation, and
          // only its own `stored` outcome may dispatch. A call that ends first still finishes the save, and a `stored` one is then
          // recorded as never dispatched; the end waits for both.
          await settlePress(await serializePersistence(() => saveVoicePress(store, press)));
        } catch (error) {
          if (controller.signal.aborted || !termination.isActive) return;
          pressFailed('unavailable', error);
        } finally {
          typedPressSaving = false;
        }
      })();
      pendingPressWrites.add(pressWrite);
      const settled = () => { pendingPressWrites.delete(pressWrite); };
      void pressWrite.then(settled, settled);
    };

    const sendFunctionCallOutputOnce = (
      slot: PendingToolCallSlot,
      payload: Record<string, unknown>,
    ): boolean => {
      if (slot.settled || settledToolCallIds.has(slot.entry.callId)) return false;
      slot.settled = true;
      settledToolCallIds.add(slot.entry.callId);
      if (controller.signal.aborted || !termination.isActive || !providerReady) return false;
      return sendUpstream({
        type: 'conversation.item.create',
        item: {
          type: 'function_call_output',
          call_id: slot.entry.callId,
          output: JSON.stringify(payload),
        },
      });
    };

    const settleSupersededToolBatch = (batch: ActiveToolBatch): void => {
      batch.controller.abort();
      for (const slot of batch.slots) {
        if (slot.settled || settledToolCallIds.has(slot.entry.callId)) continue;
        if (!slot.dispatched) {
          sendFunctionCallOutputOnce(slot, {
            ok: false,
            status: 'cancelled_before_dispatch',
            interrupted: true,
            message: 'Cancelled by owner interruption before execution started.',
          });
        } else {
          sendFunctionCallOutputOnce(slot, {
            ok: false,
            status: 'interrupted_after_dispatch',
            interrupted: true,
            uncertainEffect: true,
            message: 'Interrupted after the request was dispatched; an effect may already have been sent. Do not retry automatically.',
          });
        }
      }
    };

    // The lookups a device may name in `jarvis.voice.work.stop`: the ones running in this call, announced whenever that set changes.
    // Only a Windows or iPhone call may send the stop, so only those are told. An older relay never sends this frame, which is how a
    // device knows it has no id to name.
    const announceControls = () => {
      sendClient({
        type: 'jarvis.voice.input_text.ready',
        maxChars: voiceInputTextMaxChars,
        interruptResponse: canInterruptActiveResponse(),
        acceptsMicrophoneSuspended: true,
      });
      sendClient({ type: 'jarvis.voice.control.ready', workStop: true, ...(typedCorrections && !optedIn ? { joins: true } : {}) });
    };
    let announcedWork = '[]';
    // The lookups the device was last told about: only one of these is a target a typed correction may name.
    let announcedTargets = new Set<string>();
    const targetKey = (callId: string, responseId: string): string => `${callId}\0${responseId}`;
    const publishWork = (): void => {
      if (!controlsReady || !providerReady || controller.signal.aborted || !termination.isActive) return;
      const work = [...activeToolBatches].flatMap(batch => batch.slots
        .filter(slot => isLookupSlot(slot) && !slot.settled)
        .map(slot => ({ callId: slot.entry.callId, responseId: batch.responseId })));
      const signature = JSON.stringify(work);
      if (signature === announcedWork) return;
      announcedWork = signature;
      announcedTargets = new Set(work.map(entry => targetKey(entry.callId, entry.responseId)));
      sendClient({ type: 'jarvis.voice.work.active', work });
    };

    /** Ends one batch: its calls get their one tool output, its PI turns stop and nothing is spoken for it. */
    const stopBatch = (batch: ActiveToolBatch): void => {
      activeToolBatches.delete(batch);
      if (batch.slots.some(slot => slot.entry.name === VOICE_TOOL_CONTROL_WINDOWS)) windowsControlTiming.supersedeActive();
      for (const slot of batch.slots) {
        if (isLookupSlot(slot)) piTurns.cancel(slot.entry.callId);
      }
      settleSupersededToolBatch(batch);
      publishWork();
    };

    /**
     * Stops the lookups and drafts a target names, or all of them. A lookup matches only when every field the target supplies
     * names it (its call, the response that made it, its delegation, which for a Realtime call is the call itself), so a stale or
     * mismatched identifier stops nothing and an empty target stops nothing. The siblings a lookup's response made go with it:
     * they cannot run next to it, and each gets its one output. A Windows control, a scroll or the audio is not work this stops.
     * A batch that has already answered and waits to be spoken is dropped from the queue instead. A resume already being created
     * or spoken can be cut as audio but not stopped as work, because its result is already in the conversation.
     */
    const stopWork = (target: VoiceWorkTarget | 'all'): number => {
      if (target !== 'all' && target.callId === undefined && target.responseId === undefined && target.delegationId === undefined) return 0;
      const names = (batch: ActiveToolBatch, slot: PendingToolCallSlot): boolean => target === 'all' ||
        ((target.callId === undefined || slot.entry.callId === target.callId) &&
          (target.responseId === undefined || (batch.responseId === target.responseId && (slot.entry.responseId ?? batch.responseId) === target.responseId)) &&
          (target.delegationId === undefined || slot.entry.callId === target.delegationId));
      const matches = (batch: ActiveToolBatch): boolean =>
        batch.slots.some(slot => isLookupSlot(slot) && names(batch, slot));
      const stopped = new Set<ActiveToolBatch>();
      for (const batch of [...activeToolBatches]) {
        if (!matches(batch)) continue;
        stopped.add(batch);
        stopBatch(batch);
      }
      for (const batch of owedResumes) if (matches(batch)) stopped.add(batch);
      for (const pending of bookingAnswers.values()) {
        if (pending.batch && stopped.has(pending.batch)) pending.stopped = true;
      }
      owedResumes = owedResumes.filter(batch => !stopped.has(batch));
      if (stopped.size > 0) {
        log.info({ stopped: stopped.size, channel: 'voice', language }, 'voice.work_stopped');
        refreshActivity('work_stopped');
      }
      return stopped.size;
    };

    const activeWork = (): VoiceWorkTarget[] =>
      [...new Set([...activeToolBatches, ...owedResumes])].flatMap(batch => batch.slots
        .filter(isLookupSlot)
        .map(slot => ({ callId: slot.entry.callId, responseId: batch.responseId, delegationId: slot.entry.callId })));

    // Ends the work of every turn up to `through` as Stop all does: lookups, controls and answers waiting to be spoken. A later
    // turn runs on, the call goes on, and an effect already sent is reported as uncertain, never undone.
    const stopThrough = (through: number): number => {
      stoppedThrough = Math.max(stoppedThrough, through);
      const ends = (batch: ActiveToolBatch) => batch.owner.sequence <= stoppedThrough;
      const running = [...activeToolBatches].filter(ends);
      for (const batch of running) stopBatch(batch);
      for (const pending of bookingAnswers.values()) {
        if (pending.batch && ends(pending.batch)) pending.stopped = true;
      }
      const unspoken = owedResumes.filter(ends);
      owedResumes = owedResumes.filter(batch => !ends(batch));
      if (getActiveUiNavSession()) app.uiNavigation.cancelPendingForSession(ownerObjectId, uiNavSessionId, 'barge_in');
      const stopped = new Set([...running, ...unspoken]).size;
      if (stopped > 0) refreshActivity('work_stopped');
      return stopped;
    };

    // Only audio the device can be playing now can be heard back: a reply still queued behind another has not been said.
    const playbackSaysStop = (): boolean => {
      const now = clock.now();
      return playbackSpans.some(span => span.startedAt <= now && span.until + PLAYBACK_TAIL_GRACE_MS > now &&
        repliesSayingStop.has(span.responseId));
    };

    // This call's part of Dan's "Stop" said or pressed elsewhere (#2762). What he is still saying into this call is newer.
    const ownWork: OwnerWork = {
      gap: { key: 'call', en: 'work in another call', da: 'arbejde i et andet opkald' },
      stop: owner => (owner === ownerKey
        ? stopThrough(currentInput && !currentInput.committed ? currentInput.sequence - 1 : turnSequence)
        : 0),
      saysStop: owner => owner === ownerKey && playbackSaysStop(),
    };

    const standaloneStop = (group: InputGroup, text: string) => {
      const before = lastSpokenTurn && (group.speechAt ?? group.lastDeltaAt) - lastSpokenTurn.committedAt <= LIVE_SENTENCE_PAUSE_MS
        ? lastSpokenTurn.text : '';
      return spokenStops(text, before).filter(sentence => sentence.index === 0 || sentence.index === sentence.count - 1).at(-1);
    };
    const stopNoticeTo = () => conversationNotice(store, () => app.nowEventHub.publish({ type: 'refresh' }), () => sessionId, language);

    // A Stop heard while Jarvis was saying "stop" may be its own voice: nothing is ended, and Dan is told so.
    const tellUnclearStop = (): void => {
      void stopNoticeTo()(unclearStopNotice(language)).catch(error =>
        log.warn({ where: 'owner_stop_notice', failure: safeFailure(error) }, 'voice.live_entry.error'));
    };

    // Dan's standalone spoken "Stop" ends this call's work up to its turn and all his other running work. What he says after
    // the Stop in the same turn may still run.
    const stopOnSpokenStop = (group: InputGroup, text: string): void => {
      const stop = standaloneStop(group, text);
      if (!stop) return;
      const followed = /[\p{L}\p{N}]/u.test(text.slice(stop.to));
      log.info({ stopped: stopThrough(followed ? group.sequence - 1 : group.sequence), language }, 'voice.work_stopped');
      void stopOtherOwnerWork(app.ownerWork, ownerKey, ownWork, log, language, stopNoticeTo());
    };

    /**
     * A device's stop of one lookup: `{ type: 'jarvis.voice.work.stop', callId, responseId? }` with the ids it was sent in
     * `jarvis.voice.work.active`. It is this connection's own `stopWork`, so the owner and conversation are the ones this call was
     * authenticated and created with, and the device supplies neither. It is only the lookup: it cuts no audio, stops no scroll,
     * sends no Windows control and corrects no message. An id that names nothing running (finished, already stopped, another
     * call's) stops nothing and is told so; nothing is retried.
     */
    const receiveWorkStop = (event: Record<string, unknown>): void => {
      if (!controlsReady) {
        closeSession(1008, 'Unsupported voice event');
        return;
      }
      const answer = (
        status: 'stopped' | 'not_running' | 'rejected',
        ids: { callId?: string; responseId?: string },
        reason?: 'invalid' | 'not_ready',
      ): void => sendClient({ type: 'jarvis.voice.work.stop.result', status, ...ids, ...(reason ? { reason } : {}) });
      const { callId, responseId } = event;
      if (
        !Object.keys(event).every(key => key === 'type' || key === 'callId' || key === 'responseId') ||
        typeof callId !== 'string' || !VALID_ITEM_PATTERN.test(callId) ||
        (responseId !== undefined && !(typeof responseId === 'string' && VALID_ITEM_PATTERN.test(responseId)))
      ) {
        answer('rejected', {}, 'invalid');
        return;
      }
      const ids = { callId, ...(responseId === undefined ? {} : { responseId }) };
      if (!providerReady || !sessionId) {
        answer('rejected', ids, 'not_ready');
        return;
      }
      const stopped = stopWork(ids) > 0;
      log.info({ outcome: stopped ? 'stopped' : 'not_running', channel: 'voice', scope: voiceScope, language }, 'voice.work_stop_request');
      answer(stopped ? 'stopped' : 'not_running', ids);
    };

    // Nothing Jarvis would be talking over: Dan is not speaking, no turn waits for its reply and no response or create is ahead.
    const resumeQuiet = (): boolean =>
      ownerInputBusyReason() === undefined && activeResponseId === undefined && createInFlight === undefined &&
      pendingResponseCreates.length === 0 && pendingToolResumeOwner === undefined && pendingAnnouncementSource === null &&
      activeOutput === undefined;

    // Asks the provider to speak the results already in the conversation. A result from before Dan cut the audio waits
    // for a quiet moment, so it never answers in place of his newer turn; one from the current turn follows the response ahead of it.
    const requestToolResume = (): void => {
      if (controller.signal.aborted || !termination.isActive || !providerReady) return;
      owedResumes = owedResumes.filter(batch => !batch.controller.signal.aborted);
      if (owedResumes.length === 0) return;
      if (pendingResponseCreates.some(send => {
        const state = resumeSends.get(send);
        return state !== undefined && state.taken === undefined;
      })) return;
      if (owedResumes.some(batch => batch.epoch !== bargeInEpoch) && !resumeQuiet()) return;
      enqueueResponseCreate(makeResumeSend());
    };

    const makeResumeSend = (): SendResponseCreate => {
      const state: { taken: ActiveToolBatch[] | undefined } = { taken: undefined };
      const send: SendResponseCreate = (flight) => {
        if (state.taken === undefined) {
          // One response speaks every result owed to the same turn; another turn's result gets its own, bound to its own turn.
          owedResumes = owedResumes.filter(batch => !batch.controller.signal.aborted);
          const owner = owedResumes[0]?.owner;
          const taken = owedResumes.filter(batch => batch.owner === owner);
          state.taken = taken;
          owedResumes = owedResumes.filter(batch => !taken.includes(batch));
        }
        const lead = state.taken.find(batch => !batch.controller.signal.aborted);
        if (!lead) return false;
        const primaryCallId = lead.slots[0]!.entry.callId;
        // Armed when the create goes out, so an earlier in-flight create cannot claim this resume's owner.
        const clearResume = () => {
          if (pendingToolResponseCallId !== primaryCallId) return;
          pendingToolResponseCallId = null;
          pendingToolResumeOwner = undefined;
          pendingToolResumeEpoch = undefined;
        };
        pendingToolResponseCallId = primaryCallId;
        pendingToolResumeOwner = lead.owner;
        // Spoken now, in the conversation as it stands, so it carries the current epoch; cutting the audio later still cancels it.
        pendingToolResumeEpoch = bargeInEpoch;
        flight.onAbandon = clearResume;
        flight.resultsInView = resultClock;
        const sent = sendUpstream(tagResponseCreate({
          type: 'response.create',
          response: { output_modalities: ['audio'] },
        }, flight));
        if (!sent) clearResume();
        else if (owedResumes.length > 0) requestToolResume();
        return sent;
      };
      resumeSends.set(send, state);
      return send;
    };

    // The result is already in the conversation as a tool output; this is only the request to speak it.
    const scheduleSingleToolResume = (batch: ActiveToolBatch): void => {
      if (controller.signal.aborted || !termination.isActive || !providerReady || batch.controller.signal.aborted) return;
      if (!owedResumes.includes(batch)) {
        batch.outputsAt = (resultClock += 1);
        owedResumes.push(batch);
        // A single speaker response can cover several owners. Save their answers
        // separately as soon as both are owed, even if End precedes response.created.
        if (owedResumes.length > 1) {
          // A failed or silent lookup still participates in the shared response.
          const ready = owedResumes.filter(pending => !pending.controller.signal.aborted);
          if (ready.some(pending => pending.piAnswer?.booking) && ready.some(pending => pending.owner !== batch.owner)) {
            for (const { owner, piAnswer } of ready) {
              if (jointAnswers.has(owner)) continue;
              jointAnswers.add(owner);
              if (!piAnswer) continue;
              const write = savePiAnswer(owner, piAnswer.facts);
              pendingOutputWrites.add(write);
              void write.finally(() => pendingOutputWrites.delete(write));
            }
          }
        }
      }
      requestToolResume();
    };

    // Validity of the exact job the batch was authorized for: the live connection, not aborted and not stopped. It ends with
    // revocation, a newer turn superseding the batch, an explicit stop or the session ending, never with Dan cutting the audio.
    // Whether the answer may be spoken is a separate question, answered by the audio epoch when the resume is requested.
    const toolBatchIsCurrent = (batch: ActiveToolBatch, signal: AbortSignal): boolean =>
      !signal.aborted && !batch.controller.signal.aborted && !controller.signal.aborted && termination.isActive;

    // A quoted reply can still be saving when PI is asked, so it is named only after the saves already under way.
    const voiceConversationMessageIds = async (turnId: string): Promise<readonly string[]> => {
      const saved = quotedVoiceMessageIds(turnId);
      await Promise.allSettled([...pendingOutputWrites, persistenceQueue]);
      return saved();
    };

    const toolExecutor = handOffToPi(createVoiceToolExecutor({
      app,
      request,
      log,
      clock,
      language,
      sessionSignal: controller.signal,
      ownerId: ownerObjectId,
      ownerSessionId,
      uiNavSessionId,
      voiceScope,
      piTurns,
      windowsControlTiming,
      iphoneVision,
      captureWindowsScreen: (captureSignal, question) => windowsVision.capture(sendClient, captureSignal, question),
      getActiveUiNavSession,
      emitToolState,
      refreshProactiveContext,
      formatVoiceConversationContext,
      voiceConversationMessageIds,
    }));

    const runCompletedToolBatch = async (
      batch: ActiveToolBatch,
      signal: AbortSignal,
    ): Promise<void> => {
      if (!toolBatchIsCurrent(batch, signal)) return;
      const validSlots = batch.slots.filter(slot => slot.entry.valid);
      const windowsSlots = validSlots.filter(slot => slot.entry.name === VOICE_TOOL_CONTROL_WINDOWS);
      const uiNavSlots = validSlots.filter(slot => slot.entry.name === VOICE_TOOL_NAVIGATE_JARVIS_UI);
      const piSlots = validSlots.filter(slot => slot.entry.name === VOICE_TOOL_ASK_JARVIS);
      const allWindowsSlots = batch.slots.filter(slot => slot.entry.name === VOICE_TOOL_CONTROL_WINDOWS);
      const allUiNavSlots = batch.slots.filter(slot => slot.entry.name === VOICE_TOOL_NAVIGATE_JARVIS_UI);
      const allPiSlots = batch.slots.filter(slot => slot.entry.name === VOICE_TOOL_ASK_JARVIS);

      // One tool call per response batch, never mixed with another tool kind or a second call of its own kind. The executor adds
      // the per-utterance rules: one tool kind owns an utterance, and PI and Windows control run at most once per utterance
      // (navigation may repeat).
      const mixedOrMultipleControl = windowsSlots.length > 1 ||
        uiNavSlots.length > 1 ||
        piSlots.length > 1 ||
        allWindowsSlots.length > 1 ||
        allUiNavSlots.length > 1 ||
        allPiSlots.length > 1 ||
        (windowsSlots.length >= 1 && (piSlots.length >= 1 || uiNavSlots.length >= 1)) ||
        (uiNavSlots.length >= 1 && piSlots.length >= 1) ||
        (allWindowsSlots.length >= 1 && (allPiSlots.length >= 1 || allUiNavSlots.length >= 1)) ||
        (allUiNavSlots.length >= 1 && allPiSlots.length >= 1);
      if (mixedOrMultipleControl) {
        for (const slot of batch.slots) {
          sendFunctionCallOutputOnce(slot, {
            ok: false,
            status: 'refused_ambiguous',
            message: 'Cannot execute mixed or multiple tool actions in one utterance. Ask for one action at a time.',
          });
        }
        scheduleSingleToolResume(batch);
        return;
      }

      const ownerGroup = batch.owner;
      const boundOrigin = ownerGroup.windowsOrigin ?? windowsOrigin;
      const dispatchOrigin = resolveDispatchWindowsOrigin(boundOrigin);
      const briefing = ownerGroup.briefing;
      let silentVisualAnswer = false;

      for (const slot of batch.slots) {
        if (!toolBatchIsCurrent(batch, signal)) return;
        const call = slot.entry;
        if (!call.valid || !call.requestText) {
          sendFunctionCallOutputOnce(slot, refuseVoiceToolCall(call, 'invalid_arguments').output);
          continue;
        }
        if (!isVoiceServerToolName(call.name)) {
          sendFunctionCallOutputOnce(slot, refuseVoiceToolCall(call, 'unsupported_tool').output);
          continue;
        }

        // Wait briefly for final owner ASR transcription if it lags behind response.done; never act on partial text or paraphrase.
        const hasFinalSpeech = await waitForFinalTranscription(ownerGroup, signal);
        if (!toolBatchIsCurrent(batch, signal)) return;
        // Dan said "Stop" after (or as) this turn: nothing of it runs and nothing more is said for it.
        if (ownerGroup.sequence <= stoppedThrough) {
          for (const pending of batch.slots) {
            sendFunctionCallOutputOnce(pending, {
              ok: false,
              status: 'cancelled_before_dispatch',
              interrupted: true,
              message: 'Cancelled by owner interruption before execution started.',
            });
          }
          return;
        }
        const actualSpeech = hasFinalSpeech ? ownerGroup.text.trim() : '';
        if (ownerGroup.briefing && (!actualSpeech || !dispatchOrigin)) return rejectBriefing('unavailable');
        if (ownerGroup.mail && (!dispatchOrigin || !ownerGroup.mail.active())) {
          sendFunctionCallOutputOnce(slot,{ok:false,status:'refused',message:'The selected email changed. Select it again.'});
          continue;
        }
        if (!actualSpeech) {
          const recognitionDown = ownerGroup.transcriptionFailed || maiTranscription?.isAvailable() === false;
          sendFunctionCallOutputOnce(slot, recognitionDown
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
          continue;
        }
        const message = await persistOwnerGroup(ownerGroup, 'tool_call');
        if (!toolBatchIsCurrent(batch, signal)) return;

        // The identity this slot was issued under. A Realtime call carries its call id and response id and no outer delegation id.
        const issuedIdentity = voiceToolIdentity({ callId: call.callId, responseId: call.responseId ?? batch.responseId });
        // The lookup is held while it runs, with the Mail selection it started with: a typed correction is checked against it.
        let untrackCorrections: (() => void) | undefined;
        const trackCorrections = (): void => {
          untrackCorrections = corrections.track({
            rootMessageId: message.id,
            callId: call.callId,
            responseId: batch.responseId,
            sessionId: message.sessionId,
            mail: ownerGroup.mail,
          });
        };
        if (call.name === VOICE_TOOL_ASK_JARVIS) trackCorrections();
        const settlement = await toolExecutor.execute({
          request: {
            tool: call.name,
            ...issuedIdentity,
            turnId: ownerGroup.id,
            text: actualSpeech,
            messageId: message.id,
            sessionId: message.sessionId,
            carPlay: ownerGroup.carPlay,
            typed: ownerGroup.typed === true,
            ...(ownerGroup.mail ? { mail: ownerGroup.mail } : {}),
            ...(dispatchOrigin ? { windowsOrigin: dispatchOrigin } : {}),
            ...(dispatchOrigin && ownerGroup.expectedMotion !== undefined ? { expectedMotion: ownerGroup.expectedMotion } : {}),
          },
          signal,
          isCurrent: () => toolBatchIsCurrent(batch, signal),
          dispatched: () => {
            slot.dispatched = true;
            slot.effectSent = true;
            if (call.name === VOICE_TOOL_ASK_JARVIS || call.name === VOICE_TOOL_CONTROL_WINDOWS) ownerGroup.ranRequest = call.requestText ?? '';
            maiCounters.dispatches += 1;
          },
          handedToPi: () => {
            slot.handedToPi = true;
            trackCorrections();
            publishWork();
          },
          ...(briefing ? {
            resolveBriefing: async (captureSignal: AbortSignal) => {
              const { ref, origin, bound } = briefing;
              if (!await bound || signal.aborted) return 'abandon' as const;
              const item = await app.homeBriefing?.resolve(ref, AbortSignal.any([captureSignal, AbortSignal.timeout(5000)]))
                .catch(() => undefined);
              if (captureSignal.aborted || !toolBatchIsCurrent(batch, signal)) return 'abandon' as const;
              if (!app.homeBriefing || !dispatchOrigin || !app.workspaceCommands.resolveWindowsContextUpdate(dispatchOrigin, origin) ||
                  !item || item === 'unavailable') {
                rejectBriefing('unavailable');
                return 'abandon' as const;
              }
              if (item === 'stale') {
                rejectBriefing('stale');
                return 'abandon' as const;
              }
              const turn = briefingTurn(ref, app.homeBriefing, () => toolBatchIsCurrent(batch, signal) &&
                !!app.workspaceCommands.resolveWindowsContextUpdate(dispatchOrigin, origin), rejectBriefing);
              requireBriefingTurn = false;
              syncRealtimeSessionConfig();
              return {
                resolve: async (readSignal: AbortSignal) => {
                  const card = await turn.resolve(readSignal);
                  if (!controlsReady && toolBatchIsCurrent(batch, signal)) {
                    controlsReady = true;
                    announceControls();
                    publishWork();
                  }
                  return card;
                },
              };
            },
          } : {}),
        }).finally(() => untrackCorrections?.());
        if (settlement.kind === 'abandoned') return;
        // A result for any other call, response or delegation is never handed to this slot: it fails like any tool error and
        // each unanswered slot gets the generic failure under its own call id.
        if (!voiceToolIdentityMatches(settlement.identity, issuedIdentity)) throw new Error('voice_tool_identity_mismatch');
        const handedOff = sendFunctionCallOutputOnce(slot, settlement.output);
        if (handedOff && toolBatchIsCurrent(batch, signal) && isLookupSlot(slot) &&
            (settlement.output.ok === true || settlement.retainedResult || settlement.itemizedBooking ||
              settlement.output.outcome === 'failed' || settlement.output.outcome === 'timeout') &&
            typeof settlement.output.answer === 'string' && settlement.output.answer.trim()) {
          if (!batch.piAnswer?.booking) batch.piAnswer = { facts: settlement.output.answer, booking: settlement.itemizedBooking === true };
          if (settlement.itemizedBooking) bookingAnswers.set(ownerGroup, { facts: batch.piAnswer.facts, batch });
        }
        // A visual on Dan's screen was the whole answer: the result is handed over but Realtime is not asked to speak.
        if (settlement.visualAnswer && batch.slots.length === 1) silentVisualAnswer = true;
      }

      if (!silentVisualAnswer) scheduleSingleToolResume(batch);
    };

    /**
     * Whose words a call stands for. A call belongs to the turn its response is bound to. The one exception is a lookup made while a
     * finished result is being spoken (a resume) for a turn whose own run already happened, and only when nothing makes it a repeat
     * or a guess: it is `ask_jarvis` (device control and every other tool keep the turn they were bound to), and exactly one ask
     * remains among Dan's later turns after those rules:
     * - a turn is a candidate only if it was answered in speech without a tool, never ran, and came after the last turn that did run
     *   (a later correction that ran already stands for it);
     * - words already served (the stored words or the run request of the bound turn or any later turn that ran) are a repeat: the
     *   call's `request` and a candidate's stored words are both compared with them, case, spacing and sentence punctuation aside;
     * - turns with the same words are one ask, and the earliest is claimed; different asks cannot be told apart without reading what
     *   they mean, which nothing here does, so none is claimed and the executor refuses the repeat.
     * The claimed turn's own stored words then run, never the model's paraphrase, and the executor's once-per-turn guard stays what it is.
     * A lone short acknowledgement ("Okay") Dan said while the work ran is one such candidate when the model restates the first ask in
     * new words: telling it from an ask also needs the meaning, so its words run as an ordinary turn.
     */
    const ownerOfCalls = (binding: ResponseBinding, calls: readonly CompletedResponseFunctionCallEntry[]): InputGroup | undefined => {
      const bound = binding.owner;
      const call = calls[0];
      if (!bound || binding.kind !== 'tool_resume' || calls.length !== 1 || call?.name !== VOICE_TOOL_ASK_JARVIS) return bound;
      const hasRun = (group: InputGroup): boolean =>
        group.ranRequest !== undefined || [...activeToolBatches].some(batch => batch.owner === group);
      if (!hasRun(bound)) return bound;
      const decide = (reason: 'same_request' | 'no_later_turn' | 'several_later_turns' | 'later_turn', later: number): void =>
        log.info({ channel: 'voice', language, reason, laterTurns: later }, 'voice.resumed_call_owner');
      const turns: InputGroup[] = [];
      for (const entry of responseBindings.values()) {
        if (entry.owner && entry.kind === 'owner_turn' && !turns.includes(entry.owner)) turns.push(entry.owner);
      }
      const start = turns.indexOf(bound);
      if (start < 0) {
        decide('no_later_turn', 0);
        return bound;
      }
      const served = new Set<string>();
      let lastRun = start;
      turns.forEach((group, index) => {
        if (index < start || !hasRun(group)) return;
        lastRun = index;
        for (const words of [spokenWords(group.text), spokenWords(group.ranRequest ?? '')]) if (words) served.add(words);
      });
      if (call.requestText !== undefined && served.has(spokenWords(call.requestText))) {
        decide('same_request', 0);
        return bound;
      }
      const later = turns.slice(lastRun + 1).filter(group => group.answeredWithoutTool && group.transcriptionFinalized &&
        !group.transcriptionFailed && spokenWords(group.text) !== '' && !served.has(spokenWords(group.text)));
      const asks = new Set(later.map(group => spokenWords(group.text)));
      if (asks.size === 1) {
        decide('later_turn', later.length);
        return later[0];
      }
      decide(asks.size === 0 ? 'no_later_turn' : 'several_later_turns', later.length);
      return bound;
    };

    const dispatchCompletedResponseToolCalls = (event: Record<string, unknown>): void => {
      const extracted = extractCompletedResponseFunctionCalls(event);
      if (extracted.status !== 'completed') return;
      if (requireBriefingTurn) {
        const binding = extracted.responseId ? responseBindings.get(extracted.responseId) : undefined;
        if (binding?.cancelled || binding?.kind === 'announcement') return;
        const call = extracted.calls[0];
        if (!binding?.owner?.briefing || extracted.calls.length !== 1 || !call?.valid ||
            call.name !== VOICE_TOOL_ASK_JARVIS || !call.requestText) return rejectBriefing('unavailable');
      }
      if (extracted.calls.length === 0) {
        const binding = extracted.responseId ? responseBindings.get(extracted.responseId) : undefined;
        if (binding?.kind === 'owner_turn' && !binding.cancelled) {
          if (binding.owner) binding.owner.answeredWithoutTool = true;
          // Whether Realtime had a tool it could have used and answered in speech instead (flags only, no content).
          log.info({
            channel: 'voice',
            language,
            toolCalls: 0,
            windowsControlAvailable: Boolean(windowsOrigin),
            uiNavigationAvailable: Boolean(getActiveUiNavSession()),
            greetingNoteApplied: startupGreetingNote !== undefined,
          }, 'voice.owner_turn_answered_without_tool');
        }
        return;
      }

      // Reject cancelled, stale-epoch, or announcement responses BEFORE consuming queues or dispatching tools.
      // Only a response the relay itself bound at response.created may execute. An unknown or unbound completion is rejected
      // BEFORE any queue is consumed, so it can never take the next spoken utterance.
      const existingBinding = extracted.responseId ? responseBindings.get(extracted.responseId) : undefined;
      if (!existingBinding) {
        log.warn({ responseId: extracted.responseId, language }, 'voice.unbound_response_tool_calls_rejected');
        return;
      }
      if (existingBinding.cancelled || existingBinding.epoch !== bargeInEpoch || existingBinding.kind === 'announcement') {
        log.info({
          responseId: extracted.responseId,
          bindingEpoch: existingBinding.epoch,
          currentEpoch: bargeInEpoch,
          cancelled: existingBinding.cancelled,
          kind: existingBinding.kind,
          language,
        }, 'voice.stale_response_tool_calls_rejected');
        return;
      }

      const freshCalls = extracted.calls.filter(call => !handledToolCalls.has(call.callId));
      if (freshCalls.length === 0) return;
      if (handledToolCalls.size + freshCalls.length > MAX_TRANSCRIPTS_PER_SESSION) {
        closeSession(1008, 'Too many voice tool calls');
        return;
      }
      for (const call of freshCalls) handledToolCalls.add(call.callId);

      const responseId = extracted.responseId!;
      const owner = ownerOfCalls(existingBinding, freshCalls);
      const batchEpoch = existingBinding.epoch;
      if (!owner) {
        for (const call of freshCalls) {
          const orphanSlot: PendingToolCallSlot = { entry: call, dispatched: false, effectSent: false, settled: false };
          sendFunctionCallOutputOnce(orphanSlot, {
            ok: false,
            status: 'uncorrelated_turn',
            message: 'No spoken request was associated with that tool call. Please repeat what you wanted.',
          });
        }
        return;
      }

      // Only work that cannot outlive Dan's audio is superseded here (Windows control, UI navigation, a lookup not yet started). A
      // lookup or draft keeps running next to the new turn, however many there are: only a stop that names it, its authorization
      // ending or the session ending stops it.
      for (const earlier of [...activeToolBatches]) {
        if (!survivesPlaybackInterrupt(earlier)) stopBatch(earlier);
      }

      const batchController = new AbortController();
      const batch: ActiveToolBatch = {
        responseId,
        owner,
        epoch: batchEpoch,
        controller: batchController,
        slots: freshCalls.map(entry => ({ entry, dispatched: false, effectSent: false, settled: false })),
      };
      activeToolBatches.add(batch);
      refreshActivity('tool_started');
      publishWork();
      const work = runCompletedToolBatch(
        batch,
        AbortSignal.any([controller.signal, batchController.signal]),
      ).catch((error: unknown) => {
        if (controller.signal.aborted || batchController.signal.aborted) return;
        log.warn({ responseId: batch.responseId, failure: safeFailure(error), language }, 'voice.tool_failed');
        for (const slot of batch.slots) {
          sendFunctionCallOutputOnce(slot, {
            ok: false,
            error: 'That request could not be completed right now.',
          });
        }
        scheduleSingleToolResume(batch);
      });
      toolTasks.add(work);
      void work.finally(() => {
        toolTasks.delete(work);
        if (activeToolBatches.delete(batch)) {
          refreshActivity('tool_settled');
          publishWork();
        }
      });
    };

    const flushQueuedProviderEvents = () => {
      for (const event of queuedProviderEvents.splice(0)) {
        sendUpstream(event);
      }
      queuedAudioBytes = 0;
    };

    const receiveProvider = (data: RawData, isBinary: boolean) => {
      if (!termination.isActive) return;
      const event = parseVoiceEvent(data, isBinary);
      if (!event || typeof event.type !== 'string') {
        log.warn({ failure: 'invalid_upstream_event', language }, 'voice.upstream_event_error');
        closeSession(1011, 'Voice connection failed');
        return;
      }
      const type = event.type;
      const eventId = typeof event.event_id === 'string' && VALID_ITEM_PATTERN.test(event.event_id)
        ? event.event_id : undefined;
      if (eventId) {
        if (seenProviderEventIds.has(eventId)) return;
        if (seenProviderEventIds.size >= MAX_PROVIDER_EVENT_IDS) {
          const oldest = seenProviderEventIds.values().next().value;
          if (oldest) seenProviderEventIds.delete(oldest);
        }
        seenProviderEventIds.add(eventId);
      }
      if (seenEventTypes.size < 40) seenEventTypes.add(type);
      lastProviderEventAt = clock.now();
      diagnostics.event(type);

      if (type === 'session.created') {
        sessionCreated = true;
        syncRealtimeSessionConfig(true);
        return;
      }

      if (type === 'session.updated') {
        if (!isCompatibleRealtimeSessionFormat(event)) {
          closeSession(1011, 'Voice audio format conflicted with the provisioned format');
          return;
        }
        if (!providerReady) {
          providerReady = true;
          diagnostics.clearWatchdog();
          diagnostics.stage('session_started');
          flushQueuedProviderEvents();
          sendClient({
            type: 'jarvis.session.ready',
            windowsVision: true,
            ...(iphoneVision && resolvedVoiceSettings.scope === 'iphone' && !optedIn ? { screenShareState: true } : {}),
            ...(optedIn ? { homeBriefingVersion: 1 } : { windowsVoiceContextUpdates: true, callSettingsReconnect: true }),
            ...(windowsControlTimingEnabled ? { timingVersion: WINDOWS_VOICE_CONTROL_TIMING_VERSION } : {}),
            sessionId,
            audio: { format: 'pcm16le', sampleRate: VOICE_SAMPLE_RATE, channels: 1 },
            voiceScope: resolvedVoiceSettings.scope,
            voiceSettings: resolvedVoiceSettings.effective,
          });
          refreshActivity('microphone_active');
          if (controlsReady) announceControls();
          if (sessionId && statusAnnouncer) {
            unregisterVisionVoice = visionWatch?.registerVoice(
              sessionId,
              (text) => statusAnnouncer?.announce(text) ?? false,
            );
          }
          if (sessionId && workControl) {
            unregisterWorkControl = workControl.register(sessionId, { activeWork, stopWork }, { ownerId: ownerObjectId });
          }
          leaveOwnerWork = app.ownerWork.add(ownWork);
          const flushedStatus = statusAnnouncer?.flush() ?? false;
          if (optedIn) {
            startupGreeting.cancel();
          } else if (maiTranscriptionFailedOnce && !maiUnavailableNoticeSent && !flushedStatus) {
            startupGreeting.cancel();
            announceMaiUnavailable();
          } else if (flushedStatus || statusAnnouncer?.hasPending()) {
            startupGreeting.cancel();
          } else {
            startupGreeting.onSessionStarted(sessionId);
          }
          // A selected turn uses its own conversation. Warming the shared one would be a separate model call.
          if (!optedIn) piTurns.warm();
        }
        return;
      }

      if (!providerReady) {
        if (type === 'error') {
          log.warn({ failure: 'startup_error', ...upstreamErrorFields(event), language }, 'voice.upstream_event_error');
          closeSession(1011, 'Voice connection failed');
        }
        return;
      }

      if (type === 'input_audio_buffer.speech_started') {
        const allowInterrupt = canInterruptActiveResponse();
        // Read before the cut below clears the playback record.
        const overStopSpeech = playbackSaysStop() || app.ownerWork.saysStop(ownerKey, ownWork);
        if (allowInterrupt) {
          interruptPlayback('speech_started');
        } else {
          startupGreeting.cancelPendingSend();
          if (!hasInFlightAssistantWork()) {
            clearPendingAnnouncementWait();
            pendingAnnouncementSource = null;
          }
        }
        const itemId = typeof event.item_id === 'string' && VALID_ITEM_PATTERN.test(event.item_id)
          ? event.item_id : undefined;
        micStreamAt = clock.now();
        if (currentInput && !currentInput.committed && !currentInput.providerItemId &&
            !currentInput.transcriptionFinalized && !currentInput.boundToResponse) {
          currentInput.createdEpoch = bargeInEpoch;
          currentInput.lastDeltaAt = clock.now();
          if (itemId) bindProviderItemId(currentInput, itemId);
          currentInput.speechOpen = true;
        } else {
          newInputGroup(itemId).speechOpen = true;
        }
        if (currentInput) {
          currentInput.speechAt = clock.now();
          currentInput.overStopSpeech = overStopSpeech;
        }
        if (getActiveUiNavSession()) {
          if (allowInterrupt) {
            app.uiNavigation.cancelPendingForSession(ownerObjectId, uiNavSessionId, 'barge_in');
          }
          if (currentInput) {
            app.uiNavigation.pinUtteranceSnapshot(ownerObjectId, uiNavSessionId, currentInput.id);
          }
        }
        limits.touch();
        refreshActivity('speech_started');
        return;
      }

      if (type === 'input_audio_buffer.speech_stopped') {
        // Speech ends for the turn the event names; a stop for another item says nothing about the open one.
        const stoppedItemId = typeof event.item_id === 'string' && VALID_ITEM_PATTERN.test(event.item_id)
          ? event.item_id : undefined;
        if (currentInput && !(stoppedItemId && currentInput.providerItemId && currentInput.providerItemId !== stoppedItemId)) {
          currentInput.speechOpen = false;
        }
        limits.touch();
        return;
      }

      if (type === 'input_audio_buffer.committed') {
        receiveInputBufferCommitted(event);
        return;
      }

      if (type === 'response.created') {
        const responseId = extractResponseId(event) ?? `resp_${randomUUID().replaceAll('-', '')}`;
        const tag = createdTag(event);
        const flight = createInFlight;
        const ownFlight = tag !== undefined && flight !== undefined && tag === flight.token;
        if (tag !== undefined) {
          createTagEchoed = true;
          createTagObserved = true;
        } else if (flight && !createTagEchoed && !createTagMissingLogged) {
          // Until a tag has been echoed once, an untagged response.created cannot be told from the create's own.
          createTagMissingLogged = true;
          log.warn({ channel: 'voice', language }, 'voice.response_metadata_not_echoed');
        }
        if (tag === undefined && !createTagEchoed && !responseBindings.has(responseId)) {
          // No tag has ever been echoed, so an untagged response is not provably anyone's. When more than one turn could
          // own it (a typed create in flight, one abandoned by the watchdog, a spoken turn waiting) the reply could be
          // either turn's: hearing it or running PI for it would answer one turn with the other's words.
          const now = clock.now();
          strayResponseExpiries = strayResponseExpiries.filter(expiry => expiry > now);
          quarantinedResponseExpiries = quarantinedResponseExpiries.filter(expiry => expiry > now);
          const typedFlight = flight?.owner ? flight : undefined;
          const spoken = peekUnclaimedInput();
          const candidates = strayResponseExpiries.length + quarantinedResponseExpiries.length +
            (typedFlight ? 1 : 0) + (spoken ? 1 : 0);
          // An abandoned create alone may be answering late with nobody else waiting: that reply is heard as before.
          // A leftover of an ambiguous response is known to be unattributable.
          const onlyLeftover = quarantinedResponseExpiries.length > 0 && candidates === quarantinedResponseExpiries.length;
          if (candidates > 1 || onlyLeftover) {
            if (candidates > 1) {
              if (typedFlight) {
                createInFlight = undefined;
                if (typedFlight.timer) clock.clearTimeout(typedFlight.timer);
                rememberToken(abandonedCreateTokens, typedFlight.token);
                typedFlight.onAbandon?.();
                if (!typedFlight.stale) releaseFlightOwner(typedFlight, 'ambiguous');
              }
              if (spoken) {
                spoken.boundToResponse = true;
                const queued = unansweredInputQueue.indexOf(spoken);
                if (queued >= 0) unansweredInputQueue.splice(queued, 1);
              }
              // The other candidates may still answer; each is set aside the same way when it does.
              strayResponseExpiries = [];
              quarantinedResponseExpiries = Array.from({ length: candidates - 1 }, () => now + VOICE_REPLY_WAIT_MS);
            } else {
              quarantinedResponseExpiries.shift();
            }
            log.warn({ channel: 'voice', language, candidates }, 'voice.response_ownership_uncertain');
            markResponseCancelled(responseId);
            if (!activeResponseId) {
              activeResponseId = responseId;
              responseCancelSentForId = responseId;
              armCancelledTerminalWatchdog(responseId);
            }
            cancelResponseById(responseId);
            if (!createInFlight) flushNextResponseCreate();
            return;
          }
        }
        // Before any echo an untagged response cannot be told from the create's own. When a spoken turn is waiting
        // and unclaimed it is that turn's provider-started reply: the create in flight keeps its claim on its own turn,
        // so neither turn can borrow the other's words.
        const waitingSpeech = tag === undefined && !createTagEchoed && flight && !responseBindings.has(responseId)
          ? peekUnclaimedInput() : undefined;
        if (waitingSpeech) log.warn({ channel: 'voice', language }, 'voice.response_ownership_ambiguous');
        if (tag !== undefined && !ownFlight) {
          // A create the relay gave up on (or no longer knows) answered late: it answers nobody and must not touch
          // the response now active or the creates still to come.
          markResponseCancelled(responseId);
          if (!activeResponseId) {
            activeResponseId = responseId;
            responseCancelSentForId = responseId;
            armCancelledTerminalWatchdog(responseId);
          }
          cancelResponseById(responseId);
          return;
        }
        // With echo proven, a response without our tag was started by the provider (speech) and owns no create.
        const providerInitiated = tag === undefined && (createTagEchoed || waitingSpeech !== undefined);
        if (providerInitiated && flight) flight.providerResponseSeen = true;
        if (!providerInitiated) {
          createInFlight = undefined;
          if (flight?.timer) clock.clearTimeout(flight.timer);
        }
        const speechActive = activeResponseId !== undefined && activeResponseId !== responseId &&
          responseCancelSentForId !== activeResponseId;
        if (ownFlight && speechActive && !flight.stale && !responseBindings.has(responseId)) {
          // The provider started a response of its own before ours: ours is cancelled by ID so it cannot take down
          // the speech, and goes again once that response is over.
          markResponseCancelled(responseId);
          cancelResponseById(responseId);
          flight.onAbandon?.();
          if (!retryFlight(flight)) releaseFlightOwner(flight);
          return;
        }
        if (flight?.stale && !providerInitiated && !responseBindings.has(responseId)) {
          // Dan interrupted after this response.create was sent: it answers nobody, so it binds to no owner or tool resume.
          markResponseCancelled(responseId);
          if (speechActive) {
            cancelResponseById(responseId);
          } else {
            activeResponseId = responseId;
            responseCancelSentForId = responseId;
            sendUpstream({ type: 'response.cancel' });
            armCancelledTerminalWatchdog(responseId);
          }
          return;
        }
        activeResponseId = responseId;
        responseCancelSentForId = undefined;
        if (!responseBindings.has(responseId)) {
          if (!providerInitiated && pendingToolResumeOwner) {
            const resumeOwner = pendingToolResumeOwner;
            const resumeEpoch = pendingToolResumeEpoch ?? bargeInEpoch;
            pendingToolResumeOwner = undefined;
            pendingToolResumeEpoch = undefined;
            const inView = flight?.resultsInView;
            const covers = inView === undefined ? [] : owedResumes.filter(batch => batch.outputsAt !== undefined && batch.outputsAt <= inView);
            recordResponseBinding({
              responseId,
              owner: resumeOwner,
              epoch: resumeEpoch,
              kind: 'tool_resume',
              cancelled: resumeEpoch !== bargeInEpoch,
              ...(covers.length > 0 ? { covers } : {}),
            });
          } else if (!providerInitiated && pendingAnnouncementSource !== null) {
            if (unansweredInputQueue.length > 0) {
              // An owner turn is waiting while this response binds as a spoken announcement: its tool calls would be dropped.
              log.warn({
                channel: 'voice',
                announcementSource: pendingAnnouncementSource,
                waitingOwnerInputs: unansweredInputQueue.length,
              }, 'voice.owner_input_waiting_on_announcement_binding');
            }
            recordResponseBinding({
              responseId,
              epoch: bargeInEpoch,
              kind: 'announcement',
              cancelled: false,
            });
          } else {
            const owner = shiftNextUnansweredInput(bargeInEpoch, providerInitiated ? undefined : flight?.owner);
            recordResponseBinding({
              responseId,
              ...(owner ? { owner } : {}),
              epoch: bargeInEpoch,
              kind: 'owner_turn',
              cancelled: false,
            });
          }
        }
        return;
      }

      // Never act on partial arguments or intermediate item completions; execute only from completed response.done.
      if (
        type === 'response.function_call_arguments.delta' ||
        type === 'response.function_call_arguments.done' ||
        type === 'response.output_item.done' ||
        type === 'conversation.item.done'
      ) {
        return;
      }

      if (requireBriefingTurn && typeof type === 'string' && type.startsWith('response.output_audio')) return;
      if (type === 'response.output_audio_transcript.delta') {
        if (typeof event.delta !== 'string' || event.delta.length > MAX_TRANSCRIPT_CHARACTERS) {
          closeSession(1008, 'Invalid voice output transcript');
          return;
        }
        const group = ensureOutputGroup(extractResponseId(event));
        if (!group) return;
        group.text += event.delta;
        group.lastDeltaAt = clock.now();
        noteStopWords(group.id, group.text);
        if (group.text.length > MAX_TRANSCRIPT_CHARACTERS) {
          closeSession(1009, 'Voice output transcript too large');
          return;
        }
        if (group.booking || group.jointReadback) return;
        sendClient({
          type: 'jarvis.voice.output_transcript.delta',
          responseId: group.id,
          delta: event.delta,
          eventId: eventId ?? `${group.id}:${group.nextEventSequence++}`,
        });
        // A typed press's answer is written once, when the provider ends the reply: a partial text stored first would be a second
        // message for it or a finished answer that never finished. A reply cut or lost before then is stored as it ends.
        const mayBePressAnswer = group.answers?.typed === true && !group.answers.answerSaved && group.announcementSource === null;
        if (!mayBePressAnswer && group.text.trim() && clock.now() - group.lastPersistedAt >= OUTPUT_PERSIST_BOUND_MS) {
          group.lastPersistedAt = clock.now();
          void persistOutput(group);
        }
        return;
      }

      if (type === 'response.output_audio_transcript.done') {
        if (typeof event.transcript === 'string' && event.transcript.trim()) {
          if (event.transcript.length > MAX_TRANSCRIPT_CHARACTERS) {
            closeSession(1009, 'Voice output transcript too large');
            return;
          }
          const group = ensureOutputGroup(extractResponseId(event));
          if (!group) return;
          noteStopWords(group.id, group.text.trim() ? group.text : event.transcript);
          if (!group.text.trim()) {
            group.text = event.transcript;
            if (group.booking || group.jointReadback) return;
            sendClient({
              type: 'jarvis.voice.output_transcript.delta',
              responseId: group.id,
              delta: event.transcript,
              eventId: eventId ?? `${group.id}:${group.nextEventSequence++}`,
            });
          } else if (event.transcript.length > group.text.length) {
            group.text = event.transcript;
          }
        }
        return;
      }

      if (type === 'response.output_audio.delta') {
        const samples = decodePcm24Base64(event.delta);
        if (!samples) {
          closeSession(1008, 'Invalid voice audio');
          return;
        }
        const audible = hasAudiblePcm(samples);
        if (!audible && !activeOutput) return;
        const group = ensureOutputGroup(extractResponseId(event));
        if (!group) return;
        group.lastDeltaAt = clock.now();
        sendClient({
          type: 'jarvis.voice.audio.delta',
          responseId: group.id,
          delta: event.delta,
          eventId: eventId ?? `${group.id}:${group.nextEventSequence++}`,
        });
        const sentAt = clock.now();
        const durationMs = samples.length / 2 / VOICE_SAMPLE_RATE * 1000;
        queuePlayback(group.id, sentAt, durationMs);
        if (!audible) return;
        if (!group.hasAudio) {
          group.hasAudio = true;
          refreshActivity('output_audio');
        }
        return;
      }

      if (type === 'response.cancelled') {
        const responseId = extractResponseId(event);
        if (responseId) markResponseCancelled(responseId);
        if (!responseId || responseId === activeResponseId) {
          if (activeResponseId) markResponseCancelled(activeResponseId);
          activeResponseId = undefined;
          responseCancelSentForId = undefined;
        }
        if (activeOutput && (!responseId || !activeOutput.providerResponseId || activeOutput.providerResponseId === responseId)) {
          finishOutputGroup(activeOutput, 'cancelled');
        }
        settleEndedAnnouncement(responseId);
        flushNextResponseCreate();
        return;
      }

      if (type === 'response.done') {
        const usage = providerUsage.acceptResponseDone(event);
        if (usage && sessionId && app.usageStore?.recordFoundryUsage) {
          void app.usageStore.recordFoundryUsage({
            role: 'voice',
            model: GPT_REALTIME_DEPLOYMENT,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            breakdown: usage.breakdown,
            eventId: `voice_rt:${sessionId}:${usage.eventId}`,
          }).catch(() => {
            log.warn({ language }, 'voice.usage_recording_failed');
          });
        }
        const responseObj = typeof event.response === 'object' && event.response !== null && !Array.isArray(event.response)
          ? event.response as Record<string, unknown> : undefined;
        const doneResponseId = extractResponseId(event);
        const status = responseObj?.status;
        const terminal: 'completed' | 'cancelled' = status === 'completed' ? 'completed' : 'cancelled';
        if (doneResponseId && terminal !== 'completed') {
          markResponseCancelled(doneResponseId);
        }
        const doneBinding = doneResponseId ? responseBindings.get(doneResponseId) : undefined;
        const staleOrCancelledDone = Boolean(
          doneBinding && (doneBinding.cancelled || doneBinding.epoch !== bargeInEpoch),
        );
        // Even a completely silent resume is finished. A late delta or transcript.done
        // for its id must not open another output group or take over the next turn.
        if (doneBinding?.kind === 'tool_resume' && doneBinding.owner && (jointAnswers.has(doneBinding.owner) ||
            (bookingAnswers.has(doneBinding.owner) && !doneBinding.covers?.some(batch => batch.owner !== doneBinding.owner))) &&
            activeOutput?.providerResponseId !== doneBinding.responseId) {
          rememberCompletedOutput(doneBinding.responseId);
        }
        const spokeAudio = activeOutput !== undefined && activeOutput.hasAudio &&
          (!doneResponseId || !activeOutput.providerResponseId || activeOutput.providerResponseId === doneResponseId);
        if (!doneResponseId || doneResponseId === activeResponseId) {
          activeResponseId = undefined;
          responseCancelSentForId = undefined;
        }
        if (activeOutput && (!doneResponseId || !activeOutput.providerResponseId || activeOutput.providerResponseId === doneResponseId)) {
          // Only this event proves a finished answer: completed, current, and ended without a tool call (a spoken preamble before a
          // lookup ends with one). A cancel, a stale response, a close or a timer never does.
          const finalReply = terminal === 'completed' && !staleOrCancelledDone &&
            extractCompletedResponseFunctionCalls(event).calls.length === 0;
          const owner = doneBinding?.owner;
          if (finalReply && owner && !owner.typed && doneBinding.responseId === activeOutput.providerResponseId &&
              activeOutput.answers === owner && !doneBinding.covers?.some(batch => batch.owner !== owner)) {
            activeOutput.spokenAnswer = owner;
          }
          finishOutputGroup(activeOutput, staleOrCancelledDone ? 'cancelled' : terminal, finalReply);
          if (terminal === 'completed' && !staleOrCancelledDone) {
            app.systemStatusReader.recordEvidence('foundry.voice', {
              status: 'ok',
              checkedAt: new Date().toISOString(),
              details: {
                configured: true,
                engine: 'realtime',
                deployment: GPT_REALTIME_DEPLOYMENT,
                evidence: 'voice-turn',
                outcome: 'ok',
              },
            });
          }
        }
        // A resume that was created with other results already in front of the model, and finished speaking without calling a tool,
        // is the one spoken answer those results are owed: a second resume for them would say it again. Only that evidence is
        // used. The provider does not say which results a reply mentioned, so nothing here reads the words.
        if (terminal === 'completed' && !staleOrCancelledDone && spokeAudio && doneBinding?.covers &&
            extractCompletedResponseFunctionCalls(event).calls.length === 0) {
          const covered = doneBinding.covers.filter(batch => owedResumes.includes(batch));
          if (covered.length > 0) {
            owedResumes = owedResumes.filter(batch => !covered.includes(batch));
            log.info({ covered: covered.length, channel: 'voice', language }, 'voice.resume_covered');
          }
        }
        dispatchCompletedResponseToolCalls(event);
        settleEndedAnnouncement(doneResponseId);
        flushNextResponseCreate();
        return;
      }

      if (type === 'error') {
        const fields = upstreamErrorFields(event);
        const errorEventId = upstreamErrorEventId(event);
        if (fields.errorCode === 'response_cancel_not_active') {
          // An orphan's cancel can find nothing to cancel: that says nothing about the response now active.
          const orphanCancel = errorEventId !== undefined
            ? orphanCancelEventIds.delete(errorEventId)
            : orphanCancelEventIds.size > 0 && orphanCancelEventIds.delete(orphanCancelEventIds.values().next().value!);
          if (orphanCancel) return;
          activeResponseId = undefined;
          responseCancelSentForId = undefined;
          flushNextResponseCreate();
          return;
        }
        const rejectedFlight = createInFlight;
        if (
          fields.errorCode === 'conversation_already_has_active_response' &&
          errorEventId !== undefined && abandonedCreateTokens.delete(errorEventId)
        ) {
          // The refusal of a create the relay already gave up on (and, for a typed turn, sent again) says nothing
          // about the create in flight now.
          return;
        }
        if (
          fields.errorCode === 'conversation_already_has_active_response' &&
          rejectedFlight &&
          (errorEventId === undefined || errorEventId === rejectedFlight.token)
        ) {
          // The provider started a response of its own before this create arrived and refused it: drop the create's
          // claim and send it again once that response is over, once.
          createInFlight = undefined;
          if (rejectedFlight.timer) clock.clearTimeout(rejectedFlight.timer);
          rejectedFlight.onAbandon?.();
          if (!retryFlight(rejectedFlight)) {
            releaseFlightOwner(rejectedFlight);
            if (!rejectedFlight.stale) {
              log.warn({ failure: 'provider_error', ...fields, language }, 'voice.upstream_event_error');
            }
          } else if (rejectedFlight.providerResponseSeen) {
            // The refusing response may already be over, and no later event would send the create again. Without
            // having seen it, the refusal came first and that response's terminal event flushes the queue.
            flushNextResponseCreate();
          }
          // The response that made the provider refuse is ending or ending soon; its terminal event flushes the queue.
          return;
        }
        if (fields.errorCode === 'conversation_already_has_active_response') {
          // A refusal that names no create in flight (a late one, or one the relay already gave up on) means only that a
          // response was active: nothing to resend or release, and no reason to end the call.
          log.warn({ failure: 'provider_error', ...fields, language }, 'voice.upstream_event_error');
          return;
        }
        log.warn({ failure: 'provider_error', ...fields, language }, 'voice.upstream_event_error');
        closeSession(1011, 'Voice connection failed');
      }
    };

    const withinEnd = () => !termination.isTerminal && performance.now() < endDeadline;
    const canRetryBooking = () => deliberateEnd && withinEnd() && termination.phase === 'finalizing-clean' &&
      !sessionRevoked && browser.readyState === WebSocket.OPEN && ownerObjectId.toLowerCase() === app.ownerObjectId.toLowerCase();

    const savePiAnswer = async (owner: InputGroup, text: string) => {
      const request = owner.persisted;
      if (!request || !sessionId || request.sessionId !== sessionId || owner.answerSaved) return;
      const pending = bookingAnswers.get(owner);
      if (pending?.attempted || pending?.stopped) return;
      if (pending) pending.attempted = true;
      const retryUntil = performance.now() + Math.min(drainTimeoutMs, CLEAN_END_TIMEOUT_MS);
      const model = 'pi';
      const answer = { sessionId, text, model, language };
      // SQL locks the existing press key or the spoken request key. A lost acknowledgement and
      // a rejected insert get the identical write, never a new message or another PI turn.
      const save = async () => {
        if (!owner.typed) return store.addMessage({
          ...answer, role: 'jarvis', replyToTurnId: request.id, sourceItemId: `realtime-answer:${request.id}`,
        });
        const saved = await saveTypedAnswer(store, { ...answer, owner: ownerObjectId, requestMessageId: request.id });
        return saved.status === 'unavailable' ? null : saved.message;
      };
      try {
        if (!withinEnd() || sessionRevoked || request.role !== 'dan') throw new Error('Booking answer expired');
        const saved = await save().catch(async (error: unknown) => {
          // A deadlock victim can retry its exact keyed insert once while the call is still open.
          // Draining on End must never grant a third attempt or extend this write's budget.
          const activeDeadlock = pending && jointAnswers.has(owner) && error instanceof Error &&
            'number' in error && error.number === 1205;
          const allowed = () => !pending?.stopped && performance.now() < retryUntil && (canRetryBooking() ||
            (activeDeadlock && termination.isActive && !sessionRevoked && !controller.signal.aborted &&
              !pending.batch?.controller.signal.aborted && browser.readyState === WebSocket.OPEN &&
              ownerObjectId.toLowerCase() === app.ownerObjectId.toLowerCase()));
          if (!allowed() || !mayRetryAnswer(error)) throw error;
          if (ownerSessionId && !await app.ownerSessionConnections?.isConnectionSessionActive(ownerSessionId)) throw error;
          if (!allowed()) throw error;
          return save();
        });
        if (!saved || saved.sessionId !== sessionId || saved.role !== 'jarvis' || saved.replyToTurnId !== request.id ||
            saved.text !== text || saved.model !== model) {
          throw new Error('Booking answer refused');
        }
        owner.answerSaved = true;
        bookingAnswers.delete(owner);
        if (jointAnswers.has(owner)) {
          const id = `realtime-answer:${request.id}`;
          recordVoiceHistory('jarvis', id, text, owner.id);
          recordStoredVoiceTurn('jarvis', id, saved.id);
        }
        app.nowEventHub.publish({ type: 'refresh' });
      } catch (error) {
        persistenceFailed = true;
        log.warn({ failure: safeFailure(error) }, 'voice.booking_answer_failed');
      }
    };

    const finalizeSession = (allowWallClockFallback: boolean) => {
      finalization ??= (async () => {
        if (activeOutput && !activeOutput.completed) {
          activeOutput.completed = true;
          await persistOutput(activeOutput);
        }
        await sessionReady;
        await Promise.allSettled([...toolTasks, ...maiUsageTasks]);
        await Promise.allSettled([...pendingPressWrites]);
        const open = currentInput;
        if (open && !open.committed && !open.transcriptionFailed &&
            open.text.trim() && !open.persisted && !open.persistence) {
          await persistOwnerGroup(open, 'session_end');
        }
        await drainOutputWrites();
        for (const [owner, { facts }] of bookingAnswers) await savePiAnswer(owner, facts);
        const transcriptsPersisted = !persistenceFailed;
        if (!sessionId || !await store.endSession(
          sessionId,
          voiceSessionUsage(allowWallClockFallback && transcriptsPersisted && withinEnd()),
        )) throw new Error('Voice session was not ended');
        if (!transcriptsPersisted) throw new Error('Voice transcripts were not fully stored');
      })();
      return finalization;
    };

    function beginTerminalTeardown(effect: Extract<VoiceTerminationEffect, { type: 'finalize' }>): void {
      terminalTeardownStarted = true;
      // One budget covers storage and the terminal frame. A write already in SQL may finish
      // after the socket has closed. Only the state machine can settle the client.
      const budget = Math.min(drainTimeoutMs, CLEAN_END_TIMEOUT_MS);
      endDeadline = performance.now() + budget;
      endTimer = setTimeout(() => {
        handleTerminationEffect(termination.apply({ type: termination.phase === 'sending-ack' ? 'ack-failed' : 'finalization-failed' }));
      }, budget);
      endTimer.unref();
      recordMaiAudioUsage();
      // The closing totals, so an early startup failure does not leave its all-zero counters as the only record.
      if (maiTranscription) log.info(maiDiagnosticFields(), 'voice.mai_session_summary');
      maiTranscription?.close(effect.reason);
      clearPendingAnnouncementWait();
      pendingResponseCreates.length = 0;
      pendingToolResponseCallId = null;
      pendingToolResumeOwner = undefined;
      pendingToolResumeEpoch = undefined;
      for (const batch of activeToolBatches) batch.controller.abort();
      activeToolBatches.clear();
      owedResumes = [];
      uiNavBindingToken = undefined;
      uiNavDeviceInstanceId = undefined;
      detachUiNavConnection?.();
      detachUiNavConnection = undefined;
      app.uiNavigation.unregisterSession(ownerObjectId, uiNavSessionId, 'disconnected');
      piTurns.cancel();
      finishRunningTools();
      startupGreeting.cancelPendingSend();
      statusAnnouncer?.close();
      iphoneVision?.close();
      windowsControlTiming.close();
      unregisterVisionVoice?.();
      unregisterVisionVoice = undefined;
      unregisterWorkControl?.();
      unregisterWorkControl = undefined;
      leaveOwnerWork?.();
      leaveOwnerWork = undefined;
      unsubscribeProactiveContext?.();
      unsubscribeProactiveContext = undefined;
      if (activeOutput) {
        finishOutputGroup(activeOutput, effect.allowWallClockFallback ? 'completed' : 'cancelled');
      }
      pendingAnnouncementSource = null;
      startupGreeting.cancel();
      controller.abort();
      for (const grant of windowsGrants) revokeWindowsGrant(grant);
      if (upstream) closeSocket(upstream, effect.closeCode, effect.reason);
    }

    function handleTerminationEffect(effect: VoiceTerminationEffect): void {
      if (effect.type === 'close-ended' || effect.type === 'close-failed') {
        unregisterSessionConnection();
        settleTerminal();
        clearTimeout(endTimer);
        endTimer = undefined;
        diagnostics.summary('relay', effect.closeCode);
      }
      switch (effect.type) {
        case 'none':
          return;
        case 'finalize':
          if (terminalTeardownStarted) return;
          beginTerminalTeardown(effect);
          void finalizeSession(effect.allowWallClockFallback).then(() => {
            handleTerminationEffect(termination.apply({ type: withinEnd() ? 'finalization-succeeded' : 'finalization-failed' }));
          }).catch(() => {
            log.warn('voice.session_persistence_failed');
            handleTerminationEffect(termination.apply({ type: 'finalization-failed' }));
          });
          return;
        case 'send-ack':
          if (browser.readyState !== WebSocket.OPEN) {
            handleTerminationEffect(termination.apply({ type: 'ack-failed' }));
            return;
          }
          sendClient({ type: 'jarvis.session.ended' }, (error) => {
            handleTerminationEffect(termination.apply({
              type: error ? 'ack-failed' : 'ack-sent',
            }));
          });
          return;
        case 'close-ended':
          if (!activityFinished) publishActivity('ended', 'session_ended');
          closeSocket(browser, effect.closeCode, effect.reason);
          return;
        case 'close-failed': {
          const retryable = effect.closeCode === VOICE_STARTUP_CLOSE_CODE ||
            effect.closeCode === 1011 || effect.closeCode === 1012;
          if (effect.notifyClient && browser.readyState === WebSocket.OPEN) {
            sendClient({
              type: 'jarvis.session.failed',
              closeCode: effect.closeCode,
              retryable,
            });
          }
          if (!activityFinished) {
            publishActivity(
              retryable ? 'reconnecting' : 'failed',
              retryable ? 'session_reconnecting' : 'session_failed',
            );
          }
          closeSocket(browser, effect.closeCode, effect.reason);
          return;
        }
        default:
          return;
      }
    }

    function closeSession(code: VoiceFailureCloseCode, reason: string, notifyClient = true): void {
      handleTerminationEffect(termination.apply({
        type: 'failed',
        closeCode: code,
        reason,
        notifyClient,
      }));
    }

    const statusAnnouncer = createVoiceStatusAnnouncer({
      taskEvents: app.eventHub,
      nowEvents: app.nowEventHub,
      canSpeak: () => providerReady && termination.isActive && !piBusy && activeToolBatches.size === 0 &&
        !activeOutput && !activeResponseId && pendingAnnouncementSource === null &&
        !unansweredInputQueue.some(group => group.typed) &&
        browser.readyState === WebSocket.OPEN && upstream?.readyState === WebSocket.OPEN,
      speak: (text) => {
        startupGreeting.cancel();
        sendAnnouncement(text, 'status');
      },
    });

    const limitTimer = setInterval(() => {
      if (termination.isEnding) return;
      // Backstop for a result parked behind Dan's newer turn when nothing else (a response end, a flushed send) woke the queue.
      if (owedResumes.some(batch => batch.epoch !== bargeInEpoch)) requestToolResume();
      const reason: SessionEndReason | undefined = limits.due(piBusy || activeToolBatches.size > 0);
      if (reason) {
        diagnostics.endReason(reason);
        requestGracefulEnd('Voice session time limit reached');
      }
    }, SESSION_LIMIT_CHECK_MS);
    limitTimer.unref();
    controller.signal.addEventListener('abort', () => clearInterval(limitTimer), { once: true });

    const queueProviderEvent = (event: Record<string, unknown>, audioBytes = 0) => {
      queuedAudioBytes += audioBytes;
      if (queuedAudioBytes > MAX_QUEUED_AUDIO_BYTES ||
          queuedProviderEvents.length > 64) {
        closeSession(1009, 'Voice audio queue is full');
        return;
      }
      queuedProviderEvents.push(event);
    };

    browser.on('message', (data, binary) => {
      if (dataSize(data) > MAX_CLIENT_MESSAGE_BYTES) {
        closeSession(1009, 'Voice message too large');
        return;
      }
      const event = parseVoiceEvent(data, binary);
      if (!event || typeof event.type !== 'string') {
        closeSession(1008, 'Invalid voice event');
        return;
      }
      if (event.type === 'jarvis.session.end') {
        if (termination.isEnding) return;
        deliberateEnd = true;
        // A verified batch can be in the tool ledger before the model closes its stream. Use the same
        // per-request writer as a finished booking, before cancelling the outstanding PI turns.
        for (const batch of activeToolBatches) {
          const owner = batch.owner;
          if (!owner.persisted || bookingAnswers.has(owner) || !toolBatchIsCurrent(batch, batch.controller.signal)) continue;
          for (const slot of batch.slots) {
            if (!slot.dispatched || slot.settled) continue;
            const facts = piTurns.bookingAtEnd(owner.persisted.id, slot.entry.callId);
            if (facts) bookingAnswers.set(owner, { facts });
          }
        }
        requestGracefulEnd('Voice session ended');
        return;
      }
      if (termination.isEnding) return;
      if (event.homeBriefingRef !== undefined && (!optedIn || receivedAudio || event.type !== 'jarvis.voice.input_audio.append')) {
        closeSession(1008, 'Invalid Home briefing context');
        return;
      }
      if (optedIn && event.type !== 'jarvis.voice.input_text' &&
        (event.mailSelection !== undefined || event.type === 'jarvis.voice.windows.context')) {
        return rejectBriefing('unavailable');
      }
      if (event.type === 'jarvis.microphone.active') {
        microphoneActive = true;
        microphoneMuted = false;
        limits.touch();
        refreshActivity('microphone_active');
        return;
      }
      if (event.type === 'jarvis.microphone.muted') {
        microphoneMuted = true;
        microphoneActive = false;
        // A muted mic sends no more audio, so speech that was open will not carry on from this client.
        if (currentInput && !currentInput.committed) currentInput.speechOpen = false;
        return;
      }
      if (event.type === 'jarvis.voice.input_audio.append') {
        if (microphoneMuted || !validPcm24Base64(event.audio)) {
          closeSession(1008, 'Invalid voice audio');
          return;
        }
        if (event.windowsTabGrant !== undefined && (receivedAudio || event.windowsOrigin === undefined)) {
          closeSession(1008, 'Invalid Windows tab context'); return;
        }
        micStreamAt = clock.now();
        const firstAudio = !receivedAudio;
        if (firstAudio && typedBound && (event.windowsTabGrant !== undefined || event.mailSelection !== undefined)) {
          closeSession(1008, 'Invalid Windows tab context'); return;
        }
        receivedAudio = true;
        if (event.windowsOrigin !== undefined && !windowsOrigin) {
          const bound = withVoiceTab(
            app.workspaceCommands.resolveWindowsOrigin(request.principal!.objectId, event.windowsOrigin),
            event.windowsTabGrant,
          );
          if (!bound || (bound.grant && app.workspaceCommands.windowsBrowser.isRevoked(bound.grant))) {
            if (optedIn) return rejectBriefing('unavailable');
            closeSession(1008, 'Windows workspace connection changed'); return;
          }
          windowsOrigin = bound;
          windowsOriginInput = isWindowsOriginInput(event.windowsOrigin) ? event.windowsOrigin : undefined;
          if (windowsOrigin.grant) windowsGrants.add(windowsOrigin.grant);
        }
        if (firstAudio && optedIn) {
          const ref = homeBriefingRefSchema.safeParse(event.homeBriefingRef);
          if (!providerReady || !windowsOrigin || !ref.success || !app.homeBriefing) return rejectBriefing('unavailable');
          const bound = app.homeBriefing.resolve(ref.data, AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]))
            .then(item => {
              if (!termination.isActive) return false;
              if (typeof item === 'string') { rejectBriefing(item); return false; }
              sendBriefingStatus('bound');
              return true;
            }).catch(() => { rejectBriefing('unavailable'); return false; });
          pendingBriefing = { ref: ref.data, origin: event.windowsOrigin, bound };
        }
        if (event.mailSelection !== undefined && (!firstAudio || !updateMail(event.mailSelection,event.windowsOrigin,false))) {
          closeSession(1008,'Invalid Mail context'); return;
        }
        if (firstAudio) {
          windowsControlTiming.negotiate(event.timingVersion, Boolean(windowsOrigin));
        }
        const previousCarPlay = carPlay;
        carPlay = !windowsOrigin && event.surface === 'carplay';
        // If session.created already ran before first audio bound Windows/CarPlay (including after startup speech),
        // update mutable Realtime tools/instructions now without resending immutable voice/audio fields.
        if (firstAudio || carPlay !== previousCarPlay) syncRealtimeSessionConfig();
        maiTranscription?.appendAudio(event.audio);
        const providerEvent = { type: 'input_audio_buffer.append', audio: event.audio };
        if (providerReady) sendUpstream(providerEvent);
        else queueProviderEvent(providerEvent, Buffer.byteLength(event.audio, 'base64'));
        return;
      }
      if (event.type === 'jarvis.voice.playback.completed') {
        if (typeof event.responseId !== 'string' || !VALID_ITEM_PATTERN.test(event.responseId) ||
            typeof event.audible !== 'boolean') {
          closeSession(1008, 'Invalid voice playback receipt');
          return;
        }
        // The device says this reply's audio, and so everything queued before it, is over; a reply queued after it is not.
        let receivedIndex = -1;
        playbackSpans.forEach((span, index) => { if (span.responseId === event.responseId) receivedIndex = index; });
        if (receivedIndex >= 0) {
          const reply = playbackSpans.filter(span => span.responseId === event.responseId);
          const now = clock.now();
          const until = playbackSpans[receivedIndex]!.until;
          log.info({
            audible: event.audible,
            queuedMs: Math.round(reply.reduce((total, span) => total + span.queuedMs, 0)),
            remainingMs: Math.round(Math.max(0, until - now)),
            overrunMs: Math.round(Math.max(0, now - until)),
            language,
          }, 'voice.playback_receipt');
          playbackSpans.splice(0, receivedIndex + 1);
          // Done early: what was queued behind it plays from now.
          if (playbackSpans[0]) playbackSpans[0].startedAt = Math.min(playbackSpans[0].startedAt, now);
        }
        return;
      }
      if (event.type === 'jarvis.voice.windows.context') {
        receiveWindowsContext(event);
        return;
      }
      if (event.type === 'jarvis.voice.input_text') {
        receiveTypedInput(event);
        return;
      }
      if (event.type === 'jarvis.voice.work.stop') {
        receiveWorkStop(event);
        return;
      }
      if (receiveUiNavigationClientEvent(event)) return;
      if (windowsVision.receive(event)) return;
      if (!windowsOrigin && iphoneVision?.receive(event)) return;
      if (event.type === 'jarvis.camera.state' && event.on === true ||
          event.type === 'jarvis.screen.context') {
        sendClient({
          type: 'jarvis.screen.context.unavailable',
          reason: 'not_supported',
          ...(typeof event.itemId === 'string' && VALID_ITEM_PATTERN.test(event.itemId)
            ? { itemId: event.itemId } : {}),
        });
        return;
      }
      if (event.type === 'jarvis.camera.state' && event.on === false ||
          event.type === 'jarvis.screen.context.unavailable') return;
      closeSession(1008, 'Unsupported voice event');
    });

    /**
     * A later Windows context for this call (#2553): what Dan now shares or looks at, sent on share, unshare and surface or
     * tab change once the first audio bound the call to a Windows app. Context changes apply to the next utterance; an
     * in-flight utterance keeps its starting surface and tab, and loses all Windows access once its starting grant is
     * revoked, dropped or replaced. A grant it drops, replaces or that comes with a refused update
     * is revoked at once, also for reads and actions already waiting under it. A duplicate, reordered or early update
     * changes nothing, and none of it ever reaches the audio provider, a model or a log.
     */
    function receiveWindowsContext(event: Record<string, unknown>): void {
      const revision = event.revision;
      if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) {
        closeSession(1008, 'Invalid Windows context');
        return;
      }
      const answer = (applied: boolean, outcome: string) => {
        log.info({ outcome, language }, 'voice.windows_context');
        sendClient({ type: 'jarvis.voice.windows.context.result', revision, applied });
      };
      if (!windowsOrigin) { answer(false, 'unbound'); return; }
      if (revision <= windowsContextRevision) { answer(false, 'stale'); return; }
      windowsContextRevision = revision;
      const current = windowsOrigin;
      const grant = event.windowsTabGrant;
      const wellFormed = Object.keys(event).every(key => ['type', 'revision', 'windowsOrigin', 'windowsTabGrant', 'mailSelection'].includes(key)) &&
        (grant === undefined || isWindowsClientId(grant));
      const resolved = wellFormed ? app.workspaceCommands.resolveWindowsContextUpdate(current, event.windowsOrigin) : undefined;
      const candidate = resolved ? withVoiceTab(resolved, grant) : undefined;
      const grantRejected = candidate?.grant !== undefined && (
        app.workspaceCommands.windowsBrowser.isRevoked(candidate.grant) ||
        (current.grant !== undefined && candidate.grant === current.grant && candidate.tabId !== current.tabId)
      );
      const next = grantRejected ? undefined : candidate;
      if (!next || !updateMail(event.mailSelection,event.windowsOrigin,current.surface === next.surface && current.tabId === next.tabId)) {
        mail = undefined;
        revokeWindowsGrant(current.grant);
        if (isWindowsClientId(grant)) revokeWindowsGrant(grant);
        // Dan may have moved on, so no tab from before is kept; the next words never act on the old one.
        windowsOrigin = { clientId: current.clientId, ownerId: current.ownerId, surface: current.surface };
        answer(false, 'refused');
        return;
      }
      if (current.grant && !(next.grant === current.grant && next.tabId === current.tabId)) revokeWindowsGrant(current.grant);
      if (next.grant) windowsGrants.add(next.grant);
      windowsOrigin = next;
      windowsOriginInput = isWindowsOriginInput(event.windowsOrigin) ? event.windowsOrigin : windowsOriginInput;
      answer(true, next.grant ? 'shared' : 'unshared');
    }

    browser.once('close', (code) => {
      mail = undefined;
      for (const grant of windowsGrants) revokeWindowsGrant(grant);
      diagnostics.summary('browser', code);
      if (!termination.isTerminal) closeSession(1011, 'Browser disconnected', false);
    });
    browser.once('error', () => {
      if (!termination.isTerminal) closeSession(1011, 'Browser disconnected', false);
    });

    const shutdown = async () => {
      closeSession(1012, 'Service restarting; reconnect');
      await terminalDone;
    };
    app.shutdownConnections.add(shutdown);
    browser.once('close', () => app.shutdownConnections.delete(shutdown));

    void (async () => {
      try {
        if (app.proactiveConversationContext?.subscribe) {
          unsubscribeProactiveContext = app.proactiveConversationContext.subscribe(async () => {
            if (controller.signal.aborted || !termination.isActive) return;
            await refreshProactiveContext();
          });
        }
        void refreshProactiveContext();
        const [, token, loadedVoiceSettings] = await Promise.all([
          sessionReady,
          diagnostics.bound('credential', TOKEN_TIMEOUT_MS, () => credential(getToken, controller.signal)),
          callSettings
            ? { scope: voiceScope, effective: callSettings }
            : readEffectiveVoiceSettings(app.settingsStore, voiceScope, startupGreetingEnabled),
        ]);
        if (controller.signal.aborted || browser.readyState !== WebSocket.OPEN) return;
        resolvedVoiceSettings = loadedVoiceSettings;
        startupGreeting = createStartupGreetingController(resolvedVoiceSettings.effective.startupGreetingEnabled);
        diagnostics.stage('credential_loaded');
        diagnostics.stage('upstream_connecting');
        const socket = connect(token, controller.signal);
        upstream = socket;
        diagnostics.watchdog('upstream_connecting', () => closeSession(VOICE_STARTUP_CLOSE_CODE, 'Voice service did not become ready'));
        socket.once('open', () => {
          if (socket !== upstream || controller.signal.aborted) return;
          diagnostics.stage('upstream_open');
          diagnostics.watchdog('upstream_ready', () => closeSession(VOICE_STARTUP_CLOSE_CODE, 'Voice service did not become ready'));
        });
        socket.on('message', receiveProvider);
        socket.once('close', (code, reason) => {
          if (socket !== upstream || controller.signal.aborted || termination.isTerminal) return;
          log.warn({
            events: [...seenEventTypes].join(',').slice(0, 400),
            closeCode: code,
            failure: reason.toString('utf8').replace(/[^A-Za-z0-9 .:,'()_-]/gu, ' ').slice(0, 120) || 'none',
            language,
          }, 'voice.upstream_closed');
          closeSession(1011, 'Voice connection ended');
        });
        socket.once('error', (error) => {
          if (socket !== upstream || controller.signal.aborted || termination.isTerminal) return;
          log.warn({ failure: safeFailure(error), language }, 'voice.connection_failed');
          closeSession(1011, 'Voice connection failed');
        });
      } catch (error) {
        if (controller.signal.aborted) return;
        log.warn({ failure: safeFailure(error), language }, 'voice.connection_failed');
        closeSession(1011, 'Voice connection failed');
      }
    })();
  });
}

export function createVoiceRelayModule(options: VoiceRelayOptions): BackendModule {
  return {
    id: 'voice',
    tools: [],
    registerRoutes: async (app) => {
      if (!options.connect) return;
      const credentialCache = createVoiceCredentialCache(options.getToken, FOUNDRY_VOICE_SCOPE, (error) => {
        app.log.warn({ failure: safeFailure(error) }, 'voice.credential_refresh_failed');
      });
      credentialCache.warm();
      const transcriptionCredentialCache = options.connectTranscription
        ? createVoiceCredentialCache(options.getToken, MAI_TRANSCRIPTION_SCOPE, () => {
          // The provider's error text is never logged; the position and cause are enough to find the failing hop.
          app.log.warn({ stage: 'token', cause: 'mai_token_unavailable' }, 'voice.mai_credential_refresh_failed');
        })
        : undefined;
      transcriptionCredentialCache?.warm();
      registerVoiceRoute(
        app,
        options.connect,
        (_scope, signal) => credentialCache.get(signal),
        options.connectTranscription,
        transcriptionCredentialCache
          ? (_scope, signal) => transcriptionCredentialCache.get(signal)
          : undefined,
        options.vision,
        options.visionWatch,
        options.drainTimeoutMs,
        options.clock,
        options.greetingContinuity,
        options.startupGreetingEnabled === true,
        options.windowsControlTimingEnabled,
        options.transcriptionModel,
        options.metadataEchoVerified === true,
        options.workControl,
        options.typedCorrections === true,
      );
    },
  };
}
