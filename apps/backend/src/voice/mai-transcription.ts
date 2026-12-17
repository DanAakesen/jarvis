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
    resetPreCommit();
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
          rememberCompletedItemId(itemId);
          return;
        }
      } else {
        if (pendingCommits.length === 0) return;
        // MAI streaming emits item_id on delta/intermediate frames while input_audio_buffer.committed
        // and completed may omit item_id in strict FIFO commit order.
        matchIndex = pendingCommits.findIndex((entry) => entry.committed);
        if (matchIndex < 0) matchIndex = 0;
      }

      const [matched] = pendingCommits.splice(matchIndex, 1);
      if (!matched) return;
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
