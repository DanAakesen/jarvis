import { WindowsVoiceVision } from './windows-vision.js';
import {
  createWindowsVoiceControlTiming,
  WINDOWS_VOICE_CONTROL_TIMING_VERSION,
} from './windows-control-timing.js';
import { IphoneVoiceVision, type VoiceFrameCaptioner } from './iphone-vision.js';
import { isWindowsClientId, withVoiceTab, type WindowsTurnOrigin } from '../core/windows-origin.js';
import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import WebSocket, { type RawData } from 'ws';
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
} from '../core/reflex.js';
import {
  buildRealtimeSessionUpdate,
  buildSpokenAnnouncementEvent,
  dataSize,
  decodePcm24Base64,
  endLateVoiceSession,
  extractCompletedFunctionCalls,
  FOUNDRY_VOICE_SCOPE,
  GPT_REALTIME_DEPLOYMENT,
  hasAudiblePcm,
  isCompatibleRealtimeSessionFormat,
  parseVoiceEvent,
  RealtimeUsageTracker,
  settleVoiceSessionCreation,
  validPcm24Base64,
  VOICE_INPUT_QUIET_MS,
  VOICE_SAMPLE_RATE,
  VOICE_TOOL_ASK_JARVIS,
  VOICE_TOOL_CONTROL_WINDOWS,
  VOICE_TRANSCRIPT_MAX_WAIT_MS,
  VoiceTerminationStateMachine,
  type CompletedRealtimeFunctionCall,
  type VoiceConnectionFactory,
  type VoiceFailureCloseCode,
  type VoiceTerminationEffect,
} from './realtime-protocol.js';
export { VOICE_SUBPROTOCOL } from '../websocket.js';

const MAX_CLIENT_MESSAGE_BYTES = 1_048_576;
const MAX_QUEUED_AUDIO_BYTES = 512_000;
const MAX_TRANSCRIPT_CHARACTERS = 20_000;
const MAX_TRANSCRIPTS_PER_SESSION = 1_000;
const OUTPUT_QUIET_MS = VOICE_INPUT_QUIET_MS;
const OUTPUT_PERSIST_BOUND_MS = VOICE_TRANSCRIPT_MAX_WAIT_MS;
const TOKEN_TIMEOUT_MS = 10_000;
const VOICE_REPLY_WAIT_MS = 10_000;
const CLEAN_END_TIMEOUT_MS = 5_000;
const VALID_ITEM_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const MAX_PROVIDER_EVENT_IDS = 4_096;

type ActivityReason =
  | 'response_started' | 'response_completed' | 'pi_started' | 'pi_finished'
  | 'tool_started' | 'tool_settled' | 'announcement_sent' | 'output_audio'
  | 'microphone_active' | 'speech_started' | 'speech_stopped'
  | 'session_ended' | 'session_failed' | 'session_reconnecting';

interface InputGroup {
  readonly id: string;
  readonly providerItemId?: string;
  readonly carPlay: boolean;
  readonly windowsOrigin?: WindowsTurnOrigin;
  text: string;
  lastDeltaAt: number;
  completedSent: boolean;
  locked: boolean;
  persisted?: ConversationMessage;
  persistence?: Promise<ConversationMessage>;
  answered?: boolean;
  nextEventSequence: number;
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
  /** Optional GA Realtime input audio transcription model override (e.g. gpt-4o-transcribe). */
  readonly transcriptionModel?: string;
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
  vision?: VoiceRelayOptions['vision'],
  visionWatch?: VoiceRelayOptions['visionWatch'],
  drainTimeoutMs = CLEAN_END_TIMEOUT_MS,
  clock: VoiceRelayClock = realClock,
  greetingContinuity?: VoiceRelayOptions['greetingContinuity'],
  startupGreetingEnabled = false,
  windowsControlTimingEnabled = false,
  transcriptionModel?: string,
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
    let sessionCreated = false;
    let providerReady = false;
    let lastSessionConfigKey: string | undefined;
    let sessionId: string | undefined;
    let carPlay = false;
    let windowsOrigin: WindowsTurnOrigin | undefined;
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
    let activeToolCall: AbortController | undefined;
    const runningTools = new Set<string>();
    let finalization: Promise<void> | undefined;
    let latestProactiveContext: string | undefined;
    let proactiveRead: Promise<string | undefined> | undefined;
    let currentInput: InputGroup | undefined;
    let latestInput: InputGroup | undefined;
    const inputByProviderItemId = new Map<string, InputGroup>();
    let activeOutput: OutputGroup | undefined;
    let activeResponseId: string | undefined;
    let pendingToolResponseCallId: string | null = null;
    const pendingResponseCreates: Array<() => void> = [];
    let pendingAnnouncementSource: 'greeting' | 'status' | null = null;
    let pendingAnnouncementTimer: ReturnType<typeof setTimeout> | undefined;
    let openedOutputGroups = 0;
    let endTimer: ReturnType<typeof setTimeout> | undefined;
    let persistenceQueue = Promise.resolve();
    const toolTasks = new Set<Promise<void>>();
    const seenProviderEventIds = new Set<string>();
    const handledToolCalls = new Set<string>();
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
        latestProactiveContext = text;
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
      const publishedAt = clock.now();
      log.info({
        state: type,
        reason,
        ...(lastActivityPublishAt === undefined ? {} : { sinceLastMs: Math.round(publishedAt - lastActivityPublishAt) }),
        outputActive: activeOutput !== undefined,
        piBusy,
        toolBusy: activeToolCall !== undefined,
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
      else if (activeOutput || piBusy || activeToolCall !== undefined) publishActivity('thinking', reason);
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

    const syncRealtimeSessionConfig = (force = false): void => {
      if (!sessionCreated || controller.signal.aborted || !termination.isActive) return;
      const windowsControlAvailable = Boolean(windowsOrigin);
      const key = `${carPlay ? 'carplay' : 'std'}:${windowsControlAvailable ? 'win' : 'nowin'}`;
      if (!force && key === lastSessionConfigKey) return;
      lastSessionConfigKey = key;
      sendUpstreamRaw(buildRealtimeSessionUpdate({
        language,
        carPlay,
        windowsControlAvailable,
        ...(latestProactiveContext ? { proactiveContext: latestProactiveContext } : {}),
        ...(transcriptionModel ? { transcriptionModel } : {}),
      }));
    };

    const enqueueResponseCreate = (send: () => void): void => {
      if (controller.signal.aborted || !termination.isActive || !providerReady) return;
      if (!activeResponseId) {
        send();
      } else {
        pendingResponseCreates.push(send);
      }
    };

    const flushNextResponseCreate = (): void => {
      if (activeResponseId || controller.signal.aborted || !termination.isActive || !providerReady) return;
      const next = pendingResponseCreates.shift();
      if (next) next();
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

    const finishOutputGroup = (group: OutputGroup, terminal: 'completed' | 'cancelled' = 'completed') => {
      if (group.completed) return;
      group.completed = true;
      if (group.quietTimer) clock.clearTimeout(group.quietTimer);
      if (group.persistenceTimer) clock.clearTimeout(group.persistenceTimer);
      if (activeOutput === group) activeOutput = undefined;
      if (terminal === 'completed' && group.answers) group.answers.answered = true;
      refreshActivity('response_completed');
      if (termination.isActive && !controller.signal.aborted) {
        sendClient({
          type: terminal === 'completed' ? 'jarvis.voice.response.completed' : 'jarvis.voice.response.cancelled',
          responseId: group.id,
        });
      }
      if (group.toolCallId === null) {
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
            model: GPT_REALTIME_DEPLOYMENT,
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

    const ensureOutputGroup = (providerResponseId?: string) => {
      startupGreeting.cancelPendingSend();
      if (activeOutput && !activeOutput.completed) return activeOutput;
      clearPendingAnnouncementWait();
      const toolCallId = pendingToolResponseCallId;
      pendingToolResponseCallId = null;
      const announcementSource = toolCallId === null ? pendingAnnouncementSource : null;
      pendingAnnouncementSource = null;
      const isOpeningOutput = openedOutputGroups === 0;
      openedOutputGroups += 1;
      const owner = currentInput ?? latestInput;
      const group: OutputGroup = {
        id: `voice_${randomUUID().replaceAll('-', '')}`,
        ...(providerResponseId ? { providerResponseId } : {}),
        toolCallId,
        announcementSource,
        isOpeningOutput,
        text: '',
        startedAt: clock.now(),
        lastDeltaAt: clock.now(),
        ...(owner && !owner.answered && (owner.text.trim() || owner.persisted || owner.persistence)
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
        ...(toolCallId ? { delegationId: toolCallId } : {}),
      });
      refreshActivity('response_started');
      scheduleOutputPersistence(group);
      return group;
    };

    const armPendingAnnouncementWait = (source: 'greeting' | 'status') => {
      clearPendingAnnouncementWait();
      pendingAnnouncementSource = source;
      pendingAnnouncementTimer = clock.setTimeout(() => {
        pendingAnnouncementTimer = undefined;
        if (pendingAnnouncementSource !== source) return;
        pendingAnnouncementSource = null;
        if (source === 'greeting') startupGreeting.cancel();
        if (termination.isActive && !controller.signal.aborted) statusAnnouncer?.flush();
      }, VOICE_REPLY_WAIT_MS);
      pendingAnnouncementTimer.unref();
    };

    const sendAnnouncement = (text: string, source: 'greeting' | 'status'): boolean => {
      if (!providerReady || controller.signal.aborted || !termination.isActive || !text.trim()) return false;
      armPendingAnnouncementWait(source);
      enqueueResponseCreate(() => {
        if (!sendUpstream(buildSpokenAnnouncementEvent(text))) return;
        refreshActivity('announcement_sent');
      });
      return true;
    };

    const startupGreeting = createVoiceStartupGreeting({
      enabled: startupGreetingEnabled,
      continuity: greetingContinuity,
      language,
      carPlay: () => carPlay,
      signal: controller.signal,
      canSpeak: () => providerReady && !piBusy && activeToolCall === undefined &&
        !activeOutput && !activeResponseId && pendingAnnouncementSource === null &&
        !(statusAnnouncer?.hasPending() ?? false) && !currentInput && !latestInput && termination.isActive,
      speak: (text) => sendAnnouncement(text, 'greeting'),
      log: (event, fields) => log.info({ ...fields, channel: 'voice' }, event),
    });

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

    const requestGracefulEnd = (reason: string, notifyClient = true) => {
      if (!termination.isActive) return;
      for (const grant of windowsGrants) revokeWindowsGrant(grant);
      activeToolCall?.abort();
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

    const newInputGroup = (providerItemId?: string): InputGroup => {
      startupGreeting.cancelPendingSend();
      clearPendingAnnouncementWait();
      pendingAnnouncementSource = null;
      startupGreeting.onOwnerInput();
      if (handledToolCalls.size >= MAX_TRANSCRIPTS_PER_SESSION) {
        closeSession(1008, 'Too many voice turns');
      }
      const group: InputGroup = {
        carPlay,
        ...(windowsOrigin ? { windowsOrigin } : {}),
        ...(providerItemId ? { providerItemId } : {}),
        id: `input_${randomUUID().replaceAll('-', '')}`,
        text: '',
        lastDeltaAt: clock.now(),
        completedSent: false,
        locked: false,
        nextEventSequence: 0,
      };
      currentInput = group;
      latestInput = group;
      if (providerItemId) inputByProviderItemId.set(providerItemId, group);
      return group;
    };

    const sendInputCompletion = (group: InputGroup) => {
      if (group.completedSent || !group.text.trim()) return;
      group.completedSent = true;
      sendClient({
        type: 'jarvis.voice.input_transcript.completed',
        itemId: group.id,
        transcript: group.text,
      });
    };

    const persistOwnerGroup = (
      group: InputGroup,
      reason: 'transcription_completed' | 'tool_call' | 'before_output' | 'session_end',
    ): Promise<ConversationMessage> => {
      if (group.persisted) return Promise.resolve(group.persisted);
      if (group.persistence) return group.persistence;
      sendInputCompletion(group);
      group.locked = true;
      const turnText = group.text.trim();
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
        group.persisted = message;
        app.nowEventHub.publish({ type: 'refresh' });
        return message;
      })();
      group.persistence = persistence;
      return persistence;
    };

    const settleOwnerTurnBefore = async (output: OutputGroup): Promise<void> => {
      const owner = output.answers;
      if (!owner) return;
      if (owner.persisted) return;
      if (owner.persistence) {
        await owner.persistence.catch(() => undefined);
        return;
      }
      if (owner.text.trim()) {
        await persistOwnerGroup(owner, 'before_output').catch(() => undefined);
      }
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

    const resolveInputGroup = (providerItemId: unknown): InputGroup => {
      const validItemId = typeof providerItemId === 'string' && VALID_ITEM_PATTERN.test(providerItemId)
        ? providerItemId : undefined;
      if (validItemId) {
        const existing = inputByProviderItemId.get(validItemId);
        if (existing) return existing;
      }
      if (currentInput && !currentInput.persisted && !currentInput.locked &&
          (!validItemId || !currentInput.providerItemId || currentInput.providerItemId === validItemId)) {
        return currentInput;
      }
      return newInputGroup(validItemId);
    };

    const receiveInputTranscriptionDelta = (event: Record<string, unknown>) => {
      const delta = event.delta;
      if (typeof delta !== 'string' || delta.length > MAX_TRANSCRIPT_CHARACTERS) {
        closeSession(1008, 'Invalid voice transcript');
        return;
      }
      const eventId = typeof event.event_id === 'string' && VALID_ITEM_PATTERN.test(event.event_id)
        ? event.event_id : undefined;
      const group = resolveInputGroup(event.item_id);
      group.text += delta;
      if (group.text.length > MAX_TRANSCRIPT_CHARACTERS) {
        closeSession(1009, 'Voice transcript too large');
        return;
      }
      group.lastDeltaAt = clock.now();
      windowsControlTiming.recordDelta(group.id, group.lastDeltaAt);
      limits.touch();
      sendClient({
        type: 'jarvis.voice.input_transcript.delta',
        itemId: group.id,
        delta,
        eventId: eventId ?? `${group.id}:${group.nextEventSequence++}`,
      });
    };

    const receiveInputTranscriptionCompleted = (event: Record<string, unknown>) => {
      const transcript = event.transcript;
      if (typeof transcript !== 'string' || transcript.length > MAX_TRANSCRIPT_CHARACTERS) {
        closeSession(1008, 'Invalid voice transcript');
        return;
      }
      const trimmed = transcript.trim();
      if (!trimmed) return;
      const group = resolveInputGroup(event.item_id);
      group.text = trimmed;
      group.lastDeltaAt = clock.now();
      limits.touch();
      void persistOwnerGroup(group, 'transcription_completed').catch((error: unknown) => {
        if (controller.signal.aborted) return;
        log.warn({ failure: safeFailure(error), language }, 'voice.direct_transcript_failed');
        closeSession(1011, 'Voice turn could not be saved');
      });
    };

    const sendToolOutputAndResume = (callId: string, payload: Record<string, unknown>): void => {
      if (controller.signal.aborted || !termination.isActive || !providerReady) return;
      pendingToolResponseCallId = callId;
      if (!sendUpstream({
        type: 'conversation.item.create',
        item: {
          type: 'function_call_output',
          call_id: callId,
          output: JSON.stringify(payload),
        },
      })) return;
      enqueueResponseCreate(() => {
        sendUpstream({
          type: 'response.create',
          response: { output_modalities: ['audio'] },
        });
      });
    };

    const runCompletedFunctionCall = async (
      call: CompletedRealtimeFunctionCall,
      signal: AbortSignal,
    ): Promise<void> => {
      if (signal.aborted || controller.signal.aborted || !termination.isActive) return;
      // Bind to the current owner turn if available; when ASR is off, persist the validated tool request as the owner turn.
      let group = currentInput ?? latestInput;
      if (!group || group.answered) {
        group = newInputGroup();
      }
      group.answered = true;
      if (!group.text.trim()) {
        group.text = call.requestText;
      }
      const message = await persistOwnerGroup(group, 'tool_call');
      if (signal.aborted || controller.signal.aborted || !termination.isActive) return;

      const boundOrigin = group.windowsOrigin ?? windowsOrigin;
      const dispatchOrigin = resolveDispatchWindowsOrigin(boundOrigin);
      const owner = request.principal!.objectId;

      if (call.name === VOICE_TOOL_CONTROL_WINDOWS) {
        if (!dispatchOrigin) {
          log.info({ callId: call.callId, outcome: 'unbound_surface', language }, 'voice.control_windows_denied');
          sendToolOutputAndResume(call.callId, {
            ok: false,
            status: 'unavailable',
            message: 'Windows control is only available on an authenticated Windows session.',
          });
          return;
        }
        if (!app.reflexClassifier) {
          sendToolOutputAndResume(call.callId, {
            ok: false,
            status: 'unavailable',
            message: 'Windows control is not configured on this backend.',
          });
          return;
        }
        // Prefer server-captured owner speech when ASR provided it; fall back to validated model tool request.
        const controlText = group.text.trim() || call.requestText;
        const startedAt = clock.now();
        const timingAttempt = windowsControlTiming.beginAttempt(group.id, { quietShortened: false });
        emitToolState('started', call.callId);
        try {
          const fastPath = await startWindowsVoiceFastPath(
            request,
            app.reflexClassifier,
            controlText,
            message.id,
            dispatchOrigin,
            signal,
            {
              mode: 'final',
              turnId: call.callId,
              turnLedger: app.windowsAppTurnLedger,
              ...(timingAttempt ? { timingHooks: timingAttempt.hooks } : {}),
            },
          );
          if (signal.aborted || controller.signal.aborted || !termination.isActive) {
            timingAttempt?.finish({ kind: 'cancelled' }, { emitToClient: false });
            return;
          }
          timingAttempt?.finish({ kind: 'fast_path', fastPath });
          if (fastPath?.answerNote) {
            rememberFastPathAnswer(owner, 'voice', message.sessionId, fastPath.answerNote);
          }
          log.info({
            channel: 'voice',
            callId: call.callId,
            outcome: fastPath?.reply || fastPath?.terminalStatus === 'completed' ? 'answered' : 'no_action',
            ...(fastPath?.terminalStatus ? { terminalStatus: fastPath.terminalStatus } : {}),
            transcriptToDoneMs: Math.round(clock.now() - startedAt),
          }, 'voice.fast_path_turn');
          // One-shot: report the actual Jev/Windows outcome back to GPT-Realtime 2.1 with NO automatic PI retry.
          sendToolOutputAndResume(call.callId, {
            ok: fastPath?.terminalStatus === 'completed',
            status: fastPath?.terminalStatus ?? 'no_action',
            message: fastPath?.reply ?? (fastPath?.terminalStatus === 'completed' ? 'Done.' : 'That Windows action could not be completed.'),
            ...(fastPath?.note ? { note: fastPath.note } : {}),
          });
        } finally {
          emitToolState('finished', call.callId);
        }
        return;
      }

      if (call.name === VOICE_TOOL_ASK_JARVIS) {
        // Direct PI path: ZERO Jev / Decision calls.
        const piText = call.requestText;
        const startedAt = clock.now();
        const proactivePromise = refreshProactiveContext();
        void proactivePromise.catch(() => {});
        const captureSignal = AbortSignal.any([signal, controller.signal]);
        const iphoneCapture = !dispatchOrigin && iphoneVision
          ? await iphoneVision.capture(group.id, piText, captureSignal)
          : undefined;
        const windowsCapture = dispatchOrigin
          ? await windowsVision.capture(sendClient, captureSignal, piText)
          : undefined;
        const visualContext = dispatchOrigin ? windowsCapture : iphoneCapture?.context;
        const turnProactiveContext = await proactivePromise;
        if (signal.aborted || controller.signal.aborted || !termination.isActive) return;
        iphoneCapture?.commit();
        const earlierAnswer = takeFastPathAnswer(owner, 'voice', message.sessionId);
        const screenNote = dispatchOrigin ? app.workspaceCommands.windowsScreen(dispatchOrigin) : undefined;
        const result = await piTurns.run({
          ...(visualContext ? { visualContext } : {}),
          text: piText,
          messageId: message.id,
          sessionId: message.sessionId,
          delegationId: call.callId,
          ...(group.carPlay ? { voiceSurface: 'carplay' as const } : {}),
          ...(dispatchOrigin ? { windowsOrigin: dispatchOrigin } : {}),
          ...(screenNote ? { windowsScreen: screenNote } : {}),
          ...(earlierAnswer ? { fastPath: { note: earlierAnswer } } : {}),
          ...(turnProactiveContext ? { proactiveContext: turnProactiveContext } : {}),
          startedAt,
        });
        if (signal.aborted || controller.signal.aborted || !termination.isActive) return;
        sendToolOutputAndResume(call.callId, {
          ok: result.outcome === 'ok',
          outcome: result.outcome,
          answer: result.reply,
        });
        return;
      }

      sendToolOutputAndResume(call.callId, {
        ok: false,
        error: `Unsupported voice tool: ${call.name}`,
      });
    };

    const dispatchCompletedFunctionCalls = (event: Record<string, unknown>): void => {
      const calls = extractCompletedFunctionCalls(event);
      for (const call of calls) {
        if (handledToolCalls.has(call.callId)) continue;
        if (handledToolCalls.size >= MAX_TRANSCRIPTS_PER_SESSION) {
          closeSession(1008, 'Too many voice tool calls');
          return;
        }
        handledToolCalls.add(call.callId);
        if (activeToolCall) {
          windowsControlTiming.supersedeActive();
          activeToolCall.abort();
          piTurns.cancel();
        }
        const callController = new AbortController();
        activeToolCall = callController;
        refreshActivity('tool_started');
        const work = runCompletedFunctionCall(
          call,
          AbortSignal.any([controller.signal, callController.signal]),
        ).catch((error: unknown) => {
          if (controller.signal.aborted || callController.signal.aborted) return;
          log.warn({ callId: call.callId, tool: call.name, failure: safeFailure(error), language }, 'voice.tool_failed');
          sendToolOutputAndResume(call.callId, {
            ok: false,
            error: 'That request could not be completed right now.',
          });
        });
        toolTasks.add(work);
        void work.finally(() => {
          toolTasks.delete(work);
          if (activeToolCall === callController) {
            activeToolCall = undefined;
            refreshActivity('tool_settled');
          }
        });
      }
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
        startupGreeting.cancelPendingSend();
        clearPendingAnnouncementWait();
        pendingAnnouncementSource = null;
        pendingResponseCreates.length = 0;
        const interruptedOutput = activeOutput !== undefined;
        if (activeOutput) finishOutputGroup(activeOutput, 'cancelled');
        if (activeResponseId) {
          sendUpstream({ type: 'response.cancel' });
        }
        if (interruptedOutput || activeResponseId) {
          publishActivity('interrupted', 'speech_started');
        }
        const itemId = typeof event.item_id === 'string' && VALID_ITEM_PATTERN.test(event.item_id)
          ? event.item_id : undefined;
        newInputGroup(itemId);
        limits.touch();
        refreshActivity('speech_started');
        return;
      }

      if (type === 'input_audio_buffer.speech_stopped') {
        limits.touch();
        return;
      }

      if (type === 'conversation.item.input_audio_transcription.delta') {
        receiveInputTranscriptionDelta(event);
        return;
      }

      if (type === 'conversation.item.input_audio_transcription.completed') {
        receiveInputTranscriptionCompleted(event);
        return;
      }

      if (type === 'response.created') {
        activeResponseId = extractResponseId(event) ?? `resp_${randomUUID().replaceAll('-', '')}`;
        return;
      }

      // Partial function arguments are NEVER acted on; wait for completed function call events.
      if (type === 'response.function_call_arguments.delta') {
        return;
      }

      if (
        type === 'response.function_call_arguments.done' ||
        type === 'response.output_item.done' ||
        type === 'conversation.item.done'
      ) {
        dispatchCompletedFunctionCalls(event);
        return;
      }

      if (type === 'response.output_audio_transcript.delta') {
        if (typeof event.delta !== 'string' || event.delta.length > MAX_TRANSCRIPT_CHARACTERS) {
          closeSession(1008, 'Invalid voice output transcript');
          return;
        }
        const group = ensureOutputGroup(extractResponseId(event));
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

      if (type === 'response.output_audio_transcript.done') {
        if (typeof event.transcript === 'string' && event.transcript.trim()) {
          if (event.transcript.length > MAX_TRANSCRIPT_CHARACTERS) {
            closeSession(1009, 'Voice output transcript too large');
            return;
          }
          const group = ensureOutputGroup(extractResponseId(event));
          if (!group.text.trim()) {
            group.text = event.transcript;
            sendClient({
              type: 'jarvis.voice.output_transcript.delta',
              responseId: group.id,
              delta: event.transcript,
              eventId: eventId ?? `${group.id}:${group.nextEventSequence++}`,
            });
          } else if (event.transcript.length > group.text.length) {
            group.text = event.transcript;
          }
          scheduleOutputPersistence(group);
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
        group.lastDeltaAt = clock.now();
        sendClient({
          type: 'jarvis.voice.audio.delta',
          responseId: group.id,
          delta: event.delta,
          eventId: eventId ?? `${group.id}:${group.nextEventSequence++}`,
        });
        if (!audible) return;
        if (!group.hasAudio) {
          group.hasAudio = true;
          refreshActivity('output_audio');
        }
        scheduleOutputPersistence(group);
        return;
      }

      if (type === 'response.cancelled') {
        activeResponseId = undefined;
        if (activeOutput) finishOutputGroup(activeOutput, 'cancelled');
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
            eventId: `voice_rt:${sessionId}:${usage.eventId}`,
          }).catch(() => {
            log.warn({ language }, 'voice.usage_recording_failed');
          });
        }
        const responseObj = typeof event.response === 'object' && event.response !== null && !Array.isArray(event.response)
          ? event.response as Record<string, unknown> : undefined;
        const status = responseObj?.status;
        const terminal: 'completed' | 'cancelled' = status === 'cancelled' ? 'cancelled' : 'completed';
        activeResponseId = undefined;
        if (activeOutput) {
          finishOutputGroup(activeOutput, terminal);
          if (terminal === 'completed') {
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
        dispatchCompletedFunctionCalls(event);
        flushNextResponseCreate();
        return;
      }

      if (type === 'error') {
        const fields = upstreamErrorFields(event);
        if (fields.errorCode === 'response_cancel_not_active') return;
        log.warn({ failure: 'provider_error', ...fields, language }, 'voice.upstream_event_error');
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
        await Promise.allSettled([...toolTasks]);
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
      clearTimeout(endTimer);
      endTimer = undefined;
      clearPendingAnnouncementWait();
      pendingResponseCreates.length = 0;
      activeToolCall?.abort();
      piTurns.cancel();
      finishRunningTools();
      startupGreeting.cancelPendingSend();
      statusAnnouncer?.close();
      iphoneVision?.close();
      windowsControlTiming.close();
      unregisterVisionVoice?.();
      unregisterVisionVoice = undefined;
      if (activeOutput) {
        finishOutputGroup(activeOutput, effect.allowWallClockFallback ? 'completed' : 'cancelled');
      }
      pendingAnnouncementSource = null;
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
      canSpeak: () => providerReady && termination.isActive && !piBusy && activeToolCall === undefined &&
        !activeOutput && !activeResponseId && pendingAnnouncementSource === null &&
        browser.readyState === WebSocket.OPEN && upstream?.readyState === WebSocket.OPEN,
      speak: (text) => {
        startupGreeting.cancel();
        sendAnnouncement(text, 'status');
      },
    });

    const limitTimer = setInterval(() => {
      if (termination.isEnding) return;
      const reason: SessionEndReason | undefined = limits.due(piBusy || activeToolCall !== undefined);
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
        refreshActivity('microphone_active');
        return;
      }
      if (event.type === 'jarvis.microphone.muted') {
        microphoneMuted = true;
        microphoneActive = false;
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
        // If session.created already ran before first audio bound Windows/CarPlay, update Realtime tools/instructions now.
        if (firstAudio) syncRealtimeSessionConfig();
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
        return;
      }
      if (event.type === 'jarvis.voice.windows.context') {
        receiveWindowsContext(event);
        return;
      }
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
        revokeWindowsGrant(current.grant);
        if (isWindowsClientId(grant)) revokeWindowsGrant(grant);
        windowsOrigin = { clientId: current.clientId, ownerId: current.ownerId, surface: current.surface,
          ...(current.tabId ? { tabId: current.tabId } : {}) };
        answer(false, 'refused');
        return;
      }
      if (current.grant && !(next.grant === current.grant && next.tabId === current.tabId)) revokeWindowsGrant(current.grant);
      if (next.grant) windowsGrants.add(next.grant);
      windowsOrigin = next;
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
        options.transcriptionModel,
      );
    },
  };
}
