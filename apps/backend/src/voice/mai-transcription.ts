import WebSocket, { type RawData } from 'ws';
import { classifyMaiProviderError, type MaiProviderErrorClass } from './mai-error-classification.js';
import {
  buildMaiTranscriptionSessionUpdate,
  isCompatibleRealtimeSessionFormat,
  MAI_TRANSCRIBE_DEPLOYMENT,
  MAI_TRANSCRIPTION_SCOPE,
  parseVoiceEvent,
  VOICE_SAMPLE_RATE,
  type VoiceConnectionFactory,
} from './realtime-protocol.js';

const MAX_QUEUED_AUDIO_BYTES = 512_000;
const MAX_PENDING_COMMITS = 64;
const MAX_SEEN_EVENT_IDS = 4_096;
const MAX_TRANSCRIPT_CHARACTERS = 20_000;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const TOKEN_TIMEOUT_MS = 10_000;
// MAI-Transcribe-2-Streaming sessions have a 1-hour (3600s) hard ceiling; stop cleanly just under it.
const MAX_SESSION_DURATION_MS = 3_540_000;
const VALID_EVENT_ID = /^[A-Za-z0-9_-]{1,128}$/u;

export interface MaiTranscriptionClock {
  readonly setTimeout: (callback: () => void, milliseconds: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeout: (timer: ReturnType<typeof setTimeout> | undefined) => void;
}

const defaultClock: MaiTranscriptionClock = {
  setTimeout: (callback, milliseconds) => setTimeout(callback, milliseconds),
  clearTimeout: (timer) => clearTimeout(timer),
};

export interface MaiTranscriptionDelta<Turn> {
  readonly turn: Turn | undefined;
  readonly delta: string;
  readonly finalizedText: string;
  readonly eventId?: string;
}

export interface MaiTranscriptionIntermediate<Turn> {
  readonly turn: Turn | undefined;
  readonly intermediate: string;
  readonly finalizedText: string;
  readonly hypothesis: string;
  readonly eventId?: string;
}

export interface MaiTranscriptionCompleted<Turn> {
  readonly turn: Turn;
  readonly transcript: string;
  readonly eventId?: string;
}

/** Where the sidecar was when it failed: waiting for a token, connecting, configuring the session or ready. */
export type MaiFailureStage = 'token' | 'connect' | 'configure' | 'ready';

export const MAI_FAILURE_CAUSES = [
  'mai_token_unavailable', 'mai_connect_failed', 'mai_handshake_rejected', 'mai_handshake_timeout',
  'mai_socket_error', 'mai_socket_closed', 'mai_server_error', 'mai_transcription_failed', 'mai_invalid_event',
  'mai_incompatible_audio_format', 'mai_session_update_send_failed', 'mai_send_failed', 'mai_commit_send_failed',
  'mai_audio_queue_overflow', 'mai_pending_commits_overflow', 'mai_invalid_delta', 'mai_invalid_intermediate',
  'mai_invalid_completed', 'mai_transcript_too_large', 'mai_session_duration_limit',
] as const;
export type MaiFailureCause = (typeof MAI_FAILURE_CAUSES)[number];

/** Content-free counters and timings: never a token, URL, transcript or provider message. */
export interface MaiClientDiagnostics {
  readonly stage: MaiFailureStage;
  readonly attempts: number;
  readonly elapsedMs: number;
  readonly sessionCreated: boolean;
  readonly sessionUpdated: boolean;
  readonly appendsSent: number;
  readonly appendsQueued: number;
  readonly commitsSent: number;
  readonly commitAcks: number;
  readonly finalsReceived: number;
  readonly finalsUnmatched: number;
  readonly pendingCommits: number;
  readonly audioSent: boolean;
}

export interface MaiFailureDiagnostics extends MaiClientDiagnostics {
  readonly cause: MaiFailureCause;
  /** HTTP status of a rejected WebSocket handshake. */
  readonly httpStatus?: number;
  /** WebSocket close code the sidecar ended with. */
  readonly closeCode?: number;
  /** Fixed-vocabulary class of the provider's error frame (type, code, param, status); never its message. */
  readonly providerError?: MaiProviderErrorClass;
  /** Whether a fresh session could plausibly succeed; false for authorization, deployment or protocol faults. */
  readonly retryable: boolean;
}

export interface MaiTranscriptionFailure<Turn> {
  readonly reason: MaiFailureCause;
  readonly pendingTurns: readonly Turn[];
  readonly diagnostics: MaiFailureDiagnostics;
}

const TRANSIENT_HANDSHAKE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
const TRANSIENT_CLOSE_CODES = new Set([1001, 1006, 1011, 1012, 1013]);
const RECOVERY_DELAY_MS = 250;
const MAX_PRE_AUDIO_RECOVERIES = 1;
const HANDSHAKE_STATUS = /^Unexpected server response: ([1-5]\d\d)$/u;

function isTransientFailure(cause: MaiFailureCause, httpStatus?: number, closeCode?: number): boolean {
  switch (cause) {
    case 'mai_token_unavailable':
    case 'mai_handshake_timeout':
    case 'mai_socket_error':
      return true;
    case 'mai_handshake_rejected':
      return httpStatus !== undefined && TRANSIENT_HANDSHAKE_STATUSES.has(httpStatus);
    case 'mai_socket_closed':
      return closeCode === undefined || TRANSIENT_CLOSE_CODES.has(closeCode);
    default:
      return false;
  }
}

export interface MaiTranscriptionClientOptions<Turn> {
  readonly getToken: (scope: string, signal: AbortSignal) => Promise<string>;
  readonly connect: VoiceConnectionFactory;
  readonly deploymentName?: string;
  readonly signal: AbortSignal;
  readonly getActiveTurn: () => Turn | undefined;
  readonly onDelta: (event: MaiTranscriptionDelta<Turn>) => void;
  readonly onIntermediate?: (event: MaiTranscriptionIntermediate<Turn>) => void;
  readonly onCompleted: (event: MaiTranscriptionCompleted<Turn>) => void;
  readonly onFailed?: (failure: MaiTranscriptionFailure<Turn>) => void;
  readonly clock?: MaiTranscriptionClock;
  readonly handshakeTimeoutMs?: number;
  readonly maxSessionDurationMs?: number;
  readonly recoveryDelayMs?: number;
}

export interface MaiTranscriptionClient<Turn> {
  readonly deploymentName: string;
  /** Content-free counters for the safe failure log. */
  diagnostics(): MaiClientDiagnostics;
  appendAudio(base64Pcm24: string): boolean;
  commitTurn(turn: Turn): boolean;
  streamedAudioSeconds(): number;
  takeUnmeteredAudioSeconds(): number;
  isAvailable(): boolean;
  close(reason?: string): void;
}

type QueuedOp =
  | { readonly kind: 'append'; readonly audio: string; readonly decodedBytes: number }
  | { readonly kind: 'commit' };

interface TurnBuffer {
  finalizedText: string;
  provisionalText: string;
  maiItemId?: string;
  ambiguous?: boolean;
}

interface PendingCommit<Turn> {
  readonly turn: Turn;
  committed: boolean;
  buffer: TurnBuffer;
}

function emptyBuffer(): TurnBuffer {
  return { finalizedText: '', provisionalText: '' };
}

function decodedBase64Bytes(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

function closeSocket(socket: WebSocket, code: number, reason: string): void {
  if (socket.readyState === WebSocket.OPEN) socket.close(code, reason);
  else if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
}

function validEventId(value: unknown): string | undefined {
  return typeof value === 'string' && VALID_EVENT_ID.test(value) ? value : undefined;
}

/**
 * Shared MAI-Transcribe-2-Streaming Realtime transcription-only WebSocket client
 * used by both Voice (`relay.ts`) and Phone (`phone/media.ts`).
 *
 * Protocol invariants:
 * - Authenticates with `https://cognitiveservices.azure.com/.default`.
 * - Waits for `session.created`, sends `session.update` (type `transcription`,
 *   `audio/pcm` 24 kHz mono PCM16, `turn_detection: null`, no `language` (automatic detection),
 *   no `noise_reduction`, no `event_id`), and waits for `session.updated` before sending audio.
 * - Correlates id-less or independent-ID `committed` / `completed` frames to owner
 *   turns strictly in FIFO commit order.
 * - Appends finalized `delta` verbatim and replaces provisional `intermediate`
 *   suffixes without duplicating text.
 * - Fails boundedly without interrupting or delaying direct GPT-Realtime speech.
 */
export function createMaiTranscriptionClient<Turn>({
  getToken,
  connect,
  deploymentName = MAI_TRANSCRIBE_DEPLOYMENT,
  signal,
  getActiveTurn,
  onDelta,
  onIntermediate,
  onCompleted,
  onFailed,
  clock = defaultClock,
  handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS,
  maxSessionDurationMs = MAX_SESSION_DURATION_MS,
  recoveryDelayMs = RECOVERY_DELAY_MS,
}: MaiTranscriptionClientOptions<Turn>): MaiTranscriptionClient<Turn> {
  const sessionUpdatePayload = buildMaiTranscriptionSessionUpdate(deploymentName);
  const internalController = new AbortController();
  const combinedSignal = signal ? AbortSignal.any([signal, internalController.signal]) : internalController.signal;

  let socket: WebSocket | undefined;
  let state: 'connecting' | 'configuring' | 'ready' | 'failed' | 'closed' = 'connecting';
  const isClosed = () => state === 'closed';
  const isStopped = () => state === 'failed' || state === 'closed';
  let stage: MaiFailureStage = 'token';
  let generation = 0;
  let attempts = 1;
  let recoveries = 0;
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  const startedAt = Date.now();
  let sessionCreated = false;
  let sessionUpdated = false;
  let appendsSent = 0;
  let appendsQueued = 0;
  let commitsSent = 0;
  let commitAcks = 0;
  let finalsReceived = 0;
  let finalsUnmatched = 0;
  let queuedAudioBytes = 0;
  const preReadyQueue: QueuedOp[] = [];
  const pendingCommits: PendingCommit<Turn>[] = [];
  const completedMaiItemIds = new Set<string>();
  let hasUncommittedAudio = false;
  let preCommitBuffer: TurnBuffer = emptyBuffer();
  let preCommitTurn: Turn | undefined;
  let streamedPcmBytes = 0;
  let meteredPcmBytes = 0;
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  let lifetimeTimer: ReturnType<typeof setTimeout> | undefined;

  const rememberCompletedItemId = (itemId: string | undefined) => {
    if (!itemId) return;
    if (completedMaiItemIds.size >= MAX_SEEN_EVENT_IDS) {
      const oldest = completedMaiItemIds.values().next().value;
      if (oldest) completedMaiItemIds.delete(oldest);
    }
    completedMaiItemIds.add(itemId);
  };

  const resetPreCommit = (turn?: Turn) => {
    preCommitBuffer = emptyBuffer();
    preCommitTurn = turn;
  };

  const syncPreCommitTurn = (): Turn | undefined => {
    const active = getActiveTurn();
    if (preCommitTurn !== undefined && active !== undefined && preCommitTurn !== active) {
      // Interruption/barge-in moved the active owner turn before commit; discard stale pre-commit text.
      resetPreCommit(active);
    } else if (preCommitTurn === undefined && active !== undefined) {
      preCommitTurn = active;
    }
    return active;
  };

  const clearTimers = () => {
    clock.clearTimeout(handshakeTimer);
    handshakeTimer = undefined;
    clock.clearTimeout(lifetimeTimer);
    lifetimeTimer = undefined;
    clock.clearTimeout(recoveryTimer);
    recoveryTimer = undefined;
  };

  const sendFrame = (payload: Record<string, unknown>): boolean => {
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    try {
      socket.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  };

  const snapshot = (): MaiClientDiagnostics => ({
    stage,
    attempts,
    elapsedMs: Math.max(0, Date.now() - startedAt),
    sessionCreated,
    sessionUpdated,
    appendsSent,
    appendsQueued,
    commitsSent,
    commitAcks,
    finalsReceived,
    finalsUnmatched,
    pendingCommits: pendingCommits.length,
    audioSent: appendsSent > 0 || commitsSent > 0,
  });

  const armHandshakeTimer = () => {
    clock.clearTimeout(handshakeTimer);
    handshakeTimer = clock.setTimeout(() => {
      handshakeTimer = undefined;
      if (state === 'connecting' || state === 'configuring') {
        fail('mai_handshake_timeout');
      }
    }, handshakeTimeoutMs);
    handshakeTimer.unref?.();
  };

  // One bounded retry, only before any audio left this process: nothing is replayed and nothing can duplicate.
  const recover = () => {
    generation += 1;
    recoveries += 1;
    attempts += 1;
    clock.clearTimeout(handshakeTimer);
    handshakeTimer = undefined;
    if (socket) {
      closeSocket(socket, 1000, 'retry');
      socket = undefined;
    }
    state = 'connecting';
    stage = 'token';
    sessionCreated = false;
    sessionUpdated = false;
    seenEventIds.clear();
    recoveryTimer = clock.setTimeout(() => {
      recoveryTimer = undefined;
      if (isStopped()) return;
      armHandshakeTimer();
      void startAttempt();
    }, recoveryDelayMs);
    recoveryTimer.unref?.();
  };

  const fail = (
    cause: MaiFailureCause,
    detail: {
      readonly httpStatus?: number;
      readonly closeCode?: number;
      readonly providerError?: MaiProviderErrorClass;
    } = {},
  ) => {
    if (state === 'failed' || state === 'closed') return;
    const retryable = isTransientFailure(cause, detail.httpStatus, detail.closeCode);
    if (retryable && recoveries < MAX_PRE_AUDIO_RECOVERIES && appendsSent === 0 && commitsSent === 0) {
      recover();
      return;
    }
    const diagnostics: MaiFailureDiagnostics = {
      ...snapshot(),
      cause,
      retryable,
      ...(detail.httpStatus !== undefined ? { httpStatus: detail.httpStatus } : {}),
      ...(detail.closeCode !== undefined ? { closeCode: detail.closeCode } : {}),
      ...(detail.providerError && Object.keys(detail.providerError).length > 0
        ? { providerError: detail.providerError } : {}),
    };
    state = 'failed';
    clearTimers();
    preReadyQueue.length = 0;
    queuedAudioBytes = 0;
    hasUncommittedAudio = false;
    resetPreCommit();
    const dropped = pendingCommits.splice(0).map((entry) => entry.turn);
    internalController.abort();
    if (socket) {
      closeSocket(socket, 1011, cause);
      socket = undefined;
    }
    onFailed?.({ reason: cause, pendingTurns: dropped, diagnostics });
  };

  const close = (reason = 'Session ended') => {
    if (state === 'closed') return;
    state = 'closed';
    clearTimers();
    preReadyQueue.length = 0;
    queuedAudioBytes = 0;
    pendingCommits.length = 0;
    hasUncommittedAudio = false;
    resetPreCommit();
    internalController.abort();
    if (socket) {
      closeSocket(socket, 1000, reason.slice(0, 120));
      socket = undefined;
    }
  };

  const flushPreReadyQueue = () => {
    for (const op of preReadyQueue.splice(0)) {
      if (state !== 'ready') return;
      if (op.kind === 'append') {
        queuedAudioBytes = Math.max(0, queuedAudioBytes - op.decodedBytes);
        if (!sendFrame({ type: 'input_audio_buffer.append', audio: op.audio })) {
          fail('mai_send_failed');
          return;
        }
        streamedPcmBytes += op.decodedBytes;
        appendsSent += 1;
      } else {
        if (!sendFrame({ type: 'input_audio_buffer.commit' })) {
          fail('mai_commit_send_failed');
          return;
        }
        commitsSent += 1;
      }
    }
    queuedAudioBytes = 0;
  };

  const seenEventIds = new Set<string>();

  type StreamingTarget =
    | { readonly kind: 'drop' }
    | { readonly kind: 'match'; readonly turn: Turn | undefined; readonly buffer: TurnBuffer };

  const resolveStreamingTarget = (itemId: string | undefined): StreamingTarget => {
    if (itemId) {
      if (completedMaiItemIds.has(itemId)) return { kind: 'drop' };
      const exactPending = pendingCommits.find((entry) => entry.buffer.maiItemId === itemId);
      if (exactPending) return { kind: 'match', turn: exactPending.turn, buffer: exactPending.buffer };

      const active = syncPreCommitTurn();
      if (preCommitBuffer.maiItemId === itemId) {
        return { kind: 'match', turn: active, buffer: preCommitBuffer };
      }

      const committedUnbound = pendingCommits.filter((entry) => entry.committed && entry.buffer.maiItemId === undefined);
      if (committedUnbound.length === 1 && !hasUncommittedAudio) {
        committedUnbound[0]!.buffer.maiItemId = itemId;
        return { kind: 'match', turn: committedUnbound[0]!.turn, buffer: committedUnbound[0]!.buffer };
      }

      if (hasUncommittedAudio && preCommitBuffer.maiItemId === undefined &&
          pendingCommits.every((entry) => entry.buffer.maiItemId !== undefined)) {
        preCommitBuffer.maiItemId = itemId;
        return { kind: 'match', turn: active, buffer: preCommitBuffer };
      }

      if (pendingCommits.length === 1 && !hasUncommittedAudio && pendingCommits[0]!.buffer.maiItemId === undefined) {
        pendingCommits[0]!.buffer.maiItemId = itemId;
        return { kind: 'match', turn: pendingCommits[0]!.turn, buffer: pendingCommits[0]!.buffer };
      }

      // Unattributable or stale item_id: never mix it into an unrelated turn.
      return { kind: 'drop' };
    }

    // Id-less MAI streaming frame.
    if (pendingCommits.length === 0) {
      const active = syncPreCommitTurn();
      return { kind: 'match', turn: active, buffer: preCommitBuffer };
    }

    const committedEntries = pendingCommits.filter((entry) => entry.committed);
    if (committedEntries.length === 1 && !hasUncommittedAudio) {
      return { kind: 'match', turn: committedEntries[0]!.turn, buffer: committedEntries[0]!.buffer };
    }
    if (committedEntries.length === 0 && pendingCommits.length === 1 && !hasUncommittedAudio) {
      return { kind: 'match', turn: pendingCommits[0]!.turn, buffer: pendingCommits[0]!.buffer };
    }

    // Ambiguous id-less live frame across overlapping turns (e.g., lagging prior turn while next turn streams):
    // drop live mutation and mark unbound pending buffers ambiguous so completion relies only on authoritative transcript.
    for (const entry of pendingCommits) {
      if (entry.buffer.maiItemId === undefined) entry.buffer.ambiguous = true;
    }
    return { kind: 'drop' };
  };

  const handleMessage = (data: RawData, isBinary: boolean) => {
    if (state === 'failed' || state === 'closed') return;
    const event = parseVoiceEvent(data, isBinary);
    if (!event || typeof event.type !== 'string') {
      fail('mai_invalid_event');
      return;
    }
    const type = event.type;
    const eventId = validEventId(event.event_id);
    if (eventId) {
      if (seenEventIds.has(eventId)) return;
      if (seenEventIds.size >= MAX_SEEN_EVENT_IDS) {
        const oldest = seenEventIds.values().next().value;
        if (oldest) seenEventIds.delete(oldest);
      }
      seenEventIds.add(eventId);
    }

    if (type === 'session.created') {
      if (state !== 'connecting') return;
      state = 'configuring';
      stage = 'configure';
      sessionCreated = true;
      if (!sendFrame(sessionUpdatePayload)) {
        fail('mai_session_update_send_failed');
      }
      return;
    }

    if (type === 'session.updated') {
      if (!isCompatibleRealtimeSessionFormat(event)) {
        fail('mai_incompatible_audio_format');
        return;
      }
      if (state === 'connecting' || state === 'configuring') {
        state = 'ready';
        stage = 'ready';
        sessionUpdated = true;
        clock.clearTimeout(handshakeTimer);
        handshakeTimer = undefined;
        flushPreReadyQueue();
      }
      return;
    }

    if (type === 'error' || type === 'conversation.item.input_audio_transcription.failed') {
      fail(
        type === 'error' ? 'mai_server_error' : 'mai_transcription_failed',
        { providerError: classifyMaiProviderError(event) },
      );
      return;
    }

    if (state !== 'ready') return;

    if (type === 'input_audio_buffer.committed') {
      commitAcks += 1;
      const itemId = validEventId(event.item_id);
      const nextUncommitted = pendingCommits.find((entry) => !entry.committed);
      if (nextUncommitted) {
        nextUncommitted.committed = true;
        if (itemId) {
          if (nextUncommitted.buffer.maiItemId === undefined) {
            nextUncommitted.buffer.maiItemId = itemId;
          } else if (nextUncommitted.buffer.maiItemId !== itemId) {
            // Pre-commit buffer belonged to a different MAI item_id; reset cleanly before binding the committed ID.
            nextUncommitted.buffer = { finalizedText: '', provisionalText: '', maiItemId: itemId };
          }
        }
      }
      return;
    }

    if (type === 'conversation.item.input_audio_transcription.delta') {
      const delta = event.delta;
      if (typeof delta !== 'string') {
        fail('mai_invalid_delta');
        return;
      }
      if (!delta) return;
      const target = resolveStreamingTarget(validEventId(event.item_id));
      if (target.kind === 'drop') return;
      if (target.buffer.finalizedText.length + delta.length > MAX_TRANSCRIPT_CHARACTERS) {
        fail('mai_transcript_too_large');
        return;
      }
      // Append finalized delta verbatim without inserting or trimming whitespace.
      target.buffer.finalizedText += delta;
      target.buffer.provisionalText = '';
      onDelta({
        turn: target.turn,
        delta,
        finalizedText: target.buffer.finalizedText,
        ...(eventId ? { eventId } : {}),
      });
      return;
    }

    if (type === 'conversation.item.input_audio_transcription.intermediate') {
      const intermediate = typeof event.intermediate === 'string'
        ? event.intermediate
        : typeof event.delta === 'string'
          ? event.delta
          : typeof event.transcript === 'string'
            ? event.transcript
            : undefined;
      if (intermediate === undefined) {
        fail('mai_invalid_intermediate');
        return;
      }
      const target = resolveStreamingTarget(validEventId(event.item_id));
      if (target.kind === 'drop') return;
      if (target.buffer.finalizedText.length + intermediate.length > MAX_TRANSCRIPT_CHARACTERS) {
        fail('mai_transcript_too_large');
        return;
      }
      // Replace provisional suffix relative to finalizedText; never append or duplicate.
      target.buffer.provisionalText = intermediate;
      onIntermediate?.({
        turn: target.turn,
        intermediate: target.buffer.provisionalText,
        finalizedText: target.buffer.finalizedText,
        hypothesis: `${target.buffer.finalizedText}${target.buffer.provisionalText}`,
        ...(eventId ? { eventId } : {}),
      });
      return;
    }

    if (type === 'conversation.item.input_audio_transcription.completed') {
      if (event.transcript !== undefined && typeof event.transcript !== 'string') {
        fail('mai_invalid_completed');
        return;
      }
      const itemId = validEventId(event.item_id);
      if (itemId && completedMaiItemIds.has(itemId)) return;

      let matchIndex: number;
      if (itemId) {
        matchIndex = pendingCommits.findIndex((entry) => entry.buffer.maiItemId === itemId);
        if (matchIndex < 0) {
          matchIndex = pendingCommits.findIndex((entry) => entry.buffer.maiItemId === undefined);
        }
        if (matchIndex < 0) {
          // Stale or unattributable completed frame for an unknown item_id; ignore without shifting other turns.
          finalsUnmatched += 1;
          rememberCompletedItemId(itemId);
          return;
        }
      } else {
        if (pendingCommits.length === 0) {
          finalsUnmatched += 1;
          return;
        }
        // MAI streaming emits item_id on delta/intermediate frames while input_audio_buffer.committed
        // and completed may omit item_id in strict FIFO commit order.
        matchIndex = pendingCommits.findIndex((entry) => entry.committed);
        if (matchIndex < 0) matchIndex = 0;
      }

      const [matched] = pendingCommits.splice(matchIndex, 1);
      if (!matched) return;
      finalsReceived += 1;
      rememberCompletedItemId(itemId);
      rememberCompletedItemId(matched.buffer.maiItemId);

      const rawTranscript = typeof event.transcript === 'string' && event.transcript.length > 0
        ? event.transcript
        : matched.buffer.ambiguous
          ? ''
          : matched.buffer.finalizedText;
      if (rawTranscript.length > MAX_TRANSCRIPT_CHARACTERS) {
        fail('mai_transcript_too_large');
        return;
      }
      onCompleted({
        turn: matched.turn,
        transcript: rawTranscript,
        ...(eventId ? { eventId } : {}),
      });
    }
  };

  armHandshakeTimer();

  lifetimeTimer = clock.setTimeout(() => {
    lifetimeTimer = undefined;
    fail('mai_session_duration_limit');
  }, maxSessionDurationMs);
  lifetimeTimer.unref?.();

  signal?.addEventListener('abort', () => close('Parent session aborted'), { once: true });

  const startAttempt = async () => {
    const attempt = generation;
    const stale = () => attempt !== generation || isStopped() || combinedSignal.aborted;
    let token: string;
    try {
      const tokenSignal = AbortSignal.any([combinedSignal, AbortSignal.timeout(TOKEN_TIMEOUT_MS)]);
      token = await getToken(MAI_TRANSCRIPTION_SCOPE, tokenSignal);
    } catch {
      if (attempt === generation && !isClosed()) fail('mai_token_unavailable');
      return;
    }
    if (stale()) return;
    stage = 'connect';
    try {
      const upstream = connect(token, combinedSignal);
      socket = upstream;
      upstream.on('message', (data, isBinary) => {
        if (attempt === generation) handleMessage(data, isBinary);
      });
      upstream.once('error', (error: Error) => {
        if (attempt !== generation) return;
        const status = HANDSHAKE_STATUS.exec(error?.message ?? '');
        if (status) fail('mai_handshake_rejected', { httpStatus: Number(status[1]) });
        else fail('mai_socket_error');
      });
      upstream.once('close', (code: number) => {
        if (attempt !== generation || isStopped()) return;
        fail('mai_socket_closed', Number.isInteger(code) && code >= 1000 && code <= 4999 ? { closeCode: code } : {});
      });
    } catch {
      if (attempt === generation && !isClosed()) fail('mai_connect_failed');
    }
  };
  void startAttempt();

  return {
    deploymentName,
    diagnostics: snapshot,
    appendAudio(base64Pcm24: string): boolean {
      if (state === 'failed' || state === 'closed') return false;
      const decodedBytes = decodedBase64Bytes(base64Pcm24);
      if (decodedBytes <= 0 || decodedBytes % 2 !== 0) return false;
      hasUncommittedAudio = true;
      if (state === 'ready') {
        if (!sendFrame({ type: 'input_audio_buffer.append', audio: base64Pcm24 })) {
          fail('mai_send_failed');
          return false;
        }
        streamedPcmBytes += decodedBytes;
        appendsSent += 1;
        return true;
      }
      if (queuedAudioBytes + decodedBytes > MAX_QUEUED_AUDIO_BYTES) {
        fail('mai_audio_queue_overflow');
        return false;
      }
      queuedAudioBytes += decodedBytes;
      appendsQueued += 1;
      preReadyQueue.push({ kind: 'append', audio: base64Pcm24, decodedBytes });
      return true;
    },
    commitTurn(turn: Turn): boolean {
      if (state === 'failed' || state === 'closed' || !hasUncommittedAudio) return false;
      if (pendingCommits.length >= MAX_PENDING_COMMITS) {
        fail('mai_pending_commits_overflow');
        return false;
      }
      hasUncommittedAudio = false;
      const transferred = (preCommitTurn === undefined || preCommitTurn === turn)
        ? preCommitBuffer
        : emptyBuffer();
      resetPreCommit();
      pendingCommits.push({ turn, committed: false, buffer: transferred });
      if (state === 'ready') {
        if (!sendFrame({ type: 'input_audio_buffer.commit' })) {
          fail('mai_commit_send_failed');
          return false;
        }
        commitsSent += 1;
        return true;
      }
      preReadyQueue.push({ kind: 'commit' });
      return true;
    },
    streamedAudioSeconds(): number {
      return streamedPcmBytes / (VOICE_SAMPLE_RATE * 2);
    },
    takeUnmeteredAudioSeconds(): number {
      const deltaBytes = streamedPcmBytes - meteredPcmBytes;
      if (deltaBytes <= 0) return 0;
      meteredPcmBytes = streamedPcmBytes;
      return deltaBytes / (VOICE_SAMPLE_RATE * 2);
    },
    isAvailable(): boolean {
      return state === 'connecting' || state === 'configuring' || state === 'ready';
    },
    close,
  };
}
