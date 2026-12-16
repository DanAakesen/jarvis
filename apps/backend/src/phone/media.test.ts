import type { AddressInfo } from 'node:net';
import type { FastifyRequest } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { MAI_TRANSCRIBE_DEPLOYMENT } from '../voice/realtime-protocol.js';
import { bridgePhoneMedia } from './media.js';

interface StoredPhoneMessage {
  readonly sessionId: string;
  readonly role: 'dan' | 'jarvis';
  readonly text: string;
  readonly model: string | null;
  readonly sourceItemId?: string;
}

async function waitFor(check: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw new Error('Timed out waiting for phone media condition');
}

async function createSocketPair(): Promise<{
  readonly server: WebSocketServer;
  readonly client: WebSocket;
  readonly peer: WebSocket;
  readonly url: string;
}> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>(resolve => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  const url = `ws://127.0.0.1:${port}`;
  const peerPromise = new Promise<WebSocket>(resolve => server.once('connection', resolve));
  const client = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    client.once('open', resolve);
    client.once('error', reject);
  });
  const peer = await peerPromise;
  return { server, client, peer, url };
}

describe('bridgePhoneMedia', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function startBridge(transcriptionModel = MAI_TRANSCRIBE_DEPLOYMENT) {
    const acs = await createSocketPair();
    const upstreamServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>(resolve => upstreamServer.once('listening', resolve));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    const upstreamUrl = `ws://127.0.0.1:${upstreamPort}`;

    const maiServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>(resolve => maiServer.once('listening', resolve));
    const maiPort = (maiServer.address() as AddressInfo).port;
    const maiUrl = `ws://127.0.0.1:${maiPort}`;

    const upstreamReceived: Array<Record<string, unknown>> = [];
    const maiReceived: Array<Record<string, unknown>> = [];
    const acsReceived: Array<Record<string, unknown>> = [];
    const messages: StoredPhoneMessage[] = [];
    const transcriptionUsage: Array<{ model: string; audioSeconds: number; eventId: string }> = [];

    acs.client.on('message', raw => {
      acsReceived.push(JSON.parse(raw.toString('utf8')) as Record<string, unknown>);
    });

    const upstreamPeerPromise = new Promise<WebSocket>(resolve => {
      upstreamServer.once('connection', socket => {
        socket.on('message', raw => {
          upstreamReceived.push(JSON.parse(raw.toString('utf8')) as Record<string, unknown>);
        });
        resolve(socket);
      });
    });

    const maiPeerPromise = new Promise<WebSocket>(resolve => {
      maiServer.once('connection', socket => {
        socket.on('message', raw => {
          const frame = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
          maiReceived.push(frame);
          if (frame.type === 'session.update') {
            socket.send(JSON.stringify({ type: 'session.updated', session: frame.session }));
          }
        });
        socket.send(JSON.stringify({ type: 'session.created', session: { id: 'mai_phone_1' } }));
        resolve(socket);
      });
    });

    const request = {
      log: { warn: vi.fn() },
      server: {
        conversationStore: {
          addMessage: vi.fn(async (input: StoredPhoneMessage) => {
            messages.push(input);
            return { id: `msg_${messages.length}`, ...input };
          }),
        },
        usageStore: {
          recordAudioTranscriptionUsage: vi.fn(async (input: { model: string; audioSeconds: number; eventId: string }) => {
            transcriptionUsage.push(input);
          }),
        },
      },
    } as unknown as FastifyRequest;

    const stop = bridgePhoneMedia({
      access: { sessionId: 'phone-session-1' },
      browser: acs.peer,
      request,
      getToken: async () => 'test-token',
      connect: () => new WebSocket(upstreamUrl),
      connectTranscription: () => new WebSocket(maiUrl),
      transcriptionModel,
    });

    cleanups.push(async () => {
      stop();
      acs.client.terminate();
      acs.peer.terminate();
      await new Promise<void>(resolve => acs.server.close(() => resolve()));
      await new Promise<void>(resolve => upstreamServer.close(() => resolve()));
      await new Promise<void>(resolve => maiServer.close(() => resolve()));
    });

    const [upstreamPeer, maiPeer] = await Promise.all([upstreamPeerPromise, maiPeerPromise]);
    await waitFor(() => upstreamPeer.readyState === WebSocket.OPEN && maiPeer.readyState === WebSocket.OPEN);

    return { acs, upstreamPeer, upstreamReceived, maiPeer, maiReceived, acsReceived, messages, transcriptionUsage, stop };
  }

  it('omits GA OpenAI input transcription on Realtime and configures separate MAI-Transcribe-2-Streaming session', async () => {
    const { upstreamPeer, upstreamReceived, maiReceived } = await startBridge(MAI_TRANSCRIBE_DEPLOYMENT);

    upstreamPeer.send(JSON.stringify({ type: 'session.created', session: { id: 'sess_1' } }));
    await waitFor(() => upstreamReceived.some(e => e.type === 'session.update'));
    await waitFor(() => maiReceived.some(e => e.type === 'session.update'));

    const update = upstreamReceived.find(e => e.type === 'session.update');
    const session = update?.session as Record<string, unknown>;
    const audio = session?.audio as Record<string, unknown>;
    const input = audio?.input as Record<string, unknown>;
    expect(input).not.toHaveProperty('transcription');
    expect(session.tools).toEqual([]);

    const maiUpdate = maiReceived.find(e => e.type === 'session.update');
    expect(maiUpdate).toMatchObject({
      type: 'session.update',
      session: {
        type: 'transcription',
        audio: {
          input: {
            format: { type: 'audio/pcm', rate: 24000 },
            transcription: { model: MAI_TRANSCRIBE_DEPLOYMENT, language: null },
            turn_detection: null,
            noise_reduction: null,
          },
        },
      },
    });
  });

  it('shares ACS PCM to MAI, commits explicitly on Realtime commit, deduplicates transcripts across pauses, flushes output, and meters streamed audio', async () => {
    const { acs, upstreamPeer, maiPeer, maiReceived, messages, transcriptionUsage, stop } = await startBridge();

    upstreamPeer.send(JSON.stringify({ type: 'session.created', session: { id: 'sess_2' } }));
    upstreamPeer.send(JSON.stringify({
      type: 'session.updated',
      session: {
        audio: {
          input: { format: { type: 'audio/pcm', rate: 24000 } },
          output: { format: { type: 'audio/pcm', rate: 24000 } },
        },
      },
    }));
    await waitFor(() => maiReceived.some(e => e.type === 'session.update'));

    // ACS sends AudioMetadata followed by 24 kHz mono PCM16 AudioData -> forwarded to both Realtime and MAI.
    acs.client.send(JSON.stringify({
      kind: 'AudioMetadata',
      audioMetadata: { encoding: 'PCM', sampleRate: 24000, channels: 1 },
    }));
    const pcmChunk = Buffer.alloc(4800, 3).toString('base64');
    acs.client.send(JSON.stringify({ kind: 'AudioData', audioData: { data: pcmChunk } }));
    await waitFor(() => maiReceived.some(e => e.type === 'input_audio_buffer.append'));

    // Realtime semantic_vad commits the turn -> MAI receives one explicit input_audio_buffer.commit.
    upstreamPeer.send(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'item_dan_1' }));
    await waitFor(() => maiReceived.some(e => e.type === 'input_audio_buffer.commit'));

    // MAI sends deltas + provisional intermediate + completion (independent MAI item_id) separated by pauses.
    maiPeer.send(JSON.stringify({
      type: 'conversation.item.input_audio_transcription.delta',
      delta: 'Hej ',
    }));
    maiPeer.send(JSON.stringify({
      type: 'conversation.item.input_audio_transcription.intermediate',
      delta: 'Jar',
    }));
    await new Promise(resolve => setTimeout(resolve, 650));
    maiPeer.send(JSON.stringify({
      type: 'conversation.item.input_audio_transcription.delta',
      delta: 'Jarvis',
    }));
    expect(messages).toHaveLength(0);

    maiPeer.send(JSON.stringify({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'mai_independent_phone_1',
      transcript: 'Hej Jarvis',
    }));
    // Extra completed with no pending commit is ignored (no duplicate row).
    maiPeer.send(JSON.stringify({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'mai_independent_phone_1',
      transcript: 'Hej Jarvis',
    }));

    // Output deltas separated by >600ms for the same item_id must stay buffered until close/done.
    upstreamPeer.send(JSON.stringify({
      type: 'response.output_audio_transcript.delta',
      item_id: 'item_jarvis_1',
      delta: 'Hej Dan, ',
    }));
    await new Promise(resolve => setTimeout(resolve, 650));
    upstreamPeer.send(JSON.stringify({
      type: 'response.output_audio_transcript.delta',
      item_id: 'item_jarvis_1',
      delta: 'jeg er her.',
    }));
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(messages.filter(m => m.role === 'jarvis')).toHaveLength(0);

    // Ending the session flushes the pending assistant transcript once and meters streamed audio seconds.
    stop();
    await waitFor(() => messages.length === 2 && transcriptionUsage.length === 1);

    expect(messages).toEqual([
      {
        sessionId: 'phone-session-1',
        role: 'dan',
        text: 'Hej Jarvis',
        model: null,
        sourceItemId: 'item_dan_1',
      },
      {
        sessionId: 'phone-session-1',
        role: 'jarvis',
        text: 'Hej Dan, jeg er her.',
        model: 'gpt-realtime-2.1',
      },
    ]);
    expect(transcriptionUsage[0]).toMatchObject({ model: MAI_TRANSCRIBE_DEPLOYMENT });
    expect(transcriptionUsage[0]!.audioSeconds).toBeCloseTo(0.1, 4);
  });

  it('sends ACS StopAudio and guarded single response.cancel on barge-in, tolerating response_cancel_not_active', async () => {
    const { acs, upstreamPeer, upstreamReceived, acsReceived } = await startBridge();

    upstreamPeer.send(JSON.stringify({ type: 'session.created', session: { id: 'sess_3' } }));
    upstreamPeer.send(JSON.stringify({
      type: 'session.updated',
      session: {
        audio: {
          input: { format: { type: 'audio/pcm', rate: 24000 } },
          output: { format: { type: 'audio/pcm', rate: 24000 } },
        },
      },
    }));
    upstreamPeer.send(JSON.stringify({ type: 'response.created', response: { id: 'resp_1' } }));

    // Two speech_started events for the same active response must emit StopAudio and only one response.cancel.
    upstreamPeer.send(JSON.stringify({ type: 'input_audio_buffer.speech_started' }));
    upstreamPeer.send(JSON.stringify({ type: 'input_audio_buffer.speech_started' }));
    await waitFor(() => acsReceived.filter(e => String(e.kind).toLowerCase() === 'stopaudio').length === 2);
    await waitFor(() => upstreamReceived.filter(e => e.type === 'response.cancel').length === 1);

    // Provider returning response_cancel_not_active must not tear down the call socket.
    upstreamPeer.send(JSON.stringify({
      type: 'error',
      error: { code: 'response_cancel_not_active', message: 'No active response' },
    }));
    await new Promise(resolve => setTimeout(resolve, 60));

    expect(upstreamReceived.filter(e => e.type === 'response.cancel')).toHaveLength(1);
    expect(acs.client.readyState).toBe(WebSocket.OPEN);
    expect(upstreamPeer.readyState).toBe(WebSocket.OPEN);
  });
});
