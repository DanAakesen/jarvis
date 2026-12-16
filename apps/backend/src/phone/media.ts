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
  parseVoiceEvent,
  validPcm24Base64,
} from '../voice/realtime-protocol.js';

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
  const pendingInputs = new Map<string, string>();
  const pendingOutputs = new Map<string, string>();
  let syntheticInputSeq = 0;
  let syntheticOutputSeq = 0;
  let activeSyntheticInputId: string | undefined;
  let activeSyntheticOutputId: string | undefined;
  let activeResponseId: string | undefined;
  let responseCancelSentForId: string | undefined;
  let transcriptQueue = Promise.resolve();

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
  const end = (code: number, reason: string) => {
    if (closed) return;
    closed = true;
    flushPendingMap('dan', pendingInputs);
    flushPendingMap('jarvis', pendingOutputs);
    activeSyntheticInputId = undefined;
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
            ...(transcriptionModel ? { transcriptionModel } : {}),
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
          return;
        }
        if (event.type === 'conversation.item.input_audio_transcription.delta' && typeof event.delta === 'string') {
          const itemId = providerItemId(event.item_id) ??
            (activeSyntheticInputId ??= `phone_input_${access.sessionId}_${++syntheticInputSeq}`);
          if (savedUserItems.has(itemId)) return;
          pendingInputs.set(itemId, appendBounded(pendingInputs.get(itemId) ?? '', event.delta));
          return;
        }
        if (event.type === 'conversation.item.input_audio_transcription.completed') {
          const explicitId = providerItemId(event.item_id);
          const itemId = explicitId ??
            activeSyntheticInputId ?? `phone_input_${access.sessionId}_${++syntheticInputSeq}`;
          const buffered = pendingInputs.get(itemId) ?? '';
          pendingInputs.delete(itemId);
          if (!explicitId || activeSyntheticInputId === itemId) activeSyntheticInputId = undefined;
          const finalText = typeof event.transcript === 'string' && event.transcript.trim()
            ? event.transcript : buffered;
          saveTranscript('dan', itemId, finalText);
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
