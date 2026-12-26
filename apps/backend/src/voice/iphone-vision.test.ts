import { getEventListeners } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import type { ConversationAgentInput } from '../core/chat-agent.js';
import type { ConversationMessage, ConversationStore } from '../core/conversation-store.js';
import { createLogger } from '../logging.js';
import { FrameStore } from '../vision/frame-store.js';
import { ScreenVisionError, ScreenVisionService, type ScreenFrameUsageStore, type ScreenVisionModel } from '../vision/screen.js';
import { createVisionWatchModule, VisionWatchService, type VisionWatchUsageStore } from '../vision/watch.js';
import { createVoiceFrameCaptioner, IphoneVoiceVision } from './iphone-vision.js';
import type { PiVoiceAgent } from './pi-voice.js';
import { createVoiceRelayModule, VOICE_SUBPROTOCOL } from './relay.js';
import { createVirtualClock, settle } from './virtual-clock.testkit.js';

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(cleanup => cleanup()));
});

async function makeTinyJpeg(): Promise<Buffer> {
  return sharp({
    create: { width: 16, height: 16, channels: 3, background: { r: 24, g: 120, b: 210 } },
  }).jpeg({ quality: 70 }).toBuffer();
}

function createFakeUsage(reserveResult: 'reserved' | 'limit' = 'reserved'): {
  store: ScreenFrameUsageStore;
  recorded: number;
} {
  const state = { recorded: 0 };
  const store: ScreenFrameUsageStore = {
    reserveImage: async () => reserveResult,
    recordImageTokens: async () => { state.recorded += 1; },
    reserveFrame: async () => 'reserved',
    recordTokens: async () => {},
  };
  return { store, get recorded() { return state.recorded; } };
}

describe('IphoneVoiceVision', () => {
  function screenFixture() {
    const clock = createVirtualClock();
    const sent: Record<string, unknown>[] = [];
    const vision = new IphoneVoiceVision({
      clock, ownerObjectId: 'owner', getSessionId: () => '91', sendClient: event => sent.push(event),
      captioner: { captionFrame: async () => { throw new Error('Already captioned'); } },
    });
    const state = (shareId?: string) => vision.receive({ type: 'jarvis.screen.state', shareId });
    const caption = (itemId: string, shareId = 'one') => vision.receive({
      type: 'jarvis.screen.context', itemId, shareId, source: 'screen',
      capturedAt: new Date().toISOString(), description: 'Caption for ' + itemId,
    });
    const failure = (itemId: string, shareId?: string) => vision.receive({
      type: 'jarvis.screen.context.unavailable', itemId, shareId, reason: 'vision_failed',
    });
    return { clock, vision, state, caption, failure, sent };
  }

  it('uses only the remaining screen wait after preparation, and none when the answer is already ready', async () => {
    const { clock, vision, state, caption } = screenFixture();
    const { signal } = new AbortController();
    state('one');
    vision.beginScreenTurn('input_ready');
    caption('input_ready');
    const ready = vision.prepareScreenTurn('input_ready', signal)!;
    expect(clock.nextDeadline()).toBeUndefined();
    await ready.ready;
    expect(ready.take()?.description).toBe('Caption for input_ready');

    vision.beginScreenTurn('input_slow');
    const start = clock.now();
    const slow = vision.prepareScreenTurn('input_slow', signal)!;
    clock.runTo(start + 3_000); // Other preparation completed while the phone was working.
    expect(clock.nextDeadline()! - clock.now()).toBe(11_000);
    caption('input_slow');
    await slow.ready;
    expect(slow.take()?.description).toBe('Caption for input_slow');
    expect(clock.nextDeadline()).toBeUndefined();
  });

  it('settles each outstanding screen question once even when answers arrive in reverse order', async () => {
    const { clock, vision, state, caption, failure, sent } = screenFixture();
    const { signal } = new AbortController();
    vision.beginScreenTurn('input_before');
    state('one');
    expect(vision.prepareScreenTurn('input_before', signal)).toBeUndefined();
    expect(clock.nextDeadline()).toBeUndefined();
    vision.beginScreenTurn('input_a');
    vision.beginScreenTurn('input_b');
    const a = vision.prepareScreenTurn('input_a', signal)!;
    const b = vision.prepareScreenTurn('input_b', signal)!;
    caption('input_other');
    caption('input_a', 'other');
    failure('input_a');
    failure('input_a', 'other');
    failure('input_b', 'one');
    caption('input_b');
    await b.ready;
    expect(b.take()?.description).toBe('Shared frame unavailable for this request.');
    expect(b.take()).toBeUndefined();
    expect(clock.nextDeadline()).toBeDefined();
    caption('input_a');
    failure('input_a', 'one');
    await a.ready;
    expect(a.take()?.description).toBe('Caption for input_a');
    expect(a.take()).toBeUndefined();
    expect(sent).toEqual([{ type: 'jarvis.visual_context', visualPath: 'caption', itemId: 'input_a' }]);
    expect(clock.nextDeadline()).toBeUndefined();
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  });

  it.each(['timeout', 'abort', 'stop', 'replace', 'close', 'evict'])(
    'releases the screen wait on %s and ignores both late outcomes',
    async reason => {
      const { clock, vision, state, caption, failure, sent } = screenFixture();
      const controller = new AbortController();
      state('one');
      vision.beginScreenTurn('input_a');
      const wait = vision.prepareScreenTurn('input_a', controller.signal)!;
      const deadline = clock.nextDeadline()!;
      expect(deadline - clock.now()).toBe(14_000);
      switch (reason) {
        case 'timeout': clock.runTo(deadline); break;
        case 'abort': controller.abort(); break;
        case 'stop': state(); break;
        case 'replace': state('two'); break;
        case 'close': vision.close(); break;
        case 'evict': for (let n = 0; n < 4; n++) vision.beginScreenTurn('input_' + n); break;
      }
      await wait.ready;
      expect(clock.nextDeadline()).toBeUndefined();
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      caption('input_a');
      failure('input_a', 'one');
      expect(wait.take()).toBeUndefined();
      expect(vision.screenShareForTurn('input_a')).toBeUndefined();
      expect(sent).toEqual([]);
    },
  );

  it('captions an uploaded photo through FrameStore + ScreenVisionService, zeroes the image, and delivers once', async () => {
    const clock = createVirtualClock();
    const nowMs = Date.parse('2026-12-10T10:00:00.000Z');
    const capturedBuffers: Buffer[] = [];
    const model: ScreenVisionModel = {
      describe: async ({ image, question }) => {
        capturedBuffers.push(image);
        expect(image.some(byte => byte !== 0)).toBe(true);
        expect(question).toBe('Describe this photo.');
        return { description: 'A stainless espresso machine on a wooden counter.', inputTokens: 120, outputTokens: 20 };
      },
    };
    const usage = createFakeUsage();
    const screenVision = new ScreenVisionService(model, usage.store, () => nowMs);
    const frameStore = new FrameStore(60_000, 16, () => nowMs);
    cleanups.push(async () => frameStore.close());

    const photoItemId = '11112222333344445555666677778888';
    const frameId = await frameStore.put({
      ownerObjectId: config.auth.ownerObjectId,
      sessionId: '42',
      turnId: photoItemId,
      image: await makeTinyJpeg(),
      capturedAt: nowMs,
    });

    const sent: Record<string, unknown>[] = [];
    const logs: Array<Record<string, unknown>> = [];
    const vision = new IphoneVoiceVision({
      captioner: createVoiceFrameCaptioner({
        frameStore,
        screenVision,
        readVisionSettings: async () => ({ model: 'gpt-6-luna', limitUsd: 2 }),
      }),
      ownerObjectId: config.auth.ownerObjectId,
      getSessionId: () => '42',
      sendClient: event => sent.push(event),
      clock,
      wallNow: () => nowMs,
      log: (level, fields) => logs.push({ level, ...fields }),
    });

    expect(vision.receive({
      type: 'jarvis.screen.context',
      source: 'camera',
      capturedAt: new Date(nowMs).toISOString(),
      question: 'Describe this photo.',
      frameId,
      itemId: photoItemId,
    })).toBe(true);

    // An aborted capture (barge-in before PI starts) keeps the photo for the next turn.
    const aborted = new AbortController();
    aborted.abort();
    expect(await vision.capture('input_turn1', 'What is this?', aborted.signal)).toBeUndefined();

    const first = await vision.capture('input_turn2', 'What is this?', new AbortController().signal);
    expect(first?.context).toEqual({
      source: 'camera',
      description: 'A stainless espresso machine on a wooden counter.',
      capturedAt: new Date(nowMs).toISOString(),
    });
    first?.commit();

    // Consumed once: the next audio-only turn receives no visual context.
    expect(await vision.capture('input_turn3', 'Thanks', new AbortController().signal)).toBeUndefined();
    expect(sent).toEqual([{ type: 'jarvis.visual_context', visualPath: 'caption', itemId: photoItemId }]);
    expect(usage.recorded).toBe(1);
    expect(capturedBuffers).toHaveLength(1);
    expect(capturedBuffers[0]!.every(byte => byte === 0)).toBe(true);
    expect(JSON.stringify(logs)).not.toContain('espresso');
    expect(JSON.stringify(logs)).not.toContain(frameId);
  });

  it('enforces FrameStore ownership and daily vision budget without leaking not_supported', async () => {
    const clock = createVirtualClock();
    const nowMs = Date.parse('2026-12-10T10:00:00.000Z');
    let modelCalls = 0;
    const model: ScreenVisionModel = {
      describe: async () => {
        modelCalls += 1;
        return { description: 'Unused', inputTokens: 10, outputTokens: 10 };
      },
    };
    const usage = createFakeUsage('limit');
    const screenVision = new ScreenVisionService(model, usage.store, () => nowMs);
    const frameStore = new FrameStore(60_000, 16, () => nowMs);
    cleanups.push(async () => frameStore.close());

    const otherSessionFrame = await frameStore.put({
      ownerObjectId: config.auth.ownerObjectId,
      sessionId: '999',
      turnId: 'aaaa1111bbbb2222cccc3333dddd4444',
      image: await makeTinyJpeg(),
      capturedAt: nowMs,
    });
    const ownFrame = await frameStore.put({
      ownerObjectId: config.auth.ownerObjectId,
      sessionId: '42',
      turnId: 'eeee1111ffff2222aaaa3333bbbb4444',
      image: await makeTinyJpeg(),
      capturedAt: nowMs,
    });

    const sent: Record<string, unknown>[] = [];
    const vision = new IphoneVoiceVision({
      captioner: createVoiceFrameCaptioner({
        frameStore,
        screenVision,
        readVisionSettings: async () => ({ model: 'gpt-6-luna', limitUsd: 2 }),
      }),
      ownerObjectId: config.auth.ownerObjectId,
      getSessionId: () => '42',
      sendClient: event => sent.push(event),
      clock,
      wallNow: () => nowMs,
    });

    vision.receive({
      type: 'jarvis.screen.context',
      source: 'camera',
      capturedAt: new Date(nowMs).toISOString(),
      frameId: otherSessionFrame,
      itemId: 'aaaa1111bbbb2222cccc3333dddd4444',
    });
    await Promise.resolve();
    await Promise.resolve();

    vision.receive({
      type: 'jarvis.screen.context',
      source: 'camera',
      capturedAt: new Date(nowMs).toISOString(),
      frameId: ownFrame,
      itemId: 'eeee1111ffff2222aaaa3333bbbb4444',
    });
    await new Promise<void>(resolve => setImmediate(resolve));

    expect(modelCalls).toBe(0);
    expect(sent).toEqual([
      { type: 'jarvis.screen.context.unavailable', reason: 'frame_unavailable', itemId: 'aaaa1111bbbb2222cccc3333dddd4444' },
      { type: 'jarvis.screen.context.unavailable', reason: 'budget_exhausted', itemId: 'eeee1111ffff2222aaaa3333bbbb4444' },
    ]);
  });

  it('rejects frames from another owner, wrong turnId, and replays of a consumed handle', async () => {
    const clock = createVirtualClock();
    const nowMs = Date.parse('2026-12-10T10:00:00.000Z');
    let modelCalls = 0;
    const model: ScreenVisionModel = {
      describe: async () => {
        modelCalls += 1;
        return { description: 'A ceramic mug on a desk.', inputTokens: 80, outputTokens: 15 };
      },
    };
    const usage = createFakeUsage('reserved');
    const screenVision = new ScreenVisionService(model, usage.store, () => nowMs);
    const frameStore = new FrameStore(60_000, 16, () => nowMs);
    cleanups.push(async () => frameStore.close());

    const otherOwnerFrame = await frameStore.put({
      ownerObjectId: '00000000-0000-4000-8000-999999999999',
      sessionId: '42',
      turnId: 'other-owner-item',
      image: await makeTinyJpeg(),
      capturedAt: nowMs,
    });
    const wrongTurnFrame = await frameStore.put({
      ownerObjectId: config.auth.ownerObjectId,
      sessionId: '42',
      turnId: 'expected-turn-id',
      image: await makeTinyJpeg(),
      capturedAt: nowMs,
    });
    const replayableFrame = await frameStore.put({
      ownerObjectId: config.auth.ownerObjectId,
      sessionId: '42',
      turnId: 'photo-once-item',
      image: await makeTinyJpeg(),
      capturedAt: nowMs,
    });

    const sent: Record<string, unknown>[] = [];
    const vision = new IphoneVoiceVision({
      captioner: createVoiceFrameCaptioner({
        frameStore,
        screenVision,
        readVisionSettings: async () => ({ model: 'gpt-6-luna', limitUsd: 2 }),
      }),
      ownerObjectId: config.auth.ownerObjectId,
      getSessionId: () => '42',
      sendClient: event => sent.push(event),
      clock,
      wallNow: () => nowMs,
    });

    vision.receive({
      type: 'jarvis.screen.context',
      source: 'camera',
      capturedAt: new Date(nowMs).toISOString(),
      frameId: otherOwnerFrame,
      itemId: 'other-owner-item',
    });
    await new Promise<void>(resolve => setImmediate(resolve));

    vision.receive({
      type: 'jarvis.screen.context',
      source: 'camera',
      capturedAt: new Date(nowMs).toISOString(),
      frameId: wrongTurnFrame,
      itemId: 'different-turn-id',
    });
    await new Promise<void>(resolve => setImmediate(resolve));

    expect(modelCalls).toBe(0);

    // First use consumes the handle; a replay of the same frameId fails closed without a second model call.
    vision.receive({
      type: 'jarvis.screen.context',
      source: 'camera',
      capturedAt: new Date(nowMs).toISOString(),
      frameId: replayableFrame,
      itemId: 'photo-once-item',
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(modelCalls).toBe(1);

    vision.receive({
      type: 'jarvis.screen.context',
      source: 'camera',
      capturedAt: new Date(nowMs).toISOString(),
      frameId: replayableFrame,
      itemId: 'photo-once-item',
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(modelCalls).toBe(1);
    expect(sent).toEqual([
      { type: 'jarvis.screen.context.unavailable', reason: 'frame_unavailable', itemId: 'other-owner-item' },
      { type: 'jarvis.screen.context.unavailable', reason: 'frame_unavailable', itemId: 'different-turn-id' },
      { type: 'jarvis.visual_context', visualPath: 'caption', itemId: 'photo-once-item' },
      { type: 'jarvis.screen.context.unavailable', reason: 'frame_unavailable', itemId: 'photo-once-item' },
    ]);
  });

  it('expires an unused pendingPhoto after 60 s so it never attaches to a later unrelated turn', async () => {
    const clock = createVirtualClock();
    const nowMs = Date.parse('2026-12-10T10:00:00.000Z');
    const vision = new IphoneVoiceVision({
      captioner: {
        captionFrame: async () => ({
          description: 'A notebook on a table.',
          capturedAt: new Date(nowMs).toISOString(),
          captionMs: 25,
        }),
      },
      ownerObjectId: config.auth.ownerObjectId,
      getSessionId: () => '42',
      sendClient: () => {},
      clock,
      wallNow: () => nowMs,
    });

    vision.receive({
      type: 'jarvis.screen.context',
      source: 'camera',
      capturedAt: new Date(nowMs).toISOString(),
      frameId: 'expiring-photo-1',
      itemId: 'photo-exp-1',
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(vision.willCapture('input_turn1')).toBe(true);

    clock.runTo(clock.now() + 60_000);
    expect(vision.willCapture('input_turn2')).toBe(false);
    expect(await vision.capture('input_turn2', 'Unrelated question minutes later', new AbortController().signal)).toBeUndefined();
  });

  it('handles live camera turns, discards unused direct frames, and unblocks immediately on camera off or client failure', async () => {
    const clock = createVirtualClock();
    const nowMs = Date.parse('2026-12-10T10:00:00.000Z');
    const discarded: string[] = [];
    const captioned: Array<{ frameId: string; question?: string }> = [];
    const sent: Record<string, unknown>[] = [];
    const vision = new IphoneVoiceVision({
      captioner: {
        captionFrame: async ({ frameId, question }) => {
          captioned.push({ frameId, ...(question ? { question } : {}) });
          return { description: 'A whiteboard with three boxes.', capturedAt: new Date(nowMs).toISOString(), captionMs: 40 };
        },
        discardFrame: ({ frameId }) => discarded.push(frameId),
      },
      ownerObjectId: config.auth.ownerObjectId,
      getSessionId: () => '42',
      sendClient: event => sent.push(event),
      clock,
      wallNow: () => nowMs,
    });

    expect(vision.receive({ type: 'jarvis.camera.state', on: true })).toBe(true);

    // Direct non-delegated turn frame is buffered without calling the vision model.
    vision.receive({
      type: 'jarvis.screen.context',
      source: 'camera',
      capturedAt: new Date(nowMs).toISOString(),
      frameId: 'direct-frame-1',
      itemId: 'input_direct1',
      question: 'Thanks',
    });
    expect(captioned).toHaveLength(0);

    // Delegated turn awaits its matching itemId frame, captions it, and returns it.
    const waiting = vision.capture('input_delegated1', 'Read the board', new AbortController().signal);
    vision.receive({
      type: 'jarvis.screen.context',
      source: 'camera',
      capturedAt: new Date(nowMs).toISOString(),
      frameId: 'live-frame-1',
      itemId: 'input_delegated1',
      question: 'Read the board',
    });
    const captured = await waiting;
    expect(captured?.context.description).toBe('A whiteboard with three boxes.');
    expect(captioned).toEqual([{ frameId: 'live-frame-1', question: 'Read the board' }]);
    expect(sent).toContainEqual({ type: 'jarvis.visual_context', visualPath: 'caption', itemId: 'input_delegated1' });

    // Client-reported unavailable resolves immediately without advancing the 14s timeout.
    const failedTurn = vision.capture('input_delegated2', 'Look again', new AbortController().signal);
    vision.receive({ type: 'jarvis.screen.context.unavailable', itemId: 'input_delegated2', reason: 'frame_rate_limited' });
    expect((await failedTurn)?.context.description).toContain('unavailable');

    // Turning camera off resolves an active wait immediately as undefined.
    const cancelledTurn = vision.capture('input_delegated3', 'Never mind', new AbortController().signal);
    vision.receive({ type: 'jarvis.camera.state', on: false });
    expect(await cancelledTurn).toBeUndefined();

    // Closing the session discards unused buffered frames.
    vision.close();
    expect(discarded).toEqual(['direct-frame-1']);
  });

  it('does not wait for a turn-tagged frame on a typed turn with the camera on', async () => {
    const clock = createVirtualClock();
    const nowMs = Date.parse('2026-12-10T10:00:00.000Z');
    const vision = new IphoneVoiceVision({
      captioner: {
        captionFrame: async () => ({ description: 'A whiteboard.', capturedAt: new Date(nowMs).toISOString(), captionMs: 40 }),
        discardFrame: () => {},
      },
      ownerObjectId: config.auth.ownerObjectId,
      getSessionId: () => '42',
      sendClient: () => {},
      clock,
      wallNow: () => nowMs,
    });
    vision.receive({ type: 'jarvis.camera.state', on: true });
    // Camera on and no frame for this turn: a spoken turn would wait, a typed turn answers at once.
    expect(await vision.capture('typed_1', 'What is this?', new AbortController().signal, { typed: true })).toBeUndefined();
  });
});

describe('/voice relay iPhone vision integration', () => {
  async function startVoiceRelay(options: { withVision: boolean; logs?: string[] }) {
    const clock = createVirtualClock();
    const liveSockets: WebSocket[] = [];
    const upstream = new WebSocketServer({ port: 0 });
    const upstreamSockets: WebSocket[] = [];
    const upstreamEvents: Record<string, unknown>[] = [];
    upstream.on('connection', socket => {
      upstreamSockets.push(socket);
      liveSockets.push(socket);
      socket.on('message', data => {
        const parsed = JSON.parse(data.toString()) as Record<string, unknown>;
        upstreamEvents.push(parsed);
        if (parsed.type === 'response.create') {
          // The provider answers every response.create the relay sends.
          const autoId = `resp_auto_${upstreamEvents.length}`;
          socket.send(JSON.stringify({ type: 'response.created', response: { id: autoId } }));
          socket.send(JSON.stringify({ type: 'response.done', response: { id: autoId, status: 'completed' } }));
        }
        if (parsed.type === 'session.update') {
          socket.send(JSON.stringify({
            type: 'session.updated',
            session: {
              id: 'rt-vision-session',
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
        session: { id: 'rt-vision-session' },
      }));
    });
    await new Promise<void>(resolve => upstream.once('listening', resolve));
    const upstreamUrl = `ws://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

    let msgId = 1;
    const store = {
      createSession: async () => ({ id: '91', channel: 'voice', language: 'en', startedAt: new Date(), endedAt: null }),
      endSession: async () => true,
      addMessage: async (input: { sessionId: string; role: string; text: string; model: string | null }) => ({
        id: String(msgId++), sessionId: input.sessionId, role: input.role, text: input.text, model: input.model, at: new Date(),
      } as ConversationMessage),
    } as unknown as ConversationStore;

    const piInputs: ConversationAgentInput[] = [];
    const piAgent: PiVoiceAgent = {
      async *stream(input) {
        piInputs.push(input);
        yield input.visualContext
          ? `Saw ${input.visualContext.source}: ${input.visualContext.description}`
          : 'Audio only reply.';
      },
    };

    const maiUpstream = new WebSocketServer({ port: 0 });
    const maiSockets: WebSocket[] = [];
    const maiEvents: Record<string, unknown>[] = [];
    maiUpstream.on('connection', (socket) => {
      maiSockets.push(socket);
      liveSockets.push(socket);
      socket.on('message', (data) => {
        const event = JSON.parse(data.toString()) as Record<string, unknown>;
        maiEvents.push(event);
        if (event.type === 'session.update') {
          socket.send(JSON.stringify({ type: 'session.updated', session: event.session }));
        }
      });
      socket.send(JSON.stringify({ type: 'session.created', session: { id: 'mai-vision-1' } }));
    });
    await new Promise<void>(resolve => maiUpstream.once('listening', resolve));
    const maiUpstreamUrl = `ws://127.0.0.1:${(maiUpstream.address() as AddressInfo).port}`;

    const app = buildApp(
      config,
      options.logs
        ? createLogger({ ...config, logLevel: 'info' } as typeof config, undefined, new Writable({
          write(chunk: Buffer, _encoding, done) { options.logs!.push(chunk.toString()); done(); },
        }))
        : createLogger({ ...config, logLevel: 'silent' } as typeof config),
      {
        auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Dan' }),
        conversationStore: store,
        piAgent,
        modules: [createVoiceRelayModule({
          getToken: async () => 'token',
          connect: () => new WebSocket(upstreamUrl),
          connectTranscription: () => new WebSocket(maiUpstreamUrl),
          drainTimeoutMs: 50,
          clock,
          ...(options.withVision ? {
            vision: {
              captionFrame: async ({ frameId, question }) => {
                if (frameId === 'missing-frame') throw new ScreenVisionError(404, 'Frame unavailable');
                return {
                  description: `Caption for ${frameId} (${question ?? 'no question'})`,
                  capturedAt: new Date().toISOString(),
                  captionMs: 25,
                };
              },
            },
          } : {}),
        })],
      },
    );
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as AddressInfo).port;
    const browser = new WebSocket(`ws://127.0.0.1:${port}/voice?scope=iphone`, [VOICE_SUBPROTOCOL, 'jarvis.auth.aaa.bbb.ccc']);
    const received: Record<string, unknown>[] = [];
    liveSockets.push(browser);
    browser.on('message', data => received.push(JSON.parse(data.toString()) as Record<string, unknown>));
    cleanups.push(async () => {
      browser.terminate();
      await app.close();
      for (const socket of upstreamSockets) socket.terminate();
      for (const socket of maiSockets) socket.terminate();
      upstream.close();
      maiUpstream.close();
    });

    const until = async (check: () => boolean, label: string) => {
      for (let attempt = 0; attempt < 400; attempt += 1) {
        if (check()) return;
        await settle(liveSockets);
        if (check()) return;
        const next = clock.nextDeadline();
        if (next !== undefined) clock.runTo(next);
      }
      throw new Error(`Timed out waiting for ${label}`);
    };

    await until(
      () => received.some(event => event.type === 'jarvis.session.ready') &&
        upstreamSockets.length === 1 &&
        maiSockets.length === 1,
      'ready',
    );
    return { browser, received, upstreamSockets, maiSockets, upstreamEvents, maiEvents, piInputs, until,
      advanceAfterDelivery: async (ms: number) => {
        await settle(liveSockets);
        clock.runTo(clock.now() + ms);
      },
    };
  }

  it('keeps late screen replies out of the next spoken request and delivers only its own caption to PI', async () => {
    const relay = await startVoiceRelay({ withVision: true });
    expect(relay.received.find(e => e.type === 'jarvis.session.ready')?.screenShareState).toBe(true);
    const send = (event: Record<string, unknown>) => relay.browser.send(JSON.stringify(event));
    const provider = (event: Record<string, unknown>) => relay.upstreamSockets[0]!.send(JSON.stringify(event));
    const ask = async (id: string, transcript: string, reply: (itemId: string, shareId: unknown) => void, delayMs = 0) => {
      const count = (type: string) => relay.maiEvents.filter(e => e.type === type).length;
      const appends = count('input_audio_buffer.append');
      const commits = count('input_audio_buffer.commit');
      send({ type: 'jarvis.voice.input_audio.append', audio: Buffer.alloc(320, 5).toString('base64') });
      await relay.until(() => count('input_audio_buffer.append') > appends, 'audio');
      provider({ type: 'input_audio_buffer.speech_started', item_id: id });
      provider({ type: 'input_audio_buffer.committed', item_id: id });
      await relay.until(() => count('input_audio_buffer.commit') > commits, 'commit');
      relay.maiSockets[0]!.send(JSON.stringify({
        type: 'conversation.item.input_audio_transcription.completed', item_id: id, transcript,
      }));
      const completed = () => relay.received.find(e =>
        e.type === 'jarvis.voice.input_transcript.completed' && e.transcript === transcript);
      await relay.until(() => !!completed(), 'transcript');
      const itemId = String(completed()!.itemId);
      if (!delayMs) {
        reply(itemId, completed()?.shareId);
        await relay.advanceAfterDelivery(0);
      }
      provider({ type: 'response.created', response: { id: 'resp-' + id } });
      provider({ type: 'response.done', response: { id: 'resp-' + id, status: 'completed', output: [{
        type: 'function_call', call_id: id, name: 'ask_jarvis', arguments: JSON.stringify({ request: transcript }),
      }] } });
      if (delayMs) {
        await relay.advanceAfterDelivery(delayMs);
        reply(itemId, completed()?.shareId);
      }
      await relay.until(() => relay.upstreamEvents.some(e =>
        (e.item as Record<string, unknown> | undefined)?.call_id === id), 'reply');
      return itemId;
    };
    const capturedAt = new Date().toISOString();
    const caption = { type: 'jarvis.screen.context', source: 'screen', capturedAt, description: 'Blue square' };
    send({ type: 'jarvis.microphone.active' });
    await ask('first', 'Which shape?', () => {});
    // Older phones omitted itemId entirely. That must never mean a standalone photo.
    send(caption);
    await ask('second', 'What day is it?', () => {});
    expect(relay.piInputs.map(input => [input.text, input.visualContext])).toEqual([
      ['Which shape?', undefined], ['What day is it?', undefined],
    ]);
    send({ type: 'jarvis.screen.state', shareId: 'one' });
    const third = await ask('third', 'What colour?', (itemId, shareId) => {
      expect(shareId).toBe('one');
      send({ ...caption, shareId, itemId });
    }, 100);
    expect(relay.piInputs[2]?.visualContext).toEqual({ source: 'screen', capturedAt, description: 'Blue square' });
    await ask('fourth', 'How late is it?', () => {
      send({ ...caption, shareId: 'one', itemId: third });
      send({ type: 'jarvis.screen.context.unavailable', shareId: 'one', itemId: third, reason: 'vision_failed' });
    });
    expect(relay.piInputs[3]?.visualContext).toBeUndefined();
    await ask('fifth', 'What is missing?', itemId => {
      send({ type: 'jarvis.screen.context.unavailable', itemId, shareId: 'one', reason: 'capture_failed' });
    }, 100);
    expect(relay.piInputs[4]?.visualContext).toMatchObject({ source: 'screen', description: 'Shared frame unavailable for this request.' });
    await ask('sixth', 'Which page?', itemId => {
      send({ ...caption, shareId: 'one', itemId });
      send({ type: 'jarvis.screen.state', shareId: 'two' });
      send({ ...caption, shareId: 'two', itemId });
    });
    expect(relay.piInputs[5]?.visualContext).toBeUndefined();
    await ask('seventh', 'Which tab?', (itemId, shareId) => {
      expect(shareId).toBe('two');
      send({ ...caption, shareId, itemId });
      send({ type: 'jarvis.screen.state' });
    });
    expect(relay.piInputs[6]?.visualContext).toBeUndefined();
    send({ type: 'jarvis.screen.state', shareId: 'three' });
    await ask('eighth', 'Which shape is visible now?', (itemId, shareId) => {
      send({ ...caption, description: 'Green triangle', shareId, itemId });
    });
    expect(relay.piInputs[7]?.visualContext).toEqual({ source: 'screen', capturedAt, description: 'Green triangle' });
    expect(relay.piInputs).toHaveLength(8);
  });

  it('delivers an iPhone photo and a live camera frame to PI on delegated turns and returns commentary', async () => {
    const logs: string[] = [];
    const relay = await startVoiceRelay({ withVision: true, logs });
    const photoItemId = 'abcdef0123456789abcdef0123456789';

    // 1. iPhone sends an uploaded photo immediately.
    relay.browser.send(JSON.stringify({
      type: 'jarvis.screen.context',
      source: 'camera',
      capturedAt: new Date().toISOString(),
      question: 'Describe this photo.',
      frameId: 'photo-frame-1',
      itemId: photoItemId,
    }));
    await relay.until(
      () => relay.received.some(event => event.type === 'jarvis.visual_context' && event.itemId === photoItemId),
      'photo visual_context acknowledgement',
    );

    // Dan asks about the photo and GPT-Realtime calls ask_jarvis.
    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    relay.browser.send(JSON.stringify({
      type: 'jarvis.voice.input_audio.append',
      audio: Buffer.alloc(320, 5).toString('base64'),
    }));
    await relay.until(
      () => relay.maiEvents.some(e => e.type === 'input_audio_buffer.append'),
      'MAI photo audio append',
    );
    relay.upstreamSockets[0]!.send(JSON.stringify({
      type: 'input_audio_buffer.speech_started', event_id: 'photo-speech', item_id: 'item-photo-1',
    }));
    relay.upstreamSockets[0]!.send(JSON.stringify({
      type: 'input_audio_buffer.committed', event_id: 'photo-commit', item_id: 'item-photo-1',
    }));
    await relay.until(
      () => relay.maiEvents.some(e => e.type === 'input_audio_buffer.commit'),
      'MAI photo audio commit',
    );
    relay.maiSockets[0]!.send(JSON.stringify({
      type: 'conversation.item.input_audio_transcription.completed', event_id: 'photo-q', item_id: 'item-photo-1', transcript: 'What is in this photo?',
    }));
    relay.upstreamSockets[0]!.send(JSON.stringify({ type: 'response.created', response: { id: 'resp-photo-1' } }));
    relay.upstreamSockets[0]!.send(JSON.stringify({
      type: 'response.done',
      event_id: 'photo-del',
      response: {
        id: 'resp-photo-1',
        status: 'completed',
        output: [{
          type: 'function_call',
          call_id: 'del-photo',
          name: 'ask_jarvis',
          arguments: JSON.stringify({ request: 'What is in this photo?' }),
        }],
      },
    }));
    const toolOutputFor = (callId: string) => relay.upstreamEvents.find(event => {
      if (event.type !== 'conversation.item.create') return false;
      const item = event.item as Record<string, unknown> | undefined;
      return item?.type === 'function_call_output' && item.call_id === callId;
    });
    await relay.until(
      () => Boolean(toolOutputFor('del-photo')),
      'photo PI function_call_output',
    );
    expect(relay.piInputs[0]?.visualContext).toMatchObject({
      source: 'camera',
      description: 'Caption for photo-frame-1 (Describe this photo.)',
    });

    // 2. iPhone enables live camera and answers input_transcript.completed with a turn-scoped frame.
    const appendsBeforeCam = relay.maiEvents.filter(e => e.type === 'input_audio_buffer.append').length;
    const commitsBeforeCam = relay.maiEvents.filter(e => e.type === 'input_audio_buffer.commit').length;
    relay.browser.send(JSON.stringify({ type: 'jarvis.camera.state', on: true }));
    relay.browser.send(JSON.stringify({
      type: 'jarvis.voice.input_audio.append',
      audio: Buffer.alloc(320, 6).toString('base64'),
    }));
    await relay.until(
      () => relay.maiEvents.filter(e => e.type === 'input_audio_buffer.append').length > appendsBeforeCam,
      'MAI camera audio append',
    );
    relay.upstreamSockets[0]!.send(JSON.stringify({
      type: 'input_audio_buffer.speech_started', event_id: 'cam-speech', item_id: 'item-cam-1',
    }));
    relay.upstreamSockets[0]!.send(JSON.stringify({
      type: 'input_audio_buffer.committed', event_id: 'cam-commit', item_id: 'item-cam-1',
    }));
    await relay.until(
      () => relay.maiEvents.filter(e => e.type === 'input_audio_buffer.commit').length > commitsBeforeCam,
      'MAI camera audio commit',
    );
    relay.maiSockets[0]!.send(JSON.stringify({
      type: 'conversation.item.input_audio_transcription.completed', event_id: 'cam-q', item_id: 'item-cam-1', transcript: 'What am I holding?',
    }));
    relay.upstreamSockets[0]!.send(JSON.stringify({ type: 'response.created', response: { id: 'resp-cam-1' } }));
    relay.upstreamSockets[0]!.send(JSON.stringify({
      type: 'response.done',
      event_id: 'cam-del',
      response: {
        id: 'resp-cam-1',
        status: 'completed',
        output: [{
          type: 'function_call',
          call_id: 'del-cam',
          name: 'ask_jarvis',
          arguments: JSON.stringify({ request: 'What am I holding?' }),
        }],
      },
    }));
    await relay.until(
      () => relay.received.some(event => event.type === 'jarvis.voice.input_transcript.completed' && event.transcript === 'What am I holding?'),
      'live camera turn transcript completed',
    );
    const completed = relay.received.find(
      event => event.type === 'jarvis.voice.input_transcript.completed' && event.transcript === 'What am I holding?',
    )!;
    relay.browser.send(JSON.stringify({
      type: 'jarvis.screen.context',
      source: 'camera',
      capturedAt: new Date().toISOString(),
      question: 'What am I holding?',
      frameId: 'cam-frame-1',
      itemId: completed.itemId,
    }));
    await relay.until(
      () => Boolean(toolOutputFor('del-cam')),
      'live camera PI function_call_output',
    );
    expect(relay.piInputs[1]?.visualContext).toMatchObject({
      source: 'camera',
      description: 'Caption for cam-frame-1 (What am I holding?)',
    });
    const outputTextFor = (callId: string) => {
      const event = toolOutputFor(callId);
      const item = event?.item as Record<string, unknown> | undefined;
      return String(item?.output ?? '');
    };
    expect(outputTextFor('del-photo')).toContain('Saw camera: Caption for photo-frame-1 (Describe this photo.');
    expect(outputTextFor('del-cam')).toContain('Saw camera: Caption for cam-frame-1 (What am I holding?');
    // No caption text or frame IDs leak to logs.
    const joinedLogs = logs.join('\n');
    expect(joinedLogs).toContain('"visual.path"');
    expect(joinedLogs).not.toContain('photo-frame-1');
    expect(joinedLogs).not.toContain('Caption for');
  }, 15_000);

  it('still replies not_supported when the relay has no vision captioner configured', async () => {
    const relay = await startVoiceRelay({ withVision: false });
    relay.browser.send(JSON.stringify({ type: 'jarvis.camera.state', on: true }));
    relay.browser.send(JSON.stringify({
      type: 'jarvis.screen.context',
      source: 'camera',
      capturedAt: new Date().toISOString(),
      frameId: 'photo-frame-1',
      itemId: '12345678',
    }));
    await relay.until(
      () => relay.received.filter(event => event.type === 'jarvis.screen.context.unavailable').length === 2,
      'not_supported refusals',
    );
    expect(relay.received.filter(event => event.type === 'jarvis.screen.context.unavailable')).toEqual([
      { type: 'jarvis.screen.context.unavailable', reason: 'not_supported' },
      { type: 'jarvis.screen.context.unavailable', reason: 'not_supported', itemId: '12345678' },
    ]);
  }, 15_000);
});

describe('POST /vision/watch idle gating for live camera streams', () => {
  it('makes zero model calls and reserves nothing while no watch instruction or continuous description is active', async () => {
    const nowMs = Date.parse('2026-12-10T10:00:00.000Z');
    let modelCalls = 0;
    let reserveCalls = 0;
    let recordCalls = 0;
    const model: ScreenVisionModel = {
      describe: async () => {
        modelCalls += 1;
        return {
          description: JSON.stringify({ summary: 'Front door clear.', noteworthy: false, speak: null }),
          inputTokens: 90,
          outputTokens: 20,
          costDkk: 0.05,
        };
      },
    };
    const usage: VisionWatchUsageStore = {
      reserveWatchFrame: async () => {
        reserveCalls += 1;
        return { outcome: 'reserved' };
      },
      recordTokens: async () => {
        recordCalls += 1;
      },
      readWatchBudget: async () => 0.05,
    };
    const conversations: Pick<ConversationStore, 'getSession'> = {
      getSession: async (id) => {
        if (id === '42') return { id: '42', startedAt: new Date(nowMs).toISOString(), endedAt: null };
        if (id === '99') return { id: '99', startedAt: new Date(nowMs).toISOString(), endedAt: new Date(nowMs).toISOString() };
        return null;
      },
    };
    const service = new VisionWatchService(model, usage, conversations, () => nowMs);
    const app = await buildApp(config, createLogger({ ...config, logLevel: 'silent' } as typeof config), {
      auth: async () => ({
        objectId: config.auth.ownerObjectId,
        tenantId: config.auth.tenantId,
        displayName: 'Dan',
      }),
      settingsStore: {
        read: async () => ({}),
        write: async () => ({}),
      },
      modules: [createVisionWatchModule(service)],
    });
    cleanups.push(async () => app.close());

    const frame = (await makeTinyJpeg()).toString('base64');
    const feedId = '11111111-1111-4111-8111-111111111111';
    const authHeader = { authorization: 'Bearer aaaa.bbbb.cccc' };

    // Repeated live camera frames from the iPhone app with no active watch: 200 accepted, 0 model calls, 0 reservations.
    for (let i = 0; i < 3; i += 1) {
      const response = await app.inject({
        method: 'POST',
        url: '/vision/watch',
        headers: authHeader,
        payload: { sessionId: '42', source: 'camera', frame, feedId },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        summary: '',
        speak: null,
        budget: { usedUsd: 0, limitUsd: expect.any(Number) },
      });
    }
    expect(modelCalls).toBe(0);
    expect(reserveCalls).toBe(0);
    expect(recordCalls).toBe(0);
    expect(service.feedStatus('42', 'camera')).toBe('receiving');

    // Activating watch_for turns on reservations and model calls on the next frame.
    await service.setInstruction('42', 'camera', 'a parcel at the front door');
    const activeResponse = await app.inject({
      method: 'POST',
      url: '/vision/watch',
      headers: authHeader,
      payload: { sessionId: '42', source: 'camera', frame, feedId },
    });
    expect(activeResponse.statusCode).toBe(200);
    expect(modelCalls).toBe(1);
    expect(reserveCalls).toBe(1);
    expect(recordCalls).toBe(1);

    // Clearing watch_for returns to zero model calls and zero reservations.
    await service.setInstruction('42', 'camera', null);
    const idleAgain = await app.inject({
      method: 'POST',
      url: '/vision/watch',
      headers: authHeader,
      payload: { sessionId: '42', source: 'camera', frame, feedId },
    });
    expect(idleAgain.statusCode).toBe(200);
    expect(modelCalls).toBe(1);
    expect(reserveCalls).toBe(1);
    expect(recordCalls).toBe(1);

    // Ended sessions still return 404 so the iPhone LiveFrameStreamer stops cleanly.
    const ended = await app.inject({
      method: 'POST',
      url: '/vision/watch',
      headers: authHeader,
      payload: { sessionId: '99', source: 'camera', frame, feedId },
    });
    expect(ended.statusCode).toBe(404);
    expect(modelCalls).toBe(1);
    expect(reserveCalls).toBe(1);
  });
});
