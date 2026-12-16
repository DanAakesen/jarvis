import { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { buildApp, type BuildAppOptions } from '../app.js';
import { loadConfig } from '../config.js';
import { createBrowserAgent, createBrowserAgentModule } from '../core/browser-agent.js';
import type { ConversationAgentInput } from '../core/chat-agent.js';
import { createDecisionResolver } from '../core/decision-provider.js';
import {
  createJevReflexClassifier,
  findChatReflexReplay,
  type ReflexClassifier,
} from '../core/reflex.js';
import type { ToolCallStore } from '../core/tool-calls.js';
import type { RegisteredTool } from '../core/tool-registry.js';
import type { WindowsBrowserFrame } from '../core/windows-browser.js';
import {
  WINDOWS_APP_V2_WHOLE_REQUEST_INSTRUCTIONS,
  type ReflexDecisionRequestShape,
} from '../core/windows-app-decision.js';
import { lookupSequentialWindowsAppDecisionOutcome } from '../core/windows-app-decision-adapter.js';
import { windowsOriginForMessage, windowsTurn, type WindowsTurnOrigin } from '../core/windows-origin.js';
import { workspaceCommandTool } from '../core/workspace-commands.js';
import type { BackendModule } from '../modules.js';
import { failureCopy, type WorkspaceCommand, type WorkspaceSnapshot } from '@jarvis/contracts';
import type { ConversationMessage, ConversationStore } from '../core/conversation-store.js';
import { createLogger } from '../logging.js';
import type { PiVoiceAgent } from './pi-voice.js';
import { createVoiceRelayModule, VOICE_SUBPROTOCOL } from './relay.js';
import { createVirtualClock, settle } from './virtual-clock.testkit.js';

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const cleanups: Array<() => Promise<void>> = [];
// The relay's quiet windows run on this virtual clock; the tests move it instead of waiting.
let clock = createVirtualClock();
let liveSockets: WebSocket[] = [];

beforeEach(() => {
  clock = createVirtualClock();
  liveSockets = [];
});

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(cleanup => cleanup()));
});

/** Lets `milliseconds` of relay time pass, firing each timer that falls due after the traffic before it has landed. */
async function sleep(milliseconds: number) {
  const target = clock.now() + milliseconds;
  await settle(liveSockets);
  for (let next = clock.nextDeadline(); next !== undefined && next <= target; next = clock.nextDeadline()) {
    clock.runTo(next);
    await settle(liveSockets);
  }
  clock.runTo(target);
  await settle(liveSockets);
}

/** A latency inside a fake store or agent: it ends when the test's clock reaches it. */
const later = (milliseconds: number) => new Promise<void>(resolve => { clock.setTimeout(resolve, milliseconds); });

async function until(check: () => boolean, label: string, attempts = 800) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (check()) return;
    await settle(liveSockets);
    if (check()) return;
    const next = clock.nextDeadline();
    if (next !== undefined) clock.runTo(next);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function startRelay(store: ConversationStore, piAgent: PiVoiceAgent, logs?: string[], extra: {
  reflexClassifier?: ReflexClassifier; toolCallStore?: ToolCallStore; modules?: BackendModule[];
  piAuth?: BuildAppOptions['piAuth'];
} = {}) {
  const upstream = new WebSocketServer({ port: 0 });
  const upstreamSockets: WebSocket[] = [];
  const upstreamEvents: Record<string, unknown>[] = [];
  upstream.on('connection', (socket) => {
    upstreamSockets.push(socket);
    liveSockets.push(socket);
    socket.on('message', (data) => {
      upstreamEvents.push(JSON.parse(data.toString()) as Record<string, unknown>);
    });
    socket.send(JSON.stringify({
      type: 'session.started',
      session: { id: 'live-session', audio: { format: { type: 'audio/pcm', rate: 24_000 } } },
    }));
  });
  await new Promise<void>(resolve => upstream.once('listening', resolve));
  const upstreamUrl = `ws://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  const app = buildApp(
    config,
    logs
      ? createLogger({ ...config, logLevel: 'info' }, undefined, new Writable({
        write(chunk: Buffer, _encoding, done) { logs.push(chunk.toString()); done(); },
      }))
      : createLogger({ ...config, logLevel: 'fatal' }, undefined, new Writable({
        write(_chunk: Buffer, _encoding, done) { done(); },
      })),
    {
      auth: async () => ({
        objectId: config.auth.ownerObjectId,
        tenantId: config.auth.tenantId,
        displayName: 'Dan',
      }),
      conversationStore: store,
      piAgent,
      ...(extra.reflexClassifier ? { reflexClassifier: extra.reflexClassifier } : {}),
      ...(extra.toolCallStore ? { toolCallStore: extra.toolCallStore } : {}),
      ...(extra.piAuth ? { piAuth: extra.piAuth } : {}),
      modules: [...(extra.modules ?? []), createVoiceRelayModule({
        getToken: async () => 'token',
        connect: () => new WebSocket(upstreamUrl),
        // The fake upstream never confirms a close; the relay's real drain timer is the only wait left.
        drainTimeoutMs: 50,
        clock,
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
  liveSockets.push(browser);
  browser.on('message', (data) => {
    received.push(JSON.parse(data.toString()) as Record<string, unknown>);
  });
  cleanups.push(async () => {
    browser.terminate();
    await app.close();
    for (const socket of upstreamSockets) socket.terminate();
    upstream.close();
  });
  await until(
    () => received.some(event => event.type === 'jarvis.session.ready') &&
      upstreamSockets.length === 1,
    'GPT-Live relay readiness',
  );
  return { app, browser, received, upstreamEvents, upstreamSockets, broker: app.workspaceCommands, owner: config.auth.ownerObjectId };
}

describe('GPT-Live authoritative client events', () => {
  it('preserves exact activity, response identity, speaker and persistence order across overlap', async () => {
    const writes: Array<{
      role: string;
      text: string;
      sourceItemId?: string;
    }> = [];
    let messageId = 100;
    const store = {
      createSession: async () => ({
        id: '70', channel: 'voice', language: 'en', startedAt: new Date(), endedAt: null,
      }),
      endSession: async () => true,
      addMessage: async (input: {
        sessionId: string;
        role: string;
        text: string;
        model: string | null;
        sourceItemId?: string;
      }) => {
        if (input.role === 'jarvis') await later(850);
        writes.push({
          role: input.role,
          text: input.text,
          ...(input.sourceItemId ? { sourceItemId: input.sourceItemId } : {}),
        });
        messageId += 1;
        return {
          id: String(messageId),
          sessionId: input.sessionId,
          role: input.role,
          text: input.text,
          model: input.model,
          at: new Date(),
        } as ConversationMessage;
      },
    } as unknown as ConversationStore;
    const inputs: ConversationAgentInput[] = [];
    const agent: PiVoiceAgent = {
      async *stream(input) {
        inputs.push(input);
        yield input.text === 'Cannot save that'
          ? 'I could not save it.'
          : 'It is saved now.';
      },
    };
    const relay = await startRelay(store, agent);
    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    await until(
      () => relay.received.some(event =>
        event.type === 'jarvis.voice.activity' && event.state === 'listening'
      ),
      'listening activity',
    );

    relay.upstreamSockets[0]!.send(JSON.stringify({
      type: 'session.input_transcript.delta',
      event_id: 'input-1',
      delta: 'Cannot save that',
      start_ms: 0,
      end_ms: 100,
    }));
    relay.upstreamSockets[0]!.send(JSON.stringify({
      type: 'session.delegation.created',
      event_id: 'delegation-1',
      offset_ms: 100,
      delegation: { id: 'delegate-1', target: 'client' },
    }));
    await until(() => inputs.length === 1, 'first delegated PI turn');

    const firstOutput = {
      type: 'session.output_transcript.delta',
      event_id: 'output-1',
      delta: 'I could not save it.',
    };
    relay.upstreamSockets[0]!.send(JSON.stringify(firstOutput));
    relay.upstreamSockets[0]!.send(JSON.stringify({
      type: 'session.output_audio.delta',
      event_id: 'audio-1',
      delta: 'AAE=',
      start_ms: 101,
      end_ms: 200,
    }));
    relay.upstreamSockets[0]!.send(JSON.stringify(firstOutput));
    await until(
      () => relay.received.some(event =>
        event.type === 'jarvis.voice.activity' && event.state === 'speaking'
      ),
      'speaking activity',
    );

    relay.upstreamSockets[0]!.send(JSON.stringify({
      type: 'session.input_transcript.delta',
      event_id: 'input-2',
      delta: 'Correct it',
      start_ms: 201,
      end_ms: 300,
    }));
    relay.upstreamSockets[0]!.send(JSON.stringify({
      type: 'session.delegation.created',
      event_id: 'delegation-2',
      offset_ms: 300,
      delegation: { id: 'delegate-2', target: 'client' },
    }));
    await until(() => inputs.length === 2, 'second delegated PI turn', 1_000);

    relay.upstreamSockets[0]!.send(JSON.stringify({
      type: 'session.output_transcript.delta',
      event_id: 'output-2',
      delta: 'It is saved now.',
    }));
    relay.upstreamSockets[0]!.send(JSON.stringify({
      type: 'session.output_audio.delta',
      event_id: 'audio-2',
      delta: 'AQI=',
    }));
    await until(() => writes.length === 4, 'serialized transcript writes', 1_000);

    expect(inputs.map(input => input.text)).toEqual(['Cannot save that', 'Correct it']);
    expect(writes.map(write => `${write.role}:${write.text}`)).toEqual([
      'dan:Cannot save that',
      'jarvis:I could not save it.',
      'dan:Correct it',
      'jarvis:It is saved now.',
    ]);
    expect(writes.every(write => write.sourceItemId?.startsWith(
      write.role === 'dan' ? 'input_' : 'voice_'
    ))).toBe(true);

    const assistantDeltas = relay.received.filter(event =>
      event.type === 'jarvis.voice.output_transcript.delta'
    );
    expect(assistantDeltas.map(event => event.delta)).toEqual([
      'I could not save it.',
      'It is saved now.',
    ]);
    expect(assistantDeltas.every(event =>
      typeof event.responseId === 'string' &&
      typeof event.eventId === 'string'
    )).toBe(true);
    expect(relay.received.some(event =>
      event.type === 'jarvis.voice.audio.delta' && event.eventId === 'audio-1'
    )).toBe(true);
    const outputStates = relay.received.filter(event =>
      event.type === 'jarvis.voice.activity'
    ).map(event => event.state);
    expect(outputStates).toEqual(expect.arrayContaining([
      'listening',
      'thinking',
      'speaking',
    ]));
    expect(relay.received.some(event =>
      event.type === 'jarvis.voice.response.cancelled' &&
      event.responseId === assistantDeltas[0]?.responseId
    )).toBe(true);
  }, 15_000);

  it('keeps natural GPT-Live backchannels in the full-duplex path', async () => {
    const store = {
      createSession: async () => ({
        id: '71', channel: 'voice', language: 'en', startedAt: new Date(), endedAt: null,
      }),
      endSession: async () => true,
      addMessage: async (input: {
        sessionId: string;
        role: string;
        text: string;
        model: string | null;
      }) => ({
        id: '710',
        sessionId: input.sessionId,
        role: input.role,
        text: input.text,
        model: input.model,
        at: new Date(),
      } as ConversationMessage),
    } as unknown as ConversationStore;
    const agent: PiVoiceAgent = {
      async *stream() { yield 'unused'; },
    };
    const relay = await startRelay(store, agent);
    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    relay.upstreamSockets[0]!.send(JSON.stringify({
      type: 'session.output_transcript.delta',
      event_id: 'natural-backchannel',
      delta: 'One moment.',
    }));
    relay.upstreamSockets[0]!.send(JSON.stringify({
      type: 'session.output_audio.delta',
      event_id: 'natural-backchannel-audio',
      delta: 'AAE=',
    }));

    await until(() => relay.received.some(event =>
      event.type === 'jarvis.voice.audio.delta' &&
      event.eventId === 'natural-backchannel-audio'
    ), 'natural GPT-Live audio');
    expect(relay.received).toContainEqual(expect.objectContaining({
      type: 'jarvis.voice.output_transcript.delta',
      eventId: 'natural-backchannel',
      delta: 'One moment.',
    }));
    expect(relay.received.some(event => event.type === 'jarvis.session.failed')).toBe(false);
  });

  it('persists a natural nondelegated owner turn before the assistant response', async () => {
    const writes: Array<{ role: string; text: string }> = [];
    const store = {
      createSession: async () => ({
        id: '711', channel: 'voice', language: 'en', startedAt: new Date(), endedAt: null,
      }),
      endSession: async () => true,
      addMessage: async (input: {
        sessionId: string;
        role: string;
        text: string;
        model: string | null;
      }) => {
        writes.push({ role: input.role, text: input.text });
        return {
          id: String(800 + writes.length),
          sessionId: input.sessionId,
          role: input.role,
          text: input.text,
          model: input.model,
          at: new Date(),
        } as ConversationMessage;
      },
    } as unknown as ConversationStore;
    const inputs: ConversationAgentInput[] = [];
    const relay = await startRelay(store, {
      async *stream(input) {
        inputs.push(input);
        yield 'PI should not own this direct turn.';
      },
    });
    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    relay.upstreamSockets[0]!.send(JSON.stringify({
      type: 'session.input_transcript.delta',
      event_id: 'direct-input',
      delta: 'Hello Jarvis',
      start_ms: 0,
      end_ms: 100,
    }));
    relay.upstreamSockets[0]!.send(JSON.stringify({
      type: 'session.output_transcript.delta',
      event_id: 'direct-output',
      delta: 'Hello Dan.',
    }));
    relay.upstreamSockets[0]!.send(JSON.stringify({
      type: 'session.output_audio.delta',
      event_id: 'direct-audio',
      delta: 'AAE=',
    }));

    await until(() => writes.length === 2, 'direct transcript persistence');
    expect(inputs).toEqual([]);
    expect(writes).toEqual([
      { role: 'dan', text: 'Hello Jarvis' },
      { role: 'jarvis', text: 'Hello Dan.' },
    ]);
    await until(() => relay.received.some(event =>
      event.type === 'jarvis.voice.input_transcript.completed' && event.transcript === 'Hello Jarvis'
    ), 'completed input transcript');
  });

  it('does not let continuous input PCM overwrite delegated thinking', async () => {
    const store = {
      createSession: async () => ({
        id: '712', channel: 'voice', language: 'en', startedAt: new Date(), endedAt: null,
      }),
      endSession: async () => true,
      addMessage: async (input: {
        sessionId: string;
        role: string;
        text: string;
        model: string | null;
      }) => ({
        id: '720',
        sessionId: input.sessionId,
        role: input.role,
        text: input.text,
        model: input.model,
        at: new Date(),
      } as ConversationMessage),
    } as unknown as ConversationStore;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const relay = await startRelay(store, {
      // eslint-disable-next-line require-yield
      async *stream() {
        await held;
      },
    });
    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    relay.upstreamSockets[0]!.send(JSON.stringify({
      type: 'session.input_transcript.delta',
      event_id: 'thinking-input',
      delta: 'Find the current status',
      start_ms: 0,
      end_ms: 100,
    }));
    relay.upstreamSockets[0]!.send(JSON.stringify({
      type: 'session.delegation.created',
      event_id: 'thinking-delegation',
      offset_ms: 100,
      delegation: { id: 'delegate-thinking', target: 'client' },
    }));
    await until(() => relay.received.some(event =>
      event.type === 'jarvis.voice.activity' && event.state === 'thinking'
    ), 'thinking activity');
    relay.browser.send(JSON.stringify({
      type: 'jarvis.voice.input_audio.append',
      audio: 'AAE=',
    }));
    await sleep(50);
    const states = relay.received.filter(event =>
      event.type === 'jarvis.voice.activity'
    ).map(event => event.state);
    expect(states.at(-1)).toBe('thinking');
    release();
  });

  it.each([false, true])('sends the whole current turn to PI regardless of offset (Windows tab %s)', async windows => {
    const writes: Array<{ role: string; text: string }> = [];
    const store = {
      createSession: async () => ({
        id: '713', channel: 'voice', language: 'en', startedAt: new Date(), endedAt: null,
      }),
      endSession: async () => true,
      addMessage: async (input: {
        sessionId: string;
        role: string;
        text: string;
        model: string | null;
      }) => {
        writes.push({ role: input.role, text: input.text });
        return {
          id: String(900 + writes.length),
          sessionId: input.sessionId,
          role: input.role,
          text: input.text,
          model: input.model,
          at: new Date(),
        } as ConversationMessage;
      },
    } as unknown as ConversationStore;
    const inputs: ConversationAgentInput[] = [];
    const relay = await startRelay(store, {
      async *stream(input) {
        inputs.push(input);
        yield `Latest: ${input.text}`;
      },
    });
    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    const grant = crypto.randomUUID();
    if (windows) {
      const lease = crypto.randomUUID(), tabId = 'web-' + crypto.randomUUID();
      const connection = relay.broker.connect(relay.owner, () => true, false, lease);
      relay.broker.updateSnapshot(relay.owner, connection.sessionId, {
        device: { kind: 'desktop' }, windows: [{ viewId: tabId, title: 'Forecast' }], contextPanelOpen: true,
      }, lease);
      relay.browser.send(JSON.stringify({ type: 'jarvis.voice.input_audio.append', audio: 'AAE=',
        windowsOrigin: { sessionId: connection.sessionId, surface: 'browser', tabId }, windowsTabGrant: grant }));
      await until(() => relay.upstreamEvents.some(e => e.type === 'session.input_audio.append'), 'provider audio');
      expect(JSON.stringify(relay.upstreamEvents)).not.toContain(grant);
    }
    relay.upstreamSockets[0]!.send(JSON.stringify({
      type: 'session.input_transcript.delta',
      event_id: 'old-input',
      delta: 'Old request',
      start_ms: 0,
      end_ms: 100,
    }));
    relay.upstreamSockets[0]!.send(JSON.stringify({
      type: 'session.output_transcript.delta',
      event_id: 'old-direct-output',
      delta: 'Short answer.',
    }));
    await until(() => writes.some(write => write.role === 'dan'), 'old direct owner write');
    relay.upstreamSockets[0]!.send(JSON.stringify({
      type: 'session.input_transcript.delta',
      event_id: 'new-input',
      delta: 'New request',
      start_ms: 201,
      end_ms: 300,
    }));
    // The offset lies before the new words; it is not where the turn ends, so it must not drop them.
    relay.upstreamSockets[0]!.send(JSON.stringify({
      type: 'session.delegation.created',
      event_id: 'offset-delegation',
      offset_ms: 100,
      delegation: { id: 'delegate-offset', target: 'client' },
    }));
    await until(() => inputs.length === 1, 'delegated owner turn');
    await sleep(100);
    expect(inputs.map(input => input.text)).toEqual(['New request']);
    expect(inputs[0]?.windowsVoiceTabShared).toBe(windows ? true : undefined);
    expect(JSON.stringify(inputs)).not.toContain(grant);
  }, 15_000);

  describe('delegation that precedes its owner transcript', () => {
    const recordingStore = (writes: Array<{ id: string; role: string; text: string }>) => ({
      createSession: async () => ({
        id: '714', channel: 'voice', language: 'en', startedAt: new Date(), endedAt: null,
      }),
      endSession: async () => true,
      addMessage: async (input: {
        sessionId: string;
        role: string;
        text: string;
        model: string | null;
      }) => {
        const id = String(1000 + writes.length);
        writes.push({ id, role: input.role, text: input.text });
        return {
          id, sessionId: input.sessionId, role: input.role, text: input.text,
          model: input.model, at: new Date(),
        } as ConversationMessage;
      },
    } as unknown as ConversationStore);
    const send = (relay: Awaited<ReturnType<typeof startRelay>>, event: Record<string, unknown>) =>
      relay.upstreamSockets[0]!.send(JSON.stringify(event));
    const commentary = (relay: Awaited<ReturnType<typeof startRelay>>) =>
      relay.upstreamEvents.filter(event => event.type === 'session.commentary.append');
    const expectOpen = (relay: Awaited<ReturnType<typeof startRelay>>) => {
      expect(relay.browser.readyState).toBe(WebSocket.OPEN);
      expect(relay.received.some(event => event.type === 'jarvis.session.failed')).toBe(false);
    };

    it('delegates the first turn without closing the session', async () => {
      const writes: Array<{ id: string; role: string; text: string }> = [];
      const inputs: ConversationAgentInput[] = [];
      const relay = await startRelay(recordingStore(writes), {
        async *stream(input) {
          inputs.push(input);
          yield 'Result ready.';
        },
      });
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      send(relay, {
        type: 'session.delegation.created',
        event_id: 'first-delegation',
        offset_ms: 300,
        delegation: { id: 'delegate-first', target: 'client' },
      });
      await sleep(50);
      send(relay, {
        type: 'session.input_transcript.delta',
        event_id: 'first-input',
        delta: 'Find the status',
        start_ms: 0,
        end_ms: 300,
      });
      await until(() => commentary(relay).length === 1, 'first delegated result');
      send(relay, {
        type: 'session.output_transcript.delta',
        event_id: 'first-output',
        delta: 'Here is the status.',
      });
      await until(() => writes.length === 2, 'ordered persistence');

      expect(inputs).toHaveLength(1);
      expect(inputs[0]).toEqual(expect.objectContaining({ text: 'Find the status', messageId: '1000' }));
      expect(commentary(relay)).toEqual([expect.objectContaining({
        delegation_id: 'delegate-first',
        content: 'Result ready.',
      })]);
      expect(writes.map(({ role, text }) => ({ role, text }))).toEqual([
        { role: 'dan', text: 'Find the status' },
        { role: 'jarvis', text: 'Here is the status.' },
      ]);
      expectOpen(relay);
    }, 15_000);

    it('does not reuse a persisted direct turn for the next delegation', async () => {
      const writes: Array<{ id: string; role: string; text: string }> = [];
      const inputs: ConversationAgentInput[] = [];
      const relay = await startRelay(recordingStore(writes), {
        async *stream(input) {
          inputs.push(input);
          yield 'Result ready.';
        },
      });
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      send(relay, {
        type: 'session.input_transcript.delta',
        event_id: 'direct-input',
        delta: 'Hello Jarvis',
        start_ms: 0,
        end_ms: 100,
      });
      send(relay, {
        type: 'session.output_transcript.delta',
        event_id: 'direct-output',
        delta: 'Hello Dan.',
      });
      await until(() => writes.length === 2, 'direct turn persistence');
      send(relay, {
        type: 'session.delegation.created',
        event_id: 'second-delegation',
        offset_ms: 400,
        delegation: { id: 'delegate-second', target: 'client' },
      });
      await sleep(50);
      send(relay, {
        type: 'session.input_transcript.delta',
        event_id: 'second-input',
        delta: 'Check my calendar',
        start_ms: 200,
        end_ms: 400,
      });
      await until(() => commentary(relay).length === 1, 'delegated result');
      send(relay, {
        type: 'session.output_transcript.delta',
        event_id: 'second-output',
        delta: 'Your calendar is clear.',
      });
      await until(() => writes.length === 4, 'ordered persistence');

      expect(inputs).toHaveLength(1);
      expect(inputs[0]?.text).toBe('Check my calendar');
      expect(commentary(relay)).toHaveLength(1);
      expect(writes.map(({ role, text }) => ({ role, text }))).toEqual([
        { role: 'dan', text: 'Hello Jarvis' },
        { role: 'jarvis', text: 'Hello Dan.' },
        { role: 'dan', text: 'Check my calendar' },
        { role: 'jarvis', text: 'Your calendar is clear.' },
      ]);
      expectOpen(relay);
    }, 15_000);

    it('does not reuse the previous delegated turn for the next delegation', async () => {
      const writes: Array<{ id: string; role: string; text: string }> = [];
      const inputs: ConversationAgentInput[] = [];
      const relay = await startRelay(recordingStore(writes), {
        async *stream(input) {
          inputs.push(input);
          yield 'Result ready.';
        },
      });
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      send(relay, {
        type: 'session.input_transcript.delta',
        event_id: 'one-input',
        delta: 'First task',
        start_ms: 0,
        end_ms: 100,
      });
      send(relay, {
        type: 'session.delegation.created',
        event_id: 'one-delegation',
        offset_ms: 100,
        delegation: { id: 'delegate-one', target: 'client' },
      });
      await until(() => commentary(relay).length === 1, 'first delegated result');
      send(relay, {
        type: 'session.output_transcript.delta',
        event_id: 'one-output',
        delta: 'First done.',
      });
      await until(() => writes.length === 2, 'first turn persistence');
      send(relay, {
        type: 'session.delegation.created',
        event_id: 'two-delegation',
        offset_ms: 500,
        delegation: { id: 'delegate-two', target: 'client' },
      });
      await sleep(50);
      send(relay, {
        type: 'session.input_transcript.delta',
        event_id: 'two-input',
        delta: 'Second task',
        start_ms: 300,
        end_ms: 500,
      });
      await until(() => commentary(relay).length === 2, 'second delegated result');
      send(relay, {
        type: 'session.output_transcript.delta',
        event_id: 'two-output',
        delta: 'Second done.',
      });
      await until(() => writes.length === 4, 'second turn persistence');

      expect(inputs.map(input => input.text)).toEqual(['First task', 'Second task']);
      expect(commentary(relay).map(event => event.delegation_id)).toEqual([
        'delegate-one',
        'delegate-two',
      ]);
      expect(writes.map(({ role, text }) => ({ role, text }))).toEqual([
        { role: 'dan', text: 'First task' },
        { role: 'jarvis', text: 'First done.' },
        { role: 'dan', text: 'Second task' },
        { role: 'jarvis', text: 'Second done.' },
      ]);
      expectOpen(relay);
    }, 15_000);
  });

  it('sends a controlled PI failure commentary without switching engines', async () => {
    const store = {
      createSession: async () => ({
        id: '72', channel: 'voice', language: 'en', startedAt: new Date(), endedAt: null,
      }),
      endSession: async () => true,
      addMessage: async (input: { sessionId: string; role: string; text: string; model: string | null }) => ({
        id: '720',
        sessionId: input.sessionId,
        role: input.role,
        text: input.text,
        model: input.model,
        at: new Date(),
      } as ConversationMessage),
    } as unknown as ConversationStore;
    const agent: PiVoiceAgent = {
      // eslint-disable-next-line require-yield
      async *stream() {
        throw new Error('authoritative PI failure');
      },
    };
    const relay = await startRelay(store, agent);
    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    relay.upstreamSockets[0]!.send(JSON.stringify({
      type: 'session.input_transcript.delta',
      event_id: 'failure-input',
      delta: 'Save the item',
      start_ms: 0,
      end_ms: 100,
    }));
    relay.upstreamSockets[0]!.send(JSON.stringify({
      type: 'session.delegation.created',
      event_id: 'failure-delegation',
      offset_ms: 100,
      delegation: { id: 'delegate-failure', target: 'client' },
    }));
    await until(() => relay.upstreamEvents.some(event =>
      event.type === 'session.commentary.append' &&
      event.content === failureCopy.cut_off.voice
    ), 'authoritative PI failure commentary');

    expect(relay.upstreamEvents.filter(event =>
      event.type === 'session.commentary.append'
    )).toEqual([
      expect.objectContaining({
        delegation_id: 'delegate-failure',
        content: failureCopy.cut_off.voice,
      }),
    ]);
    expect(relay.received.some(event => event.type === 'jarvis.session.failed')).toBe(false);
  });

  describe('PI work in flight', () => {
    const storeFor = (id: string) => ({
      createSession: async () => ({
        id, channel: 'voice', language: 'en', startedAt: new Date(), endedAt: null,
      }),
      endSession: async () => true,
      addMessage: async (input: { sessionId: string; role: string; text: string; model: string | null }) => ({
        id: `${id}0`,
        sessionId: input.sessionId,
        role: input.role,
        text: input.text,
        model: input.model,
        at: new Date(),
      } as ConversationMessage),
    } as unknown as ConversationStore);

    // Each PI turn waits until the test hands it a reply, and records whether it was aborted first.
    const gatedAgent = () => {
      const runs: Array<{ text: string; aborted: () => boolean; reply: (text: string) => void }> = [];
      const agent: PiVoiceAgent = {
        async *stream(input, _authorization, signal) {
          let reply!: (text: string) => void;
          const answer = new Promise<string>((resolve, reject) => {
            reply = resolve;
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
          runs.push({ text: input.text, aborted: () => signal.aborted, reply });
          yield await answer;
        },
      };
      return { agent, runs };
    };

    const say = (relay: Awaited<ReturnType<typeof startRelay>>, id: string, text: string, from: number, to: number) =>
      relay.upstreamSockets[0]!.send(JSON.stringify({
        type: 'session.input_transcript.delta', event_id: id, delta: text, start_ms: from, end_ms: to,
      }));
    const delegate = (relay: Awaited<ReturnType<typeof startRelay>>, id: string, offset: number) =>
      relay.upstreamSockets[0]!.send(JSON.stringify({
        type: 'session.delegation.created', event_id: `${id}-event`, offset_ms: offset,
        delegation: { id, target: 'client' },
      }));
    const heard = (relay: Awaited<ReturnType<typeof startRelay>>, text: string) =>
      relay.received.some(event => event.type === 'jarvis.voice.input_transcript.delta' && event.delta === text);
    const commentary = (relay: Awaited<ReturnType<typeof startRelay>>) =>
      relay.upstreamEvents.filter(event => event.type === 'session.commentary.append');

    it.each([false, true])('opens a named website from Windows Voice and speaks the receipt without starting PI (shared tab %s)', async shared => {
      const order: string[] = [];
      const inputs: ConversationAgentInput[] = [];
      const logs: string[] = [];
      const decide = vi.fn(async () => ({ operation: 'done' as const, confidence: 1 }));
      const browserAgent = createBrowserAgent({ decide }, { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' as const }) });
      let decisionCalls = 0;
      const relay = await startRelay(storeFor('720'), {
        async *stream(input) { order.push('pi'); inputs.push(input); yield 'PI answered.'; },
      }, logs, {
        reflexClassifier: {
          classify: async (_text, targets) => {
            decisionCalls += 1;
            order.push('decision');
            await later(30);
            return { addressed: true, intent: 'action', confidence: 0.95, needsConfirmation: false, wholeRequest: true,
              target: decisionCalls === 1 ? targets.find(({ choice }) => choice === 'open_web_orca') ?? null : null };
          },
        },
        toolCallStore: { record: async () => undefined } as unknown as ToolCallStore,
        modules: [createBrowserAgentModule(browserAgent)],
      });
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      // The Windows app: it acknowledges workspace commands and answers each browser frame with its receipt.
      const lease = crypto.randomUUID(), tabId = 'web-' + crypto.randomUUID(), grant = crypto.randomUUID();
      const connection: { sessionId: string } = relay.broker.connect(relay.owner, (event, data) => {
        if (event === 'workspace-command' && 'command' in data) {
          setImmediate(() => relay.broker.acknowledge(relay.owner, connection.sessionId, data.command.commandId, true));
        }
        return true;
      }, false, lease);
      relay.broker.updateSnapshot(relay.owner, connection.sessionId, {
        device: { kind: 'desktop' }, windows: [{ viewId: tabId, title: 'Start' }], contextPanelOpen: false,
      }, lease);
      const frames: WindowsBrowserFrame[] = [];
      relay.broker.windowsBrowser.connect(relay.owner, connection.sessionId, (frame) => {
        if (frame.kind === 'cancel') return true;
        frames.push(frame);
        order.push(frame.kind);
        // Decision takes 30 ms and the open 40 ms of relay time; the read answers at once.
        const answer = (receipt: () => void) => frame.kind === 'open' ? clock.setTimeout(receipt, 40) : setImmediate(receipt);
        answer(() => relay.broker.windowsBrowser.receipt(relay.owner, connection.sessionId, frame.id, frame.tabId, true,
          frame.kind === 'open' ? { tabId: frame.tabId } : { tabId: frame.tabId, snapshotId: crypto.randomUUID(), title: 'Orca',
            url: 'https://orca.dev/', elements: [{ index: 0, role: 'link', name: 'Docs', value: '' }] }));
        return true;
      });
      relay.browser.send(JSON.stringify({ type: 'jarvis.voice.input_audio.append', audio: 'AAE=',
        windowsOrigin: shared ? { sessionId: connection.sessionId, surface: 'browser', tabId } : { sessionId: connection.sessionId, surface: 'desktop' },
        ...(shared ? { windowsTabGrant: grant } : {}) }));
      await until(() => relay.upstreamEvents.some(event => event.type === 'session.input_audio.append'), 'provider audio');
      say(relay, 'orca-input', 'Open Orca', 0, 100);
      delegate(relay, 'delegate-orca', 100);
      await until(() => commentary(relay).length > 0, 'spoken fast-path answer');
      await sleep(100);
      expect(commentary(relay)).toEqual([expect.objectContaining({ delegation_id: 'delegate-orca', content: 'Opened Orca.' })]);
      // Decision, then the native open and read; PI never starts and nothing acts on the page.
      expect(order).toEqual(['decision', 'open', 'inspect']);
      expect(inputs).toEqual([]);
      expect(decide).not.toHaveBeenCalled();
      expect(frames.map(({ kind, tabId: frameTab, grant: frameGrant, ...rest }) => ({ kind, frameTab, frameGrant,
        ...('url' in rest ? { url: rest.url, create: rest.create } : {}) }))).toEqual([
        // From the desktop, the tab the app lists as last selected is reused, unshared (#2553); a shared tab keeps its grant.
        { kind: 'open', frameTab: tabId, frameGrant: shared ? grant : undefined, url: 'https://orca.dev/', create: false },
        { kind: 'inspect', frameTab: tabId, frameGrant: shared ? grant : undefined },
      ]);
      const entries = logs.flatMap(chunk => chunk.split('\n').filter(Boolean)).map(line => JSON.parse(line) as Record<string, unknown>);
      expect(entries.find(({ msg }) => msg === 'reflex.decision')).toMatchObject({ source: 'voice-final', executed: true, replyReady: true,
        decisionMs: expect.any(Number), actionMs: expect.any(Number) });
      // Timed on the relay's own clock from when Decision started, so it is exactly Decision plus the open: a regression to
      // mixing the relay clock with the process clock, or to timing only the handover to speech, changes these numbers.
      expect(entries.find(({ msg }) => msg === 'voice.fast_path_turn')).toMatchObject({ outcome: 'ok', transcriptToFirstTextMs: 70,
        transcriptToDoneMs: 70 });
      expect(entries.some(({ msg }) => msg === 'voice.pi_turn')).toBe(false);
      expect(JSON.stringify(entries).toLowerCase()).not.toContain('orca.dev');

      // PI never saw that turn, so the next one it handles in this call is told, once, what was opened and said.
      say(relay, 'docs-input', 'Search the docs there', 300, 400);
      delegate(relay, 'delegate-docs', 400);
      await until(() => inputs.length === 1, 'PI turn after the open');
      say(relay, 'thanks-input', 'Close it', 600, 700);
      delegate(relay, 'delegate-thanks', 700);
      await until(() => inputs.length === 2, 'second PI turn');
      expect(inputs.map(({ text }) => text)).toEqual(['Search the docs there', 'Close it']);
      expect(inputs[0]!.fastPathNote).toMatch(/^\[Dan's previous message in this conversation was answered by the fast decision path without you/u);
      expect(inputs[0]!.fastPathNote).toContain('Jarvis told Dan: "Opened Orca."');
      expect(inputs[0]!.fastPathNote).toContain(`The page is in internal browser tab ${frames[0]!.tabId}.`);
      expect(inputs[1]!.fastPathNote).toBeUndefined();
      expect(frames.filter(({ kind }) => kind === 'open')).toHaveLength(1);
    }, 20_000);

    it('proves Voice dispatch counts across browser open, shared-tab scroll, workspace nav, terminal errors, and PI pass-through (#2553)', async () => {
      const inputs: ConversationAgentInput[] = [];
      const workspaceSent: Array<Record<string, unknown>> = [];
      const logs: string[] = [];
      let scrolled = false;
      let decisionStep = 0;
      const browserAgent = createBrowserAgent(
        { decide: async () => ({ operation: 'scroll_down', targetIndex: 0, confidence: 0.95, completesGoal: true }) },
        { generateText: async () => null, verifyCompletion: async () => ({ status: 'not_complete' as const }) },
      );
      const relay = await startRelay(storeFor('72058'), {
        async *stream(input) { inputs.push(input); yield 'PI answered.'; },
      }, logs, {
        reflexClassifier: {
          classify: async (_text, targets) => {
            decisionStep += 1;
            if (decisionStep === 1) {
              return { addressed: true, intent: 'action', confidence: 0.95, needsConfirmation: false, wholeRequest: true,
                target: targets.find(({ choice }) => choice === 'open_web_youtube') ?? null };
            }
            if (decisionStep === 2) {
              return { addressed: true, intent: 'action', confidence: 0.95, needsConfirmation: false, wholeRequest: true,
                target: targets.find(({ choice }) => choice === 'open_web_orca_new_tab') ?? null };
            }
            if (decisionStep === 3) {
              return { addressed: true, intent: 'action', confidence: 0.95, needsConfirmation: false, wholeRequest: true,
                target: targets.find(({ choice }) => choice === 'browser_shared_page') ?? null };
            }
            if (decisionStep === 4) {
              return { addressed: true, intent: 'action', confidence: 0.95, needsConfirmation: false, wholeRequest: true,
                target: targets.find(({ arguments: a }) => a.operation === 'navigate' && a.page === 'notes') ?? null };
            }
            if (decisionStep === 5) {
              return { addressed: true, intent: 'action', confidence: 0.95, needsConfirmation: false, wholeRequest: true,
                target: null, terminalCommand: 'missing' };
            }
            if (decisionStep === 6) {
              return { addressed: true, intent: 'action', confidence: 0.95, needsConfirmation: false, wholeRequest: true,
                target: null, terminalCommand: 'ambiguous' };
            }
            if (decisionStep === 7) {
              return { addressed: true, intent: 'action', confidence: 0.95, needsConfirmation: false, wholeRequest: true,
                target: null, terminalCommand: 'unsupported' };
            }
            if (decisionStep === 8) {
              return { addressed: true, intent: 'question', confidence: 0.95, needsConfirmation: false, wholeRequest: true,
                target: null };
            }
            return { addressed: true, intent: 'action', confidence: 0.95, needsConfirmation: false, wholeRequest: false,
              target: targets.find(({ choice }) => choice === 'open_web_youtube') ?? null };
          },
        },
        toolCallStore: { record: async () => undefined } as unknown as ToolCallStore,
        modules: [
          createBrowserAgentModule(browserAgent),
          { id: 'workspace-test', tools: [workspaceCommandTool], registerRoutes: async () => {} },
        ],
      });
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      const lease = crypto.randomUUID(), tabId = 'web-' + crypto.randomUUID(), grant = crypto.randomUUID();
      const connection: { sessionId: string } = relay.broker.connect(relay.owner, (event, data) => {
        if (event === 'workspace-command' && 'command' in data) {
          workspaceSent.push(data.command as unknown as Record<string, unknown>);
          setImmediate(() => relay.broker.acknowledge(relay.owner, connection.sessionId, data.command.commandId, true));
        }
        return true;
      }, false, lease);
      relay.broker.updateSnapshot(relay.owner, connection.sessionId, {
        device: { kind: 'desktop' }, windows: [{ viewId: tabId, title: 'Start' }], contextPanelOpen: false,
      }, lease);
      const frames: WindowsBrowserFrame[] = [];
      const tabUrls = new Map<string, string>([[tabId, 'https://www.youtube.com/']]);
      const scrollSnapshotId = crypto.randomUUID();
      let scrollInspectCount = 0;
      relay.broker.windowsBrowser.connect(relay.owner, connection.sessionId, (frame) => {
        if (frame.kind === 'cancel') return true;
        frames.push(frame);
        if (frame.kind === 'open') tabUrls.set(frame.tabId, frame.url);
        if (frame.kind === 'act') scrolled = true;
        const isScrollInspect = frame.kind === 'inspect' && frame.tabId === tabId && frames.length > 4;
        if (isScrollInspect) scrollInspectCount += 1;
        setImmediate(() => relay.broker.windowsBrowser.receipt(
          relay.owner, connection.sessionId, frame.id, frame.tabId, true,
          frame.kind === 'open'
            ? { tabId: frame.tabId }
            : frame.kind === 'act'
              ? { acted: true, action: 'scroll' }
              : {
                tabId: frame.tabId,
                snapshotId: isScrollInspect && scrollInspectCount === 1 ? scrollSnapshotId : crypto.randomUUID(),
                title: 'Page',
                url: tabUrls.get(frame.tabId) ?? 'https://www.youtube.com/',
                elements: [
                  { index: 0, role: 'scroll area', name: 'Page', value: scrolled ? 'more above and below' : 'more below' },
                  { index: 1, role: 'link', name: 'Home', value: '' },
                ],
              },
        ));
        return true;
      });
      relay.browser.send(JSON.stringify({
        type: 'jarvis.voice.input_audio.append', audio: 'AAE=',
        windowsOrigin: { sessionId: connection.sessionId, surface: 'browser', tabId },
        windowsTabGrant: grant,
      }));

      // 1. Plain v1 open in the active shared tab -> 1 open + 1 inspect, 0 PI dispatches.
      say(relay, 't58-yt', 'Open YouTube', 0, 120);
      delegate(relay, 'del-t58-yt', 120);
      await until(() => commentary(relay).some(e => e.delegation_id === 'del-t58-yt'), 'YouTube voice open');
      expect(commentary(relay).find(e => e.delegation_id === 'del-t58-yt')?.content).toContain('Opened YouTube.');
      expect(frames.map(f => f.kind)).toEqual(['open', 'inspect']);
      expect(frames[0]).toMatchObject({ kind: 'open', tabId, url: 'https://www.youtube.com/', create: false });
      expect(inputs).toHaveLength(0);

      // 2. Plain v1 new-tab open -> fresh unshared tab (create: true), 0 PI dispatches.
      const beforeOrca = frames.length;
      say(relay, 't58-orca', 'Open Orca in a new tab', 300, 450);
      delegate(relay, 'del-t58-orca', 450);
      await until(() => commentary(relay).some(e => e.delegation_id === 'del-t58-orca'), 'Orca new tab voice open');
      expect(commentary(relay).find(e => e.delegation_id === 'del-t58-orca')?.content).toContain('Opened Orca in a new tab.');
      const orcaFrames = frames.slice(beforeOrca);
      expect(orcaFrames.map(f => f.kind)).toEqual(['open', 'inspect']);
      expect(orcaFrames[0]).toMatchObject({ kind: 'open', url: 'https://orca.dev/', create: true });
      expect(orcaFrames[0]!.tabId).not.toBe(tabId);
      expect(inputs).toHaveLength(0);

      // 3. Model-driven scroll on the still-shared tab -> finishes directly on fast path, 0 PI dispatches!
      const beforeScroll = frames.length;
      say(relay, 't58-scroll', 'Move down a bit', 600, 720);
      delegate(relay, 'del-t58-scroll', 720);
      await until(() => commentary(relay).some(e => e.delegation_id === 'del-t58-scroll'), 'shared-tab voice scroll');
      const scrollFrames = frames.slice(beforeScroll);
      expect(scrollFrames.map(f => f.kind)).toEqual(['inspect', 'act', 'inspect']);
      expect(scrollFrames[1]).toMatchObject({
        kind: 'act',
        tabId,
        input: { action: 'scroll', direction: 'down', elementIndex: 0, snapshotId: scrollSnapshotId },
      });
      expect(inputs).toHaveLength(0);

      // 4. Workspace navigation command -> finishes directly on fast path, 0 PI dispatches!
      const beforeNav = workspaceSent.length;
      say(relay, 't58-nav', 'Go to Notes', 900, 1020);
      delegate(relay, 'del-t58-nav', 1020);
      await until(() => commentary(relay).some(e => e.delegation_id === 'del-t58-nav'), 'workspace nav voice');
      expect(commentary(relay).find(e => e.delegation_id === 'del-t58-nav')?.content).toContain('Opened Notes.');
      expect(workspaceSent.slice(beforeNav)).toEqual([expect.objectContaining({ operation: 'navigate', page: 'notes' })]);
      expect(inputs).toHaveLength(0);

      // 5-7. Terminal no-exec statuses (missing, ambiguous, unsupported) -> clear spoken result, 0 tool calls, 0 PI dispatches!
      const beforeNoExecFrames = frames.length;
      const beforeNoExecWs = workspaceSent.length;
      for (const [id, from, label] of [['missing', 1200, 'Click the missing thing'], ['ambiguous', 1500, 'Open the item'], ['unsupported', 1800, 'Do unsupported action']] as const) {
        say(relay, `t58-${id}`, label, from, from + 100);
        delegate(relay, `del-t58-${id}`, from + 100);
        await until(() => commentary(relay).some(e => e.delegation_id === `del-t58-${id}`), `voice terminal ${id}`);
        expect(commentary(relay).find(e => e.delegation_id === `del-t58-${id}`)?.content).toEqual(expect.any(String));
      }
      expect(frames).toHaveLength(beforeNoExecFrames);
      expect(workspaceSent).toHaveLength(beforeNoExecWs);
      expect(inputs).toHaveLength(0);

      // 8-9. Normal non-command + separately requested analysis beyond app data -> PI runs once for each, 0 fast-path tool calls!
      say(relay, 't58-q', 'What is the weather?', 2100, 2200);
      delegate(relay, 'del-t58-q', 2200);
      await until(() => inputs.length === 1, 'non-command PI voice turn');
      say(relay, 't58-analyze', 'Open YouTube and summarize my feed', 2400, 2500);
      delegate(relay, 'del-t58-analyze', 2500);
      await until(() => inputs.length === 2, 'analysis PI voice turn');
      expect(frames).toHaveLength(beforeNoExecFrames);
      expect(workspaceSent).toHaveLength(beforeNoExecWs);
      expect(decisionStep).toBe(9);
      const fastPathLogs = logs.flatMap(c => c.split('\n').filter(Boolean))
        .map(line => JSON.parse(line) as Record<string, unknown>)
        .filter(({ msg }) => msg === 'voice.fast_path_turn');
      expect(fastPathLogs.map(({ terminalStatus }) => terminalStatus))
        .toEqual(['completed', 'completed', 'completed', 'completed', 'missing', 'ambiguous', 'unsupported']);
    }, 30_000);

    it('takes the Windows context handshake, and later shares, switches and unshares, only from the next utterance (#2553)', async () => {
      let count = 0;
      const store = {
        ...storeFor('721'),
        addMessage: async (input: { sessionId: string; role: string; text: string; model: string | null }) => ({
          id: `721${count += 1}`, sessionId: input.sessionId, role: input.role, text: input.text, model: input.model, at: new Date(),
        } as ConversationMessage),
      } as unknown as ConversationStore;
      const inputs: ConversationAgentInput[] = [];
      const bound: Array<WindowsTurnOrigin | undefined> = [];
      const logs: string[] = [];
      const relay = await startRelay(store, {
        async *stream(input) {
          inputs.push(input);
          bound.push(windowsOriginForMessage(relay.owner, input.messageId));
          yield 'Done.';
        },
      }, logs, {
        // Decision declines every turn, so each one is PI's fallback, as in Dan's test.
        reflexClassifier: { classify: async () => ({ addressed: true, intent: 'action', confidence: 0.4, needsConfirmation: false,
          wholeRequest: true, target: null }) },
      });
      expect(relay.received.find(event => event.type === 'jarvis.session.ready')).toMatchObject({ windowsVoiceContextUpdates: true });
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      const lease = crypto.randomUUID(), first = 'web-' + crypto.randomUUID(), second = 'web-' + crypto.randomUUID();
      const connection = relay.broker.connect(relay.owner, () => true, false, lease);
      relay.broker.updateSnapshot(relay.owner, connection.sessionId, {
        device: { kind: 'desktop' }, windows: [{ viewId: first, title: 'Forecast' }, { viewId: second, title: 'Docs' }],
        contextPanelOpen: true,
        controlContext: { revision: 'r-1', surface: 'tasks', targets: [{ ref: 'p1', label: 'Go to Proactive page in Jarvis', actions: ['select'] }], recent: [] },
      }, lease);
      // A later, foreign Windows app of the same owner: the call never moves to it.
      const foreign = relay.broker.connect(relay.owner, () => true, false, crypto.randomUUID());
      const frames: Array<{ kind: string }> = [];
      relay.broker.windowsBrowser.connect(relay.owner, connection.sessionId, (frame) => { frames.push(frame); return true; });
      const results = () => relay.received.filter(event => event.type === 'jarvis.voice.windows.context.result');
      const update = async (revision: number, windowsOrigin: Record<string, unknown>, windowsTabGrant?: string) => {
        const before = results().length;
        relay.browser.send(JSON.stringify({ type: 'jarvis.voice.windows.context', revision, windowsOrigin,
          ...(windowsTabGrant ? { windowsTabGrant } : {}) }));
        await until(() => results().length > before, `context result ${revision}`);
        return results().at(-1);
      };
      const result = (revision: number, applied: boolean) => ({ type: 'jarvis.voice.windows.context.result', revision, applied });
      const turn = async (id: string, from: number) => {
        const before = inputs.length;
        say(relay, `${id}-input`, `Request ${id}`, from, from + 100);
        delegate(relay, id, from + 100);
        await until(() => inputs.length > before, `PI turn ${id}`);
        return { input: inputs.at(-1)!, origin: bound.at(-1) };
      };
      const tab = (tabId: string) => ({ sessionId: connection.sessionId, surface: 'browser', tabId });
      const read = (tabId: string, grant: string) => relay.broker.windowsBrowser.request(relay.owner, connection.sessionId,
        { kind: 'inspect', tabId }, new AbortController().signal, grant);
      const [grant, next, third] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];

      // Before audio binds the call an update changes nothing, and does not use up its revision.
      expect(await update(1, tab(first), grant)).toEqual(result(1, false));
      // The handshake: the first audio binds the already shared tab without its grant, then revision 1 adds the grant to it.
      relay.browser.send(JSON.stringify({ type: 'jarvis.voice.input_audio.append', audio: 'AAE=', windowsOrigin: tab(first) }));
      expect(await update(1, tab(first), grant)).toEqual(result(1, true));
      const shared = await turn('shared', 0);
      expect(shared.input).toMatchObject({ windowsSurface: 'browser', windowsVoiceTabShared: true });
      expect(shared.origin).toMatchObject({ clientId: lease, surface: 'browser', tabId: first, grant });
      // PI sees the originating screen and only its select controls, with the label quoted as screen text.
      expect(shared.input.windowsScreen).toContain('shows its tasks screen now');
      expect(shared.input.windowsScreen).toContain('"Go to Proactive page in Jarvis" ref=p1');

      // A read under the share is waiting and an utterance is already heard when Dan switches to the other tab and shares it.
      const waiting = read(first, grant);
      const waitingEnd = expect(waiting).rejects.toThrow(/Sharing ended/u);
      say(relay, 'heard-input', 'Request heard', 300, 400);
      await until(() => heard(relay, 'Request heard'), 'words heard before the switch');
      expect(await update(2, tab(second), next)).toEqual(result(2, true));
      await waitingEnd;
      expect(frames.filter(({ kind }) => kind === 'cancel')).toHaveLength(1);
      await expect(read(first, grant)).rejects.toThrow(/Sharing ended/u);
      delegate(relay, 'heard', 400);
      await until(() => inputs.length === 2, 'the utterance heard before the switch');
      // That utterance keeps its bound tab (no silent retarget to second), and strips the revoked grant at dispatch.
      expect(bound[1]).toEqual({ clientId: lease, ownerId: relay.owner, surface: 'browser', tabId: first });
      expect(inputs[1]?.windowsVoiceTabShared).toBeUndefined();
      expect((await turn('switched', 600)).origin).toMatchObject({ clientId: lease, tabId: second, grant: next });

      // A duplicate or reordered revision changes nothing and keeps the current share.
      expect(await update(2, tab(first), grant)).toEqual(result(2, false));
      expect(await update(1, tab(first))).toEqual(result(1, false));
      expect((await turn('kept', 900)).origin).toMatchObject({ tabId: second, grant: next });

      // Unsharing: the next utterance is on the same tab without the grant, which is revoked at once.
      expect(await update(3, tab(second))).toEqual(result(3, true));
      await expect(read(second, next)).rejects.toThrow(/Sharing ended/u);
      const unshared = await turn('unshared', 1200);
      expect(unshared.input.windowsVoiceTabShared).toBeUndefined();
      expect(unshared.origin).toEqual({ clientId: lease, ownerId: relay.owner, surface: 'browser', tabId: second });

      // Share again, then refused updates: a grant outside the browser, a malformed grant and a foreign app. Each one revokes the
      // share the call held and never gains one.
      expect(await update(4, tab(first), third)).toEqual(result(4, true));
      expect(await update(5, { sessionId: connection.sessionId, surface: 'desktop' }, crypto.randomUUID())).toEqual(result(5, false));
      await expect(read(first, third)).rejects.toThrow(/Sharing ended/u);
      expect((await turn('refused', 1500)).origin).toEqual({ clientId: lease, ownerId: relay.owner, surface: 'browser', tabId: first });
      expect(await update(6, tab(first), 'not-a-grant')).toEqual(result(6, false));
      expect(await update(7, { sessionId: foreign.sessionId, surface: 'browser', tabId: first }, crypto.randomUUID())).toEqual(result(7, false));
      expect((await turn('foreign', 1800)).origin).toEqual({ clientId: lease, ownerId: relay.owner, surface: 'browser', tabId: first });
      // A surface change in the same app is taken as a whole replacement.
      expect(await update(8, { sessionId: connection.sessionId, surface: 'desktop' })).toEqual(result(8, true));
      expect((await turn('desktop', 2100)).origin).toEqual({ clientId: lease, ownerId: relay.owner, surface: 'desktop' });

      // No grant ever reaches the audio provider, PI, the client results or the logs.
      for (const secret of [grant, next, third]) {
        for (const seen of [relay.upstreamEvents, inputs, results(), logs]) expect(JSON.stringify(seen)).not.toContain(secret);
      }
      const outcomes = logs.flatMap(chunk => chunk.split('\n').filter(Boolean)).map(line => JSON.parse(line) as Record<string, unknown>)
        .filter(({ msg }) => msg === 'voice.windows_context').map(({ outcome }) => outcome);
      expect(outcomes).toEqual(['unbound', 'shared', 'shared', 'stale', 'stale', 'unshared', 'shared', 'refused', 'refused', 'refused', 'unshared']);

      // A grant may still never come with later audio.
      const closed = new Promise<number>(resolve => relay.browser.once('close', resolve));
      relay.browser.send(JSON.stringify({ type: 'jarvis.voice.input_audio.append', audio: 'AAE=', windowsOrigin: tab(first),
        windowsTabGrant: crypto.randomUUID() }));
      expect(await closed).toBe(1008);
    }, 30_000);

    it('opens a plain request in the shared tab, then after an unshare in the last-selected tab without the grant, as the live context changes (#2553)', async () => {
      let count = 0;
      const store = {
        ...storeFor('722'),
        addMessage: async (input: { sessionId: string; role: string; text: string; model: string | null }) => ({
          id: `722${count += 1}`, sessionId: input.sessionId, role: input.role, text: input.text, model: input.model, at: new Date(),
        } as ConversationMessage),
      } as unknown as ConversationStore;
      const browserAgent = createBrowserAgent({ decide: vi.fn(async () => ({ operation: 'done' as const, confidence: 1 })) },
        { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' as const }) });
      const relay = await startRelay(store, { async *stream() { yield 'PI answered.'; } }, undefined, {
        reflexClassifier: { classify: async (_text, targets) => ({ addressed: true, intent: 'action', confidence: 0.95, needsConfirmation: false,
          wholeRequest: true, target: targets.find(({ choice }) => choice === 'open_web_orca') ?? null }) },
        toolCallStore: { record: async () => undefined } as unknown as ToolCallStore,
        modules: [createBrowserAgentModule(browserAgent)],
      });
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      const lease = crypto.randomUUID(), selected = 'web-' + crypto.randomUUID(), other = 'web-' + crypto.randomUUID();
      const connection: { sessionId: string } = relay.broker.connect(relay.owner, (event, data) => {
        if (event === 'workspace-command' && 'command' in data) {
          setImmediate(() => relay.broker.acknowledge(relay.owner, connection.sessionId, data.command.commandId, true));
        }
        return true;
      }, false, lease);
      // The app lists the tab Dan last selected first among its web tabs.
      relay.broker.updateSnapshot(relay.owner, connection.sessionId, { device: { kind: 'desktop' },
        windows: [{ viewId: selected, title: 'Start' }, { viewId: other, title: 'Docs' }], contextPanelOpen: true }, lease);
      const frames: WindowsBrowserFrame[] = [];
      relay.broker.windowsBrowser.connect(relay.owner, connection.sessionId, (frame) => {
        if (frame.kind === 'cancel') return true;
        frames.push(frame);
        setImmediate(() => relay.broker.windowsBrowser.receipt(relay.owner, connection.sessionId, frame.id, frame.tabId, true,
          frame.kind === 'open' ? { tabId: frame.tabId } : { tabId: frame.tabId, snapshotId: crypto.randomUUID(), title: 'Orca',
            url: 'https://orca.dev/', elements: [{ index: 0, role: 'link', name: 'Docs', value: '' }] }));
        return true;
      });
      const results = () => relay.received.filter(event => event.type === 'jarvis.voice.windows.context.result');
      const update = async (revision: number, windowsOrigin: Record<string, unknown>, windowsTabGrant?: string) => {
        const before = results().length;
        relay.browser.send(JSON.stringify({ type: 'jarvis.voice.windows.context', revision, windowsOrigin, ...(windowsTabGrant ? { windowsTabGrant } : {}) }));
        await until(() => results().length > before, `context result ${revision}`);
        expect(results().at(-1)).toMatchObject({ revision, applied: true });
      };
      const open = async (id: string, from: number) => {
        const before = commentary(relay).length;
        say(relay, `${id}-input`, 'Open Orca', from, from + 100);
        delegate(relay, id, from + 100);
        await until(() => commentary(relay).length > before, `fast-path answer ${id}`);
        expect(commentary(relay).at(-1)).toMatchObject({ content: 'Opened Orca.' });
        return frames.splice(0).map(({ kind, tabId, grant, ...rest }) => ({ kind, tabId, grant, ...('create' in rest ? { create: rest.create } : {}) }));
      };
      const [grant, next] = [crypto.randomUUID(), crypto.randomUUID()];
      const tab = (tabId: string) => ({ sessionId: connection.sessionId, surface: 'browser', tabId });

      // Handshake: the shared tab is bound, then its grant arrives; a plain open stays in that tab under the share.
      relay.browser.send(JSON.stringify({ type: 'jarvis.voice.input_audio.append', audio: 'AAE=', windowsOrigin: tab(other) }));
      await update(1, tab(other), grant);
      expect(await open('shared', 0)).toEqual([
        { kind: 'open', tabId: other, grant, create: false }, { kind: 'inspect', tabId: other, grant }]);
      // Dan unshares and hides the panel: the next plain open reuses the tab the app lists as last selected, unshared.
      await update(2, { sessionId: connection.sessionId, surface: 'desktop' });
      expect(await open('hidden', 300)).toEqual([
        { kind: 'open', tabId: selected, grant: undefined, create: false }, { kind: 'inspect', tabId: selected, grant: undefined }]);
      // He shares the selected tab: the open goes there under the new grant; the old grant never comes back.
      await update(3, tab(selected), next);
      expect(await open('reshared', 600)).toEqual([
        { kind: 'open', tabId: selected, grant: next, create: false }, { kind: 'inspect', tabId: selected, grant: next }]);
      await expect(relay.broker.windowsBrowser.request(relay.owner, connection.sessionId, { kind: 'inspect', tabId: other },
        new AbortController().signal, grant)).rejects.toThrow(/Sharing ended/u);
    }, 30_000);

    it('rejects cross-tab and already-revoked grants, revokes refused incoming grants, and revokes grants on graceful session end (#2553)', async () => {
      const bound: Array<ReturnType<typeof windowsOriginForMessage>> = [];
      let count = 0;
      const store = {
        ...storeFor('723'),
        addMessage: async (input: { sessionId: string; role: string; text: string; model: string | null }) => ({
          id: `723${count += 1}`, sessionId: input.sessionId, role: input.role, text: input.text, model: input.model, at: new Date(),
        } as ConversationMessage),
      } as unknown as ConversationStore;
      const relay = await startRelay(store, {
        async *stream(input) {
          bound.push(windowsOriginForMessage(relay.owner, input.messageId));
          yield 'Done.';
        },
      }, undefined, {
        reflexClassifier: { classify: async () => ({ addressed: true, intent: 'action', confidence: 0.4, needsConfirmation: false,
          wholeRequest: true, target: null }) },
      });
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      const lease = crypto.randomUUID(), tab1 = 'web-' + crypto.randomUUID(), tab2 = 'web-' + crypto.randomUUID();
      const connection = relay.broker.connect(relay.owner, () => true, false, lease);
      relay.broker.updateSnapshot(relay.owner, connection.sessionId, {
        device: { kind: 'desktop' }, windows: [{ viewId: tab1, title: 'Tab 1' }, { viewId: tab2, title: 'Tab 2' }],
        contextPanelOpen: true,
      }, lease);
      const frames: Array<{ kind: string }> = [];
      relay.broker.windowsBrowser.connect(relay.owner, connection.sessionId, (frame) => { frames.push(frame); return true; });
      const results = () => relay.received.filter(event => event.type === 'jarvis.voice.windows.context.result');
      const update = async (revision: number, windowsOrigin: Record<string, unknown>, windowsTabGrant?: string) => {
        const before = results().length;
        relay.browser.send(JSON.stringify({ type: 'jarvis.voice.windows.context', revision, windowsOrigin,
          ...(windowsTabGrant ? { windowsTabGrant } : {}) }));
        await until(() => results().length > before, `context result ${revision}`);
        return results().at(-1);
      };
      const turn = async (id: string, from: number) => {
        const before = bound.length;
        say(relay, `${id}-input`, `Request ${id}`, from, from + 100);
        delegate(relay, id, from + 100);
        await until(() => bound.length > before, `PI turn ${id}`);
        return bound.at(-1);
      };
      const tab = (tabId: string) => ({ sessionId: connection.sessionId, surface: 'browser', tabId });
      const read = (tabId: string, grant: string) => relay.broker.windowsBrowser.request(relay.owner, connection.sessionId,
        { kind: 'inspect', tabId }, new AbortController().signal, grant);
      const [grantA, incomingRefused, grantB] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];

      // Bind tab1 with grantA, then try switching to tab2 reusing grantA: refused, grantA revoked, stays unshared on tab1.
      relay.browser.send(JSON.stringify({ type: 'jarvis.voice.input_audio.append', audio: 'AAE=', windowsOrigin: tab(tab1) }));
      expect(await update(1, tab(tab1), grantA)).toEqual({ type: 'jarvis.voice.windows.context.result', revision: 1, applied: true });
      expect(await update(2, tab(tab2), grantA)).toEqual({ type: 'jarvis.voice.windows.context.result', revision: 2, applied: false });
      expect(relay.broker.windowsBrowser.isRevoked(grantA)).toBe(true);
      await expect(read(tab1, grantA)).rejects.toThrow(/Sharing ended/u);
      expect(await turn('after-reuse', 0)).toEqual({ clientId: lease, ownerId: relay.owner, surface: 'browser', tabId: tab1 });

      // Re-sending the already-revoked grantA in a later revision is refused even on its original tab.
      expect(await update(3, tab(tab1), grantA)).toEqual({ type: 'jarvis.voice.windows.context.result', revision: 3, applied: false });
      expect(await turn('after-revoked-resend', 300)).toEqual({ clientId: lease, ownerId: relay.owner, surface: 'browser', tabId: tab1 });

      // A refused context update revokes its incoming grant immediately, preventing use and later re-acceptance.
      expect(await update(4, { sessionId: connection.sessionId, surface: 'desktop' }, incomingRefused))
        .toEqual({ type: 'jarvis.voice.windows.context.result', revision: 4, applied: false });
      expect(relay.broker.windowsBrowser.isRevoked(incomingRefused)).toBe(true);
      await expect(read(tab1, incomingRefused)).rejects.toThrow(/Sharing ended/u);
      expect(await update(5, tab(tab1), incomingRefused)).toEqual({ type: 'jarvis.voice.windows.context.result', revision: 5, applied: false });

      // Graceful session end revokes active grants immediately (cancelling pending reads before socket close).
      expect(await update(6, tab(tab2), grantB)).toEqual({ type: 'jarvis.voice.windows.context.result', revision: 6, applied: true });
      const inFlight = read(tab2, grantB);
      const inFlightEnded = expect(inFlight).rejects.toThrow(/Sharing ended/u);
      relay.browser.send(JSON.stringify({ type: 'jarvis.session.end' }));
      await inFlightEnded;
      expect(relay.broker.windowsBrowser.isRevoked(grantB)).toBe(true);
      expect(frames.some(({ kind }) => kind === 'cancel')).toBe(true);
      await expect(read(tab2, grantB)).rejects.toThrow(/Sharing ended/u);
      expect(relay.received.some(event => event.type === 'jarvis.session.ended')).toBe(false);

      // Re-sending an already-revoked grant on first audio of a new call closes the socket with 1008.
      const secondCall = await startRelay(storeFor('724'), { async *stream() { yield 'Done.'; } });
      const secondConn = secondCall.broker.connect(secondCall.owner, () => true, false, lease);
      secondCall.broker.updateSnapshot(secondCall.owner, secondConn.sessionId, {
        device: { kind: 'desktop' }, windows: [{ viewId: tab1, title: 'Tab 1' }], contextPanelOpen: true,
      }, lease);
      secondCall.broker.windowsBrowser.revokeGrant(grantA);
      secondCall.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      const closed = new Promise<number>(resolve => secondCall.browser.once('close', resolve));
      secondCall.browser.send(JSON.stringify({
        type: 'jarvis.voice.input_audio.append',
        audio: 'AAE=',
        windowsOrigin: { sessionId: secondConn.sessionId, surface: 'browser', tabId: tab1 },
        windowsTabGrant: grantA,
      }));
      expect(await closed).toBe(1008);
    }, 30_000);

    it('exposes bounded >12 mixed Windows controls (late rail, picker, open rows) to Voice Decision and PI fallback with validation and replay dedupe (#2553)', async () => {
      const [{ createPiAuth }, { coreModule }] = await Promise.all([
        import('../auth/pi-credential.js'), import('../core/index.js'),
      ]);
      const piAuth = createPiAuth(config.auth.tenantId, 'A'.repeat(43));
      const lease = crypto.randomUUID();
      const commands: Array<Record<string, unknown>> = [];
      const toolResults: Array<Record<string, unknown>> = [];
      const inputs: ConversationAgentInput[] = [];
      let decisionPick: ((targets: readonly { choice: string; arguments: Readonly<Record<string, unknown>> }[]) => string | undefined) | undefined;
      let plan: Array<Record<string, unknown>> = [];
      const relay = await startRelay(storeFor('725'), {
        async *stream(input) {
          inputs.push(input);
          for (const command of plan) {
            const response = await relay.app.inject({
              method: 'POST', url: '/tools/workspace_command',
              headers: {
                authorization: `Bearer ${piAuth.dispatch.token}`, 'content-type': 'application/json',
                'x-jarvis-message-id': input.messageId, 'x-jarvis-pi': 'turn',
              },
              payload: { commandId: crypto.randomUUID(), ...command },
            });
            toolResults.push(response.json() as Record<string, unknown>);
          }
          yield 'Done.';
        },
      }, [], {
        modules: [coreModule],
        piAuth,
        toolCallStore: { record: async () => {} } as never,
        reflexClassifier: {
          classify: async (_text, targets) => {
            const picked = decisionPick?.(targets);
            const match = picked ? targets.find(({ choice }) => choice === picked) ?? null : null;
            return match
              ? { addressed: true, intent: 'action' as const, confidence: 0.96, needsConfirmation: false, wholeRequest: true, target: match }
              : { addressed: true, intent: 'action' as const, confidence: 0.4, needsConfirmation: false, wholeRequest: true, target: null };
          },
        },
      });
      const connection: { sessionId: string } = relay.broker.connect(relay.owner, (event, data) => {
        if (event === 'workspace-command' && 'command' in data) {
          const command = data.command as unknown as Record<string, unknown>;
          commands.push(command);
          setImmediate(() => relay.broker.acknowledge(relay.owner, connection.sessionId, String(command.commandId), true));
        }
        return true;
      }, false, lease);
      const foreign = relay.broker.connect(relay.owner, () => true, false, crypto.randomUUID());
      relay.broker.updateSnapshot(relay.owner, foreign.sessionId, {
        device: { kind: 'desktop' }, windows: [], contextPanelOpen: false,
        controlContext: { revision: 'r-other', surface: 'home', targets: [{ ref: 'evil', label: 'Foreign', actions: ['select'] }], recent: [] },
      });
      const mixedTargets = [
        { ref: 'side-chat', label: 'Open Chat beside this page', actions: ['select'] as const },
        { ref: 'edit-home', label: 'Edit Home', actions: ['select'] as const },
        { ref: 'steps-picker', label: 'Steps', actions: ['select'] as const },
        { ref: 'draft-1', label: 'Draft: Morning brief', actions: ['select'] as const },
        ...Array.from({ length: 11 }, (_, index) => ({
          ref: `rail-${index + 5}`, label: `Rail option ${index + 5}`, actions: ['select'] as const,
        })),
        { ref: 'rail-chat', label: 'Go to full Chat page in Jarvis', actions: ['select'] as const },
        { ref: 'rail-search', label: 'Go to Search page in Jarvis', actions: ['select'] as const },
        { ref: 'note-1', label: 'Note (selected) · Weekly plan', actions: ['open'] as const },
        { ref: 'note-2', label: 'Note · Shopping list', actions: ['open'] as const },
      ];
      relay.broker.updateSnapshot(relay.owner, connection.sessionId, {
        device: { kind: 'desktop' }, windows: [], contextPanelOpen: false,
        controlContext: {
          revision: 'r-voice-1', surface: 'notes', targets: mixedTargets,
          recent: [{ ref: 'rec-open', label: 'Recent note: Hidden', actions: ['open'] }],
        },
      }, lease);

      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      relay.browser.send(JSON.stringify({
        type: 'jarvis.voice.input_audio.append', audio: 'AAE=',
        windowsOrigin: { sessionId: connection.sessionId, surface: 'desktop' },
      }));
      const voiceTurn = async (id: string, transcript: string, from: number) => {
        const before = inputs.length;
        say(relay, `${id}-in`, transcript, from, from + 100);
        delegate(relay, id, from + 100);
        await until(() => inputs.length > before, `voice PI turn ${id}`);
        return inputs.at(-1)!;
      };

      // Turn 1 (PI fallback): late rail Search select + relative note open work; recent/resume/wrong-action/stale are refused.
      plan = [
        { operation: 'control', revision: 'r-voice-1', ref: 'rail-search', action: 'select' },
        { operation: 'control', revision: 'r-voice-1', ref: 'note-2', action: 'open' },
        { operation: 'control', revision: 'r-voice-1', ref: 'rec-open', action: 'open' },
        { operation: 'control', revision: 'r-voice-1', ref: 'rail-search', action: 'open' },
        { operation: 'control', revision: 'r-stale', ref: 'note-2', action: 'open' },
      ];
      const fallbackTurn = await voiceTurn('v1', 'Open the note below that', 0);
      expect(fallbackTurn.windowsScreen).toContain('16. "Go to full Chat page in Jarvis" ref=rail-chat actions=select');
      expect(fallbackTurn.windowsScreen).toContain('17. "Go to Search page in Jarvis" ref=rail-search actions=select');
      expect(fallbackTurn.windowsScreen).toContain('18. "Note (selected) · Weekly plan" ref=note-1 actions=open (open 1/2)');
      expect(fallbackTurn.windowsScreen).toContain('19. "Note · Shopping list" ref=note-2 actions=open (open 2/2)');
      expect(fallbackTurn.windowsScreen).not.toContain('Foreign');
      expect(fallbackTurn.windowsScreen).not.toContain('Hidden');
      expect(toolResults.slice(0, 2)).toEqual([
        expect.objectContaining({ outcome: 'ok', result: expect.objectContaining({ applied: true, ref: 'rail-search', action: 'select' }) }),
        expect.objectContaining({ outcome: 'ok', result: expect.objectContaining({ applied: true, ref: 'note-2', action: 'open' }) }),
      ]);
      for (const refused of toolResults.slice(2, 5)) expect(refused.outcome).toBe('refused');

      // Turn 2 (describe-only picker question): zero workspace commands sent while Edit Home/Steps picker & draft choices are listed.
      const beforeDescribe = commands.length;
      plan = [];
      const describeTurn = await voiceTurn('v2', 'What options are in the Steps picker?', 400);
      expect(describeTurn.windowsScreen).toContain('"Edit Home" ref=edit-home actions=select');
      expect(describeTurn.windowsScreen).toContain('"Steps" ref=steps-picker actions=select');
      expect(describeTurn.windowsScreen).toContain('"Draft: Morning brief" ref=draft-1 actions=select');
      expect(commands.length).toBe(beforeDescribe);

      // Turn 3 (Decision fast path on Voice): runs full Chat rail select once and finishes directly with 0 PI dispatches.
      const beforeFastPath = commands.length;
      const beforePiCount = inputs.length;
      decisionPick = (targets) => targets.find(({ arguments: args }) =>
        args.operation === 'control' && args.ref === 'rail-chat' && args.action === 'select')?.choice;
      plan = [{ operation: 'control', revision: 'r-voice-1', ref: 'rail-chat', action: 'select' }];
      say(relay, 'v3-in', 'Go to the Chat page', 800, 900);
      delegate(relay, 'v3', 900);
      await until(() => commentary(relay).some(e => e.delegation_id === 'v3'), 'voice fast-path turn v3');
      decisionPick = undefined;
      expect(commentary(relay).find(e => e.delegation_id === 'v3')?.content).toBe('Selected Go to full Chat page in Jarvis.');
      expect(inputs).toHaveLength(beforePiCount);
      expect(commands.slice(beforeFastPath)).toEqual([
        expect.objectContaining({ operation: 'control', revision: 'r-voice-1', ref: 'rail-chat', action: 'select' }),
      ]);
    }, 30_000);

    it('pins starting Windows surface/tab for the whole turn, enforces next-utterance updates, and strips revoked grants (#2553)', async () => {
      const { coreModule } = await import('../core/index.js');
      const lease = crypto.randomUUID();
      const tab1 = `web-${crypto.randomUUID()}`;
      const tab2 = `web-${crypto.randomUUID()}`;
      const grant1 = crypto.randomUUID();
      const grant1b = crypto.randomUUID();
      const grant2a = crypto.randomUUID();
      const grant2b = crypto.randomUUID();
      const grant2c = crypto.randomUUID();
      const grant2 = crypto.randomUUID();
      const grant3 = crypto.randomUUID();
      const inputs: ConversationAgentInput[] = [];
      const piOrigins: Array<WindowsTurnOrigin | undefined> = [];
      const offeredToDecision: Array<string[]> = [];
      let browserDoCalls = 0;
      const seenToolOrigins: Array<WindowsTurnOrigin | undefined> = [];
      let onClassifyStart: (() => Promise<void>) | undefined;
      const relay = await startRelay(storeFor('726'), {
        async *stream(input) {
          inputs.push(input);
          piOrigins.push(windowsOriginForMessage(relay.owner, input.messageId));
          yield 'Handled by PI.';
        },
      }, [], {
        modules: [coreModule, {
          id: 'test-browser',
          registerRoutes: async () => {},
          tools: [{
            name: 'browser_do',
            description: 'Browser automation stub',
            reflexSafe: true,
            inputSchema: {
              type: 'object',
              properties: { goal: { type: 'string' }, url: { type: 'string' }, newTab: { type: 'boolean' } },
              required: ['goal'],
              additionalProperties: false,
            },
            execute: async () => {
              browserDoCalls += 1;
              const origin = windowsTurn.getStore();
              seenToolOrigins.push(origin);
              if (!origin?.grant || relay.broker.windowsBrowser.isRevoked(origin.grant)) {
                throw new Error('Revoked or missing grant reached browser_do');
              }
              return {
                status: 'completed',
                actionOutcome: 'scrolled_down',
                acted: true,
                browser: 'shared internal browser tab',
                tabId: origin.tabId ?? tab1,
                steps: 1,
                result: 'Scrolled down.',
              };
            },
          }],
        }],
        toolCallStore: { record: async () => {} } as never,
        reflexClassifier: {
          classify: async (_text, targets) => {
            offeredToDecision.push(targets.map(({ choice }) => choice));
            if (onClassifyStart) {
              const hook = onClassifyStart;
              onClassifyStart = undefined;
              await hook();
            }
            const sharedTarget = targets.find(({ choice }) => choice === 'browser_shared_page');
            if (sharedTarget) {
              return {
                addressed: true, intent: 'action' as const, confidence: 0.96,
                needsConfirmation: false, wholeRequest: true, target: sharedTarget,
              };
            }
            return {
              addressed: true, intent: 'action' as const, confidence: 0.96,
              needsConfirmation: false, wholeRequest: false, target: null,
            };
          },
        },
      });
      const connection = relay.broker.connect(relay.owner, () => true, false, lease);
      relay.broker.updateSnapshot(relay.owner, connection.sessionId, {
        device: { kind: 'desktop' },
        windows: [{ viewId: tab1, title: 'Tab 1' }, { viewId: tab2, title: 'Tab 2' }],
        contextPanelOpen: true,
      }, lease);

      const sendUpdate = async (revision: number, origin: Record<string, unknown>, tabGrant?: string) => {
        const before = relay.received.filter(e => e.type === 'jarvis.voice.windows.context.result').length;
        relay.browser.send(JSON.stringify({
          type: 'jarvis.voice.windows.context', revision, windowsOrigin: origin,
          ...(tabGrant ? { windowsTabGrant: tabGrant } : {}),
        }));
        await until(() => relay.received.filter(e => e.type === 'jarvis.voice.windows.context.result').length > before,
          `context result ${revision}`);
        return relay.received.filter(e => e.type === 'jarvis.voice.windows.context.result').at(-1);
      };

      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      // Bind call on desktop (no tab, no grant).
      relay.browser.send(JSON.stringify({
        type: 'jarvis.voice.input_audio.append',
        audio: 'AAE=',
        windowsOrigin: { sessionId: connection.sessionId, surface: 'desktop' },
      }));

      // Case 1: desktop -> browser(tab2, grant2a) mid-utterance BEFORE fast path:
      // must stay pinned to desktop (never converted into a browser turn or granted tab2).
      say(relay, 'desk-mid-in', 'Scroll down', 0, 100);
      await until(() => heard(relay, 'Scroll down'), 'partial heard on desktop');
      expect(await sendUpdate(1, { sessionId: connection.sessionId, surface: 'browser', tabId: tab2 }, grant2a))
        .toMatchObject({ revision: 1, applied: true });
      delegate(relay, 'desk-mid', 100);
      await until(() => inputs.length === 1, 'desktop turn stays desktop at PI');
      expect(offeredToDecision.at(-1)).not.toContain('browser_shared_page');
      expect(browserDoCalls).toBe(0);
      expect(piOrigins[0]).toEqual({ clientId: lease, ownerId: relay.owner, surface: 'desktop' });
      expect(inputs[0]?.windowsVoiceTabShared).toBeUndefined();

      // Case 2: desktop -> browser(tab2, grant2b) BETWEEN fast path and PI:
      // must STILL stay pinned to desktop when PI starts.
      expect(await sendUpdate(2, { sessionId: connection.sessionId, surface: 'desktop' }))
        .toMatchObject({ revision: 2, applied: true });
      onClassifyStart = async () => {
        expect(await sendUpdate(3, { sessionId: connection.sessionId, surface: 'browser', tabId: tab2 }, grant2b))
          .toMatchObject({ revision: 3, applied: true });
      };
      say(relay, 'desk-between-in', 'Check my day', 200, 300);
      await until(() => heard(relay, 'Check my day'), 'partial heard before between-fast-path-and-PI switch');
      delegate(relay, 'desk-between', 300);
      await until(() => inputs.length === 2, 'desktop turn stays desktop after switch between fast path and PI');
      expect(browserDoCalls).toBe(0);
      expect(piOrigins[1]).toEqual({ clientId: lease, ownerId: relay.owner, surface: 'desktop' });
      expect(inputs[1]?.windowsVoiceTabShared).toBeUndefined();

      // Case 3: widget -> browser(tab2, grant2c) mid-utterance:
      // must stay pinned to widget (never converted into a browser turn).
      expect(await sendUpdate(4, { sessionId: connection.sessionId, surface: 'widget' }))
        .toMatchObject({ revision: 4, applied: true });
      say(relay, 'widget-mid-in', 'Scroll down', 400, 500);
      await until(() => heard(relay, 'Scroll down'), 'partial heard on widget');
      expect(await sendUpdate(5, { sessionId: connection.sessionId, surface: 'browser', tabId: tab2 }, grant2c))
        .toMatchObject({ revision: 5, applied: true });
      delegate(relay, 'widget-mid', 500);
      await until(() => inputs.length === 3, 'widget turn stays widget at PI');
      expect(offeredToDecision.at(-1)).not.toContain('browser_shared_page');
      expect(browserDoCalls).toBe(0);
      expect(piOrigins[2]).toEqual({ clientId: lease, ownerId: relay.owner, surface: 'widget' });

      // Case 4: unshared browser(tab1) -> shared browser(tab1, grant1) mid-utterance:
      // next-utterance rule forbids mid-utterance grant escalation; the NEXT utterance receives grant1.
      expect(await sendUpdate(6, { sessionId: connection.sessionId, surface: 'browser', tabId: tab1 }))
        .toMatchObject({ revision: 6, applied: true });
      say(relay, 'esc-mid-in', 'Scroll down', 600, 700);
      await until(() => heard(relay, 'Scroll down'), 'partial heard on unshared tab1');
      expect(await sendUpdate(7, { sessionId: connection.sessionId, surface: 'browser', tabId: tab1 }, grant1))
        .toMatchObject({ revision: 7, applied: true });
      delegate(relay, 'esc-mid', 700);
      await until(() => inputs.length === 4, 'unshared tab1 does not escalate mid-utterance');
      expect(offeredToDecision.at(-1)).not.toContain('browser_shared_page');
      expect(browserDoCalls).toBe(0);
      expect(piOrigins[3]).toEqual({ clientId: lease, ownerId: relay.owner, surface: 'browser', tabId: tab1 });

      // Next utterance starts on shared browser(tab1, grant1) -> runs fast-path shared action cleanly.
      say(relay, 'next-shared-in', 'Scroll down', 800, 900);
      await until(() => heard(relay, 'Scroll down'), 'next utterance on shared tab1');
      delegate(relay, 'next-shared', 900);
      await until(() => commentary(relay).some(e => e.delegation_id === 'next-shared'), 'next utterance uses grant1');
      expect(commentary(relay).find(e => e.delegation_id === 'next-shared')?.content)
        .toBe('Scrolled down.');
      expect(browserDoCalls).toBe(1);
      expect(seenToolOrigins[0]).toEqual({ clientId: lease, ownerId: relay.owner, surface: 'browser', tabId: tab1, grant: grant1 });

      // Case 5: shared browser(tab1, grant1) -> grant replacement browser(tab1, grant1b) mid-utterance:
      // grant1 is revoked immediately and grant1b is NOT substituted mid-utterance; next utterance uses grant1b.
      say(relay, 'sub-mid-in', 'Scroll again', 1000, 1100);
      await until(() => heard(relay, 'Scroll again'), 'partial heard before grant replacement');
      expect(await sendUpdate(8, { sessionId: connection.sessionId, surface: 'browser', tabId: tab1 }, grant1b))
        .toMatchObject({ revision: 8, applied: true });
      delegate(relay, 'sub-mid', 1100);
      await until(() => inputs.length === 5, 'replaced grant stripped without substitution');
      expect(offeredToDecision.at(-1)).not.toContain('browser_shared_page');
      expect(browserDoCalls).toBe(1);
      expect(piOrigins[4]).toEqual({ clientId: lease, ownerId: relay.owner, surface: 'browser', tabId: tab1 });
      expect(inputs[4]?.windowsVoiceTabShared).toBeUndefined();

      // Case 6: shared browser(tab1, grant1b) -> unshared browser(tab1) mid-utterance -> revoked grant stripped.
      say(relay, 'unshare-mid-in', 'Scroll once more', 1200, 1300);
      await until(() => heard(relay, 'Scroll once more'), 'partial heard before unshare');
      expect(await sendUpdate(9, { sessionId: connection.sessionId, surface: 'browser', tabId: tab1 }))
        .toMatchObject({ revision: 9, applied: true });
      delegate(relay, 'unshare-mid', 1300);
      await until(() => inputs.length === 6, 'unshared turn reaches PI without revoked grant');
      expect(offeredToDecision.at(-1)).not.toContain('browser_shared_page');
      expect(browserDoCalls).toBe(1);
      expect(piOrigins[5]).toEqual({ clientId: lease, ownerId: relay.owner, surface: 'browser', tabId: tab1 });

      // Case 7: shared browser(tab1, grant2) -> shared browser(tab2, grant3) mid-utterance:
      // stays pinned to unshared tab1 (no retarget to tab2, no revoked grant2, no substituted grant3).
      expect(await sendUpdate(10, { sessionId: connection.sessionId, surface: 'browser', tabId: tab1 }, grant2))
        .toMatchObject({ revision: 10, applied: true });
      say(relay, 'switch-mid-in', 'Scroll this page', 1400, 1500);
      await until(() => heard(relay, 'Scroll this page'), 'partial heard before tab switch');
      expect(await sendUpdate(11, { sessionId: connection.sessionId, surface: 'browser', tabId: tab2 }, grant3))
        .toMatchObject({ revision: 11, applied: true });
      delegate(relay, 'switch-mid', 1500);
      await until(() => inputs.length === 7, 'tab-switched turn preserves tab1 without revoked grant');
      expect(offeredToDecision.at(-1)).not.toContain('browser_shared_page');
      expect(browserDoCalls).toBe(1);
      expect(piOrigins[6]).toEqual({ clientId: lease, ownerId: relay.owner, surface: 'browser', tabId: tab1 });
      expect(inputs[6]?.windowsVoiceTabShared).toBeUndefined();

      // Case 8: same-client SSE reconnect (`connection` closes, new SSE `connection2` connects with the same
      // `windowsClientId` and posts snapshot) preserves the unchanged Voice tab grant (`grant3` on `tab2`) cleanly
      // without revoking it, and delivers the next shared browser turn to `connection2`.
      connection.close();
      const connection2 = relay.broker.connect(relay.owner, () => true, false, lease);
      relay.broker.updateSnapshot(relay.owner, connection2.sessionId, {
        device: { kind: 'desktop' },
        windows: [{ viewId: tab1, title: 'Tab 1' }, { viewId: tab2, title: 'Tab 2' }],
        contextPanelOpen: true,
      }, lease);
      expect(await sendUpdate(12, { sessionId: connection2.sessionId, surface: 'browser', tabId: tab2 }, grant3))
        .toMatchObject({ revision: 12, applied: true });
      expect(relay.broker.windowsBrowser.isRevoked(grant3)).toBe(false);
      say(relay, 'reconnect-shared-in', 'Scroll down', 1600, 1700);
      await until(() => heard(relay, 'Scroll down'), 'utterance after same-client SSE reconnect');
      delegate(relay, 'reconnect-shared', 1700);
      await until(() => commentary(relay).some(e => e.delegation_id === 'reconnect-shared'),
        'reconnected SSE preserves unchanged grant3');
      expect(commentary(relay).find(e => e.delegation_id === 'reconnect-shared')?.content)
        .toBe('Scrolled down.');
      expect(browserDoCalls).toBe(2);
      expect(seenToolOrigins[1]).toEqual({ clientId: lease, ownerId: relay.owner, surface: 'browser', tabId: tab2, grant: grant3 });
    }, 30_000);

    it('times a PI Voice turn on the relay clock, from the handover to PI to the spoken answer', async () => {
      const logs: string[] = [];
      const relay = await startRelay(storeFor('721'), {
        async *stream() { await later(45); yield 'The build is green.'; },
      }, logs);
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      say(relay, 'build-input', 'Check the build', 0, 100);
      delegate(relay, 'delegate-build', 100);
      await until(() => commentary(relay).length > 0, 'PI answer');
      const entries = logs.flatMap(chunk => chunk.split('\n').filter(Boolean)).map(line => JSON.parse(line) as Record<string, unknown>);
      expect(entries.find(({ msg }) => msg === 'voice.pi_turn')).toMatchObject({ outcome: 'ok', transcriptToFirstTextMs: 45,
        transcriptToDoneMs: 45 });
      expect(entries.some(({ msg }) => msg === 'voice.fast_path_turn')).toBe(false);
    });

    it('leaves the running PI turn alone when Dan speaks without delegating', async () => {
      const { agent, runs } = gatedAgent();
      const relay = await startRelay(storeFor('73'), agent);
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      say(relay, 'work-input', 'Check the build', 0, 100);
      delegate(relay, 'delegate-work', 100);
      await until(() => runs.length === 1, 'PI turn start');

      say(relay, 'backchannel-input', 'mm-hm', 201, 250);
      await until(() => heard(relay, 'mm-hm'), 'relay to take the backchannel transcript');
      expect(runs).toHaveLength(1);
      expect(runs[0]!.aborted()).toBe(false);

      runs[0]!.reply('The build is green.');
      await until(() => commentary(relay).length > 0, 'PI result commentary');
      expect(commentary(relay)).toEqual([expect.objectContaining({
        delegation_id: 'delegate-work',
        content: 'The build is green.',
      })]);
      expect(runs).toHaveLength(1);
      // A turn that uses no tool sends nothing new.
      expect(relay.received.some(event => String(event.type).startsWith('jarvis.voice.tool.'))).toBe(false);
    }, 15_000);

    it('lets a new delegation take over the running PI turn, as a steering message does in Chat', async () => {
      const { agent, runs } = gatedAgent();
      const relay = await startRelay(storeFor('74'), agent);
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      say(relay, 'first-input', 'Check the build', 0, 100);
      delegate(relay, 'delegate-first', 100);
      await until(() => runs.length === 1, 'first PI turn');

      say(relay, 'second-input', 'Check the deploy instead', 201, 300);
      delegate(relay, 'delegate-second', 300);
      await until(() => runs.length === 2, 'second PI turn');
      expect(runs[0]!.aborted()).toBe(true);
      expect(runs[1]!.aborted()).toBe(false);

      runs[1]!.reply('The deploy is fine.');
      await until(() => commentary(relay).length > 0, 'second PI result');
      await sleep(50);
      expect(runs.map(run => run.text)).toEqual(['Check the build', 'Check the deploy instead']);
      expect(commentary(relay)).toEqual([expect.objectContaining({
        delegation_id: 'delegate-second',
        content: 'The deploy is fine.',
      })]);
    }, 15_000);

    it('starts the request exactly once when Dan backchannels while the delegation is still settling', async () => {
      const { agent, runs } = gatedAgent();
      const relay = await startRelay(storeFor('76'), agent);
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      say(relay, 'settle-input', 'Check the build', 0, 100);
      delegate(relay, 'delegate-settle', 100);
      say(relay, 'settle-backchannel', ' mm-hm', 201, 250);
      await until(() => heard(relay, ' mm-hm'), 'relay to take the backchannel transcript');
      expect(runs).toHaveLength(0);

      await until(() => runs.length === 1, 'delegated PI turn after settling');
      await sleep(150);
      // Words that arrive before PI starts belong to the same request; it still starts once.
      expect(runs.map(run => run.text)).toEqual(['Check the build mm-hm']);
      expect(runs[0]!.aborted()).toBe(false);

      runs[0]!.reply('The build is green.');
      await until(() => commentary(relay).length > 0, 'PI result commentary');
      await sleep(50);
      expect(commentary(relay)).toEqual([expect.objectContaining({
        delegation_id: 'delegate-settle',
        content: 'The build is green.',
      })]);
    }, 15_000);

    it('lets a correction delegated while the first is settling take over and answers once', async () => {
      const { agent, runs } = gatedAgent();
      const relay = await startRelay(storeFor('77'), agent);
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      say(relay, 'early-input', 'Check the build. ', 0, 100);
      delegate(relay, 'delegate-early', 100);
      say(relay, 'correction-input', 'No, check the deploy instead', 201, 300);
      delegate(relay, 'delegate-correction', 300);
      await until(() => runs.length === 1, 'corrected PI turn');
      await sleep(800);

      // The correction arrived before PI started, so PI hears the whole turn once and the newest delegation answers it.
      expect(runs.map(run => run.text)).toEqual(['Check the build. No, check the deploy instead']);
      runs[0]!.reply('The deploy is fine.');
      await until(() => commentary(relay).length > 0, 'corrected PI result');
      await sleep(50);
      expect(commentary(relay)).toEqual([expect.objectContaining({
        delegation_id: 'delegate-correction',
        content: 'The deploy is fine.',
      })]);
    }, 15_000);

    it('tells the app when tools start and finish, and finishes the running ones when Dan ends the call', async () => {
      const reports: Array<(state: 'started' | 'finished', id: string) => void> = [];
      const agent: PiVoiceAgent = {
        async *stream(input, _authorization, signal) {
          reports.push((state, id) => input.onToolActivity?.({ state, id }));
          await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
          yield '';
        },
      };
      const relay = await startRelay(storeFor('79'), agent);
      const tools = () => relay.received.filter(event => String(event.type).startsWith('jarvis.voice.tool.'));
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      say(relay, 'tool-input', 'Put lunch in my calendar', 0, 100);
      delegate(relay, 'delegate-tool', 100);
      await until(() => reports.length === 1, 'PI turn start');

      reports[0]!('started', 'calendar');
      reports[0]!('started', 'weather');
      reports[0]!('finished', 'calendar');
      await until(() => tools().length === 3, 'two starts and one finish');
      relay.browser.send(JSON.stringify({ type: 'jarvis.session.end' }));
      await until(() => tools().length === 4, 'the running tool finished by the end of the call');

      const [first, second] = tools().map(event => event.toolCallId);
      expect(first).toMatch(/^tool_[a-f0-9]{32}$/u);
      // Only an opaque id and how many are still running: no tool name, arguments or results.
      expect(tools()).toEqual([
        { type: 'jarvis.voice.tool.started', toolCallId: first, running: 1 },
        { type: 'jarvis.voice.tool.started', toolCallId: second, running: 2 },
        { type: 'jarvis.voice.tool.finished', toolCallId: first, running: 1 },
        { type: 'jarvis.voice.tool.finished', toolCallId: second, running: 0 },
      ]);
      expect(relay.received.some(event => event.type === 'jarvis.session.ended' || event.type === 'jarvis.session.failed'))
        .toBe(false);
    }, 15_000);

    it('still stops the running PI turn when Dan ends the session', async () => {
      const { agent, runs } = gatedAgent();
      const relay = await startRelay(storeFor('75'), agent);
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      say(relay, 'end-input', 'Check the build', 0, 100);
      delegate(relay, 'delegate-end', 100);
      await until(() => runs.length === 1, 'PI turn start');

      relay.browser.send(JSON.stringify({ type: 'jarvis.session.end' }));
      await until(() => runs[0]!.aborted(), 'PI turn cancelled by session end');
      expect(commentary(relay)).toEqual([]);
    }, 15_000);
  });

  describe("Dan's sentence arrives word by word while GPT-Live is already answering", () => {
    type Relay = Awaited<ReturnType<typeof startRelay>>;
    const recordingStore = (writes: Array<{ role: string; text: string; sourceItemId?: string }>) => ({
      createSession: async () => ({
        id: '78', channel: 'voice', language: 'en', startedAt: new Date(), endedAt: null,
      }),
      endSession: async () => true,
      addMessage: async (input: {
        sessionId: string;
        role: string;
        text: string;
        model: string | null;
        sourceItemId?: string;
      }) => {
        writes.push({
          role: input.role,
          text: input.text,
          ...(input.sourceItemId ? { sourceItemId: input.sourceItemId } : {}),
        });
        return {
          id: String(7800 + writes.length), sessionId: input.sessionId, role: input.role,
          text: input.text, model: input.model, at: new Date(),
        } as ConversationMessage;
      },
    } as unknown as ConversationStore);
    const gatedAgent = () => {
      const runs: Array<{ text: string; aborted: () => boolean; reply: (text: string) => void }> = [];
      const agent: PiVoiceAgent = {
        async *stream(input, _authorization, signal) {
          let reply!: (text: string) => void;
          const answer = new Promise<string>((resolve, reject) => {
            reply = resolve;
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
          runs.push({ text: input.text, aborted: () => signal.aborted, reply });
          yield await answer;
        },
      };
      return { agent, runs };
    };
    const send = (relay: Relay, event: Record<string, unknown>) =>
      relay.upstreamSockets[0]!.send(JSON.stringify(event));
    const word = (relay: Relay, id: string, delta: string, from: number, to: number) =>
      send(relay, {
        type: 'session.input_transcript.delta', event_id: id, delta, start_ms: from, end_ms: to,
      });
    const speak = (relay: Relay, id: string, delta?: string) => {
      if (delta) send(relay, { type: 'session.output_transcript.delta', event_id: `${id}-text`, delta });
      send(relay, { type: 'session.output_audio.delta', event_id: `${id}-audio`, delta: 'AAE=' });
    };
    const delegate = (relay: Relay, id: string, offset: number) =>
      send(relay, {
        type: 'session.delegation.created', event_id: `${id}-event`, offset_ms: offset,
        delegation: { id, target: 'client' },
      });
    const commentary = (relay: Relay) =>
      relay.upstreamEvents.filter(event => event.type === 'session.commentary.append');
    const captionDeltas = (relay: Relay) =>
      relay.received.filter(event => event.type === 'jarvis.voice.input_transcript.delta');
    const activity = (relay: Relay) =>
      relay.received.filter(event => event.type === 'jarvis.voice.activity').map(event => event.state);

    it('returns to thinking when an acknowledgement ends, even while its history write is blocked', async () => {
      const { agent, runs } = gatedAgent();
      const writes: Array<{ role: string; text: string }> = [];
      const store = recordingStore(writes);
      const addMessage = store.addMessage;
      let releaseWrite!: () => void;
      const writeGate = new Promise<void>(resolve => { releaseWrite = resolve; });
      store.addMessage = async input => {
        if (input.role === 'jarvis') await writeGate;
        return addMessage(input);
      };
      const relay = await startRelay(store, agent);
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      await until(() => activity(relay).at(-1) === 'listening', 'microphone active');
      word(relay, 'activity-question', 'Check my calendar', 0, 800);
      delegate(relay, 'activity-delegation', 800);
      await until(() => runs.length === 1, 'delegated tool work');
      try {
        expect(activity(relay).at(-1)).toBe('thinking');
        speak(relay, 'activity-ack', 'I will check.');
        await until(() => activity(relay).at(-1) === 'speaking', 'acknowledgement audio');
        await until(() => relay.received.some(event => event.type === 'jarvis.voice.response.completed'),
          'acknowledgement completed');
        expect(activity(relay)).toEqual(['listening', 'thinking', 'speaking', 'thinking']);
        expect(writes).toEqual([{ role: 'dan', text: 'Check my calendar', sourceItemId: expect.any(String) }]);
      } finally {
        releaseWrite();
        runs[0]!.reply('Your calendar is clear.');
      }
      await until(() => commentary(relay).some(event => event.content === 'Your calendar is clear.'),
        'answer handed to GPT-Live but not yet spoken');
      expect(activity(relay).at(-1)).toBe('thinking');
      speak(relay, 'activity-answer', 'Your calendar is clear.');
      await until(() => relay.received.filter(event => event.type === 'jarvis.voice.response.completed').length === 2,
        'answer completed');
      expect(activity(relay)).toEqual(['listening', 'thinking', 'speaking', 'thinking', 'speaking', 'listening']);
      await until(() => writes.length === 3, 'acknowledgement and answer persisted');
    }, 20_000);

    it('sends tool work while an acknowledgement is spoken, including a call that finishes at once', async () => {
      // The shape of the failed weather request: a spoken note, a fast weather call, then a slow window call.
      let report!: (state: 'started' | 'finished', id: string) => void;
      let answer!: (text: string) => void;
      const agent: PiVoiceAgent = {
        async *stream(input) {
          report = (state, id) => input.onToolActivity?.({ state, id });
          yield 'Checking the weather.';
          yield { type: 'acknowledgment', text: 'Checking the weather.' };
          yield await new Promise<string>(resolve => { answer = resolve; });
        },
      };
      const relay = await startRelay(recordingStore([]), agent);
      const tools = () => relay.received.filter(event => String(event.type).startsWith('jarvis.voice.tool.'));
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      word(relay, 'weather-question', 'Show me the weather for today', 0, 800);
      delegate(relay, 'weather-delegation', 800);
      await until(() => commentary(relay).length === 1, 'acknowledgement handed to GPT-Live');
      speak(relay, 'weather-ack', 'Checking the weather.');
      await until(() => activity(relay).at(-1) === 'speaking', 'acknowledgement audio');

      report('started', 'weather');
      report('finished', 'weather');
      report('started', 'window');
      await until(() => tools().length === 3, 'work sent while speaking');
      // Nothing waited for the speech to end: the work went out while the app was told Jarvis is speaking.
      const firstTool = relay.received.findIndex(event => event.type === 'jarvis.voice.tool.started');
      expect(relay.received.slice(0, firstTool).filter(event => event.type === 'jarvis.voice.activity').at(-1)?.state).toBe('speaking');
      report('finished', 'window');
      answer('It is on your screen.');
      await until(() => tools().length === 4, 'window call finished');
      const [weather, , window] = tools().map(event => event.toolCallId);
      expect(tools()).toEqual([
        { type: 'jarvis.voice.tool.started', toolCallId: weather, running: 1 },
        { type: 'jarvis.voice.tool.finished', toolCallId: weather, running: 0 },
        { type: 'jarvis.voice.tool.started', toolCallId: window, running: 1 },
        { type: 'jarvis.voice.tool.finished', toolCallId: window, running: 0 },
      ]);
      expect(weather).not.toBe(window);
    }, 20_000);

    it('keeps Thinking through silent audio before and after a spoken acknowledgement', async () => {
      const { agent, runs } = gatedAgent();
      const relay = await startRelay(recordingStore([]), agent);
      word(relay, 'owner-question', 'Check my calendar', 0, 800);
      delegate(relay, 'calendar-lookup', 800);
      await until(() => runs.length === 1, 'delegated lookup');
      try {
        const silence = (id: string) => send(relay, {
          type: 'session.output_audio.delta', event_id: id, delta: 'AAA=',
        });
        silence('leading-padding');
        speak(relay, 'ack', 'I will check.');
        await until(() => activity(relay).at(-1) === 'speaking', 'audible acknowledgement');
        // Keep padding flowing beyond the output quiet window while the lookup is running.
        for (let i = 0; i < 5; i++) {
          silence(`padding-${i}`);
          await sleep(175);
        }
        expect(activity(relay).at(-1)).toBe('thinking');
        expect(relay.received.filter(event => event.type === 'jarvis.voice.response.started')).toHaveLength(1);
      } finally {
        runs[0]!.reply('The calendar is clear.');
      }
    }, 20_000);

    it('keeps one owner message and one PI turn when the delegation lands mid-sentence', async () => {
      const writes: Array<{ role: string; text: string; sourceItemId?: string }> = [];
      const { agent, runs } = gatedAgent();
      const relay = await startRelay(recordingStore(writes), agent);
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));

      word(relay, 'w1', 'Check ', 0, 200);
      await sleep(30);
      speak(relay, 'a1', 'OK, ');
      await sleep(30);
      word(relay, 'w2', 'my ', 200, 400);
      speak(relay, 'a2');
      await sleep(30);
      word(relay, 'w3', 'Azure ', 400, 600);
      await sleep(30);
      delegate(relay, 'delegate-azure', 900);
      speak(relay, 'a3', 'checking now. ');
      await sleep(30);
      word(relay, 'w4', 'resource ', 600, 800);
      speak(relay, 'a4');
      await sleep(30);
      word(relay, 'w5', 'groups', 800, 900);
      speak(relay, 'a5');
      await until(() => activity(relay).includes('speaking'), 'speaking activity');
      expect(writes).toEqual([]);

      await until(() => runs.length === 1, 'delegated PI turn');
      expect(runs[0]!.text).toBe('Check my Azure resource groups');
      // PI is working and the reply is still playing: the screen must not fall back to listening.
      expect(activity(relay).slice(activity(relay).indexOf('speaking')).includes('listening')).toBe(false);

      word(relay, 'mm', 'mm-hm', 1_000, 1_050);
      await sleep(100);
      expect(runs).toHaveLength(1);
      expect(runs[0]!.aborted()).toBe(false);

      runs[0]!.reply('You have three resource groups.');
      await until(() => commentary(relay).some(event => event.content === 'You have three resource groups.'),
        'PI result commentary');
      await until(() => writes.some(write => write.role === 'jarvis'), 'assistant message');

      const owner = writes.filter(write => write.role === 'dan' && write.text.includes('Check'));
      expect(owner).toHaveLength(1);
      expect(owner[0]!.text).toBe('Check my Azure resource groups');
      expect(writes.findIndex(write => write.role === 'dan')).toBeLessThan(
        writes.findIndex(write => write.role === 'jarvis'),
      );
      expect(runs).toHaveLength(1);
      expect(commentary(relay).some(event =>
        typeof event.content === 'string' && event.content.includes('did not catch'))).toBe(false);
      const sentence = captionDeltas(relay).filter(event => event.delta !== 'mm-hm');
      expect(sentence.map(event => event.delta)).toEqual(['Check ', 'my ', 'Azure ', 'resource ', 'groups']);
      expect(new Set(sentence.map(event => event.itemId)).size).toBe(1);
      expect(owner[0]!.sourceItemId).toBe(sentence[0]!.itemId);
    }, 20_000);

    it('still stops the whole-sentence PI turn when Dan ends the session', async () => {
      const { agent, runs } = gatedAgent();
      const relay = await startRelay(recordingStore([]), agent);
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      word(relay, 'e1', 'Check ', 0, 200);
      speak(relay, 'e-a1', 'OK. ');
      await sleep(30);
      word(relay, 'e2', 'Azure', 200, 400);
      delegate(relay, 'delegate-end-words', 400);
      await until(() => runs.length === 1, 'PI turn start');
      expect(runs[0]!.text).toBe('Check Azure');

      relay.browser.send(JSON.stringify({ type: 'jarvis.session.end' }));
      await until(() => runs[0]!.aborted(), 'PI turn cancelled by session end');
    }, 20_000);

    it('waits for a transcript that trails the delegation instead of asking Dan to repeat', async () => {
      const writes: Array<{ role: string; text: string }> = [];
      const { agent, runs } = gatedAgent();
      const relay = await startRelay(recordingStore(writes), agent);
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));

      delegate(relay, 'delegate-late', 600);
      speak(relay, 'late-a1', 'OK, checking. ');
      await sleep(800);
      expect(commentary(relay)).toEqual([]);
      word(relay, 'late-w1', 'Check Azure ', 0, 400);
      await sleep(50);
      word(relay, 'late-w2', 'resource groups', 400, 600);

      await until(() => runs.length === 1, 'PI turn from the trailing transcript');
      expect(runs[0]!.text).toBe('Check Azure resource groups');
      expect(commentary(relay)).toEqual([]);
      expect(writes.filter(write => write.role === 'dan').map(write => write.text))
        .toEqual(['Check Azure resource groups']);
      runs[0]!.reply('Done.');
      await until(() => commentary(relay).length === 1, 'PI result');
    }, 20_000);

    it.each([150, 1_000])(
      'stores Dan before the acknowledgement when the transcript trails the delegation by %i ms',
      async (trailingMs) => {
        const writes: Array<{ role: string; text: string }> = [];
        const { agent, runs } = gatedAgent();
        const relay = await startRelay(recordingStore(writes), agent);
        relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));

        delegate(relay, 'delegate-order', 400);
        speak(relay, 'order-a1', 'OK. ');
        await sleep(trailingMs);
        word(relay, 'order-w1', 'Check Azure ', 0, 200);
        word(relay, 'order-w2', 'resource groups', 200, 400);

        await until(() => writes.length >= 2, 'owner and acknowledgement messages', 1_000);
        expect(writes.slice(0, 2).map(write => `${write.role}:${write.text}`)).toEqual([
          'dan:Check Azure resource groups',
          'jarvis:OK. ',
        ]);
        await until(() => runs.length === 1, 'PI turn');
        expect(runs[0]!.text).toBe('Check Azure resource groups');
        expect(commentary(relay)).toEqual([]);
      },
      20_000,
    );

    it('only falls back to the did-not-catch reply when no words ever arrive', async () => {
      const { agent, runs } = gatedAgent();
      const relay = await startRelay(recordingStore([]), agent);
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));

      delegate(relay, 'delegate-silent', 300);
      await sleep(1_500);
      expect(commentary(relay)).toEqual([]);
      await until(() => commentary(relay).length === 1, 'did-not-catch fallback', 1_000);
      expect(commentary(relay)[0]).toEqual(expect.objectContaining({
        delegation_id: 'delegate-silent',
        content: failureCopy.did_not_catch.voice,
      }));
      expect(runs).toHaveLength(0);
    }, 20_000);

    it('stores a direct sentence whole when GPT-Live answers before Dan has finished', async () => {
      const writes: Array<{ role: string; text: string; sourceItemId?: string }> = [];
      const relay = await startRelay(recordingStore(writes), {
        async *stream() { yield 'PI is not used for a direct reply.'; },
      });
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));

      word(relay, 'd1', 'Tell ', 0, 200);
      for (const [index, text] of ['me ', 'about ', 'the ', 'weather'].entries()) {
        await sleep(250);
        speak(relay, `d-a${index}`, index === 0 ? 'Sure. ' : undefined);
        word(relay, `d${index + 2}`, text, 200 * (index + 1), 200 * (index + 2));
      }
      await until(() => writes.length === 2, 'direct owner and reply messages', 1_000);

      expect(writes.map(write => `${write.role}:${write.text}`)).toEqual([
        'dan:Tell me about the weather',
        'jarvis:Sure. ',
      ]);
      expect(new Set(captionDeltas(relay).map(event => event.itemId)).size).toBe(1);
    }, 20_000);
  });
  describe("Dan's whole spoken request, as GPT-Live really sends it", () => {
    type Relay = Awaited<ReturnType<typeof startRelay>>;
    type Write = { role: string; text: string; sourceItemId?: string };
    const recordingStore = (writes: Write[]) => ({
      createSession: async () => ({
        id: '79', channel: 'voice', language: 'en', startedAt: new Date(), endedAt: null,
      }),
      endSession: async () => true,
      addMessage: async (input: {
        sessionId: string; role: string; text: string; model: string | null; sourceItemId?: string;
      }) => {
        writes.push({
          role: input.role, text: input.text, ...(input.sourceItemId ? { sourceItemId: input.sourceItemId } : {}),
        });
        return {
          id: String(7900 + writes.length), sessionId: input.sessionId, role: input.role,
          text: input.text, model: input.model, at: new Date(),
        } as ConversationMessage;
      },
    } as unknown as ConversationStore);
    const gatedAgent = () => {
      const runs: Array<{ text: string; aborted: () => boolean; reply: (text: string) => void }> = [];
      const agent: PiVoiceAgent = {
        async *stream(input, _authorization, signal) {
          let reply!: (text: string) => void;
          const answer = new Promise<string>((resolve, reject) => {
            reply = resolve;
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
          runs.push({ text: input.text, aborted: () => signal.aborted, reply });
          yield await answer;
        },
      };
      return { agent, runs };
    };
    const send = (relay: Relay, event: Record<string, unknown>) =>
      relay.upstreamSockets[0]!.send(JSON.stringify(event));
    // Timestamps run on from word to word, as the provider's input timeline does.
    let clock = 0;
    const word = (relay: Relay, delta: string, lengthMs = 300) => {
      send(relay, {
        type: 'session.input_transcript.delta', event_id: `w${clock}`, delta, start_ms: clock, end_ms: clock + lengthMs,
      });
      clock += lengthMs;
    };
    const delegate = (relay: Relay, id: string, offsetMs: number) =>
      send(relay, {
        type: 'session.delegation.created', event_id: `${id}-event`, offset_ms: offsetMs,
        delegation: { id, target: 'client' },
      });
    const answer = (relay: Relay, id: string, delta: string) => {
      send(relay, { type: 'session.output_transcript.delta', event_id: `${id}-text`, delta });
      send(relay, { type: 'session.output_audio.delta', event_id: `${id}-audio`, delta: 'AAE=' });
    };
    const commentary = (relay: Relay) =>
      relay.upstreamEvents.filter(event => event.type === 'session.commentary.append');
    const captionItems = (relay: Relay) => [...new Set(relay.received
      .filter(event => event.type === 'jarvis.voice.input_transcript.delta').map(event => event.itemId))];
    const started = (relay: Relay) => {
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      clock = 0;
    };

    it('sends the full sentence to PI once when the transcript keeps arriving after the delegation event', async () => {
      const writes: Write[] = [];
      const { agent, runs } = gatedAgent();
      const relay = await startRelay(recordingStore(writes), agent);
      started(relay);

      word(relay, 'What ');
      word(relay, 'is the weather ');
      delegate(relay, 'delegate-weather', 600);
      // The delegation's offset is far behind the words still to come; each gap is shorter than the quiet window.
      for (const text of ['in ', 'Copenhagen ', 'tomorrow ', 'morning']) {
        await sleep(350);
        word(relay, text);
        expect(runs).toHaveLength(0);
      }
      await until(() => runs.length === 1, 'PI turn with the whole sentence');
      await sleep(900);

      expect(runs.map(run => run.text)).toEqual(['What is the weather in Copenhagen tomorrow morning']);
      expect(commentary(relay)).toEqual([]);
      expect(writes.filter(write => write.role === 'dan').map(write => write.text))
        .toEqual(['What is the weather in Copenhagen tomorrow morning']);
      expect(captionItems(relay)).toHaveLength(1);
    }, 20_000);

    it('sends a transcript that arrives entirely after the delegation, after an earlier direct answer', async () => {
      const writes: Write[] = [];
      const { agent, runs } = gatedAgent();
      const relay = await startRelay(recordingStore(writes), agent);
      started(relay);

      word(relay, 'Hello Jarvis');
      answer(relay, 'greeting', 'Hello Dan.');
      await until(() => writes.length === 2, 'direct turn stored', 1_000);
      // GPT-Live named a far-off offset and no words are in yet: the group is empty, not "I did not catch that".
      delegate(relay, 'delegate-late-words', 20_000);
      await sleep(1_000);
      expect(commentary(relay)).toEqual([]);
      word(relay, 'Will it ');
      await sleep(300);
      word(relay, 'rain today');

      await until(() => runs.length === 1, 'PI turn from the late transcript');
      await sleep(900);
      expect(runs.map(run => run.text)).toEqual(['Will it rain today']);
      expect(commentary(relay)).toEqual([]);
      expect(writes.filter(write => write.role === 'dan').map(write => write.text))
        .toEqual(['Hello Jarvis', 'Will it rain today']);
    }, 20_000);

    it('shows Thinking before a direct reply and returns to Listening if the owner continues', async () => {
      const writes: Write[] = [];
      const relay = await startRelay(recordingStore(writes), {
        async *stream() { yield 'unused'; },
      });
      const states = () => relay.received.filter(event => event.type === 'jarvis.voice.activity').map(event => event.state);
      started(relay);
      word(relay, 'Show the forecast');
      await until(() => states().at(-1) === 'thinking', 'thinking before response starts');
      expect(relay.received.some(event => event.type === 'jarvis.voice.response.started')).toBe(false);
      word(relay, ' for tomorrow');
      await until(() => states().at(-1) === 'listening', 'listening during resumed input');
      await until(() => states().at(-1) === 'thinking', 'thinking after the last phrase');
      answer(relay, 'forecast', 'Sunny.');
      await until(() => writes.length === 2, 'completed exchange');
      expect(writes[0]?.text).toBe('Show the forecast for tomorrow');
      expect(states().at(-1)).toBe('listening');
    }, 20_000);

    it.each([700, 900])(
      'sends the whole sentence to PI once when Dan pauses %i ms twice after the delegation event',
      async (pauseMs) => {
        const writes: Write[] = [];
        const { agent, runs } = gatedAgent();
        const relay = await startRelay(recordingStore(writes), agent);
        started(relay);

        word(relay, 'Check ');
        delegate(relay, 'delegate-pauses', 300);
        await sleep(pauseMs);
        expect(runs).toHaveLength(0);
        word(relay, 'the build on ');
        await sleep(pauseMs);
        expect(runs).toHaveLength(0);
        word(relay, 'the main branch');
        await until(() => runs.length === 1, 'PI turn with the whole sentence');
        await sleep(1_000);

        expect(runs.map(run => run.text)).toEqual(['Check the build on the main branch']);
        expect(commentary(relay)).toEqual([]);
        expect(writes.filter(write => write.role === 'dan').map(write => write.text))
          .toEqual(['Check the build on the main branch']);
        expect(captionItems(relay)).toHaveLength(1);
      },
      20_000,
    );

    it('answers with the stored message of words GPT-Live had already started answering when it delegates', async () => {
      const writes: Write[] = [];
      const { agent, runs } = gatedAgent();
      const relay = await startRelay(recordingStore(writes), agent);
      started(relay);

      word(relay, 'Check my calendar');
      await sleep(1_700);
      answer(relay, 'one-moment', 'Sure, one moment.');
      await until(() => writes.length === 1, 'direct owner message stored first', 1_000);
      delegate(relay, 'delegate-after-direct', 300);

      await until(() => runs.length === 1, 'PI turn from the stored message');
      await sleep(1_000);
      expect(runs.map(run => run.text)).toEqual(['Check my calendar']);
      expect(commentary(relay)).toEqual([]);
      await until(() => writes.length === 2, 'reply stored after the owner message', 1_000);
      expect(writes.map(write => `${write.role}:${write.text}`)).toEqual([
        'dan:Check my calendar', 'jarvis:Sure, one moment.',
      ]);
      runs[0]!.reply('Your calendar is clear.');
      await until(() => commentary(relay).length === 1, 'PI result');
      expect(commentary(relay)[0]).toEqual(expect.objectContaining({
        delegation_id: 'delegate-after-direct', content: 'Your calendar is clear.',
      }));
      expect(runs).toHaveLength(1);
      expect(writes.filter(write => write.role === 'dan')).toHaveLength(1);
    }, 20_000);

    it('answers with the open turn when the delegation comes after a long quiet and before any reply', async () => {
      const writes: Write[] = [];
      const { agent, runs } = gatedAgent();
      const relay = await startRelay(recordingStore(writes), agent);
      started(relay);

      word(relay, 'Check my calendar');
      await sleep(1_700);
      delegate(relay, 'delegate-after-quiet', 300);
      await until(() => runs.length === 1, 'PI turn from the open turn');
      answer(relay, 'ack', 'One moment.');
      await until(() => writes.length === 2, 'owner message then reply', 1_000);
      await sleep(500);

      expect(runs.map(run => run.text)).toEqual(['Check my calendar']);
      expect(commentary(relay)).toEqual([]);
      expect(writes.map(write => `${write.role}:${write.text}`)).toEqual([
        'dan:Check my calendar', 'jarvis:One moment.',
      ]);
    }, 20_000);

    it('does not take a turn that already got a completed reply as the request of a later delegation', async () => {
      const writes: Write[] = [];
      const { agent, runs } = gatedAgent();
      const relay = await startRelay(recordingStore(writes), agent);
      started(relay);

      word(relay, 'Check my calendar');
      await sleep(1_700);
      answer(relay, 'full-answer', 'Your calendar is clear.');
      await until(() => writes.length === 2, 'answered exchange stored', 1_500);
      delegate(relay, 'delegate-new-request', 300);
      await sleep(1_200);
      expect(runs).toHaveLength(0);
      word(relay, 'Book a table');
      await until(() => runs.length === 1, 'PI turn for the new request');

      expect(runs.map(run => run.text)).toEqual(['Book a table']);
      expect(commentary(relay)).toEqual([]);
    }, 20_000);

    it('stores Dan\'s open words when the session ends before any reply or delegation', async () => {
      const writes: Write[] = [];
      const relay = await startRelay(recordingStore(writes), {
        async *stream() { yield 'unused'; },
      });
      const closed = new Promise<void>(resolve => relay.browser.once('close', () => resolve()));
      started(relay);

      word(relay, 'Remind me to call mum');
      await sleep(100);
      relay.browser.send(JSON.stringify({ type: 'jarvis.session.end' }));
      await closed;

      expect(writes.map(write => `${write.role}:${write.text}`)).toEqual(['dan:Remind me to call mum']);
    }, 20_000);

    it.each([700, 900])('stores three phrases separated by %i ms pauses as one message', async (pauseMs) => {
      const writes: Write[] = [];
      const relay = await startRelay(recordingStore(writes), {
        async *stream() { yield 'PI is not used for a direct reply.'; },
      });
      started(relay);

      word(relay, 'Tell me ');
      await sleep(pauseMs);
      word(relay, 'what the weather is ');
      await sleep(pauseMs);
      word(relay, 'like tomorrow');
      await sleep(pauseMs);
      expect(writes).toEqual([]);
      answer(relay, 'forecast', 'Sunny.');
      await until(() => writes.length === 2, 'owner and reply messages', 1_000);

      expect(writes.map(write => `${write.role}:${write.text}`)).toEqual([
        'dan:Tell me what the weather is like tomorrow',
        'jarvis:Sunny.',
      ]);
      expect(captionItems(relay)).toHaveLength(1);
      await until(() => relay.received.some(event => event.type === 'jarvis.voice.input_transcript.completed'),
        'completed caption');
      expect(relay.received.filter(event => event.type === 'jarvis.voice.input_transcript.completed'))
        .toEqual([expect.objectContaining({ transcript: 'Tell me what the weather is like tomorrow' })]);
    }, 20_000);

    it('keeps one message when GPT-Live starts answering inside a natural pause of the sentence', async () => {
      const writes: Write[] = [];
      const relay = await startRelay(recordingStore(writes), {
        async *stream() { yield 'PI is not used for a direct reply.'; },
      });
      started(relay);

      word(relay, 'Tell me ');
      await sleep(800);
      answer(relay, 'early', 'Sure. ');
      await sleep(100);
      word(relay, 'about the weather');
      await until(() => writes.length === 2, 'owner and reply messages', 1_000);

      expect(writes.map(write => `${write.role}:${write.text}`)).toEqual([
        'dan:Tell me about the weather',
        'jarvis:Sure. ',
      ]);
      expect(captionItems(relay)).toHaveLength(1);
    }, 20_000);

    it('stores a phrase, the answer to it and the next phrase as separate messages in order', async () => {
      const writes: Write[] = [];
      const relay = await startRelay(recordingStore(writes), {
        async *stream() { yield 'PI is not used for a direct reply.'; },
      });
      started(relay);

      word(relay, 'Hello Jarvis');
      answer(relay, 'first', 'Hello Dan.');
      await until(() => writes.length === 2, 'first exchange', 1_000);
      word(relay, 'How are you');
      answer(relay, 'second', 'Very well.');
      await until(() => writes.length === 4, 'second exchange', 1_000);

      expect(writes.map(write => `${write.role}:${write.text}`)).toEqual([
        'dan:Hello Jarvis', 'jarvis:Hello Dan.', 'dan:How are you', 'jarvis:Very well.',
      ]);
      expect(captionItems(relay)).toHaveLength(2);
    }, 20_000);

    it('treats words after PI has started as a new turn and lets the next delegation supersede', async () => {
      const writes: Write[] = [];
      const { agent, runs } = gatedAgent();
      const relay = await startRelay(recordingStore(writes), agent);
      started(relay);

      word(relay, 'Check the build');
      delegate(relay, 'delegate-first-try', 300);
      await until(() => runs.length === 1, 'first PI turn');

      word(relay, 'Actually check the deploy');
      expect(runs).toHaveLength(1);
      expect(runs[0]!.aborted()).toBe(false);
      delegate(relay, 'delegate-correction', 900);
      await until(() => runs.length === 2, 'correcting PI turn');

      expect(runs.map(run => run.text)).toEqual(['Check the build', 'Actually check the deploy']);
      expect(runs[0]!.aborted()).toBe(true);
      expect(runs[1]!.aborted()).toBe(false);
      expect(writes.filter(write => write.role === 'dan').map(write => write.text))
        .toEqual(['Check the build', 'Actually check the deploy']);
      expect(captionItems(relay)).toHaveLength(2);
      runs[1]!.reply('The deploy is fine.');
      await until(() => commentary(relay).length === 1, 'result of the correction');
      expect(commentary(relay)[0]).toEqual(expect.objectContaining({ delegation_id: 'delegate-correction' }));
    }, 20_000);

    it('does not cancel PI for GPT-Live\'s own backchannel while the delegation waits', async () => {
      const writes: Write[] = [];
      const { agent, runs } = gatedAgent();
      const relay = await startRelay(recordingStore(writes), agent);
      started(relay);

      word(relay, 'Check my ');
      delegate(relay, 'delegate-backchannel', 300);
      answer(relay, 'mm', 'Mm-hm. ');
      await sleep(200);
      word(relay, 'calendar');
      await until(() => runs.length === 1, 'PI turn');
      await sleep(900);

      expect(runs.map(run => run.text)).toEqual(['Check my calendar']);
      expect(runs[0]!.aborted()).toBe(false);
      await until(() => writes.length >= 2, 'owner and backchannel messages', 1_000);
      expect(writes.slice(0, 2).map(write => `${write.role}:${write.text}`)).toEqual([
        'dan:Check my calendar', 'jarvis:Mm-hm. ',
      ]);
      expect(commentary(relay)).toEqual([]);
    }, 20_000);

    it('leaves nothing running when the session ends while the delegation is still waiting', async () => {
      const writes: Write[] = [];
      const { agent, runs } = gatedAgent();
      const relay = await startRelay(recordingStore(writes), agent);
      const closed = new Promise<void>(resolve => relay.browser.once('close', () => resolve()));
      started(relay);

      word(relay, 'Check the ');
      delegate(relay, 'delegate-ended', 300);
      await sleep(200);
      word(relay, 'build');
      relay.browser.send(JSON.stringify({ type: 'jarvis.session.end' }));
      await closed;
      await sleep(1_000);

      expect(runs).toHaveLength(0);
      expect(commentary(relay)).toEqual([]);
      expect(writes.map(write => `${write.role}:${write.text}`)).toEqual(['dan:Check the build']);
    }, 20_000);

    it('logs the upstream error code and the activity trail without any transcript text', async () => {
      const logs: string[] = [];
      const relay = await startRelay(recordingStore([]), {
        async *stream() { yield 'unused'; },
      }, logs);
      started(relay);
      await until(() => relay.received.some(event => event.type === 'jarvis.voice.activity'), 'listening activity');
      answer(relay, 'speaking', 'Private reply words');
      await until(() => relay.received.some(event =>
        event.type === 'jarvis.voice.activity' && event.state === 'speaking'), 'speaking activity');

      send(relay, {
        type: 'error',
        error: {
          type: 'server_error', code: 'rate_limit_exceeded', param: 'session.audio[0]',
          message: 'Private reply words could not be spoken',
        },
      });
      await until(() => logs.some(line => line.includes('voice.upstream_event_error')), 'upstream error log');

      const records = logs.map(line => JSON.parse(line) as Record<string, unknown>);
      expect(records.find(record => record.msg === 'voice.upstream_event_error')).toMatchObject({
        failure: 'provider_error', errorType: 'server_error', errorCode: 'rate_limit_exceeded', param: 'session.audio[0]',
      });
      const published = records.filter(record => record.msg === 'voice.activity_published');
      expect(published.map(record => `${record.state}:${record.reason}`)).toEqual(expect.arrayContaining([
        'listening:microphone_active', 'thinking:response_started', 'speaking:output_audio',
      ]));
      expect(published.find(record => record.state === 'speaking')).toMatchObject({
        sinceLastMs: expect.any(Number), outputActive: true, piBusy: false, delegationPending: false,
      });
      expect(logs.join('')).not.toContain('Private');
    }, 20_000);
  });

  describe('real /voice relay Windows v2 Decision integration (#2563)', () => {
    const choiceAnswer = (choice: string, confidence = 0.99) => ({ type: 'choice' as const, choice, confidence });
    const noulAnswer = (noul: number) => ({ type: 'noul' as const, noul });
    const makeAnswers = (
      req: ReflexDecisionRequestShape,
      overrides: Record<string, unknown>,
    ): { answers: Record<string, unknown> } => {
      const answers: Record<string, unknown> = {};
      for (const [key, q] of Object.entries(req.questions)) {
        if (Object.hasOwn(overrides, key)) {
          answers[key] = overrides[key];
          continue;
        }
        const type = (q as { type?: string }).type;
        if (type === 'noul') {
          const positive = key === 'addressed' || key === 'whole_request' || key === 'complete_command' || key === 'win_app_single_action';
          answers[key] = noulAnswer(positive ? 0.98 : 0.02);
        } else if (type === 'choice') {
          const criteria = (q as { criteria: Record<string, string> }).criteria;
          const fallback = Object.hasOwn(criteria, 'none')
            ? 'none'
            : Object.hasOwn(criteria, 'unspecified')
              ? 'unspecified'
              : Object.hasOwn(criteria, 'main_agent')
                ? 'main_agent'
                : Object.keys(criteria)[0]!;
          answers[key] = choiceAnswer(fallback, 0.98);
        }
      }
      for (const [key, value] of Object.entries(overrides)) {
        if (!Object.hasOwn(answers, key)) {
          answers[key] = value;
        }
      }
      return { answers };
    };

    const v2Snapshot: WorkspaceSnapshot = {
      contextPanelOpen: false,
      view: { page: 'home' },
      device: { kind: 'desktop' },
      windows: [{ viewId: 'win-notes', title: 'Notes', state: 'open', front: true }],
      controlContext: {
        version: 2,
        revision: 'rev-voice-v2',
        surface: 'home',
        targets: [
          { ref: 'dark_mode', label: 'Dark mode', actions: ['enable', 'disable'], checked: false },
        ],
        recent: [],
        showData: [{ topic: 'steps', periods: ['today', 'week'] }],
      },
    };

    it('routes v2 control, v2 show-data, v1 navigation, safe PC tool, separate PI analysis replay guard, ordinary conversation, and single-attempt 429/Microsoft-404/incomplete failure receipts through real /voice relay', async () => {
      const writes: Array<{ id: string; role: string; text: string }> = [];
      const store = {
        createSession: async () => ({ id: '901', channel: 'voice', language: 'en', startedAt: new Date(), endedAt: null }),
        endSession: async () => true,
        addMessage: async (input: { sessionId: string; role: string; text: string; model: string | null }) => {
          const id = String(2000 + writes.length);
          writes.push({ id, role: input.role, text: input.text });
          return {
            id,
            sessionId: input.sessionId,
            role: input.role,
            text: input.text,
            model: input.model,
            at: new Date(),
          } as ConversationMessage;
        },
      } as unknown as ConversationStore;

      const decisionBodies: ReflexDecisionRequestShape[] = [];
      let decisionFetchCalls = 0;
      let nextDecisionHandler: (body: ReflexDecisionRequestShape) => Response = () => new Response('unset', { status: 500 });
      const decisions = createDecisionResolver({
        getProvider: async () => 'microsoft',
        getJevApiKey: async () => undefined,
        microsoft: {
          hosts: [
            'https://foundry-voice-a.services.ai.azure.com',
            'https://foundry-voice-b.services.ai.azure.com',
          ],
          deployment: 'decision-1',
          getToken: async () => 'ms-test-token',
        },
        fetcher: async (_url, init) => {
          decisionFetchCalls += 1;
          const body = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
          decisionBodies.push(body);
          return nextDecisionHandler(body);
        },
      });
      const reflexClassifier = createJevReflexClassifier(decisions.resolve, decisions.fetch);

      const pcMediaCalls: Array<Record<string, unknown>> = [];
      const pcMediaTool: RegisteredTool = {
        name: 'pc_media',
        moduleId: 'pc',
        description: 'Control PC media playback',
        inputSchema: { type: 'object', properties: { action: { type: 'string' } } },
        reflexSafe: true,
        execute: async (args) => {
          pcMediaCalls.push(args as Record<string, unknown>);
          return { ok: true, applied: true, action: (args as { action?: string }).action ?? 'play_pause' };
        },
      };

      const healthQueryTool: RegisteredTool = {
        name: 'health_query',
        moduleId: 'health',
        description: 'Health query stub',
        inputSchema: { type: 'object', properties: {} },
        execute: async () => ({
          status: 'available',
          items: [{ metric_date: new Date().toISOString().slice(0, 10), value: 6540 }],
          coverage: {
            returned: 1,
            hasMore: false,
            next: null,
            sourceCompleteness: 'unknown' as const,
          },
        }),
      };

      const piInputs: ConversationAgentInput[] = [];
      let duplicateVoicePiReplay: unknown;
      let duplicateVoicePcMediaReplay: unknown;
      const relay = await startRelay(
        store,
        {
          async *stream(input) {
            piInputs.push(input);
            if (input.fastPathNote?.includes('pc_media')) {
              duplicateVoicePcMediaReplay = await findChatReflexReplay(
                input.messageId,
                'pc_media',
                { action: 'play_pause' },
              );
            }
            if (input.fastPathNote?.includes('Windows v2 control')) {
              duplicateVoicePiReplay = await findChatReflexReplay(
                input.messageId,
                'workspace_command',
                { operation: 'control', ref: 'dark_mode', action: 'enable' },
              );
            }
            yield 'PI voice answer.';
          },
        },
        undefined,
        {
          reflexClassifier,
          toolCallStore: { record: async () => undefined } as unknown as ToolCallStore,
          modules: [
            { id: 'workspace-v2-voice', tools: [workspaceCommandTool], registerRoutes: async () => {} },
            { id: 'pc', tools: [pcMediaTool], registerRoutes: async () => {} },
            { id: 'health', tools: [healthQueryTool], registerRoutes: async () => {} },
          ],
        },
      );

      const lease = crypto.randomUUID();
      const workspaceCommandsSent: WorkspaceCommand[] = [];
      const connection = relay.broker.connect(
        relay.owner,
        (event, data) => {
          if (event === 'workspace-command' && 'command' in data) {
            const cmd = data.command as WorkspaceCommand;
            workspaceCommandsSent.push(cmd);
            setImmediate(() =>
              relay.broker.acknowledge(
                relay.owner,
                connection.sessionId,
                cmd.commandId,
                true,
                undefined,
                undefined,
                undefined,
                undefined,
                lease,
              ),
            );
          }
          return true;
        },
        false,
        lease,
      );
      expect(relay.broker.updateSnapshot(relay.owner, connection.sessionId, v2Snapshot, lease)).toBe(true);

      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      relay.browser.send(JSON.stringify({
        type: 'jarvis.voice.input_audio.append',
        audio: 'AAE=',
        windowsOrigin: { sessionId: connection.sessionId, surface: 'desktop' },
      }));
      await until(() => relay.upstreamEvents.some(e => e.type === 'session.input_audio.append'), 'voice audio forwarded');

      const send = (event: Record<string, unknown>) => relay.upstreamSockets[0]!.send(JSON.stringify(event));
      const commentary = () => relay.upstreamEvents.filter(e => e.type === 'session.commentary.append');
      let cursorMs = 0;
      let eventSeq = 0;
      const runUtterance = async (parts: string[], delegationId: string) => {
        const before = commentary().length;
        for (const delta of parts) {
          eventSeq += 1;
          send({
            type: 'session.input_transcript.delta',
            event_id: `ev-${eventSeq}`,
            delta,
            start_ms: cursorMs,
            end_ms: cursorMs + 100,
          });
          cursorMs += 100;
        }
        eventSeq += 1;
        send({
          type: 'session.delegation.created',
          event_id: `del-${eventSeq}`,
          offset_ms: cursorMs,
          delegation: { id: delegationId, target: 'client' },
        });
        cursorMs += 200;
        await until(() => commentary().length > before, `commentary for ${delegationId}`);
        return commentary().at(-1) as { delegation_id: string; content: string };
      };

      // 1. Multi-delta v2 control utterance (real #2553 non-streaming voice-final) -> single Decision call with
      //    whole_request + target + win_app_route and NO complete_command, 1 dispatch, 0 PI calls.
      nextDecisionHandler = (body) => {
        expect(Object.hasOwn(body.questions, 'complete_command')).toBe(false);
        expect(Object.hasOwn(body.questions, 'whole_request')).toBe(true);
        expect(Object.hasOwn(body.questions, 'target')).toBe(true);
        expect(Object.hasOwn(body.questions, 'win_app_route')).toBe(true);
        return new Response(
          JSON.stringify(makeAnswers(body, {
            addressed: noulAnswer(0.99),
            intent: choiceAnswer('action', 0.99),
            target: choiceAnswer('main_agent', 0.96),
            whole_request: noulAnswer(0.99),
            win_app_route: choiceAnswer('control', 0.99),
            win_app_control_action: choiceAnswer('enable', 0.99),
            win_app_control_target: choiceAnswer('t_0', 0.99),
          })),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      };
      const c1 = await runUtterance(['Turn on ', 'Dark mode'], 'del-v2-control');
      expect(decisionFetchCalls).toBe(1);
      expect(workspaceCommandsSent).toHaveLength(1);
      expect(workspaceCommandsSent[0]).toMatchObject({ operation: 'control', ref: 'dark_mode', action: 'enable' });
      expect(piInputs).toHaveLength(0);
      expect(c1.delegation_id).toBe('del-v2-control');

      // 2. v2 show-data (data) -> 1 Decision call, 1 health_query + 1 show-data dispatch, grounded commentary, 0 PI calls.
      nextDecisionHandler = (body) =>
        new Response(
          JSON.stringify(makeAnswers(body, {
            addressed: noulAnswer(0.99),
            intent: choiceAnswer('question', 0.98),
            target: choiceAnswer('main_agent', 0.96),
            whole_request: noulAnswer(0.99),
            complete_command: noulAnswer(0.99),
            win_app_route: choiceAnswer('show_data', 0.99),
            win_app_data_topic: choiceAnswer('steps', 0.99),
            win_app_data_mode: choiceAnswer('data', 0.99),
            win_app_data_period: choiceAnswer('today', 0.99),
          })),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      const c2 = await runUtterance(['Show my steps today'], 'del-v2-show-data');
      expect(decisionFetchCalls).toBe(2);
      expect(workspaceCommandsSent).toHaveLength(2);
      expect(workspaceCommandsSent[1]).toMatchObject({ operation: 'show-data', topic: 'steps', period: 'today' });
      expect(c2.content).toContain('6,540');
      expect(piInputs).toHaveLength(0);

      const selectBaseTarget = (
        body: ReflexDecisionRequestShape,
        matcher: (desc: string) => boolean,
      ): Record<string, unknown> => {
        const directCriteria = (body.questions.target as { criteria: Record<string, string> }).criteria;
        const directKey = Object.entries(directCriteria).find(([, desc]) => matcher(desc))?.[0];
        if (directKey) return { target: choiceAnswer(directKey, 0.99) };
        for (const [qKey, q] of Object.entries(body.questions)) {
          if (!qKey.startsWith('target_')) continue;
          const criteria = (q as { criteria?: Record<string, string> }).criteria;
          if (!criteria) continue;
          const matchKey = Object.entries(criteria).find(([, desc]) => matcher(desc))?.[0];
          if (matchKey) {
            const domain = qKey.replace(/^target_/u, '').replace(/_\d+$/u, '');
            return {
              target: choiceAnswer(`group_${domain}`, 0.99),
              [qKey]: choiceAnswer(matchKey, 0.99),
            };
          }
        }
        throw new Error(`No base target matched in questions: ${Object.keys(body.questions).join(', ')}`);
      };

      // 3. v1 navigation (win_app_route=noncommand, base target=navigate) -> 1 Decision call, 1 navigate command, 0 PI calls.
      nextDecisionHandler = (body) =>
        new Response(
          JSON.stringify(makeAnswers(body, {
            addressed: noulAnswer(0.99),
            intent: choiceAnswer('action', 0.99),
            ...selectBaseTarget(body, (desc) => desc.includes('"operation":"navigate"') && desc.includes('"page":"daily"')),
            whole_request: noulAnswer(0.99),
            complete_command: noulAnswer(0.99),
            win_app_route: choiceAnswer('noncommand', 0.99),
          })),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      await runUtterance(['Go to Calendar'], 'del-v1-nav');
      expect(decisionFetchCalls).toBe(3);
      expect(workspaceCommandsSent).toHaveLength(3);
      expect(workspaceCommandsSent[2]).toMatchObject({ operation: 'navigate', page: 'daily' });
      expect(piInputs).toHaveLength(0);

      // 4. Safe PC tool (pc_media) preserved after v2 dedup -> 1 Decision call, 1 pc_media execution, PI narrates via fastPathNote with replay guard blocking duplicate execution.
      nextDecisionHandler = (body) =>
        new Response(
          JSON.stringify(makeAnswers(body, {
            addressed: noulAnswer(0.99),
            intent: choiceAnswer('action', 0.99),
            ...selectBaseTarget(body, (desc) => desc.includes('"action":"play_pause"')),
            whole_request: noulAnswer(0.99),
            complete_command: noulAnswer(0.99),
            win_app_route: choiceAnswer('noncommand', 0.99),
          })),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      await runUtterance(['Pause media'], 'del-pc-media');
      expect(decisionFetchCalls).toBe(4);
      expect(pcMediaCalls).toHaveLength(1);
      expect(pcMediaCalls[0]).toMatchObject({ action: 'play_pause' });
      expect(piInputs).toHaveLength(1);
      expect(piInputs[0]?.fastPathNote).toContain('pc_media');
      expect(duplicateVoicePcMediaReplay).toMatchObject({
        tool: 'pc_media',
        outcome: 'ok',
      });

      // 5. v2 control + separatePiAnalysisRequested=true -> 1 control dispatch, PI runs ONCE with fastPathNote, replay guard blocks duplicate workspace_command.
      nextDecisionHandler = (body) =>
        new Response(
          JSON.stringify(makeAnswers(body, {
            addressed: noulAnswer(0.99),
            intent: choiceAnswer('action', 0.99),
            target: choiceAnswer('main_agent', 0.96),
            whole_request: noulAnswer(0.96),
            complete_command: noulAnswer(0.99),
            win_app_route: choiceAnswer('control', 0.99),
            win_app_control_action: choiceAnswer('enable', 0.99),
            win_app_control_target: choiceAnswer('t_0', 0.99),
            win_app_pi_analysis: noulAnswer(0.95),
          })),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      const c5 = await runUtterance(['Turn on Dark mode and tell me why OLED likes dark mode'], 'del-v2-pi-analysis');
      expect(decisionFetchCalls).toBe(5);
      expect(workspaceCommandsSent).toHaveLength(4);
      expect(piInputs).toHaveLength(2);
      expect(piInputs[1]?.fastPathNote).toContain('Windows v2 control');
      expect(duplicateVoicePiReplay).toMatchObject({
        tool: 'workspace_command',
        outcome: 'refused',
        result: expect.objectContaining({ refused: expect.stringContaining('Not repeated') }),
      });
      expect(c5.content).toBe('PI voice answer.');

      // 6. Ordinary conversation (win_app_route=noncommand, target=main_agent) -> reaches PI normally.
      nextDecisionHandler = (body) =>
        new Response(
          JSON.stringify(makeAnswers(body, {
            addressed: noulAnswer(0.99),
            intent: choiceAnswer('question', 0.98),
            target: choiceAnswer('main_agent', 0.99),
            whole_request: noulAnswer(0.99),
            complete_command: noulAnswer(0.99),
            win_app_route: choiceAnswer('noncommand', 0.99),
          })),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      const c6 = await runUtterance(['What is the weather on Mars?'], 'del-ordinary');
      expect(decisionFetchCalls).toBe(6);
      expect(workspaceCommandsSent).toHaveLength(4);
      expect(piInputs).toHaveLength(3);
      expect(c6.content).toBe('PI voice answer.');

      // 7. HTTP 429 on eligible v2 turn -> EXACTLY 1 attempt (zero retry), 0 dispatches, safe-conversation PI handoff (Windows actions blocked).
      nextDecisionHandler = () => new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } });
      const c7 = await runUtterance(['Turn on Dark mode'], 'del-429');
      expect(decisionFetchCalls).toBe(7);
      expect(workspaceCommandsSent).toHaveLength(4);
      expect(piInputs).toHaveLength(4);
      expect(piInputs.at(-1)?.windowsSurface).toBeUndefined();
      expect(c7.content).toBe('PI voice answer.');

      // 8. Microsoft multi-host HTTP 404 on eligible v2 turn -> EXACTLY 1 attempt (no host fallback loop), 0 dispatches, safe-conversation PI handoff.
      nextDecisionHandler = () => new Response('not found', { status: 404 });
      const c8 = await runUtterance(['Turn on Dark mode'], 'del-ms-404');
      expect(decisionFetchCalls).toBe(8);
      expect(workspaceCommandsSent).toHaveLength(4);
      expect(piInputs).toHaveLength(5);
      expect(piInputs.at(-1)?.windowsSurface).toBeUndefined();
      expect(c8.content).toBe('PI voice answer.');

      // 9. Incomplete Voice final (complete_command = 0.10) -> 1 attempt, 0 dispatches, hands off to PI as noncommand (incomplete_voice_command).
      nextDecisionHandler = (body) =>
        new Response(
          JSON.stringify(makeAnswers(body, {
            addressed: noulAnswer(0.99),
            intent: choiceAnswer('action', 0.99),
            target: choiceAnswer('main_agent', 0.96),
            whole_request: noulAnswer(0.99),
            complete_command: noulAnswer(0.10),
            win_app_route: choiceAnswer('control', 0.99),
            win_app_control_action: choiceAnswer('enable', 0.99),
            win_app_control_target: choiceAnswer('t_0', 0.99),
          })),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      const c9 = await runUtterance(['Turn on Dark...'], 'del-incomplete');
      expect(decisionFetchCalls).toBe(9);
      expect(workspaceCommandsSent).toHaveLength(4);
      expect(piInputs).toHaveLength(6);
      expect(c9.content).toBe('PI voice answer.');

      // 10. Contradicted Voice final (contradicted_action != none) -> 1 attempt, terminal refusal commentary, 0 dispatches, 0 PI fallback.
      nextDecisionHandler = (body) =>
        new Response(
          JSON.stringify(makeAnswers(body, {
            addressed: noulAnswer(0.99),
            intent: choiceAnswer('action', 0.99),
            target: choiceAnswer('main_agent', 0.96),
            whole_request: noulAnswer(0.99),
            complete_command: noulAnswer(0.99),
            win_app_route: choiceAnswer('control', 0.99),
            win_app_control_action: choiceAnswer('enable', 0.99),
            win_app_control_target: choiceAnswer('t_0', 0.99),
            contradicted_action: choiceAnswer('action_0', 0.96),
          })),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      const c10 = await runUtterance(['Turn on Dark mode, actually never mind'], 'del-contradicted');
      expect(decisionFetchCalls).toBe(10);
      expect(workspaceCommandsSent).toHaveLength(4);
      expect(piInputs).toHaveLength(6);
      expect(c10.content).toContain('nothing was changed');
    }, 30_000);

    it('proves real /voice WebSocket relay for legacy v1, v2 degraded failure (bad JSON/404/429 -> 1 POST, 0 PI), and v2 cancellation/takeover without poisoning replacement', async () => {
      const writes: Array<{ id: string; role: string; text: string }> = [];
      const store = {
        createSession: async () => ({ id: '902', channel: 'voice', language: 'en', startedAt: new Date(), endedAt: null }),
        endSession: async () => true,
        addMessage: async (input: { sessionId: string; role: string; text: string; model: string | null }) => {
          const id = String(3000 + writes.length);
          writes.push({ id, role: input.role, text: input.text });
          return {
            id,
            sessionId: input.sessionId,
            role: input.role,
            text: input.text,
            model: input.model,
            at: new Date(),
          } as ConversationMessage;
        },
      } as unknown as ConversationStore;
      let decisionFetchCalls = 0;
      let nextDecisionHandler: (
        body: ReflexDecisionRequestShape,
        signal?: AbortSignal | null,
      ) => Promise<Response> | Response = () => {
        throw new Error('Unexpected decision fetch');
      };

      const decisions = createDecisionResolver({
        getProvider: async () => 'microsoft',
        getJevApiKey: async () => undefined,
        microsoft: {
          hosts: [
            'https://jarvis-voice-unit.services.ai.azure.com',
            'https://jarvis-voice-unit.cognitiveservices.azure.com',
          ],
          deployment: 'decision-1',
          getToken: async () => 'foundry-token',
        },
        fetcher: async (_url, init) => {
          decisionFetchCalls += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as ReflexDecisionRequestShape;
          return nextDecisionHandler(body, init?.signal);
        },
      });
      const reflexClassifier = createJevReflexClassifier(
        decisions.resolve,
        decisions.fetch,
        undefined,
        decisions.singleAttemptFetch,
      );

      const piInputs: ConversationAgentInput[] = [];
      const workspaceCommandsSent: WorkspaceCommand[] = [];

      // 1. Legacy v1 client on real /voice relay: Foundry multi-host 404 -> strictly 1 POST (Windows scoped), falls back to PI gracefully.
      {
        const v1Relay = await startRelay(
          store,
          {
            async *stream(input) {
              piInputs.push(input);
              yield 'PI fallback voice answer.';
            },
          },
          undefined,
          {
            reflexClassifier,
            toolCallStore: { record: async () => undefined } as unknown as ToolCallStore,
            modules: [{ id: 'workspace-v1-voice-e2e', tools: [workspaceCommandTool], registerRoutes: async () => {} }],
          },
        );
        const v1Lease = crypto.randomUUID();
        const v1Conn = v1Relay.broker.connect(
          v1Relay.owner,
          (event, data) => {
            if (event === 'workspace-command' && 'command' in data) {
              const cmd = data.command as WorkspaceCommand;
              workspaceCommandsSent.push(cmd);
              setImmediate(() =>
                v1Relay.broker.acknowledge(v1Relay.owner, v1Conn.sessionId, cmd.commandId, true, undefined, undefined, undefined, undefined, v1Lease),
              );
            }
            return true;
          },
          false,
          v1Lease,
        );
        v1Relay.broker.updateSnapshot(
          v1Relay.owner,
          v1Conn.sessionId,
          {
            contextPanelOpen: false,
            view: { page: 'home' },
            device: { kind: 'desktop' },
            windows: [],
            controlContext: {
              revision: 'v1-rev-1',
              surface: 'home',
              targets: [{ ref: 'btn_focus', label: 'Focus', actions: ['select'] }],
              recent: [],
            },
          },
          v1Lease,
        );
        v1Relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
        v1Relay.browser.send(
          JSON.stringify({
            type: 'jarvis.voice.input_audio.append',
            audio: 'AAE=',
            windowsOrigin: { sessionId: v1Conn.sessionId, surface: 'desktop' },
          }),
        );
        await until(() => v1Relay.upstreamEvents.some((e) => e.type === 'session.input_audio.append'), 'v1 voice audio forwarded');

        nextDecisionHandler = () => new Response('not found', { status: 404 });
        const sendV1 = (event: Record<string, unknown>) => v1Relay.upstreamSockets[0]!.send(JSON.stringify(event));
        sendV1({ type: 'session.input_transcript.delta', event_id: 'ev-v1-1', delta: 'Tell me a quick fact', start_ms: 0, end_ms: 100 });
        sendV1({ type: 'session.delegation.created', event_id: 'del-v1-1', offset_ms: 100, delegation: { id: 'del-v1-404', target: 'client' } });
        await until(() => v1Relay.upstreamEvents.some((e) => e.type === 'session.commentary.append'), 'v1 commentary');
        const v1Res = v1Relay.upstreamEvents.filter((e) => e.type === 'session.commentary.append').at(-1) as { content: string };
        expect(decisionFetchCalls).toBe(1);
        expect(piInputs).toHaveLength(1);
        expect(v1Res.content).toBe('PI fallback voice answer.');
      }

      // 2–4. v2 client on real /voice relay: degraded failure (bad JSON, Foundry multi-host 404) + real delegation cancellation/takeover.
      const relay = await startRelay(
        store,
        {
          async *stream(input) {
            piInputs.push(input);
            yield 'PI fallback voice answer.';
          },
        },
        undefined,
        {
          reflexClassifier,
          toolCallStore: { record: async () => undefined } as unknown as ToolCallStore,
          modules: [{ id: 'workspace-v2-voice-e2e', tools: [workspaceCommandTool], registerRoutes: async () => {} }],
        },
      );

      const v2Lease = crypto.randomUUID();
      const v2Conn = relay.broker.connect(
        relay.owner,
        (event, data) => {
          if (event === 'workspace-command' && 'command' in data) {
            const cmd = data.command as WorkspaceCommand;
            workspaceCommandsSent.push(cmd);
            setImmediate(() =>
              relay.broker.acknowledge(relay.owner, v2Conn.sessionId, cmd.commandId, true, undefined, undefined, undefined, undefined, v2Lease),
            );
          }
          return true;
        },
        false,
        v2Lease,
      );
      relay.broker.updateSnapshot(relay.owner, v2Conn.sessionId, v2Snapshot, v2Lease);

      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      relay.browser.send(
        JSON.stringify({
          type: 'jarvis.voice.input_audio.append',
          audio: 'AAE=',
          windowsOrigin: { sessionId: v2Conn.sessionId, surface: 'desktop' },
        }),
      );
      await until(() => relay.upstreamEvents.some((e) => e.type === 'session.input_audio.append'), 'v2 voice audio forwarded');

      const send = (event: Record<string, unknown>) => relay.upstreamSockets[0]!.send(JSON.stringify(event));
      const commentary = () => relay.upstreamEvents.filter((e) => e.type === 'session.commentary.append');
      let cursorMs = 0;
      let eventSeq = 0;
      const runUtterance = async (text: string, delegationId: string) => {
        const before = commentary().length;
        eventSeq += 1;
        send({
          type: 'session.input_transcript.delta',
          event_id: `ev-e2e-${eventSeq}`,
          delta: text,
          start_ms: cursorMs,
          end_ms: cursorMs + 100,
        });
        cursorMs += 100;
        eventSeq += 1;
        send({
          type: 'session.delegation.created',
          event_id: `del-e2e-${eventSeq}`,
          offset_ms: cursorMs,
          delegation: { id: delegationId, target: 'client' },
        });
        cursorMs += 200;
        await until(() => commentary().length > before, `commentary for ${delegationId}`);
        return commentary().at(-1) as { delegation_id: string; content: string };
      };

      // 2. v2 degraded oversized prompt (exceeds real 32 KiB cap for full v2 augmentation) + bad JSON -> strictly 1 POST, 0 dispatches, safe-conversation PI handoff (Windows actions blocked).
      const longDegradedSpeech = `Turn on Dark mode ${'note '.repeat(3600)}`;
      nextDecisionHandler = (body) => {
        expect(Object.hasOwn(body.questions, 'win_app_route')).toBe(true);
        expect(Object.hasOwn(body.questions, 'win_app_control_action')).toBe(false);
        return new Response('{bad json', { status: 200, headers: { 'content-type': 'application/json' } });
      };
      const degradedBadJson = await runUtterance(longDegradedSpeech, 'del-v2-degraded-json');
      expect(decisionFetchCalls).toBe(2);
      expect(piInputs).toHaveLength(2);
      expect(piInputs.at(-1)?.windowsSurface).toBeUndefined();
      expect(workspaceCommandsSent).toHaveLength(0);
      expect(degradedBadJson.content).toBe('PI fallback voice answer.');

      // 3. v2 degraded Foundry multi-host 404 + 429 -> strictly 1 POST each, 0 dispatches, safe-conversation PI handoff.
      nextDecisionHandler = () => new Response('not found', { status: 404 });
      const degraded404 = await runUtterance(longDegradedSpeech, 'del-v2-degraded-404');
      expect(decisionFetchCalls).toBe(3);
      expect(piInputs).toHaveLength(3);
      expect(piInputs.at(-1)?.windowsSurface).toBeUndefined();
      expect(degraded404.content).toBe('PI fallback voice answer.');

      nextDecisionHandler = () => new Response('rate limited', { status: 429 });
      const degraded429 = await runUtterance(longDegradedSpeech, 'del-v2-degraded-429');
      expect(decisionFetchCalls).toBe(4);
      expect(piInputs).toHaveLength(4);
      expect(piInputs.at(-1)?.windowsSurface).toBeUndefined();
      expect(degraded429.content).toBe('PI fallback voice answer.');

      // 4. v2 cancellation + replacement on same relay:
      //    First delegation starts slow Decision call; a replacement delegation with transcript aborts the first
      //    delegation mid-flight and runs the replacement cleanly with 1 dispatch and 0 poisoning.
      let firstDecisionStarted = false;
      let firstAborted = false;
      nextDecisionHandler = (_body, signal) => {
        firstDecisionStarted = true;
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => {
              firstAborted = true;
              reject(new DOMException('aborted', 'AbortError'));
            },
            { once: true },
          );
        });
      };
      eventSeq += 1;
      send({
        type: 'session.input_transcript.delta',
        event_id: `ev-cancel-${eventSeq}`,
        delta: 'Turn on Dark mode',
        start_ms: cursorMs,
        end_ms: cursorMs + 100,
      });
      cursorMs += 100;
      eventSeq += 1;
      send({
        type: 'session.delegation.created',
        event_id: `del-cancel-${eventSeq}`,
        offset_ms: cursorMs,
        delegation: { id: 'del-v2-cancel-first', target: 'client' },
      });
      cursorMs += 200;
      await until(() => firstDecisionStarted, 'first v2 decision started');

      nextDecisionHandler = (body) =>
        new Response(
          JSON.stringify(
            makeAnswers(body, {
              addressed: noulAnswer(0.99),
              intent: choiceAnswer('action', 0.99),
              target: choiceAnswer('main_agent', 0.96),
              whole_request: noulAnswer(0.99),
              win_app_route: choiceAnswer('control', 0.99),
              win_app_control_action: choiceAnswer('enable', 0.99),
              win_app_control_target: choiceAnswer('t_0', 0.99),
            }),
          ),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      const replaced = await runUtterance('Turn on Dark mode', 'del-v2-replacement');
      expect(firstAborted).toBe(true);
      expect(replaced.delegation_id).toBe('del-v2-replacement');
      expect(decisionFetchCalls).toBe(6);
      expect(workspaceCommandsSent).toHaveLength(1);
      expect(workspaceCommandsSent[0]).toMatchObject({ operation: 'control', ref: 'dark_mode', action: 'enable' });
      expect(piInputs).toHaveLength(4);
    }, 30_000);

    it('pins starting dispatchOrigin while revoking mid-utterance windowsTabGrant and records group.id in app.windowsAppTurnLedger for once-only replay protection', async () => {
      const writes: Array<{ id: string; role: string; text: string }> = [];
      const store = {
        createSession: async () => ({ id: '903', channel: 'voice', language: 'en', startedAt: new Date(), endedAt: null }),
        endSession: async () => true,
        addMessage: async (input: { sessionId: string; role: string; text: string; model: string | null }) => {
          const id = String(4000 + writes.length);
          writes.push({ id, role: input.role, text: input.text });
          return {
            id,
            sessionId: input.sessionId,
            role: input.role,
            text: input.text,
            model: input.model,
            at: new Date(),
          } as ConversationMessage;
        },
      } as unknown as ConversationStore;

      const logs: string[] = [];
      const decisionBodies: ReflexDecisionRequestShape[] = [];
      const decisions = createDecisionResolver({
        getProvider: async () => 'jev',
        getJevApiKey: async () => 'test-key',
        fetcher: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
          decisionBodies.push(body);
          return new Response(
            JSON.stringify(
              makeAnswers(body, {
                addressed: noulAnswer(0.99),
                intent: choiceAnswer('action', 0.99),
                target: choiceAnswer('main_agent', 0.96),
                whole_request: noulAnswer(0.99),
                win_app_route: choiceAnswer('control', 0.99),
                win_app_control_action: choiceAnswer('enable', 0.99),
                win_app_control_target: choiceAnswer('t_0', 0.99),
              }),
            ),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      });
      const reflexClassifier = createJevReflexClassifier(decisions.resolve, decisions.fetch);

      const piInputs: ConversationAgentInput[] = [];
      const relay = await startRelay(
        store,
        {
          async *stream(input) {
            piInputs.push(input);
            yield 'PI fallback.';
          },
        },
        logs,
        {
          reflexClassifier,
          toolCallStore: { record: async () => undefined } as unknown as ToolCallStore,
          modules: [{ id: 'workspace-v2-voice', tools: [workspaceCommandTool], registerRoutes: async () => {} }],
        },
      );

      const lease = crypto.randomUUID();
      const grantA = crypto.randomUUID();
      const tabId = `web-${crypto.randomUUID()}`;
      const workspaceCommandsSent: WorkspaceCommand[] = [];
      const connection = relay.broker.connect(
        relay.owner,
        (event, data) => {
          if (event === 'workspace-command' && 'command' in data) {
            const cmd = data.command as WorkspaceCommand;
            workspaceCommandsSent.push(cmd);
            setImmediate(() =>
              relay.broker.acknowledge(
                relay.owner,
                connection.sessionId,
                cmd.commandId,
                true,
                undefined,
                undefined,
                undefined,
                undefined,
                lease,
              ),
            );
          }
          return true;
        },
        false,
        lease,
      );
      const snapshotWithTab: WorkspaceSnapshot = {
        ...v2Snapshot,
        windows: [...v2Snapshot.windows, { viewId: tabId, title: 'Docs', state: 'open' }],
      };
      relay.broker.updateSnapshot(relay.owner, connection.sessionId, snapshotWithTab, lease);

      // Start call bound to browser tab + grantA.
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      relay.browser.send(JSON.stringify({
        type: 'jarvis.voice.input_audio.append',
        audio: 'AAE=',
        windowsOrigin: { sessionId: connection.sessionId, surface: 'browser', tabId },
        windowsTabGrant: grantA,
      }));
      await until(() => relay.upstreamEvents.some(e => e.type === 'session.input_audio.append'), 'voice audio forwarded');
      expect(relay.broker.windowsBrowser.isRevoked(grantA)).toBe(false);

      const send = (event: Record<string, unknown>) => relay.upstreamSockets[0]!.send(JSON.stringify(event));
      const commentary = () => relay.upstreamEvents.filter(e => e.type === 'session.commentary.append');

      // Start utterance 1 under browser + grantA, then revoke grantA mid-utterance via jarvis.voice.windows.context
      // before the delegation quiet window completes!
      send({
        type: 'session.input_transcript.delta',
        event_id: 'ev-rev-1',
        delta: 'Turn on Dark mode',
        start_ms: 0,
        end_ms: 100,
      });
      send({
        type: 'session.delegation.created',
        event_id: 'del-rev-1',
        offset_ms: 150,
        delegation: { id: 'del-v2-revoke', target: 'client' },
      });
      await settle(liveSockets);

      // Mid-utterance context update switches to desktop (dropping grantA -> immediate revocation).
      relay.browser.send(JSON.stringify({
        type: 'jarvis.voice.windows.context',
        revision: 1,
        windowsOrigin: { sessionId: connection.sessionId, surface: 'desktop' },
      }));
      await until(
        () => relay.received.some((e) => e.type === 'jarvis.voice.windows.context.result' && e.revision === 1),
        'context update ack',
      );
      expect(relay.broker.windowsBrowser.isRevoked(grantA)).toBe(true);

      await until(() => commentary().length >= 1, 'commentary for del-v2-revoke');

      // Utterance 1 kept pinned starting surface 'browser' while stripping revoked grantA (windows_tab_shared === false).
      expect(decisionBodies).toHaveLength(1);
      expect(decisionBodies[0]!.state.windows_surface).toBe('browser');
      expect(decisionBodies[0]!.state.windows_tab_shared).toBe(false);
      expect((decisionBodies[0]!.questions.whole_request as { instructions: string }).instructions).toBe(
        WINDOWS_APP_V2_WHOLE_REQUEST_INSTRUCTIONS,
      );
      expect(workspaceCommandsSent).toHaveLength(1);
      expect(workspaceCommandsSent[0]).toMatchObject({ operation: 'control', ref: 'dark_mode', action: 'enable' });
      expect(piInputs).toHaveLength(0);

      // Extract the real group.id from the relay's voice.pi_turn_started log and verify app.windowsAppTurnLedger recorded it.
      const turnStartedLog = logs
        .map((line) => { try { return JSON.parse(line) as Record<string, unknown>; } catch { return null; } })
        .find((entry) => entry?.msg === 'voice.pi_turn_started' && entry.delegationId === 'del-v2-revoke');
      expect(typeof turnStartedLog?.groupId).toBe('string');
      const groupId1 = String(turnStartedLog!.groupId);

      const pinnedOrigin: WindowsTurnOrigin = {
        clientId: lease,
        ownerId: relay.owner,
        surface: 'browser',
        tabId,
      };
      const fakeReq = {
        principal: { objectId: relay.owner },
        server: relay.app,
      } as unknown as Parameters<typeof lookupSequentialWindowsAppDecisionOutcome>[0];
      const ledgerHit = windowsTurn.run(pinnedOrigin, () =>
        lookupSequentialWindowsAppDecisionOutcome(fakeReq, {
          text: 'Turn on Dark mode',
          channel: 'voice',
          voiceMode: 'final',
          turnId: groupId1,
          origin: pinnedOrigin,
          turnLedger: relay.app.windowsAppTurnLedger,
        }),
      );
      expect(ledgerHit.status).toBe('replay');
      if (ledgerHit.status === 'replay') {
        expect(ledgerHit.outcome.kind).toBe('control_applied');
        expect(ledgerHit.outcome.dispatched).toBe(true);
      }

      // Utterance 2 picks up the new 'desktop' context + fresh group.id and executes cleanly once.
      send({
        type: 'session.input_transcript.delta',
        event_id: 'ev-rev-2',
        delta: 'Turn on Dark mode',
        start_ms: 400,
        end_ms: 500,
      });
      send({
        type: 'session.delegation.created',
        event_id: 'del-rev-2',
        offset_ms: 550,
        delegation: { id: 'del-v2-after-revoke', target: 'client' },
      });
      await until(() => commentary().length >= 2, 'commentary for del-v2-after-revoke');
      expect(decisionBodies).toHaveLength(2);
      expect(decisionBodies[1]!.state.windows_surface).toBe('desktop');
      expect(decisionBodies[1]!.state.windows_tab_shared).toBe(false);
      expect(workspaceCommandsSent).toHaveLength(2);
      const turnStartedLog2 = logs
        .map((line) => { try { return JSON.parse(line) as Record<string, unknown>; } catch { return null; } })
        .find((entry) => entry?.msg === 'voice.pi_turn_started' && entry.delegationId === 'del-v2-after-revoke');
      expect(typeof turnStartedLog2?.groupId).toBe('string');
      expect(turnStartedLog2?.groupId).not.toBe(groupId1);
    }, 30_000);

    it('stops active shared-tab continuous scrolling promptly on Voice without extra inspect or duplicate stop on delegation', async () => {
      const writes: Array<{ id: string; role: string; text: string }> = [];
      const store = {
        createSession: async () => ({ id: '904', channel: 'voice', language: 'en', startedAt: new Date(), endedAt: null }),
        endSession: async () => true,
        addMessage: async (input: { sessionId: string; role: string; text: string; model: string | null }) => {
          const id = String(5000 + writes.length);
          writes.push({ id, role: input.role, text: input.text });
          return {
            id,
            sessionId: input.sessionId,
            role: input.role,
            text: input.text,
            model: input.model,
            at: new Date(),
          } as ConversationMessage;
        },
      } as unknown as ConversationStore;

      const piInputs: ConversationAgentInput[] = [];
      const browserOps: WindowsBrowserFrame[] = [];
      let classifyCalls = 0;
      const relay = await startRelay(
        store,
        {
          async *stream(input) {
            piInputs.push(input);
            yield 'PI voice answer.';
          },
        },
        [],
        {
          reflexClassifier: {
            classify: async (_text, targets) => {
              classifyCalls += 1;
              return {
                addressed: true,
                intent: 'action',
                confidence: 0.98,
                needsConfirmation: false,
                wholeRequest: true,
                completeCommand: true,
                target: targets.find(({ choice }) => choice === 'browser_shared_scroll_stop') ?? null,
              };
            },
          },
          toolCallStore: { record: async () => undefined } as unknown as ToolCallStore,
          modules: [
            createBrowserAgentModule(createBrowserAgent(
              { decide: async () => ({ operation: 'scroll_stop', confidence: 0.96, completesGoal: true }) },
              { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
            )),
          ],
        },
      );

      const lease = crypto.randomUUID();
      const grant = crypto.randomUUID();
      const tabId = `web-${crypto.randomUUID()}`;
      const conn = relay.broker.connect(relay.owner, () => true, false, lease);
      relay.broker.updateSnapshot(relay.owner, conn.sessionId, {
        device: { kind: 'desktop' },
        windows: [{ viewId: tabId, title: 'DR', state: 'open' }],
        contextPanelOpen: false,
      } as WorkspaceSnapshot, lease);
      relay.broker.windowsBrowser.connect(relay.owner, conn.sessionId, (frame) => {
        if (frame.kind === 'cancel') return true;
        browserOps.push(frame);
        setImmediate(() => {
          relay.broker.windowsBrowser.receipt(relay.owner, conn.sessionId, frame.id, frame.tabId, true, {
            acted: true,
            action: 'scroll',
            scrollState: 'stopped',
          });
        });
        return true;
      });
      const activeOrigin: WindowsTurnOrigin = { ownerId: relay.owner, clientId: lease, surface: 'browser', tabId, grant };
      relay.broker.recordWindowsBrowserSnapshot(activeOrigin, tabId, {
        supportsContinuousScroll: true,
        snapshotId: 'voice-snap-1',
        url: 'https://www.dr.dk/',
      });
      relay.broker.recordWindowsBrowserScrollAct(activeOrigin, tabId, {
        mode: 'continuous',
        direction: 'down',
        scrollState: 'running',
      });

      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      relay.browser.send(JSON.stringify({
        type: 'jarvis.voice.input_audio.append',
        audio: 'AAE=',
        windowsOrigin: { sessionId: conn.sessionId, surface: 'browser', tabId },
        windowsTabGrant: grant,
      }));
      await until(() => relay.upstreamEvents.some((e) => e.type === 'session.input_audio.append'), 'voice audio forwarded');

      const send = (event: Record<string, unknown>) => relay.upstreamSockets[0]!.send(JSON.stringify(event));
      const commentary = () => relay.upstreamEvents.filter((e) => e.type === 'session.commentary.append');

      send({
        type: 'session.input_transcript.delta',
        event_id: 'ev-stop-1',
        delta: 'Stop',
        start_ms: 0,
        end_ms: 100,
      });
      send({
        type: 'session.delegation.created',
        event_id: 'del-stop-1',
        offset_ms: 150,
        delegation: { id: 'del-voice-scroll-stop', target: 'client' },
      });

      await until(() => commentary().length >= 1, 'voice scroll stop commentary');
      // Exactly 1 zero-inspect stop act (no duplicate stop and no per-tab concurrency collision) and 0 PI calls!
      expect(browserOps).toHaveLength(1);
      expect(browserOps[0]).toMatchObject({
        kind: 'act',
        tabId,
        input: { tabId, snapshotId: 'voice-snap-1', action: 'scroll', mode: 'stop' },
      });
      expect(classifyCalls).toBe(1);
      expect(piInputs).toHaveLength(0);
      expect(commentary()[0]).toMatchObject({
        delegation_id: 'del-voice-scroll-stop',
        content: 'Stopped scrolling.',
      });
      expect(relay.broker.windowsBrowserScrollState(activeOrigin, tabId)?.continuousScrollActive).toBe(false);
    }, 20_000);
  });
});
