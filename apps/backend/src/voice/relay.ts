import { WindowsVoiceVision } from './windows-vision.js';
import {
  createWindowsVoiceControlTiming,
  WINDOWS_VOICE_CONTROL_TIMING_VERSION,
} from './windows-control-timing.js';
import { createWindowsVoiceIncrementalPrep } from './windows-incremental-prep.js';
import { IphoneVoiceVision, type VoiceFrameCaptioner } from './iphone-vision.js';
import { isWindowsClientId, withVoiceTab, type WindowsTurnOrigin } from '../core/windows-origin.js';
import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import WebSocket, { type RawData } from 'ws';
import { failureCopy } from '@jarvis/contracts';
import type { BackendModule } from '../modules.js';
import type { ConversationMessage } from '../core/conversation-store.js';
import type { VisionWatchService } from '../vision/watch.js';
import { createVoiceDiagnostics, VOICE_STARTUP_CLOSE_CODE } from './diagnostics.js';
import { createVoiceCredentialCache } from './credential-cache.js';
import { createSessionLimits, SESSION_LIMIT_CHECK_MS, type SessionEndReason } from './session-limits.js';
import { createVoiceStatusAnnouncer } from './status-updates.js';
import { createVoiceStartupGreeting } from './startup-greeting.js';
import { createPiVoiceTurns, type PiVoiceAgent } from './pi-voice.js';
import type { OwnerGreetingContinuity } from '../pi/greeting-continuity.js';
import {
  rememberFastPathAnswer,
  startWindowsVoiceFastPath,
  takeFastPathAnswer,
  tryStopActiveWindowsContinuousScroll,
  type ActiveScrollStopOutcome,
  type WindowsFastPathOutcome,
} from '../core/reflex.js';
import {
  commentaryParts, dataSize, FOUNDRY_VOICE_SCOPE, GPT_LIVE_DEPLOYMENT, isCompatibleLiveSessionFormat,
  endLateVoiceSession, LiveVoiceUsageTracker, parseVoiceEvent,
  settleVoiceSessionCreation, VoiceTerminationStateMachine,
  decodePcm24Base64, hasAudiblePcm, validPcm24Base64, VOICE_TURN_QUIET_MS, VOICE_INPUT_QUIET_MS, VOICE_SAMPLE_RATE, VOICE_TRANSCRIPT_MAX_WAIT_MS,
  type VoiceConnectionFactory, type VoiceFailureCloseCode, type VoiceTerminationEffect,
} from './live-protocol.js';
export { VOICE_SUBPROTOCOL } from '../websocket.js';

const MAX_CLIENT_MESSAGE_BYTES = 1_048_576;
const MAX_QUEUED_AUDIO_BYTES = 512_000;
const MAX_TRANSCRIPT_CHARACTERS = 20_000;
const MAX_TRANSCRIPTS_PER_SESSION = 1_000;
const OUTPUT_QUIET_MS = VOICE_INPUT_QUIET_MS;
const OUTPUT_PERSIST_BOUND_MS = VOICE_TRANSCRIPT_MAX_WAIT_MS;
const EMPTY_TRANSCRIPT_POLL_MS = 50;
const TOKEN_TIMEOUT_MS = 10_000;
const VOICE_REPLY_WAIT_MS = 10_000;
const CLEAN_END_TIMEOUT_MS = 5_000;
const VALID_ITEM_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const MAX_PROVIDER_EVENT_IDS = 4_096;
// A stored direct turn can still be the request of a delegation that follows it; an older one cannot.
const ADOPTABLE_TURN_MAX_AGE_MS = 10_000;

type ActivityReason =
  | 'response_started' | 'response_completed' | 'pi_started' | 'pi_finished' | 'delegation_received'
  | 'delegation_settled' | 'commentary_sent' | 'commentary_audio_timeout' | 'output_audio' | 'microphone_active'
  | 'input_quiet' | 'input_resumed' | 'reply_wait_timeout' | 'session_ended' | 'session_failed' | 'session_reconnecting';

interface InputGroup {
  readonly id: string;
  readonly carPlay: boolean;
  readonly windowsOrigin?: WindowsTurnOrigin;
  text: string;
  lastDeltaAt: number;
  quietSent: boolean;
  locked: boolean;
  delegationId?: string;
  persisted?: ConversationMessage;
  persistence?: Promise<ConversationMessage>;
  // A completed reply has been given to this turn, so a later delegation is a new request.
  answered?: boolean;
  scrollStopAttempted?: boolean;
  scrollStopText?: string;
  scrollStopTask?: Promise<ActiveScrollStopOutcome | null>;
  nextEventSequence: number;
}

interface OutputGroup {
  readonly id: string;
  delegationId: string | null;
  readonly commentarySource: 'greeting' | 'status' | null;
  readonly isOpeningOutput: boolean;
  text: string;
  readonly startedAt: number;
  lastDeltaAt: number;
  // The owner turn this output replies to; its message is stored before this one.
  readonly answers?: InputGroup;
  messageId?: string;
  persistedTextLength: number;
  quietTimer?: ReturnType<typeof setTimeout>;
  persistenceTimer?: ReturnType<typeof setTimeout>;
  completed: boolean;
  hasAudio: boolean;
  nextEventSequence: number;
}

export interface VoiceRelayOptions {
  readonly getToken: (scope: string, signal: AbortSignal) => Promise<string>;
  readonly connect?: VoiceConnectionFactory;
  readonly vision?: VoiceFrameCaptioner;
  readonly visionWatch?: Pick<VisionWatchService, 'registerVoice'>;
  readonly greetingContinuity?: OwnerGreetingContinuity;
  readonly startupGreetingEnabled?: boolean;
  readonly drainTimeoutMs?: number;
  readonly clock?: VoiceRelayClock;
  /** Optional local opt-in for P0 Windows Voice control timing v1 (#2581). Default false. */
  readonly windowsControlTimingEnabled?: boolean;
  /** Optional local opt-in for side-effect-free Windows Voice delta prep & safe quiet wait (#2581). Default false. */
  readonly windowsIncrementalPrepEnabled?: boolean;
}

/** Time source for the quiet windows and waits that decide when Dan's turn or a reply is closed. Tests supply one they advance by hand. */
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

function safeFailure(error: unknown): string {
  return error instanceof Error
    ? error.message.replace(/[^A-Za-z0-9 .:,'()_-]/gu, ' ').slice(0, 120) || 'unknown'
    : 'unknown';
}

const ERROR_TOKEN_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/u;
const ERROR_PARAM_PATTERN = /^[A-Za-z0-9_.[\]-]{1,120}$/u;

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

function delay(clock: VoiceRelayClock, milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = clock.setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, Math.max(0, milliseconds));
    timer.unref();
    const abort = () => {
      clock.clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
  });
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
  vision?: VoiceRelayOptions['vision'],
  visionWatch?: VoiceRelayOptions['visionWatch'],
  drainTimeoutMs = CLEAN_END_TIMEOUT_MS,
  clock: VoiceRelayClock = realClock,
  greetingContinuity?: VoiceRelayOptions['greetingContinuity'],
  startupGreetingEnabled = false,
  windowsControlTimingEnabled = false,
  windowsIncrementalPrepEnabled = false,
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
    if (Object.keys(request.query as Record<string, unknown>).length > 0) {
      diagnostics.summary('relay', 1008);
      closeSocket(browser, 1008, 'Voice selection is not supported');
      return;
    }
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

    const unregisterSessionConnection = request.ownerSession
      ? app.ownerSessionConnections?.register(request.ownerSession.id, () => {
        closeSession(1008, 'Session ended');
      }) ?? (() => {})
      : () => {};
    const limits = createSessionLimits();
    const activityId = randomUUID();
    let upstream: WebSocket | undefined;
    let providerReady = false;
    let sessionId: string | undefined;
    let carPlay = false;
    let windowsOrigin: WindowsTurnOrigin | undefined;
    // The last Windows context revision this call took (#2553); every grant it ever held is revoked when it ends.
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
    const windowsPrep = createWindowsVoiceIncrementalPrep({
      enabled: windowsIncrementalPrepEnabled,
      request,
    });
    let receivedAudio = false;
    let microphoneActive = false;
    let microphoneMuted = true;
    let piBusy = false;
    // Tools Dan's app was told started and not yet that they finished: it shows the orb acting while this is not empty.
    const runningTools = new Set<string>();
    let finalization: Promise<void> | undefined;
    let proactiveRead: Promise<string | undefined> | undefined;
    let currentInput: InputGroup | undefined;
    let latestInput: InputGroup | undefined;
    let activeOutput: OutputGroup | undefined;
    let pendingDelegation: AbortController | undefined;
    let pendingDelegationGroup: InputGroup | undefined;
    let lastCommentaryDelegation: string | null = null;
    let pendingCommentarySource: 'greeting' | 'status' | null = null;
    let pendingCommentaryTimer: ReturnType<typeof setTimeout> | undefined;
    let openedOutputGroups = 0;
    let inputWaitTimer: ReturnType<typeof setTimeout> | undefined;
    let waitingForDirectReply = false;
    const clearInputWait = () => {
      clock.clearTimeout(inputWaitTimer);
      waitingForDirectReply = false;
    };
    let commentaryAudioTimer: ReturnType<typeof setTimeout> | undefined;
    let endTimer: ReturnType<typeof setTimeout> | undefined;
    let persistenceQueue = Promise.resolve();
    const delegationTasks = new Set<Promise<void>>();
    const seenProviderEventIds = new Set<string>();
    let persistedOutputGroups = 0;
    let persistenceFailed = false;
    const seenDelegations = new Set<string>();
    let queuedAudioBytes = 0;
    const queuedProviderEvents: Record<string, unknown>[] = [];
    const seenEventTypes = new Set<string>();
    const providerUsage = new LiveVoiceUsageTracker();
    const voiceSessionUsage = (allowWallClockFallback: boolean) => ({
      allowWallClockFallback,
      ...(providerUsage.seconds === undefined ? {} : { providerVoiceSeconds: providerUsage.seconds }),
    });
    let unregisterVisionVoice: (() => void) | undefined;
    let activityFinished = false;
    let lastActivityPublishAt: number | undefined;
    let activityState: 'listening' | 'thinking' | 'speaking' | 'interrupted' | 'reconnecting' | null = null;
    const termination = new VoiceTerminationStateMachine();
    let terminalTeardownStarted = false;
    const refreshProactiveContext = async (): Promise<string | undefined> => {
      const reader = app.proactiveConversationContext;
      if (!reader) return undefined;
      proactiveRead ??= diagnostics.bound('proactive_context', 1_500, () => reader.read(request.principal!.objectId)).then(text => {
        diagnostics.stage('proactive_context_loaded');
        return text;
      }, (error: unknown) => {
        if (!controller.signal.aborted) {
          diagnostics.stage('proactive_context_unavailable');
          log.warn({ failure: safeFailure(error), language }, 'voice.proactive_context_unavailable');
        }
        return undefined;
      }).finally(() => { proactiveRead = undefined; });
      return proactiveRead;
    };

    const publishActivity = (
      type: 'listening' | 'thinking' | 'speaking' | 'interrupted' | 'reconnecting' | 'failed' | 'ended',
      reason: ActivityReason,
    ) => {
      if (activityFinished && type !== 'reconnecting') return;
      if (type === 'failed' || type === 'ended' || type === 'reconnecting') activityFinished = type !== 'reconnecting';
      if (type === activityState) return;
      activityState = type === 'failed' || type === 'ended' ? null : type;
      // Lets a stuck "Speaking" be traced: what published it, how long since the last publish, and what held the others back.
      const publishedAt = clock.now();
      log.info({
        state: type,
        reason,
        ...(lastActivityPublishAt === undefined ? {} : { sinceLastMs: Math.round(publishedAt - lastActivityPublishAt) }),
        outputActive: activeOutput !== undefined,
        piBusy,
        delegationPending: pendingDelegation !== undefined,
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
      else if (activeOutput || piBusy || pendingDelegation || commentaryAudioTimer || waitingForDirectReply) publishActivity('thinking', reason);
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

    const sendUpstream = (event: Record<string, unknown>): boolean => {
      if (upstream?.readyState !== WebSocket.OPEN || !providerReady) {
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
            async (sessionId) => await store.endSession(sessionId, voiceSessionUsage(false)),
          );
          log.warn('voice.late_session_ended');
        } catch {
          log.warn('voice.late_session_cleanup_failed');
          throw new Error('Late voice session could not be ended');
        }
      },
    );
    const sessionReady = diagnostics.bound('session_creation', 10_000, () => sessionCreation);
    // Startup work begins before the first awaited stage (proactive context). Consume a possible rejection now;
    // the original promise is still awaited below and its error remains a session failure.
    void sessionReady.catch(() => { sessionStartupAbandoned = true; });

    const finishOutputGroup = (group: OutputGroup, terminal: 'completed' | 'cancelled' = 'completed') => {
      if (group.completed) return;
      group.completed = true;
      if (group.quietTimer) clock.clearTimeout(group.quietTimer);
      if (group.persistenceTimer) clock.clearTimeout(group.persistenceTimer);
      if (activeOutput === group) activeOutput = undefined;
      if (terminal === 'completed' && group.answers) group.answers.answered = true;
      // Work may continue after a spoken acknowledgement. Publish that before the player drains.
      refreshActivity('response_completed');
      if (termination.isActive && !controller.signal.aborted) {
        sendClient({
          type: terminal === 'completed' ? 'jarvis.voice.response.completed' : 'jarvis.voice.response.cancelled',
          responseId: group.id,
        });
      }
      // Completion describes the audio stream, not whether Chat history has been written.
      if (group.delegationId === null) {
        const renderedGreeting = group.commentarySource === 'greeting' && sessionId && group.text.trim()
          ? startupGreeting.onRenderedSpeech(sessionId, group.text, terminal)
          : false;
        if (group.commentarySource === 'greeting' && !renderedGreeting) {
          startupGreeting.cancel();
        }
        if (!renderedGreeting && sessionId && group.text.trim()) {
          greetingContinuity?.recordDirectVoiceSpeech(sessionId, group.text, {
            isGreeting: group.commentarySource !== 'status' && group.isOpeningOutput && !group.answers,
          });
        }
      }
      void persistOutput(group);
      if (termination.isActive && !controller.signal.aborted) statusAnnouncer?.flush();
    };

    const persistOutput = (group: OutputGroup): Promise<void> => {
      const text = group.text;
      if (!text.trim() || group.persistedTextLength === text.length) return persistenceQueue;
      group.persistedTextLength = text.length;
      return settleOwnerTurnBefore(group).then(() => serializePersistence(async () => {
        if (!sessionId) throw new Error('Voice session was not created');
        if (group.messageId && store.updateMessage) {
          const updated = await store.updateMessage({
            messageId: group.messageId,
            sessionId,
            role: 'jarvis',
            text,
          });
          if (!updated) throw new Error('Voice transcript was not updated');
        } else {
          if (persistedOutputGroups >= MAX_TRANSCRIPTS_PER_SESSION) {
            throw new Error('Voice transcript limit reached');
          }
          const message = await store.addMessage({
            sessionId,
            role: 'jarvis',
            text,
            model: GPT_LIVE_DEPLOYMENT,
            sourceItemId: group.id,
          });
          if (!message) throw new Error('Voice transcript was not stored');
          persistedOutputGroups += 1;
          group.messageId = message.id;
        }
        app.nowEventHub.publish({ type: 'refresh' });
      })).catch((error: unknown) => {
        persistenceFailed = true;
        log.warn({ failure: safeFailure(error), language }, 'voice.transcript_persistence_failed');
        if (termination.isActive && !controller.signal.aborted) closeSession(1011, 'Voice transcript could not be saved');
      });
    };

    const scheduleOutputPersistence = (group: OutputGroup) => {
      if (group.quietTimer) clock.clearTimeout(group.quietTimer);
      group.quietTimer = clock.setTimeout(() => finishOutputGroup(group), OUTPUT_QUIET_MS);
      group.quietTimer.unref();
      if (!group.persistenceTimer) {
        group.persistenceTimer = clock.setTimeout(() => {
          delete group.persistenceTimer;
          void persistOutput(group);
          if (!group.completed && activeOutput === group) scheduleOutputPersistence(group);
        }, OUTPUT_PERSIST_BOUND_MS);
        group.persistenceTimer.unref();
      }
    };

    const clearPendingCommentaryWait = () => {
      clock.clearTimeout(pendingCommentaryTimer);
      pendingCommentaryTimer = undefined;
    };

    const ensureOutputGroup = (delegationId = lastCommentaryDelegation) => {
      startupGreeting.cancelPendingSend();
      if (activeOutput && !activeOutput.completed) return activeOutput;
      clearInputWait();
      clearPendingCommentaryWait();
      const commentarySource = delegationId === null ? pendingCommentarySource : null;
      pendingCommentarySource = null;
      const isOpeningOutput = openedOutputGroups === 0;
      openedOutputGroups += 1;
      const owner = currentInput ?? pendingDelegationGroup;
      const group: OutputGroup = {
        id: `voice_${randomUUID().replaceAll('-', '')}`,
        delegationId,
        commentarySource,
        isOpeningOutput,
        text: '',
        startedAt: clock.now(),
        lastDeltaAt: clock.now(),
        // A delegation can precede its transcript, so its still-empty turn is already the one being answered.
        ...(owner && !owner.persisted && (owner.text.trim() || owner === pendingDelegationGroup)
          ? { answers: owner } : {}),
        persistedTextLength: 0,
        completed: false,
        hasAudio: false,
        nextEventSequence: 0,
      };
      activeOutput = group;
      sendClient({
        type: 'jarvis.voice.response.started',
        responseId: group.id,
        ...(delegationId ? { delegationId } : {}),
      });
      refreshActivity('response_started');
      scheduleOutputPersistence(group);
      return group;
    };

    const clearCommentaryAudioWait = () => {
      clock.clearTimeout(commentaryAudioTimer);
      commentaryAudioTimer = undefined;
    };

    const armPendingCommentaryWait = (source: 'greeting' | 'status') => {
      clearPendingCommentaryWait();
      pendingCommentarySource = source;
      pendingCommentaryTimer = clock.setTimeout(() => {
        pendingCommentaryTimer = undefined;
        if (pendingCommentarySource !== source) return;
        pendingCommentarySource = null;
        if (source === 'greeting') startupGreeting.cancel();
        if (termination.isActive && !controller.signal.aborted) statusAnnouncer?.flush();
      }, VOICE_REPLY_WAIT_MS);
      pendingCommentaryTimer.unref();
    };

    const sendCommentary = (text: string, delegationId: string | null): boolean => {
      if (!providerReady || controller.signal.aborted || !termination.isActive) return false;
      const parts = commentaryParts(text);
      if (parts.length === 0) return false;
      if (delegationId !== null) {
        clearPendingCommentaryWait();
        pendingCommentarySource = null;
      }
      lastCommentaryDelegation = delegationId;
      for (const content of parts) {
        if (!sendUpstream({
          type: 'session.commentary.append',
          delegation_id: delegationId,
          content,
        })) return false;
      }
      if (delegationId !== null) {
        // PI has handed off its words, but GPT-Live hasn't started voicing them yet.
        clearCommentaryAudioWait();
        commentaryAudioTimer = clock.setTimeout(() => {
          commentaryAudioTimer = undefined;
          refreshActivity('commentary_audio_timeout');
        }, VOICE_REPLY_WAIT_MS);
        commentaryAudioTimer.unref();
        refreshActivity('commentary_sent');
      }
      return true;
    };

    const startupGreeting = createVoiceStartupGreeting({
      enabled: startupGreetingEnabled,
      continuity: greetingContinuity,
      language,
      carPlay: () => carPlay,
      signal: controller.signal,
      canSpeak: () => providerReady && !piBusy && !activeOutput && pendingCommentarySource === null &&
        !(statusAnnouncer?.hasPending() ?? false) && !currentInput && !latestInput && termination.isActive,
      speak: (text) => {
        if (!sendCommentary(text, null)) return false;
        armPendingCommentaryWait('greeting');
        return true;
      },
      log: (event, fields) => log.info({ ...fields, channel: 'voice' }, event),
    });

    const finishRunningTools = () => {
      for (const toolCallId of [...runningTools]) {
        runningTools.delete(toolCallId);
        sendClient({ type: 'jarvis.voice.tool.finished', toolCallId, running: runningTools.size });
      }
    };

    const piTurns = createPiVoiceTurns({
      agent: piAgent,
      // The relay's clock stamps each turn's start, so the turn's timings must be read from the same clock.
      now: () => clock.now(),
      signal: controller.signal,
      speak: (text, delegationId) => sendCommentary(text, delegationId ?? null),
      // A side message: sent as it happens, never waited on, and nothing in the audio path waits for it.
      tool: ({ state, toolCallId }) => {
        if (state === 'started') {
          if (!termination.isActive || controller.signal.aborted || runningTools.has(toolCallId)) return;
          runningTools.add(toolCallId);
          sendClient({ type: 'jarvis.voice.tool.started', toolCallId, running: runningTools.size });
        } else if (runningTools.delete(toolCallId)) {
          sendClient({ type: 'jarvis.voice.tool.finished', toolCallId, running: runningTools.size });
        }
      },
      busy: (active) => {
        piBusy = active;
        refreshActivity(active ? 'pi_started' : 'pi_finished');
        if (!active) statusAnnouncer?.flush();
      },
      log: (turn) => {
        if (turn.engine === 'fast_path') {
          // PI did not run, so this is no evidence about it either way.
          log.info({ ...turn, channel: 'voice' }, 'voice.fast_path_turn');
          return;
        }
        log.info({ ...turn, channel: 'voice' }, 'voice.pi_turn');
        app.systemStatusReader.recordEvidence('foundry.voice', {
          status: turn.outcome === 'ok' ? 'ok'
            : turn.outcome === 'failed' || turn.outcome === 'timeout' ? 'down' : 'unknown',
          checkedAt: new Date().toISOString(),
          details: {
            configured: true,
            engine: 'pi',
            agent: 'jarvis-pi-live',
            evidence: 'voice-turn',
            outcome: turn.outcome,
          },
        });
      },
    });

    const requestGracefulEnd = (reason: string, notifyClient = true) => {
      if (!termination.isActive) return;
      for (const grant of windowsGrants) revokeWindowsGrant(grant);
      pendingDelegation?.abort();
      piTurns.cancel();
      clearPendingCommentaryWait();
      startupGreeting.cancelPendingSend();
      statusAnnouncer?.close();
      handleTerminationEffect(termination.apply({
        type: 'end-requested',
        canSendClose: providerReady && upstream?.readyState === WebSocket.OPEN,
        reason,
        notifyClient,
      }));
    };

    const newInputGroup = (): InputGroup => {
      startupGreeting.cancelPendingSend();
      clearPendingCommentaryWait();
      if (activeOutput) finishOutputGroup(activeOutput, 'cancelled');
      pendingCommentarySource = null;
      startupGreeting.onOwnerInput();
      lastCommentaryDelegation = null;
      if (seenDelegations.size >= MAX_TRANSCRIPTS_PER_SESSION) {
        closeSession(1008, 'Too many voice turns');
      }
      const group: InputGroup = {
        carPlay,
        ...(windowsOrigin ? { windowsOrigin } : {}),
        id: `input_${randomUUID().replaceAll('-', '')}`,
        text: '',
        lastDeltaAt: clock.now(),
        quietSent: false,
        locked: false,
        nextEventSequence: 0,
      };
      currentInput = group;
      latestInput = group;
      return group;
    };

    const sendInputCompletion = (group: InputGroup) => {
      if (group.quietSent || !group.text.trim()) return;
      group.quietSent = true;
      sendClient({
        type: 'jarvis.voice.input_transcript.completed',
        itemId: group.id,
        transcript: group.text,
      });
    };

    const persistOwnerGroup = (
      group: InputGroup,
      reason: 'delegated' | 'direct_quiet' | 'before_output' | 'session_end',
    ): Promise<ConversationMessage> => {
      if (group.persisted) return Promise.resolve(group.persisted);
      if (group.persistence) return group.persistence;
      sendInputCompletion(group);
      group.locked = true;
      const turnText = group.text;
      log.info({
        groupId: group.id,
        ...(group.delegationId ? { delegationId: group.delegationId } : {}),
        textLength: turnText.length,
        quietMs: Math.round(clock.now() - group.lastDeltaAt),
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
        group.persisted = message;
        app.nowEventHub.publish({ type: 'refresh' });
        return message;
      })();
      group.persistence = persistence;
      return persistence;
    };

    const receiveInputTranscript = (event: Record<string, unknown>) => {
      const delta = event.delta;
      if (typeof delta !== 'string' || delta.length > MAX_TRANSCRIPT_CHARACTERS) {
        closeSession(1008, 'Invalid voice transcript');
        return;
      }
      const eventId = typeof event.event_id === 'string' &&
        /^[A-Za-z0-9_-]{1,128}$/u.test(event.event_id) ? event.event_id : undefined;
      const startMs = typeof event.start_ms === 'number' && Number.isSafeInteger(event.start_ms) && event.start_ms >= 0
        ? event.start_ms : undefined;
      const endMs = typeof event.end_ms === 'number' && Number.isSafeInteger(event.end_ms) && event.end_ms >= 0
        ? event.end_ms : undefined;
      if ((event.start_ms !== undefined && startMs === undefined) ||
          (event.end_ms !== undefined && endMs === undefined) ||
          startMs !== undefined && endMs !== undefined && endMs < startMs) {
        closeSession(1008, 'Invalid voice transcript timeline');
        return;
      }
      // The delegation's offset_ms is not where Dan's utterance ends, so no timestamp splits a turn: every word joins
      // the open turn until PI has started for it or the reply to it has begun.
      let group = currentInput;
      if (!group || group.persisted || group.locked) group = newInputGroup();
      group.text += delta;
      if (group.text.length > MAX_TRANSCRIPT_CHARACTERS) {
        closeSession(1009, 'Voice transcript too large');
        return;
      }
      group.lastDeltaAt = clock.now();
      const deltaRevision = windowsControlTiming.recordDelta(group.id, group.lastDeltaAt);
      windowsPrep.onDelta({
        groupId: group.id,
        text: group.text,
        revision: deltaRevision,
        origin: resolveDispatchWindowsOrigin(group.windowsOrigin),
        contextRevision: windowsContextRevision,
        visualSource: windowsVision.currentSource,
      });
      // Direct replies can arrive as one audio burst. Reflect the wait after a quiet input
      // without closing the transcript or interrupting an ongoing delegated turn.
      const resumed = waitingForDirectReply;
      clearInputWait();
      if (resumed) refreshActivity('input_resumed');
      if (!activeOutput && !group.answered && !group.delegationId && group.text.trim()) {
        const quietGroup = group;
        inputWaitTimer = clock.setTimeout(() => {
          maybeStopActiveWindowsScroll(quietGroup);
          waitingForDirectReply = true;
          refreshActivity('input_quiet');
          inputWaitTimer = clock.setTimeout(() => {
            waitingForDirectReply = false;
            refreshActivity('reply_wait_timeout');
          }, VOICE_REPLY_WAIT_MS);
          inputWaitTimer.unref();
        }, VOICE_INPUT_QUIET_MS);
        inputWaitTimer.unref();
      }
      limits.touch();
      const normalizedEventId = eventId ?? `${group.id}:${group.nextEventSequence++}`;
      sendClient({
        type: 'jarvis.voice.input_transcript.delta',
        itemId: group.id,
        delta,
        eventId: normalizedEventId,
      });
    };

    /**
     * Revalidates a group's pinned Windows origin at dispatch against the latest authorized same-owner/same-client
     * session state. Never retargets an in-flight utterance to a new surface or tab (a `jarvis.windows.context` update
     * applies to the next utterance), never escalates or substitutes a grant, and drops any revoked, dropped, or
     * replaced starting grant unconditionally.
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
      const live = windowsOrigin;
      if (!live || live.ownerId !== bound.ownerId || live.clientId !== bound.clientId) {
        return stripGrant(bound);
      }
      const boundGrantValid =
        live.grant === bound.grant &&
        live.surface === bound.surface &&
        live.tabId === bound.tabId &&
        !app.workspaceCommands.windowsBrowser.isRevoked(bound.grant);
      return boundGrantValid ? bound : stripGrant(bound);
    };

    const persistDelegatedTurn = async (group: InputGroup, delegationId: string, signal: AbortSignal) => {
      const waitStartedAt = clock.now();
      const deadline = waitStartedAt + VOICE_TRANSCRIPT_MAX_WAIT_MS;
      let quietShortened = false;
      for (;;) {
        signal.throwIfAborted();
        const now = clock.now();
        if (now >= deadline) break;
        if (!group.text.trim()) {
          // The transcript can trail the delegation; an empty turn is not a quiet one.
          await delay(clock, Math.min(deadline - now, EMPTY_TRANSCRIPT_POLL_MS), signal);
          continue;
        }
        // A turn that is already stored cannot grow, so there is nothing left to wait for.
        if (group.locked) break;
        const quietDecision = windowsPrep.quietWaitMs({
          text: group.text,
          revision: windowsControlTiming.latestRevision(group.id),
          hasWindowsOrigin: Boolean(group.windowsOrigin),
          origin: resolveDispatchWindowsOrigin(group.windowsOrigin),
        });
        quietShortened = quietDecision.shortened;
        const quietFor = now - group.lastDeltaAt;
        if (quietFor >= quietDecision.waitMs) break;
        await delay(clock, Math.min(deadline - now, quietDecision.waitMs - quietFor), signal);
      }
      signal.throwIfAborted();
      if (!group.text.trim()) {
        log.info({
          delegationId,
          groupId: group.id,
          waitedMs: Math.round(clock.now() - waitStartedAt),
          language,
        }, 'voice.did_not_catch');
        sendCommentary(failureCopy.did_not_catch.voice, delegationId);
        // Words that still arrive are a new request, not a late part of this one.
        if (currentInput === group) currentInput = undefined;
        return;
      }
      const turnText = group.text;
      const message = await persistOwnerGroup(group, 'delegated');
      if (signal.aborted || controller.signal.aborted || !termination.isActive ||
          pendingDelegationGroup !== group) return;
      const proactivePromise = refreshProactiveContext();
      void proactivePromise.catch(() => {});
      log.info({
        delegationId,
        groupId: group.id,
        textLength: turnText.length,
        language,
      }, 'voice.pi_turn_started');
      const captureSignal = AbortSignal.any([signal, controller.signal]);
      const dispatchOrigin = resolveDispatchWindowsOrigin(group.windowsOrigin);
      if (dispatchOrigin || iphoneVision?.willCapture(group.id)) piTurns.cancel();
      const preStop = group.scrollStopTask ? await group.scrollStopTask : null;
      if (signal.aborted || controller.signal.aborted || !termination.isActive ||
          pendingDelegationGroup !== group) return;
      // Windows: Decision may act at once, alongside the screen capture, instead of after PI's start-up. A turn it answers is
      // timed from here, so its log covers Decision, the open and the read rather than only the handover to speech.
      const fastPathStartedAt = clock.now();
      const preStopMatchesFinalText = Boolean(preStop?.wholeRequest && turnText.trim() === group.scrollStopText);
      const preStopFastPath: WindowsFastPathOutcome | undefined = preStopMatchesFinalText && preStop
        ? {
          reply: preStop.reply,
          answerNote: preStop.note,
          terminalStatus: preStop.stopped ? 'completed' : 'unverified',
        }
        : undefined;
      const timingAttempt = !preStopFastPath && dispatchOrigin && app.reflexClassifier
        ? windowsControlTiming.beginAttempt(group.id, { quietShortened })
        : undefined;
      const preparedTargets = timingAttempt && dispatchOrigin
        ? await windowsPrep.takeTargets({
          groupId: group.id,
          text: turnText,
          revision: windowsControlTiming.latestRevision(group.id),
          origin: dispatchOrigin,
          contextRevision: windowsContextRevision,
          visualSource: windowsVision.currentSource,
          signal: captureSignal,
        })
        : undefined;
      timingAttempt?.setPrepReused(preparedTargets !== undefined);
      const fastPathRun = !preStopFastPath && dispatchOrigin && app.reflexClassifier
        ? startWindowsVoiceFastPath(request, app.reflexClassifier, turnText, message.id, dispatchOrigin, captureSignal, {
          mode: 'final',
          turnId: group.id,
          turnLedger: app.windowsAppTurnLedger,
          ...(preparedTargets ? { precomputedTargets: preparedTargets } : {}),
          ...(timingAttempt ? { timingHooks: timingAttempt.hooks } : {}),
        })
        : undefined;
      const iphoneCapture = !dispatchOrigin && iphoneVision
        ? await iphoneVision.capture(group.id, turnText, captureSignal)
        : undefined;
      // A turn the fast path answers needs no frame: its capture is abandoned rather than waited for.
      const windowsCaptureController = new AbortController();
      const windowsCapture = !preStopFastPath && dispatchOrigin
        ? windowsVision.capture(sendClient, AbortSignal.any([captureSignal, windowsCaptureController.signal]), turnText)
        : undefined;
      const fastPath = preStopFastPath ?? (fastPathRun ? await fastPathRun : undefined);
      if (fastPath?.reply) windowsCaptureController.abort();
      const visualContext = fastPath?.reply ? undefined
        : dispatchOrigin ? await windowsCapture : iphoneCapture?.context;
      const turnProactiveContext = fastPath?.reply ? undefined : await proactivePromise;
      if (signal.aborted || controller.signal.aborted || !termination.isActive ||
          pendingDelegationGroup !== group) {
        const superseded = pendingDelegationGroup !== group && !signal.aborted && !controller.signal.aborted &&
          termination.isActive;
        if (superseded) timingAttempt?.finish({ kind: 'superseded' });
        else {
          timingAttempt?.finish(
            { kind: 'cancelled' },
            { emitToClient: !controller.signal.aborted && termination.isActive },
          );
        }
        // The fast path's reply was ready but is never spoken: the call ended or Dan's newer turn took over.
        if (fastPath?.reply) {
          log.info({
            channel: 'voice',
            outcome: superseded ? 'superseded' : 'cancelled',
            ...(fastPath.terminalStatus ? { terminalStatus: fastPath.terminalStatus } : {}),
            transcriptToDoneMs: Math.round(clock.now() - fastPathStartedAt),
          }, 'voice.fast_path_turn');
        }
        return;
      }
      timingAttempt?.finish({ kind: 'fast_path', fastPath });
      iphoneCapture?.commit();
      const owner = request.principal!.objectId;
      // A turn the fast path answered just before this one in the session never reached PI; PI hears it once now.
      const earlierAnswer = fastPath?.reply ? undefined : takeFastPathAnswer(owner, 'voice', message.sessionId);
      const preStopNote = !preStopMatchesFinalText && preStop?.note ? preStop.note : undefined;
      const combinedNote = [earlierAnswer, preStopNote, fastPath?.note].filter(Boolean).join('\n') || undefined;
      const turnFastPath = combinedNote ? { ...fastPath, note: combinedNote } : fastPath;
      if (fastPath?.reply) rememberFastPathAnswer(owner, 'voice', message.sessionId, fastPath.answerNote);
      const safeConversationOnly = fastPath?.safeConversationOnly === true;
      const piOrigin = safeConversationOnly ? undefined : resolveDispatchWindowsOrigin(dispatchOrigin);
      const screenNote = fastPath?.reply || safeConversationOnly ? undefined : app.workspaceCommands.windowsScreen(piOrigin);
      piTurns.start({
        ...(visualContext ? {visualContext} : {}),
        text: turnText,
        messageId: message.id,
        sessionId: message.sessionId,
        delegationId,
        ...(group.carPlay ? { voiceSurface: 'carplay' as const } : {}),
        ...(piOrigin ? { windowsOrigin: piOrigin } : {}),
        ...(safeConversationOnly && dispatchOrigin ? {
          windowsActionsBlocked: {
            ownerId: dispatchOrigin.ownerId,
            reason: fastPath.safeConversationReason ?? 'safe_conversation',
          },
        } : {}),
        ...(screenNote ? { windowsScreen: screenNote } : {}),
        ...(turnFastPath ? { fastPath: turnFastPath } : {}),
        ...(turnProactiveContext ? { proactiveContext: turnProactiveContext } : {}),
        startedAt: fastPath?.reply ? fastPathStartedAt : clock.now(),
      });
    };

    const receiveDelegation = (event: Record<string, unknown>) => {
      const delegation = event.delegation;
      if (typeof delegation !== 'object' || delegation === null || Array.isArray(delegation)) {
        closeSession(1011, 'Voice delegation was invalid');
        return;
      }
      const value = delegation as Record<string, unknown>;
      if (value.target !== 'client' || typeof value.id !== 'string' || !VALID_ITEM_PATTERN.test(value.id)) {
        closeSession(1011, 'Voice delegation target is unsupported');
        return;
      }
      if (seenDelegations.has(value.id)) return;
      const offsetMs = typeof event.offset_ms === 'number' &&
        Number.isSafeInteger(event.offset_ms) && event.offset_ms >= 0
        ? event.offset_ms : undefined;
      if (event.offset_ms !== undefined && offsetMs === undefined) {
        closeSession(1008, 'Invalid voice delegation timeline');
        return;
      }
      // The request is Dan's whole open turn. offset_ms is logged only: GPT-Live sends the delegation while his
      // transcript is still arriving, so it is not where his words end. A turn already stored, locked or owned by
      // a delegation that has started is never reused; one still settling is taken over by the newer delegation.
      const candidate = currentInput;
      const open = candidate && !candidate.persisted && !candidate.persistence && !candidate.locked &&
        (!candidate.delegationId || candidate === pendingDelegationGroup);
      // GPT-Live can start answering before it delegates, which stores Dan's words as a direct turn. With no reply
      // completed for it and nothing newer said, that stored turn is the request: PI answers its stored message.
      const stored = !open && latestInput && (candidate === undefined || candidate === latestInput) &&
        (latestInput.persisted || latestInput.persistence) && !latestInput.delegationId && !latestInput.answered &&
        latestInput.text.trim() !== '' &&
        clock.now() - latestInput.lastDeltaAt <= ADOPTABLE_TURN_MAX_AGE_MS
        ? latestInput : undefined;
      const reusable = open ? candidate : stored;
      const group = reusable ?? newInputGroup();
      seenDelegations.add(value.id);
      log.info({
        delegationId: value.id,
        groupId: group.id,
        ...(offsetMs === undefined ? {} : { offsetMs }),
        textLength: group.text.length,
        reusedGroup: Boolean(reusable),
        outcome: stored ? 'adopted_stored_turn' : 'attached',
        language,
      }, 'voice.delegation_received');
      clearInputWait();
      windowsControlTiming.supersedeActive(group.id);
      if (pendingDelegationGroup && pendingDelegationGroup !== group) {
        windowsPrep.invalidate('delegation_superseded');
      }
      group.delegationId = value.id;
      const pending = new AbortController();
      pendingDelegation?.abort();
      pendingDelegation = pending;
      pendingDelegationGroup = group;
      clearCommentaryAudioWait();
      refreshActivity('delegation_received');
      const work = persistDelegatedTurn(group, value.id, AbortSignal.any([controller.signal, pending.signal]))
        .catch((error: unknown) => {
          if (controller.signal.aborted || pending.signal.aborted) return;
          log.warn({ failure: safeFailure(error), language }, 'voice.delegation_failed');
          closeSession(1011, 'Voice turn could not be saved');
        });
      delegationTasks.add(work);
      void work.finally(() => {
        delegationTasks.delete(work);
        if (pendingDelegation === pending) {
          pendingDelegation = undefined;
          pendingDelegationGroup = undefined;
          refreshActivity('delegation_settled');
        }
      });
    };

    const flushQueuedProviderEvents = () => {
      for (const event of queuedProviderEvents.splice(0)) {
        sendUpstream(event);
      }
      queuedAudioBytes = 0;
    };

    const maybeStopActiveWindowsScroll = (group: InputGroup): void => {
      if (group.delegationId || group.scrollStopAttempted || !app.reflexClassifier) return;
      const text = group.text.trim();
      if (!text) return;
      const dispatchOrigin = resolveDispatchWindowsOrigin(group.windowsOrigin);
      if (!dispatchOrigin?.tabId || !dispatchOrigin.grant) return;
      const known = app.workspaceCommands.windowsBrowserScrollState?.(dispatchOrigin, dispatchOrigin.tabId);
      if (!known?.supportsContinuousScroll || !known.continuousScrollActive) return;
      group.scrollStopAttempted = true;
      group.scrollStopText = text;
      const stopAttempt = windowsControlTiming.beginAttempt(group.id);
      const stopTask = tryStopActiveWindowsContinuousScroll(
        request,
        app.reflexClassifier,
        text,
        dispatchOrigin,
        AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]),
        { timingHooks: stopAttempt.hooks },
      ).then(outcome => {
        if (outcome) {
          stopAttempt.finish({
            kind: 'fast_path',
            fastPath: {
              reply: outcome.reply,
              answerNote: outcome.note,
              terminalStatus: outcome.stopped ? 'completed' : 'unverified',
            },
          });
          if (sessionId && request.principal) {
            rememberFastPathAnswer(request.principal.objectId, 'voice', sessionId, outcome.note);
          }
        } else {
          stopAttempt.abandon();
        }
        return outcome;
      }, () => {
        stopAttempt.abandon();
        return null;
      });
      group.scrollStopTask = stopTask;
      const tracked = stopTask.then(() => undefined);
      delegationTasks.add(tracked);
      void tracked.finally(() => delegationTasks.delete(tracked));
    };

    const persistDirectGroup = (
      group: InputGroup,
      reason: 'direct_quiet' | 'before_output' | 'session_end',
    ): Promise<void> => {
      if (reason !== 'session_end') maybeStopActiveWindowsScroll(group);
      return persistOwnerGroup(group, reason).then(() => undefined, (error: unknown) => {
        if (controller.signal.aborted) return;
        log.warn({ failure: safeFailure(error), language }, 'voice.direct_transcript_failed');
        closeSession(1011, 'Voice turn could not be saved');
      });
    };

    // GPT-Live starts answering while Dan's transcript still arrives. Closing the owner turn then would
    // split his sentence, so a direct turn is stored only once its input has been quiet.
    const persistDirectOwnerTurn = () => {
      const group = currentInput;
      if (!group?.text.trim() || group.persisted || group.persistence || group === pendingDelegationGroup) return;
      if (clock.now() - group.lastDeltaAt < VOICE_TURN_QUIET_MS) return;
      void persistDirectGroup(group, 'direct_quiet');
    };

    // Dan's message is stored before the reply to it, without closing his turn while he is still speaking.
    const settleOwnerTurnBefore = async (output: OutputGroup): Promise<void> => {
      const owner = output.answers;
      if (!owner) return;
      const deadline = clock.now() + VOICE_TRANSCRIPT_MAX_WAIT_MS;
      while (!owner.persisted) {
        if (owner.persistence) {
          await owner.persistence.catch(() => undefined);
          return;
        }
        const hasText = owner.text.trim().length > 0;
        const waiting = owner === pendingDelegationGroup;
        if (!termination.isActive || terminalTeardownStarted || controller.signal.aborted) {
          if (hasText) await persistDirectGroup(owner, 'session_end');
          return;
        }
        // An empty turn that is no longer the pending delegation's has nothing to store.
        if (!hasText && !waiting) return;
        const now = clock.now();
        const quietFor = now - owner.lastDeltaAt;
        if (hasText && !waiting && quietFor >= VOICE_TURN_QUIET_MS) {
          void persistDirectGroup(owner, 'before_output');
          continue;
        }
        if (now >= deadline) return;
        const pauseMs = Math.min(
          deadline - now,
          waiting || !hasText ? 25 : VOICE_TURN_QUIET_MS - quietFor,
        );
        await new Promise<void>(resolve => {
          const wake = () => {
            clock.clearTimeout(timer);
            controller.signal.removeEventListener('abort', wake);
            resolve();
          };
          const timer = clock.setTimeout(wake, pauseMs);
          controller.signal.addEventListener('abort', wake, { once: true });
        });
      }
    };

    const receiveProvider = (data: RawData, isBinary: boolean) => {
      if (!termination.isActive && termination.phase !== 'awaiting-provider-close') return;
      const event = parseVoiceEvent(data, isBinary);
      if (!event || typeof event.type !== 'string') {
        log.warn({ failure: 'invalid_upstream_event', language }, 'voice.upstream_event_error');
        closeSession(1011, 'Voice connection failed');
        return;
      }
      const type = event.type;
      const eventId = typeof event.event_id === 'string' && VALID_ITEM_PATTERN.test(event.event_id)
        ? event.event_id
        : undefined;
      if (eventId) {
        if (seenProviderEventIds.has(eventId)) return;
        if (seenProviderEventIds.size >= MAX_PROVIDER_EVENT_IDS) {
          const oldest = seenProviderEventIds.values().next().value;
          if (oldest) seenProviderEventIds.delete(oldest);
        }
        seenProviderEventIds.add(eventId);
      }
      if (seenEventTypes.size < 40) seenEventTypes.add(type);
      diagnostics.event(type);
      if ((type === 'session.start' || type === 'session.started') &&
          !isCompatibleLiveSessionFormat(event)) {
        closeSession(1011, 'Voice audio format conflicted with the provisioned format');
        return;
      }
      if (type === 'session.start') return;
      if (type === 'session.started') {
        providerReady = true;
        diagnostics.clearWatchdog();
        diagnostics.stage('session_started');
        flushQueuedProviderEvents();
        sendClient({
          type: 'jarvis.session.ready',
          windowsVision: true,
          windowsVoiceContextUpdates: true,
          ...(windowsControlTimingEnabled ? { timingVersion: WINDOWS_VOICE_CONTROL_TIMING_VERSION } : {}),
          sessionId,
          audio: { format: 'pcm16le', sampleRate: VOICE_SAMPLE_RATE, channels: 1 },
        });
        refreshActivity('microphone_active');
        if (sessionId && statusAnnouncer) {
          unregisterVisionVoice = visionWatch?.registerVoice(
            sessionId,
            (text) => statusAnnouncer?.announce(text) ?? false,
          );
        }
        const flushedStatus = statusAnnouncer?.flush() ?? false;
        if (flushedStatus || statusAnnouncer?.hasPending()) {
          startupGreeting.cancel();
        } else {
          startupGreeting.onSessionStarted(sessionId);
        }
        piTurns.warm();
        return;
      }
      if (type === 'session.usage.updated' || type === 'session.closed') {
        try {
          providerUsage.accept(event);
        } catch {
          closeSession(1011, 'Voice provider usage was invalid');
          return;
        }
        if (type === 'session.usage.updated') return;
        handleTerminationEffect(termination.apply({ type: 'provider-closed' }));
        return;
      }
      if (!providerReady) {
        if (type === 'error') {
          log.warn({ failure: 'startup_error', ...upstreamErrorFields(event), language }, 'voice.upstream_event_error');
        }
        return;
      }
      if (type === 'session.input_transcript.delta') {
        receiveInputTranscript(event);
        return;
      }
      if (type === 'session.delegation.created') {
        receiveDelegation(event);
        return;
      }
      if (type === 'session.output_transcript.delta') {
        if (typeof event.delta !== 'string' || event.delta.length > MAX_TRANSCRIPT_CHARACTERS) {
          closeSession(1008, 'Invalid voice output transcript');
          return;
        }
        persistDirectOwnerTurn();
        const group = ensureOutputGroup();
        group.text += event.delta;
        group.lastDeltaAt = clock.now();
        if (group.text.length > MAX_TRANSCRIPT_CHARACTERS) {
          closeSession(1009, 'Voice output transcript too large');
          return;
        }
        sendClient({
          type: 'jarvis.voice.output_transcript.delta',
          responseId: group.id,
          delta: event.delta,
          eventId: eventId ?? `${group.id}:${group.nextEventSequence++}`,
        });
        scheduleOutputPersistence(group);
        return;
      }
      if (type === 'session.output_audio.delta') {
        const samples = decodePcm24Base64(event.delta);
        if (!samples) {
          closeSession(1008, 'Invalid voice audio');
          return;
        }
        const audible = hasAudiblePcm(samples);
        // Padding belongs to an existing stream. It cannot start an answer or clear a pending lookup.
        if (!audible && !activeOutput) return;
        persistDirectOwnerTurn();
        const group = ensureOutputGroup();
        group.lastDeltaAt = clock.now();
        const audio = {
          type: 'jarvis.voice.audio.delta',
          responseId: group.id,
          delta: event.delta,
          eventId: eventId ?? `${group.id}:${group.nextEventSequence++}`,
          ...(typeof event.start_ms === 'number' ? { startMs: event.start_ms } : {}),
          ...(typeof event.end_ms === 'number' ? { endMs: event.end_ms } : {}),
        };
        sendClient(audio);
        if (!audible) return;
        // GPT-Live sends one output audio stream, without a commentary ID on each delta.
        clearCommentaryAudioWait();
        if (!group.hasAudio) {
          group.hasAudio = true;
          refreshActivity('output_audio');
        }
        scheduleOutputPersistence(group);
        return;
      }
      if (type === 'error') {
        log.warn({ failure: 'provider_error', ...upstreamErrorFields(event), language }, 'voice.upstream_event_error');
        closeSession(1011, 'Voice connection failed');
      }
    };

    const finalizeSession = (allowWallClockFallback: boolean) => {
      finalization ??= (async () => {
        if (activeOutput && !activeOutput.completed) {
          clock.clearTimeout(activeOutput.quietTimer);
          clock.clearTimeout(activeOutput.persistenceTimer);
          activeOutput.completed = true;
          await persistOutput(activeOutput);
        }
        await sessionReady;
        await Promise.allSettled([...delegationTasks]);
        // Words Dan said that no reply or delegation has stored yet are still part of the conversation.
        const open = currentInput;
        if (open?.text.trim() && !open.persisted && !open.persistence) await persistOwnerGroup(open, 'session_end');
        await persistenceQueue;
        const transcriptsPersisted = !persistenceFailed;
        if (!sessionId || !await store.endSession(
          sessionId,
          voiceSessionUsage(allowWallClockFallback && transcriptsPersisted),
        )) throw new Error('Voice session was not ended');
        if (!transcriptsPersisted) throw new Error('Voice transcripts were not fully stored');
      })();
      return finalization;
    };

    function beginTerminalTeardown(effect: Extract<VoiceTerminationEffect, { type: 'finalize' }>): void {
      if (terminalTeardownStarted) return;
      terminalTeardownStarted = true;
      clearInputWait();
      clearTimeout(endTimer);
      endTimer = undefined;
      clearCommentaryAudioWait();
      clearPendingCommentaryWait();
      pendingDelegation?.abort();
      piTurns.cancel();
      // Every tool the app saw start is finished before the session's last word, so its orb never stays acting.
      finishRunningTools();
      startupGreeting.cancelPendingSend();
      statusAnnouncer?.close();
      iphoneVision?.close();
      windowsPrep.close();
      windowsControlTiming.close();
      unregisterVisionVoice?.();
      unregisterVisionVoice = undefined;
      if (activeOutput) {
        finishOutputGroup(activeOutput, effect.allowWallClockFallback ? 'completed' : 'cancelled');
      }
      pendingCommentarySource = null;
      startupGreeting.cancel();
      controller.abort();
      for (const grant of windowsGrants) revokeWindowsGrant(grant);
      unregisterSessionConnection();
      if (upstream) closeSocket(upstream, effect.closeCode, effect.reason);
    }

    function handleTerminationEffect(effect: VoiceTerminationEffect): void {
      switch (effect.type) {
        case 'none':
          return;
        case 'send-close': {
          if (!sendUpstream({ type: 'session.close' })) {
            closeSession(1011, 'Voice session close could not be sent', effect.notifyClient);
            return;
          }
          endTimer = setTimeout(
            () => closeSession(1011, 'Voice session close was not confirmed', effect.notifyClient),
            drainTimeoutMs,
          );
          endTimer.unref();
          return;
        }
        case 'finalize':
          beginTerminalTeardown(effect);
          void finalizeSession(effect.allowWallClockFallback).then(() => {
            handleTerminationEffect(termination.apply({ type: 'finalization-succeeded' }));
          }).catch(() => {
            log.warn('voice.session_persistence_failed');
            handleTerminationEffect(termination.apply({ type: 'finalization-failed' }));
          });
          return;
        case 'send-ack':
          clearTimeout(endTimer);
          if (browser.readyState !== WebSocket.OPEN) {
            handleTerminationEffect(termination.apply({ type: 'ack-failed' }));
            return;
          }
          endTimer = setTimeout(
            () => handleTerminationEffect(termination.apply({ type: 'ack-failed' })),
            drainTimeoutMs,
          );
          endTimer.unref();
          sendClient({ type: 'jarvis.session.ended' }, (error) => {
            handleTerminationEffect(termination.apply({
              type: error ? 'ack-failed' : 'ack-sent',
            }));
          });
          return;
        case 'close-ended':
          clearTimeout(endTimer);
          endTimer = undefined;
          diagnostics.summary('relay', effect.closeCode);
          if (!activityFinished) publishActivity('ended', 'session_ended');
          closeSocket(browser, effect.closeCode, effect.reason);
          return;
        case 'close-failed': {
          clearTimeout(endTimer);
          endTimer = undefined;
          diagnostics.summary('relay', effect.closeCode);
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
      canSpeak: () => providerReady && termination.isActive && !piBusy && !activeOutput &&
        pendingCommentarySource === null &&
        browser.readyState === WebSocket.OPEN && upstream?.readyState === WebSocket.OPEN,
      speak: (text) => {
        startupGreeting.cancel();
        if (sendCommentary(text, null)) armPendingCommentaryWait('status');
      },
    });

    const limitTimer = setInterval(() => {
      if (termination.isEnding) return;
      const reason: SessionEndReason | undefined = limits.due(piBusy || pendingDelegation !== undefined);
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
        requestGracefulEnd('Voice session ended');
        return;
      }
      if (termination.isEnding) return;
      if (event.type === 'jarvis.microphone.active') {
        microphoneActive = true;
        microphoneMuted = false;
        limits.touch();
        const providerEvent = { type: 'session.input_audio.unmute' };
        if (providerReady) sendUpstream(providerEvent);
        else queueProviderEvent(providerEvent);
        refreshActivity('microphone_active');
        return;
      }
      if (event.type === 'jarvis.microphone.muted') {
        microphoneMuted = true;
        microphoneActive = false;
        const providerEvent = { type: 'session.input_audio.mute' };
        if (providerReady) sendUpstream(providerEvent);
        else queueProviderEvent(providerEvent);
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
        const firstAudio = !receivedAudio;
        receivedAudio = true;
        if (event.windowsOrigin !== undefined && !windowsOrigin) {
          const bound = withVoiceTab(
            app.workspaceCommands.resolveWindowsOrigin(request.principal!.objectId, event.windowsOrigin),
            event.windowsTabGrant,
          );
          if (!bound || (bound.grant && app.workspaceCommands.windowsBrowser.isRevoked(bound.grant))) {
            closeSession(1008, 'Windows workspace connection changed'); return;
          }
          windowsOrigin = bound;
          if (windowsOrigin.grant) windowsGrants.add(windowsOrigin.grant);
        }
        if (firstAudio) {
          windowsControlTiming.negotiate(event.timingVersion, Boolean(windowsOrigin));
        }
        carPlay = !windowsOrigin && event.surface === 'carplay';
        const providerEvent = { type: 'session.input_audio.append', audio: event.audio };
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
        return;
      }
      if (event.type === 'jarvis.voice.windows.context') {
        receiveWindowsContext(event);
        return;
      }
      if (windowsVision.receive(event)) {
        if (event.type === 'jarvis.voice.visual.source') windowsPrep.invalidate('visual_source');
        return;
      }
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
     * in-flight utterance keeps its starting surface and tab and only revalidates its starting grant at dispatch so
     * revoked, dropped, or replaced grants are never used. A grant it drops, replaces or that comes with a refused update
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
      const wellFormed = Object.keys(event).every(key => ['type', 'revision', 'windowsOrigin', 'windowsTabGrant'].includes(key)) &&
        (grant === undefined || isWindowsClientId(grant));
      const resolved = wellFormed ? app.workspaceCommands.resolveWindowsContextUpdate(current, event.windowsOrigin) : undefined;
      const candidate = resolved ? withVoiceTab(resolved, grant) : undefined;
      const grantRejected = candidate?.grant !== undefined && (
        app.workspaceCommands.windowsBrowser.isRevoked(candidate.grant) ||
        (current.grant !== undefined && candidate.grant === current.grant && candidate.tabId !== current.tabId)
      );
      const next = grantRejected ? undefined : candidate;
      if (!next) {
        // Refused: the call keeps pointing where it did, never keeps a share it can no longer prove, and revokes any incoming grant.
        revokeWindowsGrant(current.grant);
        if (isWindowsClientId(grant)) revokeWindowsGrant(grant);
        windowsOrigin = { clientId: current.clientId, ownerId: current.ownerId, surface: current.surface,
          ...(current.tabId ? { tabId: current.tabId } : {}) };
        windowsPrep.invalidate('grant_changed');
        answer(false, 'refused');
        return;
      }
      if (current.grant && !(next.grant === current.grant && next.tabId === current.tabId)) revokeWindowsGrant(current.grant);
      if (next.grant) windowsGrants.add(next.grant);
      windowsOrigin = next;
      windowsPrep.invalidate(next.grant !== current.grant ? 'grant_changed' : 'context_revision');
      answer(true, next.grant ? 'shared' : 'unshared');
    }

    browser.once('close', (code) => {
      for (const grant of windowsGrants) revokeWindowsGrant(grant);
      diagnostics.summary('browser', code);
      if (!termination.isTerminal) closeSession(1011, 'Browser disconnected', false);
    });
    browser.once('error', () => {
      if (!termination.isTerminal) closeSession(1011, 'Browser disconnected', false);
    });

    const shutdown = async () => {
      closeSession(1012, 'Service restarting; reconnect');
      await finalization;
    };
    app.shutdownConnections.add(shutdown);
    browser.once('close', () => app.shutdownConnections.delete(shutdown));

    void (async () => {
      try {
        void refreshProactiveContext();
        const [, token] = await Promise.all([
          sessionReady,
          diagnostics.bound('credential', TOKEN_TIMEOUT_MS, () => credential(getToken, controller.signal)),
        ]);
        if (controller.signal.aborted || browser.readyState !== WebSocket.OPEN) return;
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
          closeSession(1011, termination.phase === 'awaiting-provider-close'
            ? 'Voice connection ended before session.closed'
            : 'Voice connection ended');
        });
        socket.once('error', (error) => {
          if (socket !== upstream || controller.signal.aborted || termination.isTerminal) return;
          log.warn({ failure: safeFailure(error), language }, 'voice.connection_failed');
          closeSession(1011, termination.phase === 'awaiting-provider-close'
            ? 'Voice connection failed before session.closed'
            : 'Voice connection failed');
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
      registerVoiceRoute(
        app,
        options.connect,
        (_scope, signal) => credentialCache.get(signal),
        options.vision,
        options.visionWatch,
        options.drainTimeoutMs,
        options.clock,
        options.greetingContinuity,
        options.startupGreetingEnabled === true,
        options.windowsControlTimingEnabled,
        options.windowsIncrementalPrepEnabled,
      );
    },
  };
}
