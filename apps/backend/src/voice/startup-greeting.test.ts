import { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import type { ConversationAgentInput } from '../core/chat-agent.js';
import type { ConversationMessage, ConversationStore } from '../core/conversation-store.js';
import { createLogger } from '../logging.js';
import { createOwnerGreetingContinuity, type OwnerGreetingContinuity } from '../pi/greeting-continuity.js';
import type { PiSituationView } from '../pi/situation.js';
import type { PiVoiceAgent } from './pi-voice.js';
import { createVoiceRelayModule, VOICE_SUBPROTOCOL } from './relay.js';
import { createVirtualClock, settle } from './virtual-clock.testkit.js';

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const cleanups: Array<() => Promise<void>> = [];
let clock = createVirtualClock();
let liveSockets: WebSocket[] = [];

beforeEach(() => {
  clock = createVirtualClock();
  liveSockets = [];
});

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

async function until(check: () => boolean, label: string, attempts = 400) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (check()) return;
    await settle(liveSockets);
    if (check()) return;
    const next = clock.nextDeadline();
    if (next !== undefined) clock.runTo(next);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function makeMemoryStore(): ConversationStore {
  const messages: ConversationMessage[] = [];
  let seq = 0;
  return {
    createSession: vi.fn(async () => ({
      id: 'voice-session-1',
      channel: 'voice',
      language: 'en',
      startedAt: new Date('2026-04-15T06:30:00Z'),
      endedAt: null,
    })),
    endSession: vi.fn(async () => true),
    addMessage: vi.fn(async (input: {
      sessionId: string;
      role: 'dan' | 'jarvis';
      text: string;
      model: string | null;
    }) => {
      seq += 1;
      const msg: ConversationMessage = {
        id: `msg-${seq}`,
        sessionId: input.sessionId,
        role: input.role,
        text: input.text,
        model: input.model,
        at: new Date('2026-04-15T06:30:00Z'),
      };
      messages.push(msg);
      return msg;
    }),
    getHistory: vi.fn(async () => ({
      messages: messages.map((m) => ({ ...m, channel: 'voice' as const })),
      hasMore: false,
    })),
  } as unknown as ConversationStore;
}

function freshSituation(): PiSituationView {
  return {
    asOf: '2026-04-15T07:30:00Z',
    source: 'stored',
    revision: 1,
    freshSources: ['calendar'],
    staleSources: [],
    disabledSources: [],
    watchWarning: undefined,
    state: {
      summary: 'Design review at 10:00',
      facts: [{ id: 'cal-1', source: 'calendar', text: 'Design review at 10:00', observedAt: '2026-04-15T07:00:00Z', stale: false }],
      followUps: [],
      sources: {},
    },
  };
}

async function openVoiceHarness(options: {
  continuity?: OwnerGreetingContinuity;
  startupGreetingEnabled?: boolean;
}) {
  const store = makeMemoryStore();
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
      event_id: 'evt-started',
      session: { id: 'live-1', audio: { format: { type: 'audio/pcm', rate: 24_000 } } },
    }));
  });
  await new Promise<void>((resolve) => upstream.once('listening', resolve));
  const upstreamUrl = `ws://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  const receivedPiTurns: ConversationAgentInput[] = [];
  const piAgent: PiVoiceAgent = {
    async *stream(input) {
      receivedPiTurns.push(input);
      yield 'Let us prepare for your 10:00 design review first.';
    },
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
      piAgent,
      modules: [
        createVoiceRelayModule({
          getToken: async () => 'voice-token',
          connect: () => new WebSocket(upstreamUrl),
          drainTimeoutMs: 50,
          clock,
          greetingContinuity: options.continuity,
          startupGreetingEnabled: options.startupGreetingEnabled,
        }),
      ],
    },
  );
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as AddressInfo).port;
  const client = new WebSocket(
    `ws://127.0.0.1:${port}/voice`,
    [VOICE_SUBPROTOCOL, 'jarvis.auth.aaa.bbb.ccc'],
  );
  liveSockets.push(client);
  const clientEvents: Record<string, unknown>[] = [];
  client.on('message', (data) => {
    clientEvents.push(JSON.parse(data.toString()) as Record<string, unknown>);
  });

  cleanups.push(async () => {
    client.terminate();
    await app.close();
    for (const s of upstreamSockets) s.terminate();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  await until(
    () => clientEvents.some((e) => e.type === 'jarvis.session.ready') && upstreamSockets.length === 1,
    'voice ready',
  );
  return { upstreamSockets, upstreamEvents, client, clientEvents, receivedPiTurns, store };
}

describe('voice startup greeting and direct-speech continuity', () => {
  it('sends one protocol-strict session.commentary.append (delegation_id null) when enabled, and stays silent when disabled', async () => {
    const continuity = createOwnerGreetingContinuity({
      timeZone: 'Europe/Copenhagen',
      now: () => new Date('2026-04-15T06:30:00Z'),
      situation: { read: async () => freshSituation() },
    });

    const disabled = await openVoiceHarness({ continuity, startupGreetingEnabled: false });
    await settle(liveSockets);
    expect(disabled.upstreamEvents.filter((e) => e.type === 'session.commentary.append')).toHaveLength(0);

    const enabled = await openVoiceHarness({ continuity, startupGreetingEnabled: true });
    await until(
      () => enabled.upstreamEvents.some((e) => e.type === 'session.commentary.append'),
      'startup commentary',
    );
    const commentaries = enabled.upstreamEvents.filter((e) => e.type === 'session.commentary.append');
    expect(commentaries.length).toBeGreaterThanOrEqual(1);
    for (const frame of commentaries) {
      expect(frame.delegation_id).toBeNull();
      expect(typeof frame.content).toBe('string');
    }
    const combined = commentaries.map((e) => String(e.content)).join('');
    expect(combined).toContain('Design review at 10:00');
  });

  it('cancels startup greeting immediately when the owner speaks first', async () => {
    let releaseSituation!: (view: PiSituationView) => void;
    const slowContinuity = createOwnerGreetingContinuity({
      timeZone: 'Europe/Copenhagen',
      now: () => new Date('2026-04-15T06:30:00Z'),
      situation: {
        read: () => new Promise<PiSituationView>((resolve) => {
          releaseSituation = resolve;
        }),
      },
    });

    const harness = await openVoiceHarness({ continuity: slowContinuity, startupGreetingEnabled: true });
    // Owner starts speaking immediately before the local state read resolves.
    harness.upstreamSockets[0].send(JSON.stringify({
      type: 'session.input_transcript.delta',
      event_id: 'evt-in-1',
      delta: 'Check the weather in Copenhagen',
    }));
    await settle(liveSockets);
    releaseSituation(freshSituation());
    await settle(liveSockets);

    expect(
      harness.upstreamEvents.filter((e) => e.type === 'session.commentary.append' && e.delegation_id === null),
    ).toHaveLength(0);
  });

  it('records direct GPT-Live speech synchronously so an immediate indirect reply ("You tell me") carries continuity to PI with raw text intact', async () => {
    const situation = freshSituation();
    const continuity = createOwnerGreetingContinuity({
      timeZone: 'Europe/Copenhagen',
      now: () => new Date('2026-04-15T06:30:00Z'),
      situation: { read: async () => situation },
    });

    const harness = await openVoiceHarness({ continuity, startupGreetingEnabled: false });
    // GPT-Live greets Dan directly with an open agenda question (no delegation).
    harness.upstreamSockets[0].send(JSON.stringify({
      type: 'session.output_transcript.delta',
      event_id: 'evt-out-1',
      delta: 'Morning Dan, what would you like to tackle first today?',
    }));
    await settle(liveSockets);

    // Dan interrupts immediately (well before the 600ms quiet persistence flush) with an indirect reply.
    harness.upstreamSockets[0].send(JSON.stringify({
      type: 'session.input_transcript.delta',
      event_id: 'evt-in-2',
      delta: 'You tell me',
      start_ms: 0,
      end_ms: 100,
    }));
    harness.upstreamSockets[0].send(JSON.stringify({
      type: 'session.delegation.created',
      event_id: 'evt-del-1',
      offset_ms: 100,
      delegation: { id: 'del-1', target: 'client' },
    }));

    await until(() => harness.receivedPiTurns.length === 1, 'delegated PI turn');
    // Raw owner turn is preserved verbatim.
    expect(harness.receivedPiTurns[0].text).toBe('You tell me');

    // Shared continuity already captured the direct Voice utterance synchronously before SQL flush.
    const localState = await continuity.readLocalState(new AbortController().signal);
    const turn = continuity.buildPiTurnNotes({
      channel: 'voice',
      sessionId: harness.receivedPiTurns[0].sessionId,
      messageId: harness.receivedPiTurns[0].messageId,
      situation,
      localState,
    });
    expect(turn.hasPrecedingJarvisTurn).toBe(true);
    expect(turn.notes.join('\n')).toContain('Morning Dan, what would you like to tackle first today?');
    expect(turn.notes.join('\n')).toContain('Design review at 10:00');
  });
});
