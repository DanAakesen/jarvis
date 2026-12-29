import { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { withProviderResponseCreated } from './provider-response-created.testkit.js';
import type { WorkspaceCommand, WorkspaceSnapshot } from '@jarvis/contracts';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createBrowserAgent, createBrowserAgentModule } from '../core/browser-agent.js';
import type { ConversationStore } from '../core/conversation-store.js';
import type { ReflexClassifier, ReflexTarget } from '../core/reflex.js';
import type { ToolCallStore } from '../core/tool-calls.js';
import type { WindowsBrowserFrame } from '../core/windows-browser.js';
import { type WindowsTurnOrigin } from '../core/windows-origin.js';
import { workspaceCommandTool } from '../core/workspace-commands.js';
import type { BackendModule } from '../modules.js';
import { createLogger } from '../logging.js';
import type { PiVoiceAgent } from './pi-voice.js';
import { createVoiceRelayModule, VOICE_SUBPROTOCOL } from './relay.js';
import { createVirtualClock, settle } from './virtual-clock.testkit.js';
import {
  classifyFastPathTimingOutcome,
  createWindowsVoiceControlTiming,
  WINDOWS_VOICE_CONTROL_TIMING_OUTCOMES,
  WINDOWS_VOICE_CONTROL_TIMING_VERSION,
} from './windows-control-timing.js';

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

const LOUD_AUDIO = Buffer.from(new Int16Array([2000, -2000, 2000, -2000]).buffer).toString('base64');

function createTestStore(): ConversationStore {
  let messageId = 100;
  return {
    createSession: async () => ({
      id: '71', channel: 'voice', language: 'en', startedAt: new Date(), endedAt: null,
    }),
    endSession: async () => true,
    addMessage: async (input: { sessionId: string; role: string; text: string; sourceItemId?: string }) => ({
      id: String(++messageId),
      sessionId: input.sessionId,
      role: input.role,
      text: input.text,
      createdAt: new Date(),
      ...(input.sourceItemId ? { sourceItemId: input.sourceItemId } : {}),
    }),
    getSession: async () => null,
    listRecentMessages: async () => [],
    updateMessage: async () => false,
    deleteSession: async () => false,
  } as unknown as ConversationStore;
}

function createSilentToolCallStore(): ToolCallStore {
  return {
    record: async () => {},
    listForMessages: async () => new Map(),
  } as unknown as ToolCallStore;
}

function createNoopPiAgent(): { agent: PiVoiceAgent; turns: string[] } {
  const turns: string[] = [];
  const agent: PiVoiceAgent = {
    async *stream(input) {
      turns.push(input.text);
      yield 'PI handled this.';
    },
  };
  return { agent, turns };
}

async function startWindowsVoiceRelay(options: {
  windowsControlTimingEnabled?: boolean;
  reflexClassifier?: ReflexClassifier;
  piAgent?: PiVoiceAgent;
  modules?: BackendModule[];
  logs?: string[];
}) {
  const upstream = new WebSocketServer({ port: 0 });
  const upstreamSockets: WebSocket[] = [];
  const upstreamEvents: Record<string, unknown>[] = [];
  upstream.on('connection', (socket) => {
    upstreamSockets.push(socket);
    liveSockets.push(socket);
    socket.on('message', (data) => {
      const event = JSON.parse(data.toString()) as Record<string, unknown>;
      upstreamEvents.push(event);
      if (event.type === 'response.create') {
        // The provider answers every response.create the relay sends.
        const autoId = `resp_auto_${upstreamEvents.length}`;
        socket.send(JSON.stringify({ type: 'response.created', response: { id: autoId } }));
        socket.send(JSON.stringify({ type: 'response.done', response: { id: autoId, status: 'completed' } }));
      }
      if (event.type === 'session.update') {
        socket.send(JSON.stringify({
          type: 'session.updated',
          session: {
            audio: {
              input: { format: { type: 'audio/pcm', rate: 24_000 } },
              output: { format: { type: 'audio/pcm', rate: 24_000 } },
            },
          },
        }));
      }
    });
    socket.send(JSON.stringify({
      type: 'session.created',
      session: { id: 'realtime-session' },
    }));
  });
  await new Promise<void>((resolve) => upstream.once('listening', resolve));
  const upstreamUrl = `ws://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  const maiUpstream = new WebSocketServer({ port: 0 });
  const maiSockets: WebSocket[] = [];
  maiUpstream.on('connection', (socket) => {
    maiSockets.push(socket);
    liveSockets.push(socket);
    socket.on('message', (data) => {
      const event = JSON.parse(data.toString()) as Record<string, unknown>;
      if (event.type === 'session.update') {
        socket.send(JSON.stringify({ type: 'session.updated', session: event.session }));
      }
    });
    socket.send(JSON.stringify({ type: 'session.created', session: { id: 'mai-p0-session' } }));
  });
  await new Promise<void>((resolve) => maiUpstream.once('listening', resolve));
  const maiUpstreamUrl = `ws://127.0.0.1:${(maiUpstream.address() as AddressInfo).port}`;

  const noopPi = createNoopPiAgent();
  const app = buildApp(
    config,
    options.logs
      ? createLogger({ ...config, logLevel: 'info' }, undefined, new Writable({
        write(chunk: Buffer, _encoding, done) { options.logs!.push(chunk.toString()); done(); },
      }))
      : createLogger({ ...config, logLevel: 'fatal' }),
    {
      auth: async () => ({
        objectId: config.auth.ownerObjectId,
        tenantId: config.auth.tenantId,
        displayName: 'Dan',
      }),
      conversationStore: createTestStore(),
      piAgent: options.piAgent ?? noopPi.agent,
      toolCallStore: createSilentToolCallStore(),
      ...(options.reflexClassifier ? { reflexClassifier: options.reflexClassifier } : {}),
      modules: [
        { id: 'workspace-test', tools: [workspaceCommandTool], registerRoutes: async () => {} },
        ...(options.modules ?? []),
        createVoiceRelayModule({
          getToken: async () => 'token',
          connect: () => new WebSocket(upstreamUrl),
          connectTranscription: () => new WebSocket(maiUpstreamUrl),
          drainTimeoutMs: 50,
          clock,
          windowsControlTimingEnabled: options.windowsControlTimingEnabled ?? false,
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
  const received: Record<string, unknown>[] = [];
  liveSockets.push(client);
  client.on('message', (data) => {
    received.push(JSON.parse(data.toString()) as Record<string, unknown>);
  });
  cleanups.push(async () => {
    client.terminate();
    await app.close();
    for (const socket of upstreamSockets) socket.terminate();
    for (const socket of maiSockets) socket.terminate();
    upstream.close();
    maiUpstream.close();
  });
  await until(
    () => received.some((event) => event.type === 'jarvis.session.ready') &&
      upstreamSockets.length === 1 &&
      maiSockets.length === 1,
    'Windows voice relay readiness',
  );
  return {
    app,
    client,
    received,
    upstreamEvents,
    upstream: withProviderResponseCreated(upstreamSockets[0]!),
    mai: maiSockets[0]!,
    broker: app.workspaceCommands,
    owner: config.auth.ownerObjectId,
    piTurns: noopPi.turns,
  };
}

function registerDesktopSession(
  broker: ReturnType<typeof buildApp>['workspaceCommands'],
  owner: string,
  options: {
    clientId?: string;
    snapshot?: Partial<WorkspaceSnapshot>;
    onCommand?: (command: WorkspaceCommand) => void;
    onBrowser?: (frame: WindowsBrowserFrame, sessionId: string) => void;
  } = {},
) {
  const clientId = options.clientId ?? '11111111-1111-4111-8111-111111111111';
  const session = broker.connect(owner, (eventName, payload) => {
    if (eventName === 'workspace-command' && payload && typeof payload === 'object' && 'command' in payload) {
      options.onCommand?.((payload as { command: WorkspaceCommand }).command);
    }
    return true;
  }, false, clientId);
  broker.updateSnapshot(owner, session.sessionId, {
    windows: [{ viewId: 'web-11111111-1111-4111-8111-111111111111', title: 'News', state: 'open' }],
    contextPanelOpen: false,
    device: { kind: 'desktop' },
    view: { page: 'home' },
    ...options.snapshot,
  }, clientId);
  if (options.onBrowser) {
    broker.windowsBrowser.connect(owner, session.sessionId, (frame) => {
      if (frame.kind !== 'cancel') options.onBrowser?.(frame, session.sessionId);
      return true;
    });
  }
  return { sessionId: session.sessionId, clientId };
}

describe('P0 #2581 Windows Voice control timing contract v1', () => {
  it('negotiates numeric timingVersion: 1 only once on Windows origins and respects local opt-in', () => {
    const sent: Record<string, unknown>[] = [];
    const logs: string[] = [];
    const logger = createLogger({ ...config, logLevel: 'info' }, undefined, new Writable({
      write(chunk: Buffer, _encoding, done) { logs.push(chunk.toString()); done(); },
    }));

    const disabled = createWindowsVoiceControlTiming({
      enabled: false,
      now: () => 1000,
      sendClient: (event) => sent.push(event),
      log: logger,
    });
    expect(disabled.negotiate(WINDOWS_VOICE_CONTROL_TIMING_VERSION, true)).toBe(false);
    expect(disabled.canEmitClientEvent()).toBe(false);
    disabled.recordDelta('item-1', 900);
    const disabledAttempt = disabled.beginAttempt('item-1');
    disabledAttempt.hooks.onDecisionStart?.(1000);
    disabledAttempt.hooks.onDecisionEnd?.(1050);
    expect(disabledAttempt.finish({ kind: 'fast_path', fastPath: { reply: 'Done', terminalStatus: 'completed' } })).toBeUndefined();
    expect(sent).toHaveLength(0);
    expect(logs).toHaveLength(0);

    // Every invalid/non-Windows/string/missing negotiation settles negatively and cannot be upgraded later.
    for (const [raw, isWindows] of [
      [1, false],
      [2, true],
      ['1', true],
      [undefined, true],
      [null, true],
    ] as const) {
      const candidate = createWindowsVoiceControlTiming({
        enabled: true,
        now: () => 1000,
        sendClient: (event) => sent.push(event),
        log: logger,
      });
      expect(candidate.negotiate(raw, isWindows)).toBe(false);
      expect(candidate.canEmitClientEvent()).toBe(false);
      // Late valid attempt after first-audio negotiation must not enable timing.
      expect(candidate.negotiate(1, true)).toBe(false);
      expect(candidate.canEmitClientEvent()).toBe(false);
    }

    let nowMs = 1000;
    const enabled = createWindowsVoiceControlTiming({
      enabled: true,
      now: () => nowMs,
      sendClient: (event) => sent.push(event),
      log: logger,
    });
    // Valid numeric timingVersion: 1 on Windows negotiates cleanly once.
    expect(enabled.negotiate(1, true)).toBe(true);
    expect(enabled.canEmitClientEvent()).toBe(true);

    // Signed negative deltaToDecisionMs when a later delta lands after speculative Decision started.
    expect(enabled.recordDelta('item-secret-999', 1000)).toBe(1);
    const attempt = enabled.beginAttempt('item-secret-999', { quietShortened: true, prepReused: true });
    attempt.hooks.onDecisionStart?.(1120);
    expect(enabled.recordDelta('item-secret-999', 1200)).toBe(2);
    attempt.hooks.onDecisionEnd?.(1260);
    attempt.hooks.onDispatchStart?.(1275);
    attempt.hooks.onReceipt?.(1335);
    nowMs = 1340;
    const event = attempt.finish({
      kind: 'fast_path',
      fastPath: { reply: 'Opened Settings', terminalStatus: 'completed' },
    });

    expect(event).toEqual({
      type: 'jarvis.voice.control_timing',
      itemId: 'item-secret-999',
      revision: 2,
      deltaToDecisionMs: -80,
      decisionMs: 140,
      decisionToDispatchMs: 15,
      dispatchToReceiptMs: 60,
      outcome: 'completed',
    });
    expect(sent).toEqual([event]);

    // Audit server logs: zero IDs, zero payloads/URLs/labels, no client clock fields.
    expect(logs).toHaveLength(1);
    const parsedLog = JSON.parse(logs[0]!) as Record<string, unknown>;
    expect(parsedLog.msg).toBe('voice.control_timing');
    expect(logs[0]).not.toContain('item-secret-999');
    expect(logs[0]).not.toContain('Opened Settings');
    for (const forbiddenKey of ['itemId', 'sessionId', 'groupId', 'delegationId', 'clientId', 'ownerId', 'tabId', 'grant', 'url', 'label', 'clientClockMs']) {
      expect(parsedLog).not.toHaveProperty(forbiddenKey);
    }
    expect(parsedLog.revision).toBe(2);
    expect(parsedLog.deltaToDecisionMs).toBe(-80);
    expect(parsedLog.decisionMs).toBe(140);
    expect(parsedLog.decisionToDispatchMs).toBe(15);
    expect(parsedLog.dispatchToReceiptMs).toBe(60);
    expect(parsedLog.outcome).toBe('completed');
    expect(parsedLog.clientTimingNegotiated).toBe(true);
    expect(parsedLog.quietShortened).toBe(true);
    expect(parsedLog.prepReused).toBe(true);
  });

  it('preserves the exact 12-code desktop outcome set without collapsing failures/refusals or inventing zero durations', () => {
    expect(WINDOWS_VOICE_CONTROL_TIMING_OUTCOMES).toEqual([
      'completed', 'missing', 'ambiguous', 'unsupported', 'stale', 'refused',
      'failed', 'unverified', 'no_match', 'decision_unavailable', 'cancelled', 'superseded',
    ]);

    expect(classifyFastPathTimingOutcome(
      { reply: 'Done', terminalStatus: 'completed' },
      { decisionStarted: true, decisionUnavailable: false, dispatched: true, hasReceipt: true },
    )).toBe('completed');
    expect(classifyFastPathTimingOutcome(
      { reply: 'Not on this screen', terminalStatus: 'missing' },
      { decisionStarted: true, decisionUnavailable: false, dispatched: false, hasReceipt: false },
    )).toBe('missing');
    expect(classifyFastPathTimingOutcome(
      { reply: 'Which one?', terminalStatus: 'ambiguous' },
      { decisionStarted: true, decisionUnavailable: false, dispatched: false, hasReceipt: false },
    )).toBe('ambiguous');
    expect(classifyFastPathTimingOutcome(
      { reply: 'Not supported', terminalStatus: 'unsupported' },
      { decisionStarted: true, decisionUnavailable: false, dispatched: false, hasReceipt: false },
    )).toBe('unsupported');
    expect(classifyFastPathTimingOutcome(
      { reply: 'View changed', terminalStatus: 'stale' },
      { decisionStarted: true, decisionUnavailable: false, dispatched: false, hasReceipt: false },
    )).toBe('stale');
    expect(classifyFastPathTimingOutcome(
      { reply: 'Confirmation required', terminalStatus: 'refused' },
      { decisionStarted: true, decisionUnavailable: false, dispatched: true, hasReceipt: true },
    )).toBe('refused');
    expect(classifyFastPathTimingOutcome(
      { reply: 'Action failed', terminalStatus: 'failed' },
      { decisionStarted: true, decisionUnavailable: false, dispatched: true, hasReceipt: true },
    )).toBe('failed');
    expect(classifyFastPathTimingOutcome(
      { reply: 'Command failed before dispatch', terminalStatus: 'failed' },
      { decisionStarted: true, decisionUnavailable: false, dispatched: false, hasReceipt: false },
    )).toBe('failed');
    expect(classifyFastPathTimingOutcome(
      { reply: 'Decision unavailable', terminalStatus: 'failed' },
      { decisionStarted: true, decisionUnavailable: true, dispatched: false, hasReceipt: false },
    )).toBe('decision_unavailable');
    expect(classifyFastPathTimingOutcome(
      { reply: 'Opened, not verified', terminalStatus: 'unverified' },
      { decisionStarted: true, decisionUnavailable: false, dispatched: true, hasReceipt: true },
    )).toBe('unverified');
    // Unproven non-status action must never claim completed.
    expect(classifyFastPathTimingOutcome(
      { note: 'Background note without terminalStatus' },
      { decisionStarted: true, decisionUnavailable: false, dispatched: false, hasReceipt: false },
    )).toBe('unverified');
    expect(classifyFastPathTimingOutcome(
      undefined,
      { decisionStarted: true, decisionUnavailable: false, dispatched: false, hasReceipt: false },
    )).toBe('no_match');
    expect(classifyFastPathTimingOutcome(
      undefined,
      { decisionStarted: true, decisionUnavailable: true, dispatched: false, hasReceipt: false },
    )).toBe('decision_unavailable');
    expect(classifyFastPathTimingOutcome(
      undefined,
      { decisionStarted: false, decisionUnavailable: false, dispatched: false, hasReceipt: false },
    )).toBe('unverified');

    const sent: Record<string, unknown>[] = [];
    const logs: string[] = [];
    const tracker = createWindowsVoiceControlTiming({
      enabled: true,
      now: () => 500,
      sendClient: (event) => sent.push(event),
      log: createLogger({ ...config, logLevel: 'info' }, undefined, new Writable({
        write(chunk: Buffer, _encoding, done) { logs.push(chunk.toString()); done(); },
      })),
    });
    tracker.negotiate(1, true);
    tracker.recordDelta('item-a', 400);
    const abandoned = tracker.beginAttempt('item-a');
    abandoned.abandon();
    expect(sent).toHaveLength(0);

    // Superseded mid-Decision omits decisionMs/decisionToDispatchMs/dispatchToReceiptMs (no invented zeros).
    const active = tracker.beginAttempt('item-a');
    active.hooks.onDecisionStart?.(450);
    tracker.supersedeActive('item-a');
    expect(sent).toHaveLength(0);
    tracker.supersedeActive('item-b');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({
      type: 'jarvis.voice.control_timing',
      itemId: 'item-a',
      revision: 1,
      deltaToDecisionMs: 50,
      outcome: 'superseded',
    });
    expect(sent[0]).not.toHaveProperty('decisionMs');
    expect(sent[0]).not.toHaveProperty('decisionToDispatchMs');
    expect(sent[0]).not.toHaveProperty('dispatchToReceiptMs');

    // Cancelled before Decision start omits both deltaToDecisionMs and decisionMs (no invented zeros).
    tracker.recordDelta('item-b', 490);
    const cancelledAttempt = tracker.beginAttempt('item-b');
    const cancelledEvent = cancelledAttempt.finish({ kind: 'cancelled' });
    expect(cancelledEvent).toEqual({
      type: 'jarvis.voice.control_timing',
      itemId: 'item-b',
      revision: 1,
      outcome: 'cancelled',
    });
    expect(cancelledEvent).not.toHaveProperty('deltaToDecisionMs');
    expect(cancelledEvent).not.toHaveProperty('decisionMs');
    const cancelledLog = JSON.parse(logs[logs.length - 1]!) as Record<string, unknown>;
    expect(cancelledLog.outcome).toBe('cancelled');
    expect(cancelledLog).not.toHaveProperty('deltaToDecisionMs');
    expect(cancelledLog).not.toHaveProperty('decisionMs');
  });
});

describe('P0 #2581 Windows Voice relay integration', () => {
  function deriveClientTimingVersion(ready: Record<string, unknown> | undefined, developerOptIn = true): number | undefined {
    if (!developerOptIn || !ready) return undefined;
    return typeof ready.timingVersion === 'number' && ready.timingVersion === WINDOWS_VOICE_CONTROL_TIMING_VERSION
      ? ready.timingVersion
      : undefined;
  }

  it('advertises timingVersion: 1 on ready, negotiates without forwarding to Foundry, never runs Decision on transcription deltas, and emits ID-free completed timing on control_windows', async () => {
    const logs: string[] = [];
    let classifyCalls = 0;
    const reflexClassifier: ReflexClassifier = {
      classify: async (_text, targets) => {
        classifyCalls += 1;
        clock.runTo(clock.now() + 45);
        const navTarget = targets.find((t: ReflexTarget) => t.choice.startsWith('workspace_'));
        if (!navTarget) return null;
        return {
          addressed: true,
          intent: 'action',
          target: navTarget,
          confidence: 0.99,
          needsConfirmation: false,
          completeCommand: true,
          wholeRequest: true,
          choice: navTarget.choice,
          reason: 'navigate',
        };
      },
    };
    const harness = await startWindowsVoiceRelay({
      windowsControlTimingEnabled: true,
      reflexClassifier,
      logs,
    });
    const { sessionId } = registerDesktopSession(harness.broker, harness.owner, {
      onCommand: (command) => {
        setImmediate(() => {
          clock.runTo(clock.now() + 25);
          harness.broker.acknowledge(harness.owner, sessionId, command.commandId, true);
        });
      },
    });

    const ready = harness.received.find((e) => e.type === 'jarvis.session.ready');
    expect(ready?.timingVersion).toBe(1);
    expect(JSON.stringify(ready)).not.toContain(harness.owner);
    expect(JSON.stringify(ready)).not.toContain('token');
    const negotiatedVersion = deriveClientTimingVersion(ready, true);
    expect(negotiatedVersion).toBe(1);

    harness.client.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    harness.client.send(JSON.stringify({
      type: 'jarvis.voice.input_audio.append',
      audio: LOUD_AUDIO,
      windowsOrigin: { sessionId, surface: 'desktop' },
      ...(negotiatedVersion !== undefined ? { timingVersion: negotiatedVersion } : {}),
    }));
    await until(() => harness.upstreamEvents.some((e) => e.type === 'input_audio_buffer.append'), 'forwarded audio');

    // timingVersion and windowsOrigin must NEVER be forwarded to Foundry.
    const forwardedAudio = harness.upstreamEvents.find((e) => e.type === 'input_audio_buffer.append');
    expect(forwardedAudio).toEqual({ type: 'input_audio_buffer.append', audio: LOUD_AUDIO });

    // Transcription deltas alone must NEVER trigger Decision or PI (zero transcript-driven reflex).
    harness.upstream.send(JSON.stringify({ type: 'input_audio_buffer.speech_started', event_id: 'sp-1', item_id: 'item-1' }));
    harness.upstream.send(JSON.stringify({ type: 'input_audio_buffer.committed', event_id: 'cm-1', item_id: 'item-1' }));
    harness.mai.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.delta', event_id: 'itm-1', item_id: 'item-1', delta: 'Go to ' }));
    await sleep(50);
    harness.mai.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.delta', event_id: 'itm-2', item_id: 'item-1', delta: 'the Calendar ' }));
    await sleep(50);
    harness.mai.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.delta', event_id: 'itm-3', item_id: 'item-1', delta: 'page now.' }));
    await sleep(50);
    expect(classifyCalls).toBe(0);
    expect(harness.piTurns).toHaveLength(0);

    // Selected control_windows tool call runs a single validated Jev/Decision call and emits timing.
    harness.mai.send(JSON.stringify({
      type: 'conversation.item.input_audio_transcription.completed',
      event_id: 'itm-done-1',
      item_id: 'item-1',
      transcript: 'Go to the Calendar page now.',
    }));
    harness.upstream.send(JSON.stringify({
      type: 'response.done',
      event_id: 'call-ev-1',
      response: {
        id: 'resp-p0-1',
        status: 'completed',
        output: [{
          type: 'function_call',
          status: 'completed',
          call_id: 'call-1',
          name: 'control_windows',
          arguments: JSON.stringify({ request: 'Go to the Calendar page now.' }),
        }],
      },
    }));
    await until(() => harness.received.some((e) => e.type === 'jarvis.voice.control_timing'), 'control timing event');

    expect(classifyCalls).toBe(1);
    expect(harness.piTurns).toHaveLength(0);
    const transcriptDelta = harness.received.find((e) => e.type === 'jarvis.voice.input_transcript.delta');
    const expectedItemId = String(transcriptDelta?.itemId ?? '');
    expect(expectedItemId).not.toBe('');
    const timingEvent = harness.received.find((e) => e.type === 'jarvis.voice.control_timing');
    expect(timingEvent).toMatchObject({
      type: 'jarvis.voice.control_timing',
      itemId: expectedItemId,
      revision: 3,
      outcome: 'completed',
    });
    expect(typeof timingEvent?.deltaToDecisionMs).toBe('number');
    expect((timingEvent?.decisionMs as number) >= 0).toBe(true);
    expect((timingEvent?.decisionToDispatchMs as number) >= 0).toBe(true);
    expect((timingEvent?.dispatchToReceiptMs as number) >= 0).toBe(true);

    // Server log must be ID-free, payload-free, and free of client clocks.
    const timingLogLine = logs.find((line) => line.includes('voice.control_timing'));
    expect(timingLogLine).toBeDefined();
    expect(timingLogLine).not.toContain(expectedItemId);
    expect(timingLogLine).not.toContain('itm-1');
    expect(timingLogLine).not.toContain('call-1');
    expect(timingLogLine).not.toContain(sessionId);
    expect(timingLogLine).not.toContain('Calendar');
    expect(timingLogLine).not.toContain('clientClock');
  });

  it('rejects disabled, missing, string, invalid, late, and non-Windows negotiation without forwarding timingVersion or emitting timing events', async () => {
    const navClassifier: ReflexClassifier = {
      classify: async (_text, targets) => {
        const navTarget = targets.find((t: ReflexTarget) => t.choice.startsWith('workspace_'));
        return navTarget
          ? {
            addressed: true,
            intent: 'action',
            target: navTarget,
            confidence: 0.99,
            needsConfirmation: false,
            completeCommand: true,
            wholeRequest: true,
            choice: navTarget.choice,
            reason: 'nav',
          }
          : null;
      },
    };

    const negativeCases: Array<{
      name: string;
      backendEnabled: boolean;
      windows: boolean;
      firstTimingVersion?: unknown;
      secondTimingVersion?: unknown;
    }> = [
      { name: 'backend disabled (even if client sends 1)', backendEnabled: false, windows: true, firstTimingVersion: 1 },
      { name: 'missing timingVersion', backendEnabled: true, windows: true },
      { name: 'string "1"', backendEnabled: true, windows: true, firstTimingVersion: '1' },
      { name: 'invalid numeric 2', backendEnabled: true, windows: true, firstTimingVersion: 2 },
      { name: 'late 1 on second audio append', backendEnabled: true, windows: true, secondTimingVersion: 1 },
      { name: 'non-Windows origin with 1', backendEnabled: true, windows: false, firstTimingVersion: 1 },
    ];

    for (const [index, testCase] of negativeCases.entries()) {
      const harness = await startWindowsVoiceRelay({
        windowsControlTimingEnabled: testCase.backendEnabled,
        reflexClassifier: navClassifier,
      });
      const ready = harness.received.find((e) => e.type === 'jarvis.session.ready');
      if (testCase.backendEnabled) {
        expect(ready?.timingVersion, testCase.name).toBe(1);
      } else {
        expect(ready && 'timingVersion' in ready, testCase.name).toBe(false);
        expect(deriveClientTimingVersion(ready, true), testCase.name).toBeUndefined();
      }

      const desktop = testCase.windows
        ? registerDesktopSession(harness.broker, harness.owner, {
          onCommand: (command) => {
            setImmediate(() => {
              harness.broker.acknowledge(harness.owner, desktop!.sessionId, command.commandId, true);
            });
          },
        })
        : undefined;

      harness.client.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      harness.client.send(JSON.stringify({
        type: 'jarvis.voice.input_audio.append',
        audio: LOUD_AUDIO,
        ...(desktop ? { windowsOrigin: { sessionId: desktop.sessionId, surface: 'desktop' } } : {}),
        ...(testCase.firstTimingVersion !== undefined ? { timingVersion: testCase.firstTimingVersion } : {}),
      }));
      if (testCase.secondTimingVersion !== undefined) {
        harness.client.send(JSON.stringify({
          type: 'jarvis.voice.input_audio.append',
          audio: LOUD_AUDIO,
          timingVersion: testCase.secondTimingVersion,
        }));
      }
      const expectedAppends = testCase.secondTimingVersion !== undefined ? 2 : 1;
      await until(
        () => harness.upstreamEvents.filter((e) => e.type === 'input_audio_buffer.append').length >= expectedAppends,
        `audio forwarded (${testCase.name})`,
      );
      for (const forwarded of harness.upstreamEvents.filter((e) => e.type === 'input_audio_buffer.append')) {
        expect(forwarded, testCase.name).toEqual({ type: 'input_audio_buffer.append', audio: LOUD_AUDIO });
      }

      harness.upstream.send(JSON.stringify({
        type: 'input_audio_buffer.speech_started',
        event_id: `sp-neg-${index}`,
        item_id: `item-neg-${index}`,
      }));
      harness.upstream.send(JSON.stringify({
        type: 'input_audio_buffer.committed',
        event_id: `cm-neg-${index}`,
        item_id: `item-neg-${index}`,
      }));
      harness.mai.send(JSON.stringify({
        type: 'conversation.item.input_audio_transcription.delta',
        event_id: `neg-${index}`,
        item_id: `item-neg-${index}`,
        delta: 'Open Calendar',
      }));
      harness.mai.send(JSON.stringify({
        type: 'conversation.item.input_audio_transcription.completed',
        event_id: `neg-done-${index}`,
        item_id: `item-neg-${index}`,
        transcript: 'Open Calendar',
      }));
      harness.upstream.send(JSON.stringify({
        type: 'response.done',
        event_id: `call-ev-${index}`,
        response: {
          id: `resp-neg-${index}`,
          status: 'completed',
          output: [{
            type: 'function_call',
            status: 'completed',
            call_id: `call-${index}`,
            name: 'control_windows',
            arguments: JSON.stringify({ request: 'Open Calendar' }),
          }],
        },
      }));
      await until(
        () => harness.upstreamEvents.some((e) => e.type === 'conversation.item.create'),
        `tool output returned (${testCase.name})`,
      );

      expect(harness.received.some((e) => e.type === 'jarvis.voice.control_timing'), testCase.name).toBe(false);
    }
  });

  it('preserves distinct refused, failed, no_match, decision_unavailable, and superseded outcomes on the real relay with no invented zero durations', async () => {
    const logs: string[] = [];
    let mode: 'refused' | 'failed' | 'no_match' | 'decision_unavailable' | 'hang' = 'refused';
    let releaseHang: (() => void) | undefined;
    const reflexClassifier: ReflexClassifier = {
      classify: async (_text, targets, signal) => {
        if (mode === 'hang') {
          await new Promise<void>((resolve) => {
            releaseHang = resolve;
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return null;
        }
        clock.runTo(clock.now() + 30);
        if (mode === 'decision_unavailable') return null;
        if (mode === 'no_match') {
          return {
            addressed: false,
            intent: 'other',
            target: null,
            confidence: 0.99,
            needsConfirmation: false,
            completeCommand: false,
            wholeRequest: false,
          };
        }
        const navTarget = targets.find((t: ReflexTarget) => t.choice.startsWith('workspace_'));
        return navTarget
          ? {
            addressed: true,
            intent: 'action',
            target: navTarget,
            confidence: 0.99,
            needsConfirmation: mode === 'refused',
            completeCommand: true,
            wholeRequest: true,
          }
          : null;
      },
    };
    const harness = await startWindowsVoiceRelay({
      windowsControlTimingEnabled: true,
      reflexClassifier,
      logs,
    });
    const { sessionId } = registerDesktopSession(harness.broker, harness.owner, {
      onCommand: (command) => {
        setImmediate(() => {
          clock.runTo(clock.now() + 15);
          harness.broker.acknowledge(harness.owner, sessionId, command.commandId, false, 'Target unavailable', 'error');
        });
      },
    });

    const ready = harness.received.find((e) => e.type === 'jarvis.session.ready');
    const timingVersion = deriveClientTimingVersion(ready, true);
    expect(timingVersion).toBe(1);

    harness.client.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    harness.client.send(JSON.stringify({
      type: 'jarvis.voice.input_audio.append',
      audio: LOUD_AUDIO,
      windowsOrigin: { sessionId, surface: 'desktop' },
      timingVersion,
    }));
    await until(() => harness.upstreamEvents.some((e) => e.type === 'input_audio_buffer.append'), 'outcome audio');

    const timingEvents = () => harness.received.filter((e) => e.type === 'jarvis.voice.control_timing');
    const sendControlTurn = (index: number, deltas: string[]) => {
      const itemId = `item-o-${index}`;
      harness.client.send(JSON.stringify({
        type: 'jarvis.voice.input_audio.append',
        audio: LOUD_AUDIO,
        windowsOrigin: { sessionId, surface: 'desktop' },
        timingVersion,
      }));
      harness.upstream.send(JSON.stringify({ type: 'input_audio_buffer.speech_started', event_id: `osp-${index}`, item_id: itemId }));
      harness.upstream.send(JSON.stringify({ type: 'input_audio_buffer.committed', event_id: `ocm-${index}`, item_id: itemId }));
      deltas.forEach((delta, dIdx) => {
        harness.mai.send(JSON.stringify({
          type: 'conversation.item.input_audio_transcription.delta',
          event_id: `o-${index}-${dIdx}`,
          item_id: itemId,
          delta,
        }));
      });
      harness.mai.send(JSON.stringify({
        type: 'conversation.item.input_audio_transcription.completed',
        event_id: `o-done-${index}`,
        item_id: itemId,
        transcript: deltas.join(''),
      }));
      harness.upstream.send(JSON.stringify({
        type: 'response.done',
        event_id: `od-${index}`,
        response: {
          id: `resp-o-${index}`,
          status: 'completed',
          output: [{
            type: 'function_call',
            status: 'completed',
            call_id: `ocall-${index}`,
            name: 'control_windows',
            arguments: JSON.stringify({ request: deltas.join('') }),
          }],
        },
      }));
    };

    // 1. Confirmation refusal -> refused (never collapsed into failed or completed, no dispatch/receipt zeros).
    mode = 'refused';
    sendControlTurn(0, ['Delete draft']);
    await until(() => timingEvents().length === 1, 'refused timing');
    expect(timingEvents()[0]).toMatchObject({ outcome: 'refused', revision: 1 });
    expect((timingEvents()[0]?.decisionMs as number) >= 0).toBe(true);
    expect(timingEvents()[0]).not.toHaveProperty('decisionToDispatchMs');
    expect(timingEvents()[0]).not.toHaveProperty('dispatchToReceiptMs');

    // 2. Execution failure -> failed (never completed, never collapsed into refused).
    mode = 'failed';
    sendControlTurn(1, ['Open Calendar']);
    await until(() => timingEvents().length === 2, 'failed timing');
    expect(timingEvents()[1]).toMatchObject({ outcome: 'failed', revision: 1 });
    expect((timingEvents()[1]?.decisionMs as number) >= 0).toBe(true);
    expect((timingEvents()[1]?.dispatchToReceiptMs as number) >= 0).toBe(true);

    // 3. Non-command -> no_match with dispatch/receipt omitted (no invented zeros).
    mode = 'no_match';
    sendControlTurn(2, ['Tell me ', 'a story']);
    await until(() => timingEvents().length === 3, 'no_match timing');
    expect(timingEvents()[2]).toMatchObject({ outcome: 'no_match', revision: 2 });
    expect(timingEvents()[2]).not.toHaveProperty('decisionToDispatchMs');
    expect(timingEvents()[2]).not.toHaveProperty('dispatchToReceiptMs');

    // 4. Decision null -> decision_unavailable with dispatch/receipt omitted.
    mode = 'decision_unavailable';
    sendControlTurn(3, ['Something else']);
    await until(() => timingEvents().length === 4, 'decision_unavailable timing');
    expect(timingEvents()[3]).toMatchObject({ outcome: 'decision_unavailable', revision: 1 });
    expect(timingEvents()[3]).not.toHaveProperty('decisionToDispatchMs');
    expect(timingEvents()[3]).not.toHaveProperty('dispatchToReceiptMs');

    // 5. Superseded mid-Decision -> superseded with decisionMs omitted (no invented zero!).
    mode = 'hang';
    sendControlTurn(4, ['Open Notes']);
    await until(() => releaseHang !== undefined, 'hung Decision started');

    mode = 'no_match';
    sendControlTurn(5, ['Actually never mind']);
    await until(() => timingEvents().some((e) => e.outcome === 'superseded'), 'superseded timing');
    const superseded = timingEvents().find((e) => e.outcome === 'superseded')!;
    expect(superseded.revision).toBe(1);
    expect(superseded).not.toHaveProperty('decisionMs');
    expect(superseded).not.toHaveProperty('decisionToDispatchMs');
    expect(superseded).not.toHaveProperty('dispatchToReceiptMs');

    await until(() => timingEvents().length === 6, 'replacement turn timing');

    // Every emitted outcome belongs to the closed 12-code desktop set and logs contain no IDs/payloads/clocks.
    for (const ev of timingEvents()) {
      expect(WINDOWS_VOICE_CONTROL_TIMING_OUTCOMES).toContain(ev.outcome);
    }
    const controlLogs = logs.filter((line) => line.includes('voice.control_timing'));
    expect(controlLogs.length).toBeGreaterThanOrEqual(6);
    for (const line of controlLogs) {
      expect(line).not.toContain(sessionId);
      expect(line).not.toContain('Delete draft');
      expect(line).not.toContain('Open Calendar');
      expect(line).not.toContain('Open Notes');
      expect(line).not.toContain('Target unavailable');
      expect(line).not.toContain('clientClock');
    }
  });

  it.each(['Stop scrolling', 'Stop'])('never runs speculative pre-stop on transcription deltas during active scroll, and stops it once when the final words are %j', async said => {
    const tabId = 'web-11111111-1111-4111-8111-111111111111';
    const grant = '44444444-4444-4444-8444-444444444444';
    const browserActs: Array<Record<string, unknown>> = [];
    let classifyCalls = 0;
    const reflexClassifier: ReflexClassifier = {
      classify: async (text, targets) => {
        classifyCalls += 1;
        const stopTarget = targets.find((t) => t.choice === 'browser_shared_scroll_stop');
        if (text.trim().toLowerCase().startsWith('stop') && stopTarget) {
          return {
            addressed: true,
            intent: 'action',
            target: stopTarget,
            confidence: 0.99,
            needsConfirmation: false,
            choice: stopTarget.choice,
            reason: 'stop scroll',
            completeCommand: true,
            wholeRequest: true,
          };
        }
        return null;
      },
    };
    const harness = await startWindowsVoiceRelay({
      windowsControlTimingEnabled: true,
      reflexClassifier,
      modules: [
        createBrowserAgentModule(createBrowserAgent(
          { decide: async () => ({ operation: 'scroll_stop', confidence: 0.96, completesGoal: true }) },
          { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
        )),
      ],
    });
    const { sessionId, clientId } = registerDesktopSession(harness.broker, harness.owner, {
      onBrowser: (frame, sid) => {
        if (frame.kind === 'act') {
          browserActs.push(frame.input as Record<string, unknown>);
          setImmediate(() => {
            harness.broker.windowsBrowser.receipt(harness.owner, sid, frame.id, frame.tabId, true, {
              acted: true,
              action: 'scroll',
              scrollState: 'stopped',
            });
          });
        }
      },
    });

    const seededOrigin: WindowsTurnOrigin = {
      clientId,
      ownerId: harness.owner,
      surface: 'browser',
      tabId,
      grant,
    };
    harness.broker.recordWindowsBrowserSnapshot(seededOrigin, tabId, {
      snapshotId: 'snap-scroll-1',
      url: 'https://www.dr.dk/',
      supportsContinuousScroll: true,
    });
    harness.broker.recordWindowsBrowserScrollAct(seededOrigin, tabId, {
      mode: 'continuous',
      direction: 'down',
      scrollState: 'running',
    });
    expect(harness.broker.windowsBrowserScrollState(seededOrigin, tabId)?.continuousScrollActive).toBe(true);

    const ready = harness.received.find((e) => e.type === 'jarvis.session.ready');
    const timingVersion = deriveClientTimingVersion(ready, true);
    expect(timingVersion).toBe(1);

    harness.client.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    harness.client.send(JSON.stringify({
      type: 'jarvis.voice.input_audio.append',
      audio: LOUD_AUDIO,
      windowsOrigin: { sessionId, surface: 'browser', tabId },
      windowsTabGrant: grant,
      timingVersion,
    }));
    await until(() => harness.upstreamEvents.some((e) => e.type === 'input_audio_buffer.append'), 'scroll audio');

    // Transcription delta alone — even "Stop" while actively scrolling — must NOT trigger unselected Decision/pre-stop.
    harness.upstream.send(JSON.stringify({ type: 'input_audio_buffer.speech_started', event_id: 'sp-scroll', item_id: 'item-scroll' }));
    harness.upstream.send(JSON.stringify({ type: 'input_audio_buffer.committed', event_id: 'cm-scroll', item_id: 'item-scroll' }));
    harness.mai.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.delta', event_id: 'itm-scroll', item_id: 'item-scroll', delta: 'Stop' }));
    await sleep(500);
    expect(classifyCalls).toBe(0);
    expect(browserActs).toHaveLength(0);

    // A targeted stop is the model's control_windows call; a bare "Stop" is Stop all (#2762), so the host stops the scroll itself.
    harness.mai.send(JSON.stringify({
      type: 'conversation.item.input_audio_transcription.completed',
      event_id: 'itm-scroll-done',
      item_id: 'item-scroll',
      transcript: said,
    }));
    harness.upstream.send(JSON.stringify({
      type: 'response.done',
      event_id: 'call-ev-scroll',
      response: {
        id: 'resp-scroll',
        status: 'completed',
        output: [{
          type: 'function_call',
          status: 'completed',
          call_id: 'call-scroll',
          name: 'control_windows',
          arguments: JSON.stringify({ request: 'Stop' }),
        }],
      },
    }));
    if (said === 'Stop') {
      await until(() => harness.upstreamEvents.some(e => (e.item as { call_id?: string } | undefined)?.call_id === 'call-scroll'), 'control call answered');
      await until(() => browserActs.length === 1, 'scroll stop executed');
      expect(classifyCalls).toBe(0);
      expect(browserActs).toEqual([{ tabId, snapshotId: 'snap-scroll-1', action: 'scroll', mode: 'stop' }]);
      const answered = harness.upstreamEvents.find(e => (e.item as { call_id?: string } | undefined)?.call_id === 'call-scroll')!;
      expect(JSON.parse((answered.item as { output: string }).output)).toMatchObject({ status: 'cancelled_before_dispatch' });
      expect(harness.piTurns).toHaveLength(0);
      return;
    }
    await until(() => browserActs.length === 1 && harness.received.some((e) => e.type === 'jarvis.voice.control_timing'), 'scroll stop executed');

    expect(classifyCalls).toBe(1);
    expect(browserActs).toEqual([{ tabId, snapshotId: 'snap-scroll-1', action: 'scroll', mode: 'stop' }]);
    expect(harness.piTurns).toHaveLength(0);
    const stopDelta = harness.received.find((e) => e.type === 'jarvis.voice.input_transcript.delta');
    expect(harness.received.find((e) => e.type === 'jarvis.voice.control_timing')).toMatchObject({
      itemId: String(stopDelta?.itemId ?? ''),
      revision: 1,
      outcome: 'completed',
    });
  });

  it('enforces exact Voice provider counts across Realtime direct answer, ask_jarvis, bound control_windows, and unbound control_windows', async () => {
    let decisionCalls = 0;
    const workspaceDispatches: WorkspaceCommand[] = [];
    const reflexClassifier: ReflexClassifier = {
      classify: async (_text, targets) => {
        decisionCalls += 1;
        const nav = targets.find((t: ReflexTarget) => t.choice.startsWith('workspace_'));
        if (!nav) return null;
        return {
          addressed: true,
          intent: 'action',
          target: nav,
          confidence: 0.96,
          needsConfirmation: false,
          wholeRequest: true,
        };
      },
    };
    const harness = await startWindowsVoiceRelay({
      reflexClassifier,
      windowsControlTimingEnabled: true,
    });

    const emitCorrelatedTranscript = (id: string, transcript: string, windowsOrigin?: { sessionId: string; surface: 'desktop' }) => {
      harness.client.send(JSON.stringify({
        type: 'jarvis.voice.input_audio.append',
        audio: LOUD_AUDIO,
        ...(windowsOrigin ? { windowsOrigin } : {}),
      }));
      harness.upstream.send(JSON.stringify({
        type: 'input_audio_buffer.speech_started',
        event_id: `sp-${id}`,
        item_id: `item-${id}`,
      }));
      harness.upstream.send(JSON.stringify({
        type: 'input_audio_buffer.committed',
        event_id: `cm-${id}`,
        item_id: `item-${id}`,
      }));
      harness.mai.send(JSON.stringify({
        type: 'conversation.item.input_audio_transcription.delta',
        event_id: `dl-${id}`,
        item_id: `item-${id}`,
        delta: transcript,
      }));
      harness.mai.send(JSON.stringify({
        type: 'conversation.item.input_audio_transcription.completed',
        event_id: `dn-${id}`,
        item_id: `item-${id}`,
        transcript,
      }));
    };

    harness.client.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    harness.client.send(JSON.stringify({ type: 'jarvis.voice.input_audio.append', audio: LOUD_AUDIO }));
    await until(() => harness.upstreamEvents.some((e) => e.type === 'input_audio_buffer.append'), 'initial audio');

    // 1. Unbound (non-Windows) control_windows fails closed -> Decision=0, PI=0, dispatches=0.
    emitCorrelatedTranscript('unbound', 'Open Calendar');
    harness.upstream.send(JSON.stringify({
      type: 'response.done',
      event_id: 'ev-unbound',
      response: {
        id: 'resp-unbound',
        status: 'completed',
        output: [{
          type: 'function_call',
          status: 'completed',
          call_id: 'call-unbound',
          name: 'control_windows',
          arguments: JSON.stringify({ request: 'Open Calendar' }),
        }],
      },
    }));
    await until(
      () => harness.upstreamEvents.some((e) => e.type === 'conversation.item.create' &&
        (e.item as Record<string, unknown> | undefined)?.call_id === 'call-unbound'),
      'unbound control_windows refusal output',
    );
    const unboundOutput = harness.upstreamEvents.find((e) =>
      e.type === 'conversation.item.create' &&
      (e.item as Record<string, unknown> | undefined)?.call_id === 'call-unbound',
    )?.item as { output?: string } | undefined;
    expect(JSON.parse(unboundOutput?.output ?? '{}')).toMatchObject({ ok: false, status: 'unavailable' });
    expect(decisionCalls).toBe(0);
    expect(harness.piTurns).toHaveLength(0);
    expect(workspaceDispatches).toHaveLength(0);

    // Bind an authenticated Windows session for the remaining three paths.
    const broker = harness.app.workspaceCommands;
    const { sessionId } = registerDesktopSession(broker, config.auth.ownerObjectId, {
      onCommand: (cmd) => {
        workspaceDispatches.push(cmd);
        setImmediate(() => broker.acknowledge(config.auth.ownerObjectId, sessionId, cmd.commandId, true));
      },
    });
    const boundOrigin = { sessionId, surface: 'desktop' as const };

    // 2. Realtime direct answer (spoken output, no tool call) -> Decision=0, PI=0, dispatches=0.
    emitCorrelatedTranscript('direct', 'Good morning Jarvis', boundOrigin);
    harness.upstream.send(JSON.stringify({
      type: 'response.done',
      event_id: 'ev-direct',
      response: {
        id: 'resp-direct',
        status: 'completed',
        output: [{
          type: 'message',
          role: 'assistant',
          content: [{ type: 'audio', transcript: 'Good morning Dan.' }],
        }],
      },
    }));
    await sleep(40);
    expect(decisionCalls).toBe(0);
    expect(harness.piTurns).toHaveLength(0);
    expect(workspaceDispatches).toHaveLength(0);

    // 3. ask_jarvis goes straight to PI -> Decision=0, PI=1, dispatches=0.
    emitCorrelatedTranscript('ask', 'Hvad har jeg i kalenderen i morgen?', boundOrigin);
    harness.upstream.send(JSON.stringify({
      type: 'response.done',
      event_id: 'ev-ask',
      response: {
        id: 'resp-ask',
        status: 'completed',
        output: [{
          type: 'function_call',
          status: 'completed',
          call_id: 'call-ask',
          name: 'ask_jarvis',
          arguments: JSON.stringify({ request: 'Hvad har jeg i kalenderen i morgen?' }),
        }],
      },
    }));
    await until(
      () => harness.upstreamEvents.some((e) => e.type === 'conversation.item.create' &&
        (e.item as Record<string, unknown> | undefined)?.call_id === 'call-ask'),
      'ask_jarvis tool output',
    );
    expect(decisionCalls).toBe(0);
    expect(harness.piTurns).toHaveLength(1);
    expect(workspaceDispatches).toHaveLength(0);

    // 4. control_windows on bound Windows session -> Decision=1, PI still 1 (+0), dispatches=1.
    emitCorrelatedTranscript('bound', 'Go to Calendar', boundOrigin);
    harness.upstream.send(JSON.stringify({
      type: 'response.done',
      event_id: 'ev-bound',
      response: {
        id: 'resp-bound',
        status: 'completed',
        output: [{
          type: 'function_call',
          status: 'completed',
          call_id: 'call-bound',
          name: 'control_windows',
          arguments: JSON.stringify({ request: 'Go to Calendar' }),
        }],
      },
    }));
    await until(
      () => harness.upstreamEvents.some((e) => e.type === 'conversation.item.create' &&
        (e.item as Record<string, unknown> | undefined)?.call_id === 'call-bound'),
      'bound control_windows tool output',
    );
    expect(decisionCalls).toBe(1);
    expect(harness.piTurns).toHaveLength(1);
    expect(workspaceDispatches).toHaveLength(1);
  });

  it('defaults JARVIS_VOICE_CONTROL_TIMING_ENABLED to true, supports explicit false rollback, and validates boolean strings', () => {
    const defaults = loadConfig({});
    expect(defaults.voiceControlTimingEnabled).toBe(true);
    const explicitTrue = loadConfig({ JARVIS_VOICE_CONTROL_TIMING_ENABLED: 'true' });
    expect(explicitTrue.voiceControlTimingEnabled).toBe(true);
    const timingOff = loadConfig({ JARVIS_VOICE_CONTROL_TIMING_ENABLED: 'false' });
    expect(timingOff.voiceControlTimingEnabled).toBe(false);
    for (const invalid of ['', 'yes', '1', '0', 'TRUE']) {
      expect(() => loadConfig({ JARVIS_VOICE_CONTROL_TIMING_ENABLED: invalid }))
        .toThrow('JARVIS_VOICE_CONTROL_TIMING_ENABLED must be true or false');
    }
  });
});
