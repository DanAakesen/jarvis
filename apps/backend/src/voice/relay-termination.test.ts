import { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import type { ConversationAgentInput } from '../core/chat-agent.js';
import type { ConversationMessage, ConversationStore } from '../core/conversation-store.js';
import { createLogger } from '../logging.js';
import type { PiVoiceAgent } from './pi-voice.js';
import { createVoiceRelayModule, VOICE_SUBPROTOCOL } from './relay.js';

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const cleanups: Array<() => Promise<void>> = [];
const sleep = (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds));

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(cleanup => cleanup()));
});

async function until(check: () => boolean, label: string, attempts = 200) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (check()) return;
    await sleep(5);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function attachRealtimeHandshake(
  socket: WebSocket,
  onEvent?: (event: Record<string, unknown>) => void,
) {
  socket.on('message', (data) => {
    const event = JSON.parse(data.toString()) as Record<string, unknown>;
    onEvent?.(event);
    if (event.type === 'session.update') {
      socket.send(JSON.stringify({
        type: 'session.updated',
        event_id: `updated-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
        session: {
          id: 'rt-session',
          audio: {
            input: { format: { type: 'audio/pcm', rate: 24_000 } },
            output: { format: { type: 'audio/pcm', rate: 24_000 }, voice: 'marin' },
          },
        },
      }));
    }
  });
  socket.send(JSON.stringify({
    type: 'session.created',
    event_id: 'created-1',
    session: { id: 'rt-session' },
  }));
}

describe('GA GPT-Realtime 2.1 graceful termination and startup lifecycle', () => {
  it('starts audio without waiting for proactive context and refreshes at the ask_jarvis turn boundary', async () => {
    const upstream = new WebSocketServer({ port: 0 });
    const sockets: WebSocket[] = [];
    upstream.on('connection', (socket) => {
      sockets.push(socket);
      attachRealtimeHandshake(socket);
    });
    await new Promise<void>(resolve => upstream.once('listening', resolve));
    const upstreamUrl = `ws://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

    const maiUpstream = new WebSocketServer({ port: 0 });
    const maiSockets: WebSocket[] = [];
    const maiEvents: Record<string, unknown>[] = [];
    maiUpstream.on('connection', (socket) => {
      maiSockets.push(socket);
      socket.on('message', (data) => {
        const event = JSON.parse(data.toString()) as Record<string, unknown>;
        maiEvents.push(event);
        if (event.type === 'session.update') {
          socket.send(JSON.stringify({ type: 'session.updated', session: event.session }));
        }
      });
      socket.send(JSON.stringify({ type: 'session.created', session: { id: 'mai-term-1' } }));
    });
    await new Promise<void>(resolve => maiUpstream.once('listening', resolve));
    const maiUpstreamUrl = `ws://127.0.0.1:${(maiUpstream.address() as AddressInfo).port}`;
    const inputs: ConversationAgentInput[] = [];
    const logs: string[] = [];
    const startupRead = Promise.withResolvers<string>();
    let reads = 0;
    const store = {
      createSession: async () => ({
        id: '7', channel: 'voice', language: 'en', startedAt: new Date(), endedAt: null,
      }),
      endSession: async () => true,
      addMessage: async (input: { sessionId: string; role: string; text: string; model: string | null }) => ({
        id: '1',
        sessionId: input.sessionId,
        role: input.role,
        text: input.text,
        model: input.model,
        at: new Date(),
      } as ConversationMessage),
    } as unknown as ConversationStore;
    const app = buildApp(
      config,
      createLogger({ logLevel: 'info' }, undefined, new Writable({
        write(chunk: Buffer, _encoding, done) { logs.push(chunk.toString()); done(); },
      })),
      {
        auth: async () => ({
          objectId: config.auth.ownerObjectId,
          tenantId: config.auth.tenantId,
          displayName: 'Dan',
        }),
        conversationStore: store,
        proactiveConversationContext: {
          async read() {
            reads += 1;
            return reads === 1 ? startupRead.promise : 'Latest suggestion and evidence.';
          },
          async select() { return true; },
          subscribe() { return () => {}; },
        },
        piAgent: {
          warm: async () => undefined,
          async *stream(input) {
            inputs.push(input);
            yield 'Noted.';
          },
        },
        modules: [createVoiceRelayModule({
          getToken: async () => 'token',
          connect: () => new WebSocket(upstreamUrl),
          connectTranscription: () => new WebSocket(maiUpstreamUrl),
        })],
      },
    );
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as AddressInfo).port;
    const browser = new WebSocket(
      `ws://127.0.0.1:${port}/voice`,
      [VOICE_SUBPROTOCOL, 'jarvis.auth.aaa.bbb.ccc'],
    );
    const received: Record<string, unknown>[] = [];
    browser.on('message', data => received.push(JSON.parse(data.toString()) as Record<string, unknown>));
    cleanups.push(async () => {
      browser.terminate();
      await app.close();
      for (const socket of sockets) socket.terminate();
      for (const socket of maiSockets) socket.terminate();
      upstream.close();
      maiUpstream.close();
    });
    await until(
      () => received.some(event => event.type === 'jarvis.session.ready') &&
        reads >= 1 && sockets.length === 1 && maiSockets.length === 1,
      'voice ready and initial proactive read',
    );
    expect(logs.some(line => line.includes('"msg":"voice.proactive_context_unavailable"'))).toBe(false);
    await until(
      () => logs.some(line => line.includes('"msg":"voice.proactive_context_unavailable"')),
      'slow proactive context to be logged',
      600,
    );
    startupRead.resolve('Earlier suggestion.');
    browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    browser.send(JSON.stringify({
      type: 'jarvis.voice.input_audio.append',
      audio: Buffer.alloc(320, 7).toString('base64'),
    }));
    await until(() => maiEvents.some(e => e.type === 'input_audio_buffer.append'), 'MAI received audio');
    sockets[0]!.send(JSON.stringify({
      type: 'input_audio_buffer.committed',
      event_id: 'commit-1',
      item_id: 'item-1',
    }));
    await until(() => maiEvents.some(e => e.type === 'input_audio_buffer.commit'), 'MAI received commit');
    maiSockets[0]!.send(JSON.stringify({
      type: 'conversation.item.input_audio_transcription.completed',
      event_id: 'input-1',
      item_id: 'item-1',
      transcript: 'Do that',
    }));
    sockets[0]!.send(JSON.stringify({ type: 'response.created', response: { id: 'resp-do-that' } }));
    sockets[0]!.send(JSON.stringify({
      type: 'response.done',
      event_id: 'call-1',
      response: {
        id: 'resp-do-that',
        status: 'completed',
        output: [{
          type: 'function_call',
          status: 'completed',
          call_id: 'call_do_that',
          name: 'ask_jarvis',
          arguments: JSON.stringify({ request: 'Do that' }),
        }],
      },
    }));
    await until(() => inputs.length === 1, 'ask_jarvis PI turn', 600);
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(inputs[0]).toMatchObject({
      text: 'Do that',
      channel: 'voice',
      proactiveContext: 'Latest suggestion and evidence.',
    });
  });

  it('finalizes cleanly on client End, persists token usage from response.done, and acknowledges jarvis.session.ended', async () => {
    const upstream = new WebSocketServer({ port: 0 });
    const upstreamEvents: Record<string, unknown>[] = [];
    const sockets: WebSocket[] = [];
    upstream.on('connection', (socket) => {
      sockets.push(socket);
      attachRealtimeHandshake(socket, (event) => upstreamEvents.push(event));
    });
    await new Promise<void>(resolve => upstream.once('listening', resolve));
    const upstreamUrl = `ws://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    let endedUsage: { providerVoiceSeconds?: number; allowWallClockFallback: boolean } | undefined;
    const recordedUsage: Array<Record<string, unknown>> = [];
    const store = {
      createSession: async () => ({
        id: '7', channel: 'voice', language: 'en', startedAt: new Date(), endedAt: null,
      }),
      endSession: async (
        _sessionId: string,
        usage?: { providerVoiceSeconds?: number; allowWallClockFallback: boolean },
      ) => {
        endedUsage = usage;
        return true;
      },
      addMessage: async (input: { sessionId: string; role: string; text: string; model: string | null }) => ({
        id: 'msg-1',
        sessionId: input.sessionId,
        role: input.role,
        text: input.text,
        model: input.model,
        at: new Date(),
      } as ConversationMessage),
    } as unknown as ConversationStore;
    const agent: PiVoiceAgent = {
      warm: async () => undefined,
      async *stream() { yield 'unused'; },
    };
    const app = buildApp(
      config,
      createLogger({ ...config, logLevel: 'silent' } as typeof config),
      {
        auth: async () => ({
          objectId: config.auth.ownerObjectId,
          tenantId: config.auth.tenantId,
          displayName: 'Dan',
        }),
        conversationStore: store,
        usageStore: {
          recordFoundryUsage: async (entry) => { recordedUsage.push(entry as unknown as Record<string, unknown>); },
        } as never,
        piAgent: agent,
        modules: [createVoiceRelayModule({
          getToken: async () => 'token',
          connect: () => new WebSocket(upstreamUrl),
        })],
      },
    );
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as AddressInfo).port;
    const browser = new WebSocket(
      `ws://127.0.0.1:${port}/voice`,
      [VOICE_SUBPROTOCOL, 'jarvis.auth.aaa.bbb.ccc'],
    );
    const received: Record<string, unknown>[] = [];
    browser.on('message', data => received.push(JSON.parse(data.toString()) as Record<string, unknown>));
    cleanups.push(async () => {
      browser.terminate();
      await app.close();
      for (const socket of sockets) socket.terminate();
      upstream.close();
    });

    await until(
      () => received.some(event => event.type === 'jarvis.session.ready') && sockets.length === 1,
      'voice readiness',
    );
    sockets[0]!.send(JSON.stringify({
      type: 'response.done',
      event_id: 'done-1',
      response: {
        id: 'resp-1',
        status: 'completed',
        usage: { input_tokens: 150, output_tokens: 40 },
      },
    }));
    await until(() => recordedUsage.length === 1, 'realtime token usage recorded');
    expect(recordedUsage[0]).toMatchObject({
      role: 'voice',
      model: 'gpt-realtime-2.1',
      inputTokens: 150,
      outputTokens: 40,
    });
    browser.send(JSON.stringify({ type: 'jarvis.session.end' }));
    await until(
      () => received.some(event => event.type === 'jarvis.session.ended') && endedUsage !== undefined,
      'persisted final termination',
    );
    expect(endedUsage).toEqual({ allowWallClockFallback: true });
    expect(upstreamEvents.some(event => event.type === 'session.update')).toBe(true);
  });

  it('retries and does not invent wall-clock success when the provider disconnects unexpectedly', async () => {
    const upstream = new WebSocketServer({ port: 0 });
    const sockets: WebSocket[] = [];
    upstream.on('connection', (socket) => {
      sockets.push(socket);
      attachRealtimeHandshake(socket);
    });
    await new Promise<void>(resolve => upstream.once('listening', resolve));
    const upstreamUrl = `ws://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    let endedUsage: { providerVoiceSeconds?: number; allowWallClockFallback: boolean } | undefined;
    const store = {
      createSession: async () => ({
        id: '8', channel: 'voice', language: 'en', startedAt: new Date(), endedAt: null,
      }),
      endSession: async (
        _sessionId: string,
        usage?: { providerVoiceSeconds?: number; allowWallClockFallback: boolean },
      ) => {
        endedUsage = usage;
        return true;
      },
    } as unknown as ConversationStore;
    const app = buildApp(
      config,
      createLogger({ ...config, logLevel: 'silent' } as typeof config),
      {
        auth: async () => ({
          objectId: config.auth.ownerObjectId,
          tenantId: config.auth.tenantId,
          displayName: 'Dan',
        }),
        conversationStore: store,
        piAgent: { warm: async () => undefined, async *stream() { yield 'unused'; } },
        modules: [createVoiceRelayModule({
          getToken: async () => 'token',
          connect: () => new WebSocket(upstreamUrl),
          drainTimeoutMs: 20,
        })],
      },
    );
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as AddressInfo).port;
    const browser = new WebSocket(
      `ws://127.0.0.1:${port}/voice`,
      [VOICE_SUBPROTOCOL, 'jarvis.auth.aaa.bbb.ccc'],
    );
    const received: Record<string, unknown>[] = [];
    browser.on('message', data => received.push(JSON.parse(data.toString()) as Record<string, unknown>));
    cleanups.push(async () => {
      browser.terminate();
      await app.close();
      for (const socket of sockets) socket.terminate();
      upstream.close();
    });
    await until(
      () => received.some(event => event.type === 'jarvis.session.ready') && sockets.length === 1,
      'voice readiness',
    );
    sockets[0]!.close(1011, 'upstream drop');
    await until(
      () => endedUsage !== undefined &&
        received.some(event => event.type === 'jarvis.session.failed' && event.retryable === true),
      'retryable close on unexpected upstream drop',
    );
    expect(received.some(event => event.type === 'jarvis.session.ended')).toBe(false);
    expect(received).toContainEqual(expect.objectContaining({
      type: 'jarvis.voice.activity',
      state: 'reconnecting',
    }));
    expect(endedUsage).toEqual({ allowWallClockFallback: false });
  });

  it('fails a connecting End without inventing wall-clock usage', async () => {
    const upstream = new WebSocketServer({ port: 0 });
    const upstreamEvents: Record<string, unknown>[] = [];
    const sockets: WebSocket[] = [];
    upstream.on('connection', (socket) => {
      sockets.push(socket);
      socket.on('message', data => upstreamEvents.push(JSON.parse(data.toString()) as Record<string, unknown>));
    });
    await new Promise<void>(resolve => upstream.once('listening', resolve));
    const upstreamUrl = `ws://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    let endedUsage: { providerVoiceSeconds?: number; allowWallClockFallback: boolean } | undefined;
    const store = {
      createSession: async () => ({
        id: '8a', channel: 'voice', language: 'en', startedAt: new Date(), endedAt: null,
      }),
      endSession: async (
        _sessionId: string,
        usage?: { providerVoiceSeconds?: number; allowWallClockFallback: boolean },
      ) => {
        endedUsage = usage;
        return true;
      },
    } as unknown as ConversationStore;
    const app = buildApp(
      config,
      createLogger({ ...config, logLevel: 'silent' } as typeof config),
      {
        auth: async () => ({
          objectId: config.auth.ownerObjectId,
          tenantId: config.auth.tenantId,
          displayName: 'Dan',
        }),
        conversationStore: store,
        piAgent: { warm: async () => undefined, async *stream() { yield 'unused'; } },
        modules: [createVoiceRelayModule({
          getToken: async () => 'token',
          connect: () => new WebSocket(upstreamUrl),
          drainTimeoutMs: 20,
        })],
      },
    );
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as AddressInfo).port;
    const browser = new WebSocket(
      `ws://127.0.0.1:${port}/voice`,
      [VOICE_SUBPROTOCOL, 'jarvis.auth.aaa.bbb.ccc'],
    );
    const received: Record<string, unknown>[] = [];
    browser.on('message', data => received.push(JSON.parse(data.toString()) as Record<string, unknown>));
    cleanups.push(async () => {
      browser.terminate();
      await app.close();
      for (const socket of sockets) socket.terminate();
      upstream.close();
    });
    await until(
      () => browser.readyState === WebSocket.OPEN && sockets.length === 1,
      'connecting provider socket',
    );
    browser.send(JSON.stringify({ type: 'jarvis.session.end' }));
    await until(
      () => endedUsage !== undefined &&
        received.some(event => event.type === 'jarvis.session.failed' &&
          event.closeCode === 1011 && event.retryable === true),
      'connecting End failure',
    );
    expect(received.some(event => event.type === 'jarvis.session.ended')).toBe(false);
    expect(endedUsage).toEqual({ allowWallClockFallback: false });
  });

  it('turns cleanup failure on End into 1011 without an Ended acknowledgement', async () => {
    const upstream = new WebSocketServer({ port: 0 });
    const sockets: WebSocket[] = [];
    upstream.on('connection', (socket) => {
      sockets.push(socket);
      attachRealtimeHandshake(socket);
    });
    await new Promise<void>(resolve => upstream.once('listening', resolve));
    const upstreamUrl = `ws://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    let cleanupUsage: { providerVoiceSeconds?: number; allowWallClockFallback: boolean } | undefined;
    const store = {
      createSession: async () => ({
        id: '8b', channel: 'voice', language: 'en', startedAt: new Date(), endedAt: null,
      }),
      endSession: async (
        _sessionId: string,
        usage?: { providerVoiceSeconds?: number; allowWallClockFallback: boolean },
      ) => {
        cleanupUsage = usage;
        return false;
      },
    } as unknown as ConversationStore;
    const app = buildApp(
      config,
      createLogger({ ...config, logLevel: 'silent' } as typeof config),
      {
        auth: async () => ({
          objectId: config.auth.ownerObjectId,
          tenantId: config.auth.tenantId,
          displayName: 'Dan',
        }),
        conversationStore: store,
        piAgent: { warm: async () => undefined, async *stream() { yield 'unused'; } },
        modules: [createVoiceRelayModule({
          getToken: async () => 'token',
          connect: () => new WebSocket(upstreamUrl),
          drainTimeoutMs: 50,
        })],
      },
    );
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as AddressInfo).port;
    const browser = new WebSocket(
      `ws://127.0.0.1:${port}/voice`,
      [VOICE_SUBPROTOCOL, 'jarvis.auth.aaa.bbb.ccc'],
    );
    const received: Record<string, unknown>[] = [];
    browser.on('message', data => received.push(JSON.parse(data.toString()) as Record<string, unknown>));
    cleanups.push(async () => {
      browser.terminate();
      await app.close();
      for (const socket of sockets) socket.terminate();
      upstream.close();
    });
    await until(
      () => received.some(event => event.type === 'jarvis.session.ready') && sockets.length === 1,
      'voice readiness',
    );
    const closed = new Promise<number>(resolve => browser.once('close', resolve));
    browser.send(JSON.stringify({ type: 'jarvis.session.end' }));
    await until(
      () => cleanupUsage !== undefined &&
        received.some(event => event.type === 'jarvis.session.failed' &&
          event.closeCode === 1011 && event.retryable === true),
      'cleanup failure acknowledgement',
    );
    expect(await closed).toBe(1011);
    await until(() => app.websocketServer.clients.size === 0, 'relay close handshake');
    expect(received.some(event => event.type === 'jarvis.session.ended')).toBe(false);
    expect(cleanupUsage).toEqual({ allowWallClockFallback: true });
  });

  it('fails pre-connect End cleanly without wall-clock usage', async () => {
    let endedUsage: { providerVoiceSeconds?: number; allowWallClockFallback: boolean } | undefined;
    const store = {
      createSession: async () => ({
        id: '9', channel: 'voice', language: 'en', startedAt: new Date(), endedAt: null,
      }),
      endSession: async (
        _sessionId: string,
        usage?: { providerVoiceSeconds?: number; allowWallClockFallback: boolean },
      ) => {
        endedUsage = usage;
        return true;
      },
    } as unknown as ConversationStore;
    const app = buildApp(
      config,
      createLogger({ ...config, logLevel: 'silent' } as typeof config),
      {
        auth: async () => ({
          objectId: config.auth.ownerObjectId,
          tenantId: config.auth.tenantId,
          displayName: 'Dan',
        }),
        conversationStore: store,
        piAgent: { warm: async () => undefined, async *stream() { yield 'unused'; } },
        modules: [createVoiceRelayModule({
          getToken: () => new Promise<string>(() => undefined),
          connect: () => new WebSocket('ws://127.0.0.1:1'),
          drainTimeoutMs: 20,
        })],
      },
    );
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as AddressInfo).port;
    const browser = new WebSocket(
      `ws://127.0.0.1:${port}/voice`,
      [VOICE_SUBPROTOCOL, 'jarvis.auth.aaa.bbb.ccc'],
    );
    const received: Record<string, unknown>[] = [];
    browser.on('message', data => received.push(JSON.parse(data.toString()) as Record<string, unknown>));
    cleanups.push(async () => {
      browser.terminate();
      await app.close();
    });
    await new Promise<void>(resolve => browser.once('open', resolve));
    browser.send(JSON.stringify({ type: 'jarvis.session.end' }));
    await until(
      () => endedUsage !== undefined &&
        received.some(event => event.type === 'jarvis.session.failed' && event.retryable === true),
      'pre-connect retryable failure',
    );
    expect(received.some(event => event.type === 'jarvis.session.ended')).toBe(false);
    expect(endedUsage).toEqual({ allowWallClockFallback: false });
  });

  it('ends an abandoned late session without wall-clock voice usage', async () => {
    let resolveSession!: (session: {
      id: string;
      channel: 'voice';
      language: 'en';
      startedAt: Date;
      endedAt: null;
    }) => void;
    const creation = new Promise<{
      id: string;
      channel: 'voice';
      language: 'en';
      startedAt: Date;
      endedAt: null;
    }>(resolve => { resolveSession = resolve; });
    let cleanupUsage: { providerVoiceSeconds?: number; allowWallClockFallback: boolean } | undefined;
    const store = {
      createSession: async () => await creation,
      endSession: async (
        _sessionId: string,
        usage?: { providerVoiceSeconds?: number; allowWallClockFallback: boolean },
      ) => {
        cleanupUsage = usage;
        return true;
      },
    } as unknown as ConversationStore;
    const app = buildApp(
      config,
      createLogger({ ...config, logLevel: 'silent' } as typeof config),
      {
        auth: async () => ({
          objectId: config.auth.ownerObjectId,
          tenantId: config.auth.tenantId,
          displayName: 'Dan',
        }),
        conversationStore: store,
        piAgent: { warm: async () => undefined, async *stream() { yield 'unused'; } },
        modules: [createVoiceRelayModule({
          getToken: () => new Promise<string>(() => undefined),
          connect: () => new WebSocket('ws://127.0.0.1:1'),
          drainTimeoutMs: 20,
        })],
      },
    );
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as AddressInfo).port;
    const browser = new WebSocket(
      `ws://127.0.0.1:${port}/voice`,
      [VOICE_SUBPROTOCOL, 'jarvis.auth.aaa.bbb.ccc'],
    );
    const received: Record<string, unknown>[] = [];
    browser.on('message', data => received.push(JSON.parse(data.toString()) as Record<string, unknown>));
    cleanups.push(async () => {
      browser.terminate();
      await app.close();
    });
    await new Promise<void>(resolve => browser.once('open', resolve));
    browser.send(JSON.stringify({ type: 'jarvis.session.end' }));
    await sleep(20);
    resolveSession({
      id: 'late-10',
      channel: 'voice',
      language: 'en',
      startedAt: new Date(),
      endedAt: null,
    });
    await until(
      () => cleanupUsage !== undefined &&
        received.some(event => event.type === 'jarvis.session.failed' && event.retryable === true),
      'late session cleanup failure',
    );
    expect(cleanupUsage).toEqual({ allowWallClockFallback: false });
    expect(received.some(event => event.type === 'jarvis.session.ended')).toBe(false);
  });
});
