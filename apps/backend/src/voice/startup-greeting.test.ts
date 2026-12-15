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
import { createVoiceStartupGreeting } from './startup-greeting.js';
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
    updatedAt: '2026-04-15T07:30:00Z',
    revision: 1,
    hash: 'sha-voice-test',
    policyRevision: 'pol-1',
    freshSources: ['calendar'],
    staleSources: [],
    missingSources: [],
    disabledSources: [],
    lastActivation: null,
    state: {
      summary: 'Design review at 10:00',
      summaryRefIds: ['ref-cal-1'],
      refs: [{
        id: 'ref-cal-1',
        source: 'calendar',
        identity: 'cal:design-review',
        label: 'Design review',
        observedAt: '2026-04-15T07:00:00Z',
        expiresAt: '2026-04-15T12:00:00Z',
      }],
      facts: [{
        id: 'cal-1',
        source: 'calendar',
        refIds: ['ref-cal-1'],
        text: 'Design review at 10:00',
        observedAt: '2026-04-15T07:00:00Z',
        expiresAt: '2026-04-15T12:00:00Z',
        stale: false,
      }],
      followUps: [],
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
  it('sends protocol-strict commentary when enabled and confirms continuity only after actual rendered transcript (never on unrendered or failed send)', async () => {
    const situation = freshSituation();
    const continuity = createOwnerGreetingContinuity({
      timeZone: 'Europe/Copenhagen',
      now: () => new Date('2026-04-15T06:30:00Z'),
      situation: { read: async () => situation },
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

    // Sending commentary alone must NOT mark the greeting delivered before GPT-Live actually renders output.
    const beforeRenderChat = continuity.buildPiTurnNotes({
      channel: 'chat',
      sessionId: 'chat-before-render',
      messageId: 'm-before',
      situation,
    });
    expect(beforeRenderChat.notes.join('\n')).not.toContain('already greeted Dan on voice');

    // Once GPT-Live renders and completes the opening transcript, continuity records the actual rendered text.
    enabled.upstreamSockets[0]!.send(JSON.stringify({
      type: 'session.output_transcript.delta',
      event_id: 'evt-rendered-1',
      delta: 'Good morning Dan. Design review at 10:00. Want help prepping?',
    }));
    await until(
      () => enabled.clientEvents.some((e) => e.type === 'jarvis.voice.response.completed'),
      'rendered greeting completion',
    );

    const afterRenderChat = continuity.buildPiTurnNotes({
      channel: 'chat',
      sessionId: 'chat-after-render',
      messageId: 'm-after',
      situation,
    });
    expect(afterRenderChat.notes.join('\n')).toContain('already greeted Dan on voice');

    // Failed upstream send must also leave continuity untouched.
    const failedContinuity = createOwnerGreetingContinuity({
      timeZone: 'Europe/Copenhagen',
      now: () => new Date('2026-04-15T06:30:00Z'),
      situation: { read: async () => situation },
    });
    const ac = new AbortController();
    const ctrl = createVoiceStartupGreeting({
      enabled: true,
      continuity: failedContinuity,
      language: 'en',
      signal: ac.signal,
      canSpeak: () => true,
      speak: () => false,
    });
    ctrl.onSessionStarted('voice-failed');
    await settle(liveSockets);
    expect(ctrl.onRenderedSpeech('voice-failed', 'Unrelated output', 'completed')).toBe(false);
    const afterFailed = failedContinuity.buildPiTurnNotes({
      channel: 'chat',
      sessionId: 'chat-after-fail',
      messageId: 'm-fail',
      situation,
    });
    expect(afterFailed.notes.join('\n')).not.toContain('already greeted Dan on voice');
  });

  it('cancels startup greeting immediately when the owner speaks first even if non-abortable reads never resolve', async () => {
    const never = <T>() => new Promise<T>(() => {});
    const hangingContinuity = createOwnerGreetingContinuity({
      timeZone: 'Europe/Copenhagen',
      now: () => new Date('2026-04-15T06:30:00Z'),
      startupTimeoutMs: 40,
      situation: { read: async () => freshSituation() },
      nowFeed: { read: () => never() },
      conversationStore: { getHistory: () => never() },
    });

    const harness = await openVoiceHarness({ continuity: hangingContinuity, startupGreetingEnabled: true });
    // Owner starts speaking immediately while non-abortable reads are pending.
    harness.upstreamSockets[0]!.send(JSON.stringify({
      type: 'session.input_transcript.delta',
      event_id: 'evt-in-1',
      delta: 'Check the weather in Copenhagen',
    }));
    await new Promise((resolve) => setTimeout(resolve, 60));
    await settle(liveSockets);

    expect(
      harness.upstreamEvents.filter((e) => e.type === 'session.commentary.append' && e.delegation_id === null),
    ).toHaveLength(0);
  });

  it('records direct GPT-Live speech synchronously so an immediate indirect reply ("You tell me") binds to that question without duplicating opening briefing bloat', async () => {
    const situation = freshSituation();
    const continuity = createOwnerGreetingContinuity({
      timeZone: 'Europe/Copenhagen',
      now: () => new Date('2026-04-15T06:30:00Z'),
      situation: { read: async () => situation },
    });

    const harness = await openVoiceHarness({ continuity, startupGreetingEnabled: false });
    // GPT-Live greets Dan directly with an open agenda question (no delegation).
    harness.upstreamSockets[0]!.send(JSON.stringify({
      type: 'session.output_transcript.delta',
      event_id: 'evt-out-1',
      delta: 'Morning Dan, what would you like to tackle first today?',
    }));
    await settle(liveSockets);

    // Dan interrupts immediately (well before the 600ms quiet persistence flush) with an indirect reply.
    harness.upstreamSockets[0]!.send(JSON.stringify({
      type: 'session.input_transcript.delta',
      event_id: 'evt-in-2',
      delta: 'You tell me',
      start_ms: 0,
      end_ms: 100,
    }));
    harness.upstreamSockets[0]!.send(JSON.stringify({
      type: 'session.delegation.created',
      event_id: 'evt-del-1',
      offset_ms: 100,
      delegation: { id: 'del-1', target: 'client' },
    }));

    await until(() => harness.receivedPiTurns.length === 1, 'delegated PI turn');
    // Raw owner turn is preserved verbatim.
    expect(harness.receivedPiTurns[0]!.text).toBe('You tell me');

    // Shared continuity carries the exact preceding opening question without re-injecting a heavy opening briefing block.
    const localState = await continuity.readLocalState(new AbortController().signal);
    const turn = continuity.buildPiTurnNotes({
      channel: 'voice',
      sessionId: harness.receivedPiTurns[0]!.sessionId,
      messageId: harness.receivedPiTurns[0]!.messageId,
      situation,
      localState,
    });
    expect(turn.hasPrecedingJarvisTurn).toBe(true);
    expect(turn.notes.join('\n')).toContain('Morning Dan, what would you like to tackle first today?');
    expect(turn.notes.join('\n')).not.toContain('[Shared greeting & fresh briefing context');
  });
});
