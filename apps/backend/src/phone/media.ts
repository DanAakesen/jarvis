import {
  createOutboundAudioData,
  createOutboundStopAudioData,
} from '@azure/communication-call-automation';
import WebSocket, { type RawData } from 'ws';
import type { FastifyRequest } from 'fastify';
import {
  buildRealtimeSessionUpdate,
  FOUNDRY_VOICE_SCOPE,
  GPT_REALTIME_DEPLOYMENT,
  isCompatibleRealtimeSessionFormat,
  MAI_TRANSCRIBE_DEPLOYMENT,
  parseVoiceEvent,
  RealtimeUsageTracker,
  validPcm24Base64,
  type VoiceConnectionFactory,
} from '../voice/realtime-protocol.js';
import {
  createMaiTranscriptionClient,
  type MaiTranscriptionClient,
} from '../voice/mai-transcription.js';
import { maiProviderErrorLogFields } from '../voice/mai-error-classification.js';

const MAX_MEDIA_MESSAGE_BYTES = 1_048_576;
const MAX_PCM_BYTES = 512_000;
const MAX_TRANSCRIPT_CHARACTERS = 20_000;
const MAX_TRANSCRIPTS = 1_000;
const VALID_ITEM_ID = /^[A-Za-z0-9_-]{1,128}$/u;

export interface PhoneMediaSession {
  readonly sessionId: string;
}

export interface PhoneMediaRelayOptions {
  readonly access: PhoneMediaSession;
  readonly browser: WebSocket;
  readonly request: FastifyRequest;
  readonly getToken: (scope: string, signal: AbortSignal) => Promise<string>;
  readonly connect: (token: string, signal: AbortSignal, agentSessionId?: string) => WebSocket;
  readonly connectTranscription?: VoiceConnectionFactory;
  readonly transcriptionModel?: string;
}

function size(data: RawData): number {
  if (Array.isArray(data)) return data.reduce((total, part) => total + part.byteLength, 0);
  return data.byteLength;
}

function text(data: RawData): string | undefined {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  return Buffer.isBuffer(data) ? data.toString('utf8') : undefined;
}

function close(socket: WebSocket, code: number, reason: string): void {
  if (socket.readyState === WebSocket.OPEN) socket.close(code, reason);
  else if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
}

function getAudioData(data: RawData, binary: boolean): string | undefined {
  if (binary || size(data) > MAX_MEDIA_MESSAGE_BYTES) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(text(data) ?? '') as unknown; }
  catch { return undefined; }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const event = parsed as Record<string, unknown>;
  if (event.kind !== 'AudioData' || event.audioData === null ||
      typeof event.audioData !== 'object' || Array.isArray(event.audioData)) return undefined;
  const audio = (event.audioData as Record<string, unknown>).data;
  return validPcm24Base64(audio, MAX_PCM_BYTES) ? audio : undefined;
}

function providerItemId(value: unknown): string | undefined {
  return typeof value === 'string' && VALID_ITEM_ID.test(value) ? value : undefined;
}

function appendBounded(current: string, delta: string): string {
  if (!delta || current.length >= MAX_TRANSCRIPT_CHARACTERS) return current;
  return (current + delta).slice(0, MAX_TRANSCRIPT_CHARACTERS);
}

export function bridgePhoneMedia({
  access,
  browser,
  request,
  getToken,
  connect,
  connectTranscription,
  transcriptionModel,
}: PhoneMediaRelayOptions): () => void {
  const controller = new AbortController();
  let upstream: WebSocket | undefined;
  let closed = false;
  let audioReady = false;
  let upstreamReady = false;
  let queuedAudioBytes = 0;
  const queuedAudio: string[] = [];
  const savedUserItems = new Set<string>();
  const savedAssistantItems = new Set<string>();
  interface PhoneInputTurn {
    itemId: string;
    text: string;
    committed: boolean;
    failed: boolean;
  }
  const openInputTurns = new Set<PhoneInputTurn>();
  const pendingOutputs = new Map<string, string>();
  const providerUsage = new RealtimeUsageTracker();
  let syntheticInputSeq = 0;
  let syntheticOutputSeq = 0;
  let maiUsageSeq = 0;
  let activeInputTurn: PhoneInputTurn | undefined;
  let activeSyntheticOutputId: string | undefined;
  let activeResponseId: string | undefined;
  let responseCancelSentForId: string | undefined;
  let transcriptQueue = Promise.resolve();
  const effectiveTranscriptionModel = transcriptionModel === undefined
    ? MAI_TRANSCRIBE_DEPLOYMENT
    : (transcriptionModel.trim() || undefined);

  const sendUpstream = (event: unknown) => {
    if (upstream?.readyState === WebSocket.OPEN) upstream.send(JSON.stringify(event));
  };
  const saveTranscript = (role: 'dan' | 'jarvis', itemId: unknown, transcript: unknown) => {
    if (typeof itemId !== 'string' || !VALID_ITEM_ID.test(itemId) ||
        typeof transcript !== 'string' || !transcript.trim() ||
        transcript.length > MAX_TRANSCRIPT_CHARACTERS) return;
    const saved = role === 'dan' ? savedUserItems : savedAssistantItems;
    if (saved.has(itemId) || saved.size >= MAX_TRANSCRIPTS) return;
    saved.add(itemId);
    transcriptQueue = transcriptQueue.then(async () => {
      const store = request.server.conversationStore;
      if (!store) throw new Error('Phone conversation storage unavailable');
      const message = await store.addMessage({
        sessionId: access.sessionId,
        role,
        text: transcript.trim(),
        model: role === 'jarvis' ? GPT_REALTIME_DEPLOYMENT : null,
        ...(role === 'dan' ? { sourceItemId: itemId } : {}),
      });
      if (!message) throw new Error('Phone transcript was not stored');
    }).catch(() => {
      request.log.warn('phone.transcript_persistence_failed');
      end(1011, 'Phone session storage unavailable');
    });
  };
  const flushPendingMap = (role: 'dan' | 'jarvis', pending: Map<string, string>) => {
    for (const [itemId, buffered] of pending.entries()) {
      pending.delete(itemId);
      saveTranscript(role, itemId, buffered);
    }
  };
  let maiTranscription: MaiTranscriptionClient<PhoneInputTurn> | undefined;
  const recordMaiAudioUsage = () => {
    if (!maiTranscription || !effectiveTranscriptionModel) return;
    const audioSeconds = maiTranscription.takeUnmeteredAudioSeconds();
    if (audioSeconds <= 0) return;
    const usageStore = request.server.usageStore;
    if (!usageStore?.recordAudioTranscriptionUsage) return;
    void usageStore.recordAudioTranscriptionUsage({
      model: effectiveTranscriptionModel,
      audioSeconds,
      eventId: `phone_mai:${access.sessionId}:${++maiUsageSeq}`,
    }).catch(() => {
      request.log.warn('phone.mai_usage_recording_failed');
    });
  };
  const nextPhoneInputId = () => `phone_input_${access.sessionId}_${++syntheticInputSeq}`;
  const createInputTurn = (itemId = nextPhoneInputId()): PhoneInputTurn => {
    const turn: PhoneInputTurn = { itemId, text: '', committed: false, failed: false };
    openInputTurns.add(turn);
    activeInputTurn = turn;
    return turn;
  };
  const flushOpenInputTurns = () => {
    for (const turn of [...openInputTurns]) {
      openInputTurns.delete(turn);
      if (!turn.failed && !turn.committed) saveTranscript('dan', turn.itemId, turn.text);
    }
    activeInputTurn = undefined;
  };
  if (connectTranscription && effectiveTranscriptionModel) {
    maiTranscription = createMaiTranscriptionClient<PhoneInputTurn>({
      getToken,
      connect: connectTranscription,
      deploymentName: effectiveTranscriptionModel,
      signal: controller.signal,
      getActiveTurn: () => (
        activeInputTurn && !activeInputTurn.committed && !activeInputTurn.failed
          ? activeInputTurn
          : undefined
      ),
      onDelta: ({ turn, finalizedText }) => {
        if (closed) return;
        const target = turn ?? (
          activeInputTurn && !activeInputTurn.committed && !activeInputTurn.failed
            ? activeInputTurn
            : createInputTurn()
        );
        if (target.failed || savedUserItems.has(target.itemId)) return;
        target.text = finalizedText.slice(0, MAX_TRANSCRIPT_CHARACTERS);
      },
      onCompleted: ({ turn, transcript }) => {
        if (closed || turn.failed) return;
        recordMaiAudioUsage();
        openInputTurns.delete(turn);
        if (activeInputTurn === turn) activeInputTurn = undefined;
        const finalText = transcript.trim() ? transcript : turn.text;
        saveTranscript('dan', turn.itemId, finalText);
      },
      onFailed: ({ reason, pendingTurns, diagnostics }) => {
        recordMaiAudioUsage();
        request.log.warn({
          stage: diagnostics.stage,
          cause: reason,
          ...(diagnostics.httpStatus !== undefined ? { httpStatus: diagnostics.httpStatus } : {}),
          ...(diagnostics.closeCode !== undefined ? { closeCode: diagnostics.closeCode } : {}),
          ...maiProviderErrorLogFields(diagnostics.providerError),
          attempts: diagnostics.attempts,
          elapsedMs: diagnostics.elapsedMs,
          sessionCreated: diagnostics.sessionCreated,
          sessionUpdated: diagnostics.sessionUpdated,
          audioSent: diagnostics.audioSent,
          retryable: diagnostics.retryable,
          appendsSent: diagnostics.appendsSent,
          commitsSent: diagnostics.commitsSent,
          finalsReceived: diagnostics.finalsReceived,
          finalsUnmatched: diagnostics.finalsUnmatched,
        }, 'phone.mai_transcription_failed');
        for (const turn of pendingTurns) {
          turn.failed = true;
          openInputTurns.delete(turn);
        }
        if (activeInputTurn) {
          activeInputTurn.failed = true;
          openInputTurns.delete(activeInputTurn);
          activeInputTurn = undefined;
        }
      },
    });
  }
  const end = (code: number, reason: string) => {
    if (closed) return;
    closed = true;
    recordMaiAudioUsage();
    maiTranscription?.close(reason);
    flushOpenInputTurns();
    flushPendingMap('jarvis', pendingOutputs);
    activeSyntheticOutputId = undefined;
    activeResponseId = undefined;
    responseCancelSentForId = undefined;
    controller.abort();
    if (upstream) close(upstream, code, reason);
    close(browser, code, reason);
  };

  browser.on('message', (data, binary) => {
    if (closed || size(data) > MAX_MEDIA_MESSAGE_BYTES) {
      end(1009, 'Phone media message too large');
      return;
    }
    let event: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(text(data) ?? '');
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
      event = parsed as Record<string, unknown>;
    } catch {
      end(1008, 'Invalid phone media data');
      return;
    }
    if (event.kind === 'AudioMetadata') {
      const metadata = event.audioMetadata;
      if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata) ||
          (metadata as Record<string, unknown>).encoding?.toString().toLowerCase() !== 'pcm' ||
          (metadata as Record<string, unknown>).sampleRate !== 24000 ||
          (metadata as Record<string, unknown>).channels !== 1) {
        end(1008, 'Unsupported phone audio format');
        return;
      }
      audioReady = true;
      return;
    }
    if (event.kind === 'AudioData') {
      const audio = getAudioData(data, binary);
      if (!audio || !audioReady) {
        end(1008, 'Invalid phone audio');
        return;
      }
      maiTranscription?.appendAudio(audio);
      if (upstreamReady) {
        sendUpstream({ type: 'input_audio_buffer.append', audio });
      } else {
        queuedAudioBytes += Buffer.byteLength(audio, 'base64');
        if (queuedAudioBytes > MAX_PCM_BYTES) {
          end(1009, 'Phone audio queue is full');
          return;
        }
        queuedAudio.push(audio);
      }
      return;
    }
    if (event.kind === 'DtmfData' || event.kind === 'StopAudio') return;
    end(1008, 'Unsupported phone media event');
  });
  browser.once('close', () => end(1000, 'Phone call disconnected'));
  browser.once('error', () => end(1011, 'Phone media connection failed'));

  void (async () => {
    try {
      const token = await getToken(FOUNDRY_VOICE_SCOPE, controller.signal);
      if (closed) return;
      upstream = connect(token, controller.signal, `phone_${access.sessionId}`);
      upstream.on('message', (data, binary) => {
        if (closed || size(data) > MAX_MEDIA_MESSAGE_BYTES) {
          end(1009, 'Voice response too large');
          return;
        }
        const event = parseVoiceEvent(data as Buffer, binary);
        if (!event || typeof event.type !== 'string') return;
        if (event.type === 'session.created') {
          sendUpstream(buildRealtimeSessionUpdate({
            language: 'en',
            windowsControlAvailable: false,
            phoneMode: true,
          }));
          return;
        }
        if (event.type === 'session.updated') {
          if (!isCompatibleRealtimeSessionFormat(event)) {
            end(1011, 'Voice audio format conflicted with the provisioned format');
            return;
          }
          if (!upstreamReady) {
            upstreamReady = true;
            for (const audio of queuedAudio.splice(0)) {
              queuedAudioBytes -= Buffer.byteLength(audio, 'base64');
              sendUpstream({ type: 'input_audio_buffer.append', audio });
            }
          }
          return;
        }
        if (event.type === 'response.created') {
          const response = typeof event.response === 'object' && event.response !== null && !Array.isArray(event.response)
            ? event.response as Record<string, unknown> : undefined;
          activeResponseId = typeof response?.id === 'string' && response.id ? response.id : undefined;
          responseCancelSentForId = undefined;
          return;
        }
        if (event.type === 'input_audio_buffer.speech_started') {
          if (browser.readyState === WebSocket.OPEN) {
            browser.send(createOutboundStopAudioData());
          }
          if (activeResponseId && responseCancelSentForId !== activeResponseId) {
            responseCancelSentForId = activeResponseId;
            sendUpstream({ type: 'response.cancel' });
          }
          if (!activeInputTurn || activeInputTurn.committed || activeInputTurn.failed) {
            createInputTurn();
          }
          return;
        }
        if (event.type === 'input_audio_buffer.committed') {
          const explicitId = providerItemId(event.item_id);
          const turn = activeInputTurn && !activeInputTurn.committed && !activeInputTurn.failed
            ? activeInputTurn
            : createInputTurn(explicitId);
          if (explicitId) turn.itemId = explicitId;
          turn.committed = true;
          if (activeInputTurn === turn) activeInputTurn = undefined;
          const committedToMai = maiTranscription?.commitTurn(turn) ?? false;
          if (!committedToMai) {
            turn.failed = true;
            openInputTurns.delete(turn);
          }
          return;
        }
        if (event.type === 'response.output_audio_transcript.delta' && typeof event.delta === 'string') {
          const itemId = providerItemId(event.item_id) ??
            (activeSyntheticOutputId ??= `phone_output_${access.sessionId}_${++syntheticOutputSeq}`);
          if (savedAssistantItems.has(itemId)) return;
          pendingOutputs.set(itemId, appendBounded(pendingOutputs.get(itemId) ?? '', event.delta));
          return;
        }
        if (event.type === 'response.output_audio_transcript.done') {
          const explicitId = providerItemId(event.item_id);
          const itemId = explicitId ??
            activeSyntheticOutputId ?? `phone_output_${access.sessionId}_${++syntheticOutputSeq}`;
          const buffered = pendingOutputs.get(itemId) ?? '';
          pendingOutputs.delete(itemId);
          if (!explicitId || activeSyntheticOutputId === itemId) activeSyntheticOutputId = undefined;
          const finalText = typeof event.transcript === 'string' && event.transcript.trim()
            ? event.transcript : buffered;
          saveTranscript('jarvis', itemId, finalText);
          return;
        }
        if (event.type === 'response.done' || event.type === 'response.cancelled') {
          if (event.type === 'response.done') {
            const usage = providerUsage.acceptResponseDone(event);
            const usageStore = request.server.usageStore;
            if (usage && usageStore?.recordFoundryUsage) {
              void usageStore.recordFoundryUsage({
                role: 'voice',
                model: GPT_REALTIME_DEPLOYMENT,
                inputTokens: usage.inputTokens,
                outputTokens: usage.outputTokens,
                breakdown: usage.breakdown,
                eventId: `phone_rt:${access.sessionId}:${usage.eventId}`,
              }).catch(() => {
                request.log.warn('phone.usage_recording_failed');
              });
            }
          }
          activeResponseId = undefined;
          responseCancelSentForId = undefined;
          flushPendingMap('jarvis', pendingOutputs);
          activeSyntheticOutputId = undefined;
          return;
        }
        if (event.type === 'response.output_audio.delta' &&
            validPcm24Base64(event.delta, MAX_PCM_BYTES) && browser.readyState === WebSocket.OPEN) {
          browser.send(createOutboundAudioData(event.delta));
          return;
        }
        if (event.type === 'response.function_call_arguments.done') {
          end(1011, 'Phone tool execution is unavailable');
          return;
        }
        if (event.type === 'error') {
          const body = typeof event.error === 'object' && event.error !== null && !Array.isArray(event.error)
            ? event.error as Record<string, unknown> : event;
          if (body.code === 'response_cancel_not_active') {
            activeResponseId = undefined;
            responseCancelSentForId = undefined;
            return;
          }
          end(1011, 'Voice session failed');
        }
      });
      upstream.once('error', () => {
        if (closed) return;
        request.log.warn('phone.voice_connection_failed');
        end(1011, 'Voice connection failed');
      });
      upstream.once('close', () => end(1011, 'Voice connection closed'));
    } catch {
      if (closed) return;
      request.log.warn('phone.voice_connection_failed');
      end(1011, 'Voice connection failed');
    }
  })();
  return () => end(1000, 'Phone session ended');
}
