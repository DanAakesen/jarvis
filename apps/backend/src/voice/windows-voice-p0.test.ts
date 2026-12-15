import { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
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
  WINDOWS_VOICE_CONTROL_TIMING_VERSION,
} from './windows-control-timing.js';
import {
  computeDelegatedQuietWaitMs,
  createWindowsVoiceIncrementalPrep,
  VOICE_WINDOWS_SAFE_QUIET_MS,
  VOICE_WINDOWS_STOP_QUIET_MS,
} from './windows-incremental-prep.js';
import { VOICE_TURN_QUIET_MS } from './live-protocol.js';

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
  windowsIncrementalPrepEnabled?: boolean;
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
      upstreamEvents.push(JSON.parse(data.toString()) as Record<string, unknown>);
    });
    socket.send(JSON.stringify({
      type: 'session.started',
      session: { id: 'live-session', audio: { format: { type: 'audio/pcm', rate: 24_000 } } },
    }));
  });
  await new Promise<void>((resolve) => upstream.once('listening', resolve));
  const upstreamUrl = `ws://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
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
          drainTimeoutMs: 50,
          clock,
          windowsControlTimingEnabled: options.windowsControlTimingEnabled ?? false,
          windowsIncrementalPrepEnabled: options.windowsIncrementalPrepEnabled ?? false,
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
    upstream.close();
  });
  await until(
    () => received.some((event) => event.type === 'jarvis.session.ready') && upstreamSockets.length === 1,
    'Windows voice relay readiness',
  );
  return {
    app,
    client,
    received,
    upstreamEvents,
    upstream: upstreamSockets[0]!,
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
  it('negotiates timingVersion: 1 only on Windows origins and respects local opt-in', () => {
    const sent: Record<string, unknown>[] = [];
    const logs: string[] = [];
    const logger = createLogger({ ...config, logLevel: 'info' } as typeof config, undefined, new Writable({
      write(chunk: Buffer, _encoding, done) { logs.push(chunk.toString()); done(); },
    }));

    const disabled = createWindowsVoiceControlTiming({
      enabled: false,
      now: () => 1000,
      sendClient: (event) => sent.push(event),
      log: logger,
    });
    expect(disabled.negotiate(WINDOWS_VOICE_CONTROL_TIMING_VERSION, true)).toBe(true);
    expect(disabled.canEmitClientEvent()).toBe(false);
    disabled.recordDelta('item-1', 900);
    const disabledAttempt = disabled.beginAttempt('item-1');
    disabledAttempt.hooks.onDecisionStart?.(1000);
    disabledAttempt.hooks.onDecisionEnd?.(1050);
    expect(disabledAttempt.finish({ kind: 'fast_path', fastPath: { reply: 'Done', terminalStatus: 'completed' } })).toBeUndefined();
    expect(sent).toHaveLength(0);
    expect(logs).toHaveLength(0);

    let nowMs = 1000;
    const enabled = createWindowsVoiceControlTiming({
      enabled: true,
      now: () => nowMs,
      sendClient: (event) => sent.push(event),
      log: logger,
    });
    // Non-Windows origin or mismatched version never negotiates client emission.
    expect(enabled.negotiate(1, false)).toBe(false);
    expect(enabled.canEmitClientEvent()).toBe(false);
    expect(enabled.negotiate(2, true)).toBe(false);
    expect(enabled.canEmitClientEvent()).toBe(false);
    expect(enabled.negotiate(undefined, true)).toBe(false);
    expect(enabled.canEmitClientEvent()).toBe(false);

    // Valid Windows timingVersion: 1 negotiates cleanly.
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
      outcome: 'intercepted',
    });
    expect(sent).toEqual([event]);

    // Audit server logs: zero IDs, zero payloads/URLs/labels.
    expect(logs).toHaveLength(1);
    const parsedLog = JSON.parse(logs[0]!) as Record<string, unknown>;
    expect(parsedLog.msg).toBe('voice.control_timing');
    expect(logs[0]).not.toContain('item-secret-999');
    expect(logs[0]).not.toContain('Opened Settings');
    for (const forbiddenKey of ['itemId', 'sessionId', 'groupId', 'delegationId', 'clientId', 'ownerId', 'tabId', 'grant', 'url', 'label']) {
      expect(parsedLog).not.toHaveProperty(forbiddenKey);
    }
    expect(parsedLog.revision).toBe(2);
    expect(parsedLog.deltaToDecisionMs).toBe(-80);
    expect(parsedLog.decisionMs).toBe(140);
    expect(parsedLog.decisionToDispatchMs).toBe(15);
    expect(parsedLog.dispatchToReceiptMs).toBe(60);
    expect(parsedLog.outcome).toBe('intercepted');
    expect(parsedLog.clientTimingNegotiated).toBe(true);
    expect(parsedLog.quietShortened).toBe(true);
    expect(parsedLog.prepReused).toBe(true);
  });

  it('distinguishes intercepted, intercepted_no_exec, pi_handoff, superseded, unavailable, and unknown outcomes', () => {
    expect(classifyFastPathTimingOutcome(
      { reply: 'Done', terminalStatus: 'completed' },
      { decisionStarted: true, decisionUnavailable: false, dispatched: true, hasReceipt: true },
    )).toBe('intercepted');
    expect(classifyFastPathTimingOutcome(
      { reply: 'Not on this screen', terminalStatus: 'missing' },
      { decisionStarted: true, decisionUnavailable: false, dispatched: false, hasReceipt: false },
    )).toBe('intercepted_no_exec');
    expect(classifyFastPathTimingOutcome(
      undefined,
      { decisionStarted: true, decisionUnavailable: false, dispatched: false, hasReceipt: false },
    )).toBe('pi_handoff');
    expect(classifyFastPathTimingOutcome(
      undefined,
      { decisionStarted: true, decisionUnavailable: true, dispatched: false, hasReceipt: false },
    )).toBe('unavailable');
    expect(classifyFastPathTimingOutcome(
      { reply: 'Opened, not verified', terminalStatus: 'unverified' },
      { decisionStarted: true, decisionUnavailable: false, dispatched: true, hasReceipt: false },
    )).toBe('unknown');
    expect(classifyFastPathTimingOutcome(
      { reply: 'Command failed without receipt', terminalStatus: 'failed' },
      { decisionStarted: true, decisionUnavailable: false, dispatched: true, hasReceipt: false },
    )).toBe('unknown');
    expect(classifyFastPathTimingOutcome(
      { reply: 'Unavailable before dispatch', terminalStatus: 'failed' },
      { decisionStarted: true, decisionUnavailable: false, dispatched: false, hasReceipt: false },
    )).toBe('unavailable');

    const sent: Record<string, unknown>[] = [];
    const tracker = createWindowsVoiceControlTiming({
      enabled: true,
      now: () => 500,
      sendClient: (event) => sent.push(event),
      log: createLogger({ ...config, logLevel: 'fatal' }),
    });
    tracker.negotiate(1, true);
    tracker.recordDelta('item-a', 400);
    const abandoned = tracker.beginAttempt('item-a');
    abandoned.abandon();
    expect(sent).toHaveLength(0);

    const active = tracker.beginAttempt('item-a');
    active.hooks.onDecisionStart?.(450);
    tracker.supersedeActive('item-a');
    expect(sent).toHaveLength(0);
    tracker.supersedeActive('item-b');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.outcome).toBe('superseded');
  });
});

describe('P0 #2581 side-effect-free incremental prep and conservative quiet wait', () => {
  it('only shortens quiet wait when safe and never cuts off trailing qualifiers', () => {
    // Opt-in disabled -> always default quiet wait.
    expect(computeDelegatedQuietWaitMs(false, {
      text: 'Stop',
      revision: 1,
      hasWindowsOrigin: true,
      continuousScrollActive: true,
    })).toEqual({ waitMs: VOICE_TURN_QUIET_MS, shortened: false, reason: 'default' });

    // Standalone EN/DA stop during active continuous scroll -> 250ms.
    for (const stopPhrase of ['Stop', 'stop scrolling', 'Hold op', 'Stop nu.']) {
      expect(computeDelegatedQuietWaitMs(true, {
        text: stopPhrase,
        revision: 1,
        hasWindowsOrigin: true,
        continuousScrollActive: true,
      })).toEqual({ waitMs: VOICE_WINDOWS_STOP_QUIET_MS, shortened: true, reason: 'active_scroll_stop' });
    }

    // Without active continuous scroll, "Stop" does NOT shorten.
    expect(computeDelegatedQuietWaitMs(true, {
      text: 'Stop',
      revision: 1,
      hasWindowsOrigin: true,
      continuousScrollActive: false,
    }).waitMs).toBe(VOICE_TURN_QUIET_MS);

    // Stop with trailing words stays at default so nothing is swallowed.
    expect(computeDelegatedQuietWaitMs(true, {
      text: 'Stop and open settings',
      revision: 2,
      hasWindowsOrigin: true,
      continuousScrollActive: true,
    }).waitMs).toBe(VOICE_TURN_QUIET_MS);

    // Short open-ended commands keep full 1500ms so trailing qualifiers ("in a new tab", "slowly") survive.
    for (const openEnded of ['Open dr.dk.', 'Åbn tv2.dk.', 'Scroll down.', 'Go to notes.']) {
      expect(computeDelegatedQuietWaitMs(true, {
        text: openEnded,
        revision: 1,
        hasWindowsOrigin: true,
        continuousScrollActive: false,
      }).waitMs).toBe(VOICE_TURN_QUIET_MS);
    }

    // Trailing connectors, ellipsis, or unbalanced quotes/parens keep full 1500ms.
    for (const incomplete of [
      'Add Usage widget to Home and.',
      'Add Usage widget to Home...',
      'Type "hello world in the box.',
      'Switch to the Home (draft page.',
    ]) {
      expect(computeDelegatedQuietWaitMs(true, {
        text: incomplete,
        revision: 1,
        hasWindowsOrigin: true,
        continuousScrollActive: false,
      }).waitMs).toBe(VOICE_TURN_QUIET_MS);
    }

    // Complete closed terminal-punctuated utterance safely shortens to 850ms.
    expect(computeDelegatedQuietWaitMs(true, {
      text: 'Add Usage widget to Home layout draft.',
      revision: 2,
      hasWindowsOrigin: true,
      continuousScrollActive: false,
    })).toEqual({
      waitMs: VOICE_WINDOWS_SAFE_QUIET_MS,
      shortened: true,
      reason: 'complete_terminal_utterance',
    });
  });

  it('precomputes targets once per utterance and invalidates on delta, grant, context revision, or visual source changes', async () => {
    const listTasks = vi.fn(async () => [{ id: 'task-1' }]);
    const app = buildApp(config, createLogger({ ...config, logLevel: 'fatal' }), {
      conversationStore: createTestStore(),
      toolCallStore: createSilentToolCallStore(),
      modules: [{
        id: 'prep-test-tools',
        tools: [
          workspaceCommandTool,
          {
            name: 'pause_task',
            description: 'Pause task',
            inputSchema: { type: 'object', properties: {} },
            reflexSafe: true,
            execute: async () => ({}),
          },
        ],
        registerRoutes: async () => {},
      }],
    });
    await app.ready();
    (app as unknown as { taskStore: { list: typeof listTasks } }).taskStore = { list: listTasks };
    cleanups.push(async () => { await app.close(); });

    const owner = config.auth.ownerObjectId;
    const { clientId } = registerDesktopSession(app.workspaceCommands, owner);
    const origin: WindowsTurnOrigin = {
      clientId,
      ownerId: owner,
      surface: 'browser',
      tabId: 'web-11111111-1111-4111-8111-111111111111',
      grant: '22222222-2222-4222-8222-222222222222',
    };
    const fakeRequest = {
      server: app,
      principal: { objectId: owner, tenantId: config.auth.tenantId, displayName: 'Dan' },
    } as unknown as Parameters<typeof createWindowsVoiceIncrementalPrep>[0]['request'];

    const prep = createWindowsVoiceIncrementalPrep({ enabled: true, request: fakeRequest });

    prep.onDelta({
      groupId: 'grp-1',
      text: 'Open settings',
      revision: 1,
      origin,
      contextRevision: 1,
      visualSource: undefined,
    });
    const firstTargets = await prep.takeTargets({
      groupId: 'grp-1',
      text: 'Open settings',
      revision: 1,
      origin,
      contextRevision: 1,
      visualSource: undefined,
      signal: new AbortController().signal,
    });
    expect(firstTargets && firstTargets.length > 0).toBe(true);
    expect(listTasks).toHaveBeenCalledTimes(1);

    // Subsequent delta on same group reuses cached taskIds without a second taskStore query.
    prep.onDelta({
      groupId: 'grp-1',
      text: 'Open settings now',
      revision: 2,
      origin,
      contextRevision: 1,
      visualSource: undefined,
    });
    // Grant change invalidates prepared targets.
    const mismatchedGrant = await prep.takeTargets({
      groupId: 'grp-1',
      text: 'Open settings now',
      revision: 2,
      origin: { ...origin, grant: '33333333-3333-4333-8333-333333333333' },
      contextRevision: 1,
      visualSource: undefined,
      signal: new AbortController().signal,
    });
    expect(mismatchedGrant).toBeUndefined();
    expect(listTasks).toHaveBeenCalledTimes(1);

    // Explicit invalidation on context_revision / visual_source drops cached prep immediately.
    prep.onDelta({
      groupId: 'grp-1',
      text: 'Open settings now',
      revision: 3,
      origin,
      contextRevision: 2,
      visualSource: 'screen',
    });
    prep.invalidate('visual_source');
    const afterInvalidation = await prep.takeTargets({
      groupId: 'grp-1',
      text: 'Open settings now',
      revision: 3,
      origin,
      contextRevision: 2,
      visualSource: 'screen',
      signal: new AbortController().signal,
    });
    expect(afterInvalidation).toBeUndefined();
  });
});

describe('P0 #2581 Windows Voice relay integration', () => {
  it('negotiates timingVersion: 1 without forwarding to Foundry, runs single Decision call, and emits ID-free timing', async () => {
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
      windowsIncrementalPrepEnabled: true,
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

    // Initial Windows audio append carries timingVersion: 1.
    harness.client.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    harness.client.send(JSON.stringify({
      type: 'jarvis.voice.input_audio.append',
      audio: LOUD_AUDIO,
      windowsOrigin: { sessionId, surface: 'desktop' },
      timingVersion: 1,
    }));
    await until(() => harness.upstreamEvents.some((e) => e.type === 'session.input_audio.append'), 'forwarded audio');

    // timingVersion must NEVER be forwarded to Foundry.
    const forwardedAudio = harness.upstreamEvents.find((e) => e.type === 'session.input_audio.append');
    expect(forwardedAudio).toEqual({ type: 'session.input_audio.append', audio: LOUD_AUDIO });

    // Send 3 deltas — Decision must NOT run speculatively on deltas (single paid budget).
    harness.upstream.send(JSON.stringify({ type: 'session.input_transcript.delta', event_id: 'itm-1', delta: 'Go to ', start_ms: 0, end_ms: 100 }));
    await sleep(50);
    harness.upstream.send(JSON.stringify({ type: 'session.input_transcript.delta', event_id: 'itm-2', delta: 'the Calendar ', start_ms: 100, end_ms: 200 }));
    await sleep(50);
    harness.upstream.send(JSON.stringify({ type: 'session.input_transcript.delta', event_id: 'itm-3', delta: 'page now.', start_ms: 200, end_ms: 300 }));
    await sleep(50);
    expect(classifyCalls).toBe(0);

    // Delegate the turn and verify shortened safe quiet wait (850ms) fires before default 1500ms.
    harness.upstream.send(JSON.stringify({
      type: 'session.delegation.created',
      event_id: 'del-ev-1',
      offset_ms: 350,
      delegation: { id: 'del-1', target: 'client' },
    }));
    await sleep(VOICE_WINDOWS_SAFE_QUIET_MS + 200);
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
      outcome: 'intercepted',
    });
    expect(typeof timingEvent?.deltaToDecisionMs).toBe('number');
    expect((timingEvent?.decisionMs as number) >= 0).toBe(true);
    expect((timingEvent?.decisionToDispatchMs as number) >= 0).toBe(true);
    expect((timingEvent?.dispatchToReceiptMs as number) >= 0).toBe(true);

    // Server log must be ID-free and payload-free.
    const timingLogLine = logs.find((line) => line.includes('voice.control_timing'));
    expect(timingLogLine).toBeDefined();
    expect(timingLogLine).not.toContain(expectedItemId);
    expect(timingLogLine).not.toContain('itm-1');
    expect(timingLogLine).not.toContain('del-1');
    expect(timingLogLine).not.toContain(sessionId);
    expect(timingLogLine).not.toContain('Calendar');
  });

  it('tolerates older Windows clients without timingVersion and never sends jarvis.voice.control_timing', async () => {
    const reflexClassifier: ReflexClassifier = {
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
    const harness = await startWindowsVoiceRelay({
      windowsControlTimingEnabled: true,
      windowsIncrementalPrepEnabled: false,
      reflexClassifier,
    });
    const { sessionId } = registerDesktopSession(harness.broker, harness.owner, {
      onCommand: (command) => {
        setImmediate(() => {
          harness.broker.acknowledge(harness.owner, sessionId, command.commandId, true);
        });
      },
    });

    // Legacy client sends no timingVersion.
    harness.client.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    harness.client.send(JSON.stringify({
      type: 'jarvis.voice.input_audio.append',
      audio: LOUD_AUDIO,
      windowsOrigin: { sessionId, surface: 'desktop' },
    }));
    await until(() => harness.upstreamEvents.some((e) => e.type === 'session.input_audio.append'), 'legacy audio');
    harness.upstream.send(JSON.stringify({ type: 'session.input_transcript.delta', event_id: 'legacy-1', delta: 'Open Calendar', start_ms: 0, end_ms: 100 }));
    harness.upstream.send(JSON.stringify({
      type: 'session.delegation.created',
      event_id: 'del-ev-legacy',
      offset_ms: 150,
      delegation: { id: 'del-legacy', target: 'client' },
    }));
    await sleep(VOICE_TURN_QUIET_MS + 200);
    await until(() => harness.upstreamEvents.some((e) => e.type === 'session.commentary.append'), 'legacy commentary');

    expect(harness.received.some((e) => e.type === 'jarvis.voice.control_timing')).toBe(false);
    expect(harness.piTurns).toHaveLength(0);
  });

  it('stops active continuous scroll promptly without swallowing trailing words from a later delta', async () => {
    const tabId = 'web-11111111-1111-4111-8111-111111111111';
    const grant = '44444444-4444-4444-8444-444444444444';
    const browserActs: Array<Record<string, unknown>> = [];
    const reflexClassifier: ReflexClassifier = {
      classify: async (text, targets) => {
        const stopTarget = targets.find((t) => t.choice === 'browser_shared_scroll_stop');
        if (text.trim().toLowerCase() === 'stop' && stopTarget) {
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
      windowsIncrementalPrepEnabled: true,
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

    // Seed active continuous scroll state for this shared tab.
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

    harness.client.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    harness.client.send(JSON.stringify({
      type: 'jarvis.voice.input_audio.append',
      audio: LOUD_AUDIO,
      windowsOrigin: { sessionId, surface: 'browser', tabId },
      windowsTabGrant: grant,
      timingVersion: 1,
    }));
    await until(() => harness.upstreamEvents.some((e) => e.type === 'session.input_audio.append'), 'scroll audio');

    // Case 1: standalone "Stop" while continuous scroll is active finishes within shortened 250ms quiet wait.
    harness.upstream.send(JSON.stringify({ type: 'session.input_transcript.delta', event_id: 'itm-scroll', delta: 'Stop', start_ms: 0, end_ms: 100 }));
    harness.upstream.send(JSON.stringify({
      type: 'session.delegation.created',
      event_id: 'del-ev-scroll',
      offset_ms: 150,
      delegation: { id: 'del-scroll', target: 'client' },
    }));
    await sleep(VOICE_WINDOWS_STOP_QUIET_MS + 100);
    await until(() => browserActs.length === 1 && harness.received.some((e) => e.type === 'jarvis.voice.control_timing'), 'shortened scroll stop');

    expect(browserActs).toEqual([{ tabId, snapshotId: 'snap-scroll-1', action: 'scroll', mode: 'stop' }]);
    expect(harness.piTurns).toHaveLength(0);
    const stopDelta = harness.received.find((e) => e.type === 'jarvis.voice.input_transcript.delta');
    expect(harness.received.find((e) => e.type === 'jarvis.voice.control_timing')).toMatchObject({
      itemId: String(stopDelta?.itemId ?? ''),
      revision: 1,
      outcome: 'intercepted',
    });

    // Case 2: if a trailing continuation arrives within the 250ms stop window, quiet wait resets to full 1500ms
    // and the trailing words are never cut off or swallowed.
    harness.broker.recordWindowsBrowserScrollAct(seededOrigin, tabId, {
      mode: 'continuous',
      direction: 'down',
      scrollState: 'running',
    });
    harness.upstream.send(JSON.stringify({ type: 'session.input_transcript.delta', event_id: 'itm-scroll-2', delta: 'Stop', start_ms: 500, end_ms: 600 }));
    harness.upstream.send(JSON.stringify({
      type: 'session.delegation.created',
      event_id: 'del-ev-scroll-2',
      offset_ms: 650,
      delegation: { id: 'del-scroll-2', target: 'client' },
    }));
    await sleep(100);
    expect(browserActs).toHaveLength(1);
    harness.upstream.send(JSON.stringify({
      type: 'session.input_transcript.delta',
      event_id: 'itm-scroll-2b',
      delta: ' and explain this article',
      start_ms: 600,
      end_ms: 900,
    }));
    await sleep(VOICE_WINDOWS_STOP_QUIET_MS + 200);
    // Must still be waiting (not cut off prematurely at 250ms).
    expect(harness.piTurns).toHaveLength(0);
    await sleep(VOICE_TURN_QUIET_MS);
    await until(() => harness.piTurns.length === 1, 'trailing words reach PI');
    expect(harness.piTurns[0]).toContain('Stop and explain this article');
  });

  it('defaults both P0 opt-in config flags to false and supports explicit opt-in', () => {
    const defaults = loadConfig({});
    expect(defaults.voiceControlTimingEnabled).toBe(false);
    expect(defaults.voiceIncrementalPrepEnabled).toBe(false);
    const optedIn = loadConfig({
      JARVIS_VOICE_CONTROL_TIMING_ENABLED: 'true',
      JARVIS_VOICE_INCREMENTAL_PREP_ENABLED: 'true',
    });
    expect(optedIn.voiceControlTimingEnabled).toBe(true);
    expect(optedIn.voiceIncrementalPrepEnabled).toBe(true);
  });
});
