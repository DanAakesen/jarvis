import WebSocket, { type RawData } from 'ws';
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

export interface MaiTranscriptionFailure<Turn> {
  readonly reason: string;
  readonly pendingTurns: readonly Turn[];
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
}

export interface MaiTranscriptionClient<Turn> {
  readonly deploymentName: string;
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

interface PendingCommit<Turn> {
  readonly turn: Turn;
  committed: boolean;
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
 *   `audio/pcm` 24 kHz mono PCM16, `language: null`, `turn_detection: null`,
 *   `noise_reduction: null`), and waits for `session.updated` before sending audio.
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
}: MaiTranscriptionClientOptions<Turn>): MaiTranscriptionClient<Turn> {
  const sessionUpdatePayload = buildMaiTranscriptionSessionUpdate(deploymentName);
  const internalController = new AbortController();
  const combinedSignal = signal ? AbortSignal.any([signal, internalController.signal]) : internalController.signal;

  let socket: WebSocket | undefined;
  let state: 'connecting' | 'configuring' | 'ready' | 'failed' | 'closed' = 'connecting';
  const isClosed = () => state === 'closed';
  const isStopped = () => state === 'failed' || state === 'closed';
  let queuedAudioBytes = 0;
  const preReadyQueue: QueuedOp[] = [];
  const pendingCommits: PendingCommit<Turn>[] = [];
  let hasUncommittedAudio = false;
  let finalizedText = '';
  let provisionalText = '';
  let streamedPcmBytes = 0;
  let meteredPcmBytes = 0;
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  let lifetimeTimer: ReturnType<typeof setTimeout> | undefined;

  const clearTimers = () => {
    clock.clearTimeout(handshakeTimer);
    handshakeTimer = undefined;
    clock.clearTimeout(lifetimeTimer);
    lifetimeTimer = undefined;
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

  const fail = (reason: string) => {
    if (state === 'failed' || state === 'closed') return;
    state = 'failed';
    clearTimers();
    preReadyQueue.length = 0;
    queuedAudioBytes = 0;
    hasUncommittedAudio = false;
    finalizedText = '';
    provisionalText = '';
    const dropped = pendingCommits.splice(0).map((entry) => entry.turn);
    internalController.abort();
    if (socket) {
      closeSocket(socket, 1011, reason.slice(0, 120));
      socket = undefined;
    }
    onFailed?.({ reason, pendingTurns: dropped });
  };

  const close = (reason = 'Session ended') => {
    if (state === 'closed') return;
    state = 'closed';
    clearTimers();
    preReadyQueue.length = 0;
    queuedAudioBytes = 0;
    pendingCommits.length = 0;
    hasUncommittedAudio = false;
    finalizedText = '';
    provisionalText = '';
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
      } else {
        if (!sendFrame({ type: 'input_audio_buffer.commit' })) {
          fail('mai_commit_send_failed');
          return;
        }
      }
    }
    queuedAudioBytes = 0;
  };

  const seenEventIds = new Set<string>();

  const targetTurn = (): Turn | undefined => pendingCommits[0]?.turn ?? getActiveTurn();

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
        clock.clearTimeout(handshakeTimer);
        handshakeTimer = undefined;
        flushPreReadyQueue();
      }
      return;
    }

    if (type === 'error' || type === 'conversation.item.input_audio_transcription.failed') {
      fail(type === 'error' ? 'mai_server_error' : 'mai_transcription_failed');
      return;
    }

    if (state !== 'ready') return;

    if (type === 'input_audio_buffer.committed') {
      const nextUncommitted = pendingCommits.find((entry) => !entry.committed);
      if (nextUncommitted) nextUncommitted.committed = true;
      return;
    }

    if (type === 'conversation.item.input_audio_transcription.delta') {
      const delta = event.delta;
      if (typeof delta !== 'string') {
        fail('mai_invalid_delta');
        return;
      }
      if (!delta) return;
      if (finalizedText.length + delta.length > MAX_TRANSCRIPT_CHARACTERS) {
        fail('mai_transcript_too_large');
        return;
      }
      // Append finalized delta verbatim without inserting or trimming whitespace.
      finalizedText += delta;
      provisionalText = '';
      onDelta({
        turn: targetTurn(),
        delta,
        finalizedText,
        ...(eventId ? { eventId } : {}),
      });
      return;
    }

    if (type === 'conversation.item.input_audio_transcription.intermediate') {
      const intermediate = typeof event.delta === 'string'
        ? event.delta
        : typeof event.transcript === 'string'
          ? event.transcript
          : undefined;
      if (intermediate === undefined) {
        fail('mai_invalid_intermediate');
        return;
      }
      if (finalizedText.length + intermediate.length > MAX_TRANSCRIPT_CHARACTERS) {
        fail('mai_transcript_too_large');
        return;
      }
      // Replace provisional suffix relative to finalizedText; never append or duplicate.
      provisionalText = intermediate;
      onIntermediate?.({
        turn: targetTurn(),
        intermediate: provisionalText,
        finalizedText,
        hypothesis: `${finalizedText}${provisionalText}`,
        ...(eventId ? { eventId } : {}),
      });
      return;
    }

    if (type === 'conversation.item.input_audio_transcription.completed') {
      if (event.transcript !== undefined && typeof event.transcript !== 'string') {
        fail('mai_invalid_completed');
        return;
      }
      const head = pendingCommits.shift();
      const rawTranscript = typeof event.transcript === 'string' ? event.transcript : finalizedText;
      if (rawTranscript.length > MAX_TRANSCRIPT_CHARACTERS) {
        fail('mai_transcript_too_large');
        return;
      }
      finalizedText = '';
      provisionalText = '';
      if (!head) return;
      onCompleted({
        turn: head.turn,
        transcript: rawTranscript,
        ...(eventId ? { eventId } : {}),
      });
    }
  };

  handshakeTimer = clock.setTimeout(() => {
    handshakeTimer = undefined;
    if (state === 'connecting' || state === 'configuring') {
      fail('mai_handshake_timeout');
    }
  }, handshakeTimeoutMs);
  handshakeTimer.unref?.();

  lifetimeTimer = clock.setTimeout(() => {
    lifetimeTimer = undefined;
    fail('mai_session_duration_limit');
  }, maxSessionDurationMs);
  lifetimeTimer.unref?.();

  signal?.addEventListener('abort', () => close('Parent session aborted'), { once: true });

  void (async () => {
    try {
      const tokenSignal = AbortSignal.any([combinedSignal, AbortSignal.timeout(TOKEN_TIMEOUT_MS)]);
      const token = await getToken(MAI_TRANSCRIPTION_SCOPE, tokenSignal);
      if (isStopped() || combinedSignal.aborted) return;
      const upstream = connect(token, combinedSignal);
      socket = upstream;
      upstream.on('message', handleMessage);
      upstream.once('error', () => fail('mai_socket_error'));
      upstream.once('close', () => {
        if (!isStopped()) {
          fail('mai_socket_closed');
        }
      });
    } catch {
      if (!isClosed()) fail('mai_startup_failed');
    }
  })();

  return {
    deploymentName,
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
        return true;
      }
      if (queuedAudioBytes + decodedBytes > MAX_QUEUED_AUDIO_BYTES) {
        fail('mai_audio_queue_overflow');
        return false;
      }
      queuedAudioBytes += decodedBytes;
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
      pendingCommits.push({ turn, committed: false });
      if (state === 'ready') {
        if (!sendFrame({ type: 'input_audio_buffer.commit' })) {
          fail('mai_commit_send_failed');
          return false;
        }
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
