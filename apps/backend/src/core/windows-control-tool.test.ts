import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import type { FastifyRequest } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceCommand, WorkspaceSnapshot } from '@jarvis/contracts';
import { buildApp } from '../app.js';
import { createPiAuth } from '../auth/pi-credential.js';
import { loadConfig } from '../config.js';
import { createLogger } from '../logging.js';
import { createJevPcActPlanner, newDocumentWrite, writeRequest, type PcActPlanner, type PcActStop, type PcActVisionModel } from '../pc/pc-act.js';
import { createPcModule, pcNotOriginComputer, pcTurn } from '../pc/pc-tools.js';
import { offlineOwner, requested, step as ownerStep } from '../pc/owner-plan.testkit.js';
import type { OwnerResponse } from '../pc/owner-plan.js';
import type { PcPointModel } from '../pc/vision-act.js';
import { FakePc, snapshotIdFor, type PaintedWindow } from '../pi/conformance/groups/pc-fake.testkit.js';
import { isSameApp } from './app-launch.js';
import { createPiVoiceTurns, type PiVoiceTurn, type PiVoiceTurnLog } from '../voice/pi-voice.js';
import { VOICE_TOOL_ASK_JARVIS, VOICE_TOOL_CONTROL_WINDOWS } from '../voice/tool-contract.js';
import { createVoiceToolExecutor, type VoiceToolHost } from '../voice/tool-execution.js';
import { handOffToPi } from '../voice/tool-policy.js';
import { createBrowserAgent, createBrowserAgentModule, createJevBrowserPlanner } from './browser-agent.js';
import type { ConversationAgent, ConversationAgentInput } from './chat-agent.js';
import { createConversationModule } from './conversation.js';
import type { ConversationMessage, ConversationStore } from './conversation-store.js';
import { createDecisionResolver, microsoftDecisionDeployment } from './decision-provider.js';
import { coreModule } from './index.js';
import { changesNoText, keySequencesFor } from './keyboard-actions.js';
import { createJevReflexClassifier, pcAppTerminal, startWindowsVoiceFastPath, type ReflexClassifier } from './reflex.js';
import type { ToolCallRecord, ToolCallStore } from './tool-calls.js';
import type { RegisteredTool } from './tool-registry.js';
import { toolCancel, windowsTurn, type WindowsTurnOrigin } from './windows-origin.js';
import { controlWindowsTool } from './windows-control-tool.js';

const baseConfig = loadConfig({
  AZURE_TENANT_ID: '11111111-1111-4111-8111-111111111111',
  AZURE_CLIENT_ID: '22222222-2222-4222-8222-222222222222',
  AZURE_OWNER_OBJECT_ID: '33333333-3333-4333-8333-333333333333',
  JARVIS_REQUIRED_SCOPES: 'Jarvis.Access',
});

const OWNER_ZONE = 'Europe/Copenhagen';

function noul(value: number) {
  return { type: 'noul' as const, noul: value };
}

function choice(selected: string, confidence = 0.98) {
  return { type: 'choice' as const, choice: selected, confidence };
}

function makeDecisionResponse(
  body: { questions?: Record<string, { type?: string; criteria?: Record<string, string> }> },
  overrides: Record<string, unknown>,
): Record<string, unknown> {
  const answers: Record<string, unknown> = {
    addressed: noul(0.99),
    intent: choice('action', 0.98),
    target: choice('main_agent', 0.98),
    needs_confirmation: noul(0.02),
    whole_request: noul(0.99),
  };
  for (const [key, q] of Object.entries(body.questions ?? {})) {
    if (key in answers) continue;
    if (q.type === 'noul') {
      answers[key] = noul(key === 'win_app_single_action' ? 0.98 : 0.02);
    } else if (q.criteria) {
      const fallback = 'none' in q.criteria
        ? 'none'
        : 'unspecified' in q.criteria
          ? 'unspecified'
          : Object.keys(q.criteria)[0]!;
      answers[key] = choice(fallback, 0.95);
    }
  }
  return { answers: { ...answers, ...overrides } };
}

describe('Chat direct-to-PI routing and explicit control_windows tool (#2600)', () => {
  const apps: Array<ReturnType<typeof buildApp>> = [];
  let messageSeq = 900_000;
  // What an answered turn still owes PI is kept per owner and session for the whole process.
  let sessionSeq = 1_000;

  const closeApps = async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  };
  afterEach(closeApps);

  function createHarness(options: {
    readonly onDecision?: (body: { text?: string; questions?: Record<string, { type?: string; criteria?: Record<string, string> }> }) => Response | Promise<Response>;
    readonly piStream: (
      input: ConversationAgentInput,
      helpers: {
        readonly callTool: (
          name: string,
          payload: Record<string, unknown>,
          overrides?: {
            readonly messageId?: string; readonly piHeader?: string | null; readonly useOwnerToken?: boolean;
            readonly signal?: AbortSignal;
          },
        ) => Promise<{ statusCode: number; body: Record<string, unknown> }>;
        readonly getHistory: () => readonly ConversationMessage[];
        /** The turn's own signal. Real PI tool calls carry it (pi/activation.ts grant, pi/mcp.ts inject). */
        readonly turnSignal: AbortSignal;
      },
    ) => AsyncGenerator<string>;
    readonly extraTools?: readonly RegisteredTool[];
    readonly onWorkspaceCommand?: (cmd: WorkspaceCommand, ack: () => void, disconnect: () => void) => void;
    readonly onBrowserFrame?: (frame: Record<string, unknown>) => unknown;
    readonly onBrowserDecide?: () => Promise<Record<string, unknown>>;
    readonly reflexClassifier?: ReflexClassifier;
    /** Receives the sanitised log records, one JSON line each. */
    readonly onLog?: (line: string) => void;
  }) {
    const owner = baseConfig.auth.ownerObjectId;
    const piAuth = createPiAuth(baseConfig.auth.tenantId, 'C'.repeat(43));
    const messages: ConversationMessage[] = [];
    const auditRows: ToolCallRecord[] = [];
    const piInputs: ConversationAgentInput[] = [];
    const workspaceDispatches: WorkspaceCommand[] = [];
    const browserDispatches: Array<Record<string, unknown>> = [];
    let decisionCalls = 0;
    const sessionId = String(++sessionSeq);

    const store = {
      getSession: async (id: string) => ({ id, channel: 'chat', language: 'en', startedAt: new Date(), endedAt: null }),
      addMessage: async (input: { sessionId: string; role: 'dan' | 'jarvis'; text: string; model: string | null; replyToTurnId?: string }) => {
        const msg: ConversationMessage = {
          id: String(++messageSeq),
          sessionId: input.sessionId,
          role: input.role,
          text: input.text,
          model: input.model,
          at: new Date(),
          ...(input.replyToTurnId ? { replyToTurnId: input.replyToTurnId } : {}),
        };
        messages.push(msg);
        return msg;
      },
      getHistory: async () => ({ messages: [...messages] }),
      getDanMessagesAfter: async () => [],
      readRecentUserMessages: async () => [],
    } as unknown as ConversationStore;

    const reflexClassifier: ReflexClassifier = options.reflexClassifier ?? createJevReflexClassifier(
      async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
      (async (_url: unknown, init?: RequestInit) => {
        decisionCalls += 1;
        const parsed = JSON.parse(String(init?.body)) as { text?: string; questions?: Record<string, { type?: string; criteria?: Record<string, string> }> };
        if (!options.onDecision) {
          throw new Error('Decision provider should not have been called');
        }
        return options.onDecision(parsed);
      }) as typeof fetch,
    );

    const browserAgent = createBrowserAgent(
      {
        decide: vi.fn(async () => (
          options.onBrowserDecide
            ? (await options.onBrowserDecide()) as { operation: 'done'; confidence: number }
            : { operation: 'done' as const, confidence: 1 }
        )),
      },
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' as const }) },
    );

    const appBox: { current?: ReturnType<typeof buildApp> } = {};
    const piAgent: ConversationAgent = {
      async *stream(input, _authorization, turnSignal) {
        piInputs.push(input);
        const callTool = async (
          name: string,
          payload: Record<string, unknown>,
          overrides?: {
            readonly messageId?: string; readonly piHeader?: string | null; readonly useOwnerToken?: boolean;
            readonly signal?: AbortSignal;
          },
        ) => {
          const headers: Record<string, string> = {
            authorization: overrides?.useOwnerToken ? 'Bearer a.b.c' : `Bearer ${piAuth.dispatch.token}`,
            'content-type': 'application/json',
          };
          if (overrides?.piHeader !== null) {
            headers['x-jarvis-pi'] = overrides?.piHeader ?? 'turn';
          }
          const msgId = overrides?.messageId ?? input.messageId;
          if (msgId) headers['x-jarvis-message-id'] = msgId;
          // As the PI door does: inject alone cannot deliver a cancel once the route has read the body.
          // `async`, because inject only dispatches when awaited.
          const res = await toolCancel.run(overrides?.signal, async () => appBox.current!.inject({
            method: 'POST',
            url: `/tools/${name}`,
            headers,
            payload,
            ...(overrides?.signal ? { signal: overrides.signal } : {}),
          }));
          return { statusCode: res.statusCode, body: res.json() as Record<string, unknown> };
        };
        yield* options.piStream(input, { callTool, getHistory: () => [...messages], turnSignal });
      },
    };

    const logger = options.onLog
      ? createLogger({ logLevel: 'info' }, undefined, new Writable({
        write(chunk: Buffer, _encoding, done) { options.onLog!(chunk.toString()); done(); },
      }))
      : createLogger({ ...baseConfig, logLevel: 'silent' } as unknown as typeof baseConfig);
    const app = buildApp(baseConfig, logger, {
      modules: [
        coreModule,
        createConversationModule(),
        createBrowserAgentModule(browserAgent),
        ...(options.extraTools?.length
          ? [{ id: 'test-extra', tools: [...options.extraTools], registerRoutes: async () => {} }]
          : []),
      ],
      auth: async () => ({ objectId: owner, tenantId: baseConfig.auth.tenantId, displayName: 'Dan' }),
      piAuth,
      conversationStore: store,
      piAgent,
      reflexClassifier,
      ownerTimeZone: OWNER_ZONE,
      toolCallStore: { record: async (row: ToolCallRecord) => { auditRows.push(row); } } as unknown as ToolCallStore,
    });
    appBox.current = app;
    apps.push(app);

    const lease = randomUUID();
    const tabId = `web-${randomUUID()}`;
    const grant = randomUUID();
    const conn = app.workspaceCommands.connect(owner, (event, data) => {
      if (event === 'workspace-command' && data && typeof data === 'object' && 'command' in data) {
        const cmd = (data as { command: WorkspaceCommand }).command;
        workspaceDispatches.push(cmd);
        const ack = () => app.workspaceCommands.acknowledge(owner, conn.sessionId, cmd.commandId, true);
        if (options.onWorkspaceCommand) {
          setImmediate(() => options.onWorkspaceCommand!(cmd, ack, () => conn.close()));
        } else {
          setImmediate(ack);
        }
      }
      return true;
    }, false, lease);
    app.workspaceCommands.windowsBrowser.connect(owner, conn.sessionId, (frame) => {
      if (frame.kind !== 'cancel') {
        const recordFrame = frame as unknown as Record<string, unknown>;
        browserDispatches.push(recordFrame);
        setImmediate(() =>
          app.workspaceCommands.windowsBrowser.receipt(
            owner,
            conn.sessionId,
            frame.id,
            frame.tabId,
            true,
            options.onBrowserFrame
              ? options.onBrowserFrame(recordFrame)
              : frame.kind === 'open'
                ? { tabId: frame.tabId }
                : frame.kind === 'act'
                  ? { acted: true, action: frame.input.action }
                  : {
                      tabId: frame.tabId,
                      snapshotId: randomUUID(),
                      title: 'YouTube',
                      url: 'https://www.youtube.com/',
                      elements: [{ index: 0, role: 'link', name: 'Home', value: '' }],
                    },
          ),
        );
      }
      return true;
    });

    const publishV2Snapshot = (overrides?: Partial<WorkspaceSnapshot>) => {
      const updated = app.workspaceCommands.updateSnapshot(
        owner,
        conn.sessionId,
        {
          device: { kind: 'desktop' },
          view: { page: 'home' },
          windows: [{ viewId: tabId, title: 'Home', state: 'open' }],
          contextPanelOpen: false,
          controlContext: {
            version: 2,
            revision: 'rev-home-1',
            surface: 'home',
            targets: [
              {
                ref: 'sw_focus',
                label: 'Focus mode',
                actions: ['enable', 'disable'],
                checked: false,
              },
            ],
            recent: [],
          },
          ...overrides,
        } as WorkspaceSnapshot,
        lease,
      );
      expect(updated).toBe(true);
    };

    const sendChat = async (
      text: string,
      opts?: {
        readonly windows?: boolean;
        readonly sharedTab?: boolean;
        readonly overrideGrant?: string;
        readonly sessionId?: string;
      },
    ) => {
      const useWindows = opts?.windows ?? true;
      const body: Record<string, unknown> = { text };
      if (useWindows) {
        body.windowsOrigin = {
          sessionId: conn.sessionId,
          surface: opts?.sharedTab ? 'browser' : 'desktop',
          ...(opts?.sharedTab ? { tabId } : {}),
        };
        if (opts?.sharedTab) {
          body.sharedScreenContext = {
            screenDescription: 'Shared DR.dk tab',
            windowsTab: { id: tabId, grant: opts.overrideGrant ?? grant },
          };
        }
      }
      return app.inject({
        method: 'POST',
        url: `/conversation/sessions/${opts?.sessionId ?? sessionId}/turns`,
        headers: { authorization: 'Bearer a.b.c' },
        payload: body,
      });
    };

    return {
      app,
      conn,
      lease,
      tabId,
      grant,
      owner,
      sessionId,
      piToken: piAuth.dispatch.token,
      messages,
      auditRows,
      piInputs,
      workspaceDispatches,
      browserDispatches,
      getDecisionCalls: () => decisionCalls,
      publishV2Snapshot,
      sendChat,
    };
  }

  it('routes ordinary Chat on Windows and non-Windows directly to PI (0 Decision calls) while preserving device context, ordinary PI tools, and approvals', async () => {
    const weatherCalls: Array<Record<string, unknown>> = [];
    const approvalCalls: Array<Record<string, unknown>> = [];
    const weatherTool: RegisteredTool = {
      name: 'weather',
      moduleId: 'core',
      description: 'Check weather',
      inputSchema: { type: 'object', properties: { city: { type: 'string' }, report: { type: 'boolean' } } },
      execute: async (input) => {
        weatherCalls.push(input as Record<string, unknown>);
        return { summary: '14 C and clear' };
      },
    };
    const sendNoteTool: RegisteredTool = {
      name: 'send_draft',
      moduleId: 'comms',
      description: 'Approval-gated draft send',
      inputSchema: { type: 'object', properties: { confirmed: { type: 'boolean' } } },
      execute: async (input) => {
        approvalCalls.push(input as Record<string, unknown>);
        const confirmed = (input as { confirmed?: boolean }).confirmed === true;
        return confirmed ? { ok: true, sent: true } : { ok: false, needsApproval: true };
      },
    };

    const toolResults: Array<Record<string, unknown>> = [];
    const h = createHarness({
      extraTools: [weatherTool, sendNoteTool],
      async *piStream(input, { callTool }) {
        const w = await callTool('weather', { city: 'Copenhagen', report: false });
        toolResults.push(w.body);
        const a = await callTool('send_draft', { confirmed: false });
        toolResults.push(a.body);
        yield `Answered directly for ${input.text}`;
      },
    });
    h.publishV2Snapshot();

    // 1. Ordinary Windows Chat with shared browser tab -> 0 Decision calls, 1 PI call, full context & tools preserved.
    const winRes = await h.sendChat('What is the weather in Copenhagen?', { windows: true, sharedTab: true });
    expect(winRes.statusCode).toBe(200);
    expect(h.getDecisionCalls()).toBe(0);
    expect(h.piInputs).toHaveLength(1);
    expect(h.piInputs[0]).toMatchObject({
      windowsSurface: 'browser',
      windowsTabShared: true,
    });
    expect(h.piInputs[0]?.windowsScreen).toBeTruthy();
    expect(weatherCalls).toHaveLength(1);
    expect(approvalCalls).toEqual([{ confirmed: false }]);
    expect(toolResults[1]).toMatchObject({ outcome: 'ok', result: { ok: false, needsApproval: true } });

    // 2. Ordinary non-Windows (iPhone) Chat -> 0 Decision calls, 1 more PI call, no Windows surface.
    const phoneRes = await h.sendChat('Summarize my afternoon', { windows: false });
    expect(phoneRes.statusCode).toBe(200);
    expect(h.getDecisionCalls()).toBe(0);
    expect(h.piInputs).toHaveLength(2);
    expect(h.piInputs[1]?.windowsSurface).toBeUndefined();
    expect(h.workspaceDispatches).toHaveLength(0);
  });

  it('executes bound Windows v2 Home control via explicit control_windows once, replays duplicates without re-dispatching, and fails closed on non-Windows/unbound/wake', async () => {
    const controlCalls: Array<Record<string, unknown>> = [];
    const h = createHarness({
      onDecision: (body) =>
        new Response(
          JSON.stringify(
            makeDecisionResponse(body, {
              target: choice('main_agent', 0.99),
              win_app_route: choice('control', 0.99),
              win_app_control_target: choice('t_0', 0.99),
              win_app_control_action: choice('enable', 0.99),
            }),
          ),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      async *piStream(input, { callTool }) {
        const first = await callTool('control_windows', { request: input.text });
        controlCalls.push(first.body);
        if (input.windowsSurface) {
          // Simulate duplicate PI retry on the same messageId: must replay without calling Decision or dispatching again.
          const duplicate = await callTool('control_windows', { request: input.text });
          controlCalls.push(duplicate.body);
        }
        yield 'Handled.';
      },
    });
    h.publishV2Snapshot();

    // 1. Bound Windows desktop v2 Home turn -> Decision=1, dispatch=1; duplicate call replays with alreadyExecuted: true.
    const winRes = await h.sendChat('Turn on Focus mode', { windows: true, sharedTab: false });
    expect(winRes.statusCode).toBe(200);
    expect(h.getDecisionCalls()).toBe(1);
    expect(controlCalls[0]).toMatchObject({
      tool: 'control_windows',
      outcome: 'ok',
      result: expect.objectContaining({ ok: true, status: 'completed', dispatched: true }),
    });
    expect(h.workspaceDispatches).toHaveLength(1);
    expect(h.workspaceDispatches[0]).toMatchObject({
      operation: 'control',
      ref: 'sw_focus',
      action: 'enable',
    });
    expect(controlCalls[1]).toMatchObject({
      tool: 'control_windows',
      outcome: 'ok',
      result: expect.objectContaining({ ok: true, dispatched: false, alreadyExecuted: true }),
    });
    // Audit row must redact raw user text.
    const controlAudit = h.auditRows.find((r) => r.tool === 'control_windows');
    expect(controlAudit?.arguments).toEqual({ redacted: true });
    expect(JSON.stringify(controlAudit)).not.toContain('Turn on Focus mode');

    // 2. Non-Windows Chat turn -> fail-closed refusal, Decision still 1 (+0), dispatches still 1 (+0).
    const nonWinRes = await h.sendChat('Turn on Focus mode', { windows: false });
    expect(nonWinRes.statusCode).toBe(200);
    expect(h.getDecisionCalls()).toBe(1);
    expect(h.workspaceDispatches).toHaveLength(1);
    expect(controlCalls[2]).toMatchObject({
      tool: 'control_windows',
      outcome: 'refused',
      result: { refused: expect.stringMatching(/authenticated connected Windows session/u) },
    });

    // 3. Wake refusal contract declared on controlWindowsTool.
    expect(controlWindowsTool.wakeRefusal?.()).toMatch(/authenticated interactive Windows conversation/u);
  });

  describe('Voice binding through PI MCP to the real Windows tools (#2611)', () => {
    async function voiceHarness(
      onDecision?: Parameters<typeof createHarness>[0]['onDecision'],
      extra?: Pick<Parameters<typeof createHarness>[0], 'reflexClassifier' | 'onWorkspaceCommand'>,
    ) {
      const h = createHarness({
        ...(onDecision ? { onDecision } : {}),
        ...extra,
        async *piStream() { yield 'unused'; },
      });
      // The request a Voice connection authenticated with: the real authentication hook ran on it.
      let authenticated: FastifyRequest | undefined;
      h.app.get('/voice-binding-test', async (request) => { authenticated = request; return { ok: true }; });
      const res = await h.app.inject({ method: 'GET', url: '/voice-binding-test', headers: { authorization: 'Bearer a.b.c' } });
      expect(res.statusCode).toBe(200);
      expect(authenticated?.principal?.objectId).toBe(h.owner);
      const callTool = async (name: string, messageId: string, payload: Record<string, unknown>) => {
        const res = await h.app.inject({
          method: 'POST',
          url: `/tools/${name}`,
          headers: { authorization: `Bearer ${h.piToken}`, 'content-type': 'application/json', 'x-jarvis-pi': 'turn', 'x-jarvis-message-id': messageId },
          payload,
        });
        return res.json() as Record<string, unknown>;
      };
      const logs: PiVoiceTurnLog[] = [];
      const runVoiceTurn = (turn: { messageId: string; withOwnerRequest: boolean }, body: (windowsScreen: string | undefined) => Promise<void>) => {
        const origin = h.app.workspaceCommands.resolveWindowsOrigin(h.owner, { sessionId: h.conn.sessionId, surface: 'desktop' });
        expect(origin).toBeDefined();
        const windowsScreen = h.app.workspaceCommands.windowsScreen(origin);
        const turns = createPiVoiceTurns({
          agent: {
            async *stream() {
              await body(windowsScreen);
              yield 'Done.';
            },
          },
          signal: new AbortController().signal,
          speak: () => {},
          busy: () => {},
          log: (entry) => { logs.push(entry); },
        });
        return turns.run({
          text: 'voice request', messageId: turn.messageId, sessionId: h.sessionId, startedAt: performance.now(),
          windowsOrigin: origin!,
          ...(windowsScreen ? { windowsScreen } : {}),
          ...(turn.withOwnerRequest ? { windowsOwnerRequest: authenticated! } : {}),
        });
      };
      const runUnboundTurn = (messageId: string, body: () => Promise<void>) => createPiVoiceTurns({
        agent: { async *stream() { await body(); yield 'Done.'; } },
        signal: new AbortController().signal,
        speak: () => {},
        busy: () => {},
        log: () => {},
      }).run({
        text: 'voice request', messageId, sessionId: h.sessionId, startedAt: performance.now(),
        windowsScopeUnbound: { ownerId: h.owner },
      });
      return { h, callTool, logs, runVoiceTurn, runUnboundTurn };
    }

    it('refuses an implicit workspace command on a Windows-scoped Voice turn with no validated origin, but still honours an explicit device', async () => {
      const { h, callTool, runUnboundTurn } = await voiceHarness();
      h.publishV2Snapshot({
        windows: [{ viewId: 'forecast-2', title: 'Hourly', state: 'open', front: true }],
        view: { page: 'home', focusedViewId: 'forecast-2' },
      } as unknown as Partial<WorkspaceSnapshot>);
      const results: Array<Record<string, unknown>> = [];
      await runUnboundTurn('910201', async () => {
        results.push(await callTool('workspace_command', '910201', { commandId: 'implicit-close', operation: 'close', viewId: 'forecast-2' }));
        results.push(await callTool('workspace_command', '910201', { commandId: 'explicit-active', operation: 'close', viewId: 'forecast-2', target: 'active' }));
        results.push(await callTool('workspace_command', '910201', { commandId: 'implicit-home', operation: 'navigate', page: 'home' }));
        results.push(await callTool('workspace_command', '910201', { commandId: 'explicit-desktop', operation: 'close', viewId: 'forecast-2', target: 'desktop' }));
      });
      expect(results.map((r) => r.outcome)).toEqual(['refused', 'refused', 'refused', 'ok']);
      expect(JSON.stringify(results[0])).toMatch(/could not be identified/u);
      expect(h.workspaceDispatches).toEqual([expect.objectContaining({ commandId: 'explicit-desktop', operation: 'close' })]);
    });

    it('never runs an implicit browser command in Chrome when the turn’s Windows app could not be verified', async () => {
      const { h, callTool, runUnboundTurn } = await voiceHarness();
      h.messages.push({ id: '910202', sessionId: h.sessionId, role: 'dan', text: 'voice request', model: null, at: new Date() });
      const results: Array<Record<string, unknown>> = [];
      await runUnboundTurn('910202', async () => {
        results.push(await callTool('browser_do', '910202', { goal: 'Scroll down' }));
        results.push(await callTool('browser_do', '910202', { goal: 'Read this page', mode: 'observe' }));
        results.push(await callTool('browser_do', '910202', { goal: 'Scroll down', surface: 'chrome' }));
      });
      expect(h.browserDispatches).toHaveLength(0);
      expect(results.slice(0, 2).map((r) => r.outcome)).toEqual(['refused', 'refused']);
      for (const result of results.slice(0, 2)) expect(JSON.stringify(result)).toMatch(/could not be identified/u);
      expect(JSON.stringify(results[2])).toMatch(/external browser \(Chrome\)/u);
      expect(JSON.stringify(results[2])).not.toMatch(/could not be identified/u);
    });

    it('lets PI control Windows once with the authenticated Voice request, refuses without it, and revokes the binding when the turn ends', async () => {
      const { h, callTool, logs, runVoiceTurn } = await voiceHarness((body) =>
        new Response(JSON.stringify(makeDecisionResponse(body, {
          target: choice('main_agent', 0.99),
          win_app_route: choice('control', 0.99),
          win_app_control_target: choice('t_0', 0.99),
          win_app_control_action: choice('enable', 0.99),
        })), { status: 200, headers: { 'content-type': 'application/json' } }));
      h.publishV2Snapshot();
      const results: Array<Record<string, unknown>> = [];

      const bound = await runVoiceTurn({ messageId: '910001', withOwnerRequest: true }, async () => {
        results.push(await callTool('control_windows', '910001', { request: 'Turn on Focus mode' }));
        results.push(await callTool('control_windows', '910001', { request: 'Turn on Focus mode' }));
      });
      expect(bound.outcome).toBe('ok');
      expect(results[0]).toMatchObject({ tool: 'control_windows', outcome: 'ok', result: { ok: true, status: 'completed', dispatched: true } });
      expect(results[1]).toMatchObject({ outcome: 'ok', result: { dispatched: false, alreadyExecuted: true } });
      expect(h.workspaceDispatches).toEqual([expect.objectContaining({ operation: 'control', ref: 'sw_focus', action: 'enable' })]);
      expect(h.getDecisionCalls()).toBe(1);
      expect(logs.at(-1)).toMatchObject({ windowsBinding: 'authenticated' });

      // After the turn the binding is gone: the same message id cannot act again, and nothing new is dispatched or classified.
      const afterTurn = await callTool('control_windows', '910001', { request: 'Turn on Focus mode' });
      expect(afterTurn).toMatchObject({ outcome: 'refused' });
      expect(h.workspaceDispatches).toHaveLength(1);
      expect(h.getDecisionCalls()).toBe(1);

      // An origin without the authenticated request never becomes authority.
      let originOnly: Record<string, unknown> | undefined;
      await runVoiceTurn({ messageId: '910002', withOwnerRequest: false }, async () => {
        originOnly = await callTool('control_windows', '910002', { request: 'Turn on Focus mode' });
      });
      expect(originOnly).toMatchObject({ outcome: 'refused', result: { refused: expect.stringMatching(/authenticated connected Windows session/u) } });
      expect(logs.at(-1)).toMatchObject({ windowsBinding: 'origin_only' });
      expect(h.workspaceDispatches).toHaveLength(1);
      expect(h.getDecisionCalls()).toBe(1);
    });

    it('closes exactly the focused visual with workspace_command, leaving the Voice history untouched, and does not infer an unlisted visual is closed', async () => {
      const { h, callTool, runVoiceTurn } = await voiceHarness();
      h.publishV2Snapshot({
        windows: [
          { viewId: 'weather-1', title: 'Weather', state: 'open' },
          { viewId: 'workspace-1', title: 'Workspace', state: 'open' },
        ],
        view: { page: 'home', focusedViewId: 'weather-1' },
      } as Partial<WorkspaceSnapshot>);
      let screen: string | undefined;
      let closed: Record<string, unknown> | undefined;
      await runVoiceTurn({ messageId: '910003', withOwnerRequest: true }, async (windowsScreen) => {
        screen = windowsScreen;
        closed = await callTool('workspace_command', '910003', { commandId: 'close-focused-1', operation: 'close', viewId: 'weather-1' });
      });
      expect(screen).toContain('weather-1');
      expect(screen).toContain('workspace-1');
      expect(closed).toMatchObject({ outcome: 'ok', result: { applied: true, operation: 'close' } });
      expect(h.workspaceDispatches).toEqual([expect.objectContaining({ operation: 'close', viewId: 'weather-1' })]);
      expect(h.messages).toHaveLength(0);
    });

    // The window targets carry what the app reports now, so a contextual "close it" is resolvable (#2611).
    describe.each([
      { name: 'legacy', v2: false },
      { name: 'v2', v2: true },
    ] as const)('live window state in the Decision payload ($name Windows context)', ({ v2, name }) => {
      const windows = [
        { viewId: 'chart-1', title: 'Weather', state: 'open', front: true },
        { viewId: 'chart-2', title: 'Weather', state: 'open', front: true },
      ];
      const publish = (h: Awaited<ReturnType<typeof voiceHarness>>['h'], focusedViewId: string | undefined, list: readonly Record<string, unknown>[] = windows) => {
        h.publishV2Snapshot({
          windows: list,
          view: { page: 'home', ...(focusedViewId ? { focusedViewId } : {}) },
          ...(v2 ? {} : { controlContext: undefined }),
        } as unknown as Partial<WorkspaceSnapshot>);
      };
      const runTurn = async (
        harness: Awaited<ReturnType<typeof voiceHarness>>,
        bodies: string[],
        messageId: string,
      ) => {
        await harness.runVoiceTurn({ messageId, withOwnerRequest: true }, async () => {
          await harness.callTool('control_windows', messageId, { request: 'Please close it again' });
        });
        return bodies.at(-1)!;
      };
      const harnessWith = async (bodies: string[]) => voiceHarness((body) => {
        bodies.push(JSON.stringify(body));
        return new Response(JSON.stringify(makeDecisionResponse(body, {})), { status: 200, headers: { 'content-type': 'application/json' } });
      });

      it(`sends a different Decision payload when only the focused window changes, with no command ids (${name})`, async () => {
        const bodies: string[] = [];
        const harness = await harnessWith(bodies);
        publish(harness.h, 'chart-1');
        const first = await runTurn(harness, bodies, v2 ? '910101' : '910111');
        publish(harness.h, 'chart-2');
        const second = await runTurn(harness, bodies, v2 ? '910102' : '910112');

        expect(bodies).toHaveLength(2);
        expect(first).not.toBe(second);
        const described = (payload: string, viewId: string) =>
          [...payload.matchAll(/close the Jarvis workspace window[^"\\]*?\\"Weather\\" \(([a-z0-9-]+)\) \(the app reports it now: ([^)]*)\)/gu)]
            .filter((m) => m[1] === viewId).map((m) => m[2]);
        expect(described(first, 'chart-1')).toEqual(['open focused front']);
        expect(described(first, 'chart-2')).toEqual(['open front']);
        expect(described(second, 'chart-1')).toEqual(['open front']);
        expect(described(second, 'chart-2')).toEqual(['open focused front']);
        for (const payload of [first, second]) {
          expect(payload).not.toMatch(/commandId|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/u);
        }
        expect(harness.h.workspaceDispatches).toHaveLength(0);
      });

      it(`never marks a stale, unlisted or minimised focus as focused (${name})`, async () => {
        const bodies: string[] = [];
        const harness = await harnessWith(bodies);
        publish(harness.h, 'gone-9');
        const stale = await runTurn(harness, bodies, v2 ? '910103' : '910113');
        publish(harness.h, 'chart-1', [
          { viewId: 'chart-1', title: 'Weather', state: 'minimised', front: true },
          { viewId: 'chart-2', title: 'Weather', state: 'open', front: false },
        ]);
        const minimised = await runTurn(harness, bodies, v2 ? '910104' : '910114');

        expect(stale).toContain('the app reports it now: open front');
        expect(stale).not.toContain('now: open focused');
        expect(minimised).toContain('the app reports it now: minimised');
        expect(minimised).toContain('the app reports it now: open)');
        expect(minimised).not.toMatch(/now: (open|minimised) focused|now: minimised front/u);
      });
    });

    it('carries the live window state to Decision for a Chat turn through PI', async () => {
      const bodies: string[] = [];
      const h = createHarness({
        onDecision: (body) => {
          bodies.push(JSON.stringify(body));
          return new Response(JSON.stringify(makeDecisionResponse(body, {})), { status: 200, headers: { 'content-type': 'application/json' } });
        },
        async *piStream(input, { callTool }) {
          await callTool('control_windows', { request: input.text });
          yield 'Handled.';
        },
      });
      const run = async (focusedViewId: string, messageText: string) => {
        h.publishV2Snapshot({
          windows: [
            { viewId: 'chart-1', title: 'Weather', state: 'open', front: true },
            { viewId: 'chart-2', title: 'Weather', state: 'open', front: true },
          ],
          view: { page: 'home', focusedViewId },
        } as unknown as Partial<WorkspaceSnapshot>);
        expect((await h.sendChat(messageText)).statusCode).toBe(200);
      };
      await run('chart-1', 'Please close it again');
      await run('chart-2', 'Please close it again!');
      expect(bodies).toHaveLength(2);
      expect(bodies[0]).not.toBe(bodies[1]);
      expect(bodies[0]).toMatch(/\(chart-1\) \(the app reports it now: open focused front\)/u);
      expect(bodies[1]).toMatch(/\(chart-2\) \(the app reports it now: open focused front\)/u);
    });

    // A refused, failed or lost acknowledgement of a frame that was sent is never reported as "nothing happened" (#2611).
    describe.each([
      { id: '910010', name: 'the app refuses the command', variant: 'refused', outcome: 'error', dispatchState: 'sent_refused', dispatched: true },
      { id: '910020', name: 'the app answers with a failure', variant: 'failed', outcome: 'error', dispatchState: 'sent_refused', dispatched: true },
      { id: '910030', name: 'the app disconnects before it answers', variant: 'disconnect', outcome: 'error', dispatchState: 'uncertain', dispatched: true },
    ] as const)('when $name', ({ id, variant, dispatchState, dispatched }) => {
      it('reports the delivery state through PI MCP, says it was not done, forbids a retry and never sends a second frame', async () => {
        const harness: { current?: Awaited<ReturnType<typeof voiceHarness>> } = {};
        const targetsSeen: string[] = [];
        const reflexClassifier: ReflexClassifier = {
          classify: async (_text, targets) => {
            targetsSeen.push(...targets.map((t) => t.choice));
            const nav = targets.find((t) => t.choice.startsWith('workspace_'));
            return nav
              ? { addressed: true, intent: 'action', target: nav, confidence: 0.99, needsConfirmation: false, completeCommand: true, wholeRequest: true, choice: nav.choice }
              : null;
          },
        };
        harness.current = await voiceHarness(undefined, {
          reflexClassifier,
          onWorkspaceCommand: (cmd, _ack, disconnect) => {
            const h = harness.current!.h;
            if (variant === 'disconnect') { disconnect(); return; }
            h.app.workspaceCommands.acknowledge(
              h.owner, h.conn.sessionId, cmd.commandId, false,
              variant === 'refused' ? 'Target unavailable' : undefined,
              variant === 'refused' ? 'refused' : 'error',
            );
          },
        });
        const { h, callTool, runVoiceTurn } = harness.current;
        expect(h.app.workspaceCommands.updateSnapshot(h.owner, h.conn.sessionId, {
          device: { kind: 'desktop' }, view: { page: 'settings' }, windows: [], contextPanelOpen: false,
        } as WorkspaceSnapshot, h.lease)).toBe(true);

        const results: Array<Record<string, unknown>> = [];
        await runVoiceTurn({ messageId: id, withOwnerRequest: true }, async () => {
          results.push(await callTool('control_windows', id, { request: 'Go to Home' }));
          results.push(await callTool('control_windows', id, { request: 'Go to Home' }));
          results.push(await callTool('control_windows', id, { request: 'Open Notes instead' }));
        });

        expect(targetsSeen.some((choice) => choice.startsWith('workspace_'))).toBe(true);
        expect(h.workspaceDispatches).toHaveLength(1);
        const first = results[0]!;
        const inner = first.result as Record<string, unknown>;
        if (variant === 'refused') {
          expect(first.outcome).toBe('ok');
          expect(inner).toMatchObject({ ok: false, status: 'refused', dispatched, dispatchState, doNotRetry: true });
          expect(String(inner.note)).toMatch(/was not done/u);
          expect(String(inner.note)).not.toMatch(/already did/iu);
        } else {
          expect(first.outcome).toBe('error');
          expect(inner).toMatchObject({ dispatched, dispatchState });
          expect(String(first.confirmation)).not.toMatch(/^(Done|Reflex already)/u);
          expect(inner.outcomeUnknown === true).toBe(variant === 'disconnect');
        }
        // The same request and a different one on the same turn are both answered from the ledger, never sent again.
        expect(results[1]).toMatchObject({ result: { dispatched: false, alreadyExecuted: true, doNotRetry: true } });
        expect(results[2]).toMatchObject({ result: { dispatched: false, alreadyExecuted: true, doNotRetry: true } });
      });
    });

    it('keeps an unsent command distinct: nothing connected means dispatched false and no do-not-retry', async () => {
      const reflexClassifier: ReflexClassifier = {
        classify: async (_text, targets) => {
          const nav = targets.find((t) => t.choice.startsWith('workspace_'));
          return nav
            ? { addressed: true, intent: 'action', target: nav, confidence: 0.99, needsConfirmation: false, completeCommand: true, wholeRequest: true, choice: nav.choice }
            : null;
        },
      };
      const { h, callTool, runVoiceTurn } = await voiceHarness(undefined, { reflexClassifier });
      h.app.workspaceCommands.updateSnapshot(h.owner, h.conn.sessionId, {
        device: { kind: 'desktop' }, view: { page: 'settings' }, windows: [], contextPanelOpen: false,
      } as WorkspaceSnapshot, h.lease);
      let result: Record<string, unknown> | undefined;
      await runVoiceTurn({ messageId: '910011', withOwnerRequest: true }, async () => {
        // The app goes away after the turn was bound but before PI acts.
        h.conn.close();
        result = await callTool('control_windows', '910011', { request: 'Go to Home' });
      });
      expect(h.workspaceDispatches).toHaveLength(0);
      const inner = (result?.result ?? result) as Record<string, unknown>;
      expect(inner).toMatchObject({ ok: false, dispatched: false });
      expect(inner).not.toHaveProperty('doNotRetry');
    });
  });

  it('gives a Chat follow-up the current choices and acts only on what the redrawn screen offers', async () => {
    const screens: string[] = [];
    const receipts: Array<Record<string, unknown>> = [];
    const h = createHarness({
      // Decision picks the listed control PI's resolved request names.
      onDecision: (body) => {
        const { text, windows_app: app } = (body as unknown as {
          state: { text: string; windows_app: { targets: Array<{ id: string; label: string }> } };
        }).state;
        const wanted = text.replace(/^Open /u, '');
        const target = app.targets.find((entry) => entry.label.startsWith(wanted))!.id;
        return new Response(JSON.stringify(makeDecisionResponse(body, {
          target: choice('main_agent', 0.99),
          win_app_route: choice('control', 0.99),
          win_app_control_target: choice(target, 0.99),
          win_app_control_action: choice(wanted === text ? 'select' : 'open', 0.99),
        })), { status: 200, headers: { 'content-type': 'application/json' } });
      },
      // A scripted PI that resolves each follow-up only from the screen note it was handed.
      async *piStream(input, { callTool }) {
        const screen = input.windowsScreen!;
        screens.push(screen);
        const request = input.text === 'Actually, go back'
          ? /"(Back to [^"]+ page in Jarvis)"/u.exec(screen)![1]!
          : `Open ${input.text === 'No, the other one' ? /"(Budget \d{4})" ref=/u.exec(screen)![1]! : 'Budget 2025'}`;
        receipts.push((await callTool('control_windows', { request })).body);
        yield 'Done.';
      },
    });
    const draw = (revision: string, selected?: string) => h.publishV2Snapshot({
      controlContext: {
        version: 2, revision, surface: 'notes', recent: [],
        targets: [
          ...['2025', '2026'].map((year) => ({
            ref: `${revision}-${year}`, label: `Budget ${year}${selected === year ? ' (selected)' : ''}`, actions: ['open'],
          })),
          { ref: `${revision}-back`, label: 'Back to Tasks page in Jarvis', actions: ['select'] },
        ],
      },
    } as unknown as Partial<WorkspaceSnapshot>);

    for (const [text, revision, selected] of [
      ['Open the budget note', 'first'], ['No, the other one', 'second', '2025'], ['Actually, go back', 'third', '2026'],
    ] as const) {
      draw(revision, selected);
      expect((await h.sendChat(text)).statusCode).toBe(200);
    }

    expect(screens[1]).toContain('"Budget 2025 (selected)" ref=second-2025');
    expect(screens[1]).toContain('"Budget 2026" ref=second-2026');
    expect(receipts).toMatchObject(Array(3).fill({ outcome: 'ok', result: { status: 'completed', dispatched: true } }));
    expect(h.workspaceDispatches.map((command) => [(command as { ref?: string }).ref, (command as { action?: string }).action]))
      .toEqual([['first-2025', 'open'], ['second-2026', 'open'], ['third-back', 'select']]);
    expect(h.piInputs.map((input) => input.sessionId)).toEqual(Array(3).fill(h.sessionId));
  });

  it('rejects stale/mismatched shared-browser grant on control_windows and keeps ordinary /steer at 0 Decision calls', async () => {
    let releaseTurn: (() => void) | undefined;
    let turnStarted: (() => void) | undefined;
    const startedPromise = new Promise<void>((resolve) => { turnStarted = resolve; });
    const controlCalls: Array<Record<string, unknown>> = [];

    const h = createHarness({
      onDecision: (body) => {
        const ytChoice = Object.keys(body.questions?.target?.criteria ?? {}).find((k) => k.toLowerCase().includes('youtube'))
          ?? 'browser_open_youtube';
        return new Response(
          JSON.stringify(
            makeDecisionResponse(body, {
              target: choice(ytChoice, 0.99),
            }),
          ),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
      async *piStream(input, { callTool }) {
        if (input.text === 'Long running reply') {
          turnStarted?.();
          await new Promise<void>((resolve) => { releaseTurn = resolve; });
          yield 'Finished initial reply.';
          return;
        }
        if (input.text === 'Open YouTube on stale tab' || input.text === 'Open YouTube on shared tab') {
          const res = await callTool('control_windows', { request: input.text });
          controlCalls.push(res.body);
        }
        yield `PI replied to ${input.text}`;
      },
    });
    h.publishV2Snapshot();

    // 1. Ordinary /steer while a bound Windows Chat turn is active invokes 0 Decision calls.
    const pendingTurn = h.sendChat('Long running reply', { windows: true, sharedTab: true });
    await startedPromise;
    const steerRes = await h.app.inject({
      method: 'POST',
      url: `/conversation/sessions/${h.sessionId}/steer`,
      headers: { authorization: 'Bearer a.b.c' },
      payload: { text: 'Also mention tomorrow morning' },
    });
    expect(steerRes.statusCode).toBe(202);
    expect(h.getDecisionCalls()).toBe(0);
    releaseTurn?.();
    const completedTurn = await pendingTurn;
    expect(completedTurn.statusCode).toBe(200);
    expect(h.getDecisionCalls()).toBe(0);
    expect(h.piInputs.map((i) => i.text)).toEqual(['Long running reply', 'Also mention tomorrow morning']);

    // 2. Revoked/stale shared-browser grant: the whole turn has no Windows authority, so control_windows is refused
    // before any decision or dispatch.
    const revokedGrant = randomUUID();
    h.app.workspaceCommands.windowsBrowser.revokeGrant(revokedGrant);
    const staleRes = await h.sendChat('Open YouTube on stale tab', {
      windows: true,
      sharedTab: true,
      overrideGrant: revokedGrant,
    });
    expect(staleRes.statusCode).toBe(200);
    expect(h.browserDispatches.filter((d) => d.grant === revokedGrant)).toHaveLength(0);
    expect(h.getDecisionCalls()).toBe(0);
    expect(controlCalls).toHaveLength(1);
    expect(controlCalls[0]).toMatchObject({
      tool: 'control_windows',
      outcome: 'refused',
    });

    // 3. Valid shared-browser grant executes through control_windows with exact grant and receipt.
    const okRes = await h.sendChat('Open YouTube on shared tab', {
      windows: true,
      sharedTab: true,
    });
    expect(okRes.statusCode).toBe(200);
    expect(
      h.browserDispatches.filter((d) => d.kind === 'open' && d.grant === h.grant),
    ).toHaveLength(1);
    expect(controlCalls[1]).toMatchObject({
      tool: 'control_windows',
      outcome: 'ok',
      result: {
        ok: true,
        status: 'completed',
        dispatched: true,
      },
    });
  });

  it('preserves EN and DA multi-turn conversation context and enforces exactly-once tool outcome on follow-ups', async () => {
    const seenHistoryCounts: number[] = [];
    const controlOutcomes: Array<Record<string, unknown>> = [];
    const weatherTool: RegisteredTool = {
      name: 'weather',
      moduleId: 'core',
      description: 'Check weather',
      inputSchema: { type: 'object', properties: { city: { type: 'string' }, report: { type: 'boolean' } } },
      execute: async () => ({ summary: '16 grader, let skyet' }),
    };

    const h = createHarness({
      extraTools: [weatherTool],
      onDecision: (body) => {
        const criteriaEntries = Object.entries(body.questions?.target?.criteria ?? {});
        const navChoice = criteriaEntries.find(([, desc]) => desc.toLowerCase().includes('notes page'))?.[0]
          ?? Object.keys(body.questions?.target?.criteria ?? {}).find((k) => k.toLowerCase().includes('notes'))
          ?? 'main_agent';
        return new Response(
          JSON.stringify(
            makeDecisionResponse(body, {
              target: choice(navChoice, 0.99),
              win_app_route: choice('noncommand', 0.99),
            }),
          ),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
      async *piStream(input, { callTool, getHistory }) {
        seenHistoryCounts.push(getHistory().length);
        if (input.text === 'Hvad er vejret i København?') {
          const w = await callTool('weather', { city: 'København', report: false });
          expect(w.body).toMatchObject({ tool: 'weather', outcome: 'ok' });
          yield '16 grader og let skyet i København.';
          return;
        }
        if (input.text === 'Skift til noter') {
          const first = await callTool('control_windows', { request: 'Open Notes' });
          const second = await callTool('control_windows', { request: 'Open Notes' });
          controlOutcomes.push(first.body, second.body);
          yield 'Skiftede til Noter.';
          return;
        }
        yield `Svar på: ${input.text}`;
      },
    });
    h.publishV2Snapshot({ controlContext: undefined });

    // EN Turn 1 + EN follow-up -> both go directly to PI with growing history, 0 Decision calls.
    expect((await h.sendChat('How are my meetings today?', { sessionId: '202' })).statusCode).toBe(200);
    expect((await h.sendChat('What about tomorrow?', { sessionId: '202' })).statusCode).toBe(200);
    expect(h.getDecisionCalls()).toBe(0);

    // DA Turn 3 -> ordinary Danish weather question -> PI tool runs, 0 Decision calls.
    expect((await h.sendChat('Hvad er vejret i København?', { sessionId: '202' })).statusCode).toBe(200);
    expect(h.getDecisionCalls()).toBe(0);

    // DA Turn 4 -> explicit control_windows follow-up with retry -> Decision=1, dispatch=1 (exactly once).
    expect((await h.sendChat('Skift til noter', { sessionId: '202' })).statusCode).toBe(200);
    expect(h.getDecisionCalls()).toBe(1);
    expect(h.workspaceDispatches).toHaveLength(1);
    expect(h.workspaceDispatches[0]).toMatchObject({ operation: 'navigate', page: 'notes' });
    expect(controlOutcomes[0]).toMatchObject({
      tool: 'control_windows',
      outcome: 'ok',
      result: expect.objectContaining({ ok: true, dispatched: true }),
    });
    expect(controlOutcomes[1]).toMatchObject({
      tool: 'control_windows',
      outcome: 'ok',
      result: expect.objectContaining({ ok: true, dispatched: false, alreadyExecuted: true }),
    });
    // Each turn saw the prior conversation turns in history (1, 3, 5, 7 messages including the new owner turn).
    expect(seenHistoryCounts).toEqual([1, 3, 5, 7]);
    expect(h.piInputs).toHaveLength(4);
  });

  it('preserves unverified status, reply, and uncertainty on webOpenTerminal and browserSharedTerminal replay and refuses unrelated second requests on the same messageId', async () => {
    // 1. webOpenTerminal returns unverified (outcome: 'ok' after acknowledged open landing on sign-in page).
    const webOpenCalls: Array<Record<string, unknown>> = [];
    const webHarness = createHarness({
      onDecision: (body) => {
        const ytChoice = Object.keys(body.questions?.target?.criteria ?? {}).find((k) => k.toLowerCase().includes('youtube'))
          ?? 'open_web_youtube';
        return new Response(
          JSON.stringify(makeDecisionResponse(body, { target: choice(ytChoice, 0.99) })),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
      onBrowserFrame: (frame) => (
        frame.kind === 'open'
          ? { tabId: frame.tabId }
          : {
              tabId: frame.tabId,
              snapshotId: randomUUID(),
              title: 'Sign in - Google Accounts',
              url: 'https://accounts.google.com/ServiceLogin',
              elements: [{ index: 0, role: 'textbox', name: 'Email or phone', value: '' }],
            }
      ),
      async *piStream(input, { callTool }) {
        const first = await callTool('control_windows', { request: input.text });
        const browserCountAfterFirst = webHarness.browserDispatches.length;
        const workspaceCountAfterFirst = webHarness.workspaceDispatches.length;
        const sameRetry = await callTool('control_windows', { request: `  ${input.text.toLowerCase()}  ` });
        const unrelatedSecond = await callTool('control_windows', { request: 'Open Notes' });
        expect(webHarness.browserDispatches).toHaveLength(browserCountAfterFirst);
        expect(webHarness.workspaceDispatches).toHaveLength(workspaceCountAfterFirst);
        webOpenCalls.push(first.body, sameRetry.body, unrelatedSecond.body);
        yield 'Checked.';
      },
    });
    webHarness.publishV2Snapshot();

    const webRes = await webHarness.sendChat('Open YouTube', { windows: true, sharedTab: true });
    expect(webRes.statusCode).toBe(200);
    expect(webHarness.getDecisionCalls()).toBe(1);
    expect(webHarness.browserDispatches.filter((d) => d.kind === 'open')).toHaveLength(1);
    expect(webHarness.workspaceDispatches.filter((d) => d.operation === 'navigate')).toHaveLength(0);
    expect(webOpenCalls[0]).toMatchObject({
      tool: 'control_windows',
      outcome: 'ok',
      confirmation: 'Opened YouTube, showing a sign-in page.',
      result: expect.objectContaining({
        ok: false,
        status: 'unverified',
        outcomeUnknown: true,
        dispatched: true,
        message: 'Opened YouTube, showing a sign-in page.',
      }),
    });
    // Same-request replay must preserve unverified status, reply, result, and uncertainty without redispatching.
    expect(webOpenCalls[1]).toMatchObject({
      tool: 'control_windows',
      outcome: 'ok',
      confirmation: 'Opened YouTube, showing a sign-in page.',
      result: expect.objectContaining({
        ok: false,
        status: 'unverified',
        outcomeUnknown: true,
        dispatched: false,
        alreadyExecuted: true,
        replayed: true,
        message: 'Opened YouTube, showing a sign-in page.',
        result: expect.objectContaining({ status: 'unverified', navigated: true, interstitial: 'login' }),
      }),
    });
    // Unrelated second request on the same messageId must be refused, never converted to success.
    expect(webOpenCalls[2]).toMatchObject({
      tool: 'control_windows',
      outcome: 'ok',
      result: expect.objectContaining({
        ok: false,
        status: 'refused',
        reason: 'different_request_same_turn',
        dispatched: false,
        alreadyExecuted: true,
        replayed: false,
        previousStatus: 'unverified',
      }),
    });
    expect((webOpenCalls[2]!.result as Record<string, unknown>).outcomeUnknown).toBeUndefined();
    // Exactly one inner browser open receipt recorded (no duplicate receipt on replay).
    expect(webHarness.auditRows.filter((r) => r.tool === 'browser_do')).toHaveLength(1);

    // 2. browserSharedTerminal returns unverified (outcome: 'ok' after acknowledged scroll without scroll telemetry).
    const sharedCalls: Array<Record<string, unknown>> = [];
    let decideStep = 0;
    const sharedHarness = createHarness({
      onDecision: (body) =>
        new Response(
          JSON.stringify(makeDecisionResponse(body, { target: choice('browser_shared_page', 0.99) })),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      onBrowserDecide: async () => {
        decideStep += 1;
        return decideStep === 1
          ? { operation: 'scroll_down', confidence: 0.96, completesGoal: true }
          : { operation: 'done', confidence: 0.99 };
      },
      onBrowserFrame: (frame) => (
        frame.kind === 'act'
          ? { acted: true, action: 'scroll' }
          : {
              tabId: frame.tabId,
              snapshotId: randomUUID(),
              title: 'DR Nyheder',
              url: 'https://www.dr.dk/',
              elements: [{ index: 0, role: 'link', name: 'Forside', value: '' }],
            }
      ),
      async *piStream(input, { callTool }) {
        const first = await callTool('control_windows', { request: input.text });
        const actCountAfterFirst = sharedHarness.browserDispatches.filter((d) => d.kind === 'act').length;
        const sameRetry = await callTool('control_windows', { request: input.text });
        expect(sharedHarness.browserDispatches.filter((d) => d.kind === 'act')).toHaveLength(actCountAfterFirst);
        sharedCalls.push(first.body, sameRetry.body);
        yield 'Scrolled.';
      },
    });
    sharedHarness.publishV2Snapshot({ controlContext: undefined });

    const sharedRes = await sharedHarness.sendChat('Scroll down', { windows: true, sharedTab: true });
    expect(sharedRes.statusCode).toBe(200);
    expect(sharedHarness.getDecisionCalls()).toBe(1);
    expect(sharedHarness.browserDispatches.filter((d) => d.kind === 'act')).toHaveLength(1);
    expect(sharedCalls[0]).toMatchObject({
      tool: 'control_windows',
      outcome: 'ok',
      confirmation: 'Sent scroll down.',
      result: expect.objectContaining({
        ok: false,
        status: 'unverified',
        outcomeUnknown: true,
        dispatched: true,
        message: 'Sent scroll down.',
      }),
    });
    expect(sharedCalls[1]).toMatchObject({
      tool: 'control_windows',
      outcome: 'ok',
      confirmation: 'Sent scroll down.',
      result: expect.objectContaining({
        ok: false,
        status: 'unverified',
        outcomeUnknown: true,
        dispatched: false,
        alreadyExecuted: true,
        replayed: true,
        message: 'Sent scroll down.',
        result: expect.objectContaining({ status: 'unverified', actionOutcome: 'scroll_down_unverified', acted: true }),
      }),
    });
    expect(sharedHarness.auditRows.filter((r) => r.tool === 'browser_do')).toHaveLength(1);

    // 3. Even after a completed action on messageId, an unrelated second request is refused rather than returning success.
    const completedCalls: Array<Record<string, unknown>> = [];
    const completedHarness = createHarness({
      onDecision: (body) =>
        new Response(
          JSON.stringify(
            makeDecisionResponse(body, {
              target: choice('main_agent', 0.99),
              win_app_route: choice('control', 0.99),
              win_app_control_target: choice('t_0', 0.99),
              win_app_control_action: choice('enable', 0.99),
            }),
          ),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      async *piStream(input, { callTool }) {
        const first = await callTool('control_windows', { request: input.text });
        const unrelated = await callTool('control_windows', { request: 'Open Calendar' });
        completedCalls.push(first.body, unrelated.body);
        yield 'Done.';
      },
    });
    completedHarness.publishV2Snapshot();

    const completedRes = await completedHarness.sendChat('Turn on Focus mode', { windows: true, sharedTab: false });
    expect(completedRes.statusCode).toBe(200);
    expect(completedHarness.getDecisionCalls()).toBe(1);
    expect(completedHarness.workspaceDispatches).toHaveLength(1);
    expect(completedCalls[0]).toMatchObject({
      tool: 'control_windows',
      outcome: 'ok',
      result: expect.objectContaining({ ok: true, status: 'completed', dispatched: true }),
    });
    expect(completedCalls[1]).toMatchObject({
      tool: 'control_windows',
      outcome: 'ok',
      result: expect.objectContaining({
        ok: false,
        status: 'refused',
        reason: 'different_request_same_turn',
        dispatched: false,
        alreadyExecuted: true,
        replayed: false,
        previousStatus: 'completed',
      }),
    });
  });

  it('keeps flight settled as unknown/doNotRetry on post-dispatch failure and preserves settled receipts on late abort', async () => {
    // 1. Post-dispatch workspace disconnect must NOT clear the turn flight or allow replay/redispatch.
    const disconnectCalls: Array<Record<string, unknown>> = [];
    const disconnectHarness = createHarness({
      onDecision: (body) =>
        new Response(
          JSON.stringify(
            makeDecisionResponse(body, {
              target: choice('main_agent', 0.99),
              win_app_route: choice('control', 0.99),
              win_app_control_target: choice('t_0', 0.99),
              win_app_control_action: choice('enable', 0.99),
            }),
          ),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      onWorkspaceCommand: (_cmd, _ack, disconnect) => {
        disconnect();
      },
      async *piStream(input, { callTool }) {
        const first = await callTool('control_windows', { request: input.text });
        const retry = await callTool('control_windows', { request: input.text });
        disconnectCalls.push(first.body, retry.body);
        yield 'Checked.';
      },
    });
    disconnectHarness.publishV2Snapshot();

    const disconnectRes = await disconnectHarness.sendChat('Turn on Focus mode', { windows: true, sharedTab: false });
    expect(disconnectRes.statusCode).toBe(200);
    expect(disconnectHarness.getDecisionCalls()).toBe(1);
    expect(disconnectHarness.workspaceDispatches).toHaveLength(1);
    expect(disconnectCalls[0]).toMatchObject({
      tool: 'control_windows',
      outcome: 'error',
      result: expect.objectContaining({
        outcomeUnknown: true,
      }),
    });
    expect(disconnectCalls[1]).toMatchObject({
      tool: 'control_windows',
      outcome: 'ok',
      result: expect.objectContaining({
        ok: false,
        status: 'unverified',
        outcomeUnknown: true,
        uncertainEffect: true,
        doNotRetry: true,
        dispatched: false,
        alreadyExecuted: true,
        replayed: true,
      }),
    });

    // 2. Late abort after action settlement must return the settled receipt instead of discarding it as AbortError.
    const abortController = new AbortController();
    let settledReceipt: unknown;
    let replayedReceipt: unknown;
    let piError: unknown;
    const abortHarness = createHarness({
      onDecision: (body) =>
        new Response(
          JSON.stringify(
            makeDecisionResponse(body, {
              target: choice('main_agent', 0.99),
              win_app_route: choice('control', 0.99),
              win_app_control_target: choice('t_0', 0.99),
              win_app_control_action: choice('enable', 0.99),
            }),
          ),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      onWorkspaceCommand: (_cmd, ack) => {
        ack();
        abortController.abort();
      },
      async *piStream(input, { getHistory }) {
        try {
          const msgId = [...getHistory()].reverse().find((m) => m.role === 'dan')?.id;
          expect(msgId).toBeDefined();
          const origin: WindowsTurnOrigin = {
            ownerId: baseConfig.auth.ownerObjectId,
            clientId: abortHarness.lease,
            surface: 'desktop',
          };
          const toolReq = {
            jarvisPi: 'turn',
            headers: { 'x-jarvis-message-id': msgId! },
            server: abortHarness.app,
          } as never;
          settledReceipt = await windowsTurn.run(origin, () =>
            controlWindowsTool.execute(
              { request: input.text },
              toolReq,
              abortController.signal,
            ),
          );
          replayedReceipt = await windowsTurn.run(origin, () =>
            controlWindowsTool.execute(
              { request: input.text },
              toolReq,
              new AbortController().signal,
            ),
          );
        } catch (err) {
          piError = err;
        }
        yield 'Done.';
      },
    });
    abortHarness.publishV2Snapshot();

    const abortRes = await abortHarness.sendChat('Turn on Focus mode', { windows: true, sharedTab: false });
    expect(abortRes.statusCode).toBe(200);
    expect(piError).toBeUndefined();
    expect(abortController.signal.aborted).toBe(true);
    expect(settledReceipt).toMatchObject({
      ok: true,
      status: 'completed',
      dispatched: true,
    });
    expect(replayedReceipt).toMatchObject({
      ok: true,
      status: 'completed',
      dispatched: false,
      alreadyExecuted: true,
      replayed: true,
    });
    expect(abortHarness.getDecisionCalls()).toBe(1);
    expect(abortHarness.workspaceDispatches).toHaveLength(1);
  });

  describe('PC app commands run on the computer the turn came from', () => {
    type DecisionBody = { questions?: Record<string, { type?: string; criteria?: Record<string, string> }> };

    function decisionResponse(body: DecisionBody, overrides: Record<string, unknown> = {}) {
      return new Response(JSON.stringify(makeDecisionResponse(body, overrides)), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }

    function pcDecision(route: string, appName?: string, appConfidence = 0.99, wholeRequest = 0.99) {
      return (body: DecisionBody) => {
        const overrides: Record<string, unknown> = {
          target: choice('group_tools', 0.99), whole_request: noul(wholeRequest),
        };
        for (const [key, question] of Object.entries(body.questions ?? {})) {
          if (question.criteria && route in question.criteria) overrides[key] = choice(route, 0.99);
        }
        if (appName) {
          // A long message spreads the words over several app name questions.
          for (const [question, { criteria }] of Object.entries(body.questions ?? {})) {
            if (!question.startsWith('app_name') || !criteria) continue;
            const id = Object.keys(criteria).find((key) => criteria[key] === JSON.stringify(appName));
            overrides[question] = choice(id ?? 'none', appConfidence);
          }
        }
        return decisionResponse(body, overrides);
      };
    }

    function voiceRequest(h: { app: ReturnType<typeof buildApp>; owner: string }): FastifyRequest {
      return {
        principal: { objectId: h.owner, tenantId: baseConfig.auth.tenantId, displayName: 'Dan' },
        routeOptions: { url: '/voice/relay' },
        headers: {}, log: h.app.log, server: h.app, compileValidationSchema: () => () => true,
      } as unknown as FastifyRequest;
    }

    function voiceClassifier(decide: (body: DecisionBody) => Response): ReflexClassifier {
      return createJevReflexClassifier(
        async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
        (async (_url: unknown, init?: RequestInit) => decide(JSON.parse(String(init?.body)) as DecisionBody)) as typeof fetch,
      );
    }

    function pcHarness(
      options: Parameters<typeof createHarness>[0] & {
        pcActPlanner?: PcActPlanner; pcClient?: string; onPcActStop?: (stop: PcActStop) => void;
        pcActVisionModel?: PcActVisionModel; pcPointModel?: PcPointModel;
      },
    ) {
      const tools = createPcModule({
        pcActPlanner: options.pcActPlanner ?? { decide: async () => null },
        ...(options.pcActVisionModel ? { pcActVisionModel: options.pcActVisionModel } : {}),
        ...(options.pcPointModel ? { pcPointModel: options.pcPointModel } : {}),
        ...(options.onPcActStop ? { onPcActStop: options.onPcActStop } : {}),
      }).tools.map((tool) => ({ ...tool, moduleId: 'pc' }));
      const h = createHarness({ ...options, extraTools: [...tools, ...(options.extraTools ?? [])] });
      const pc = new FakePc(h.app.workspaceCommands.desktopPc, { owner: h.owner, client: options.pcClient ?? h.lease });
      pc.attach();
      h.publishV2Snapshot();
      return { ...h, pc };
    }

    it.each(['before the message', 'during the turn'] as const)(
      'refuses PC and Notes for a Chat turn whose tab share ended %s',
      async (when) => {
        const outcomes: unknown[] = [];
        const h = pcHarness({
          async *piStream(_input, { callTool }) {
            const revoke = () => h.app.workspaceCommands.windowsBrowser.revokeGrant(h.grant);
            const openApp = async () => (await callTool('pc_open', { target: 'app', value: 'Notepad' })).body.outcome;
            if (when === 'during the turn') {
              outcomes.push(await openApp());
              revoke();
            }
            outcomes.push(await openApp());
            outcomes.push((await callTool('workspace_command',
              { operation: 'navigate', page: 'notes', commandId: randomUUID() })).body.outcome);
            yield 'Checked.';
          },
        });
        if (when === 'before the message') h.app.workspaceCommands.windowsBrowser.revokeGrant(h.grant);

        expect((await h.sendChat('Open Notepad, then my notes', { sharedTab: true })).statusCode).toBe(200);

        expect(outcomes).toEqual(when === 'during the turn' ? ['ok', 'refused', 'refused'] : ['refused', 'refused']);
        expect(h.pc.commands).toHaveLength(when === 'during the turn' ? 1 : 0);
        expect(h.workspaceDispatches).toEqual([]);
      },
    );

    it('opens, acts and closes on the synthetic PC, reporting only what the PC confirmed', async () => {
      const receipts: Array<Record<string, unknown>> = [];
      // A message Chat does not answer itself is asked about twice: once before PI, and again by control_windows.
      const decisions = [
        pcDecision('pc_app_open', 'Notepad'),
        pcDecision('pc_app_act'), pcDecision('pc_app_act'),
        pcDecision('pc_app_close', 'Notepad'),
      ];
      const decide = vi.fn<PcActPlanner['decide']>()
        .mockResolvedValueOnce({ intent: { kind: 'named' }, operation: 'click', confidence: 0.99, targetIndex: 1 })
        .mockResolvedValue({ operation: 'done', confidence: 0.99 });
      const h = pcHarness({
        pcActPlanner: { decide },
        onDecision: (body) => decisions.shift()!(body),
        async *piStream(input, { callTool }) {
          receipts.push((await callTool('control_windows', { request: input.text })).body);
          yield 'Checked.';
        },
      });

      for (const text of ['Open Notepad', 'Click the File menu', 'Close Notepad']) {
        expect((await h.sendChat(text)).statusCode).toBe(200);
      }

      // The click turn pins the window in front, and the window_capture before uia_act rechecks it.
      expect(h.pc.commands.map(({ command }) => command)).toEqual(
        ['open_app', 'active_window', 'uia_snapshot', 'window_capture', 'uia_act', 'uia_snapshot', 'active_window', 'close_app']);
      expect(h.pc.commands[0]!.arguments).toEqual({ app: 'Notepad' });
      expect(h.pc.commands[4]!.arguments).toMatchObject({ action: 'click', elementIndex: 1 });
      expect(h.pc.commands[7]!.arguments).toEqual({ app: 'Notepad' });
      expect(receipts).toMatchObject([
        { result: { status: 'completed', message: 'Pressed it in the app on your PC.' } },
      ]);
      expect(h.messages.filter(({ role }) => role === 'jarvis')[0]).toMatchObject({ text: 'Opened Notepad.', model: null });
      expect(h.messages.at(-1)).toMatchObject({
        text: 'Asked the app to close (1 window); I could not confirm that it closed.', model: null,
      });
    });

    it.each([
      ['jev', 'https://api.typesafe.ai/v1/systemone', 'jev-latest', 'jev-key'],
      ['microsoft', 'https://foundry.invalid/providers/microsoft/v1/systemone', 'decision-1.1', 'entra-token'],
    ] as const)('opens one app for a plain Chat message with one %s request and no PI, then tells PI', async (
      provider, url, model, token,
    ) => {
      const sent: Array<[string, string, string | null]> = [];
      const decisions = createDecisionResolver({
        getProvider: async () => provider,
        getJevApiKey: async () => 'jev-key',
        microsoft: {
          hosts: ['https://foundry.invalid'], deployment: microsoftDecisionDeployment, getToken: async () => 'entra-token',
        },
        fetcher: (async (input: unknown, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as DecisionBody & { model: string; state: { text?: string } };
          sent.push([String(input), body.model, new Headers(init?.headers).get('authorization')]);
          return body.state.text === 'Åbn Spotify' ? pcDecision('pc_app_open', 'Spotify')(body) : decisionResponse(body);
        }) as typeof fetch,
      });
      const h = pcHarness({
        reflexClassifier: createJevReflexClassifier(
          decisions.resolve, decisions.fetch, undefined, decisions.singleAttemptFetch),
        async *piStream() { yield 'Sunny.'; },
      });

      const opened = await h.sendChat('Åbn Spotify');
      expect(opened.body).toContain('event: delta\ndata: {"text":"Opened Spotify."}');
      expect(sent).toEqual([[url, model, `Bearer ${token}`]]);
      expect(h.piInputs).toEqual([]);
      expect(h.pc.commands).toEqual([{ command: 'open_app', arguments: { app: 'Spotify' } }]);
      expect(h.auditRows).toMatchObject([{ tool: 'pc_open', outcome: 'ok' }]);
      expect(h.messages.map(({ role, text, model }) => [role, text, model])).toEqual(
        [['dan', 'Åbn Spotify', null], ['jarvis', 'Opened Spotify.', null]]);

      await h.sendChat('Nice weather?');
      expect(h.piInputs.map((input) => input.fastPathNote)).toEqual([expect.stringContaining('Opened Spotify.')]);
      expect(h.pc.commands).toHaveLength(1);
      expect(sent).toHaveLength(2);
    });

    it('gives Chat and Live Voice one app-action instruction with no app or browser exclusion', async () => {
      const shared = 'Opening or closing any installed app on this PC, browsers included, or doing one thing inside the app '
        + 'in front, is a PC app action, not external work. Doing anything further in an external browser, such as opening '
        + 'a site or searching, is external work.';
      const exclusion = /installed PC apps?|external browser such as Chrome|Chrome\/external browser|other PC apps/u;
      type SentQuestions = Record<string, { instructions?: string; criteria?: Record<string, string> }>;
      const sent: Array<{ state: { text: string }; questions: SentQuestions }> = [];
      const decide = (body: DecisionBody) => {
        const request = body as unknown as (typeof sent)[number];
        sent.push(request);
        const app = /^Åbn (Chrome|Edge)$/u.exec(request.state.text)?.[1];
        // The mixed command is scripted as an app open that is not the whole request.
        return app ? pcDecision('pc_app_open', app)(body) : pcDecision('pc_app_open', 'Chrome', 0.99, 0.02)(body);
      };
      const classifier = voiceClassifier(decide);
      const h = pcHarness({ reflexClassifier: classifier, async *piStream() { yield 'Working on it.'; } });
      const speak = (text: string) => startWindowsVoiceFastPath(voiceRequest(h), classifier, text, randomUUID(),
        { ownerId: h.owner, clientId: h.lease, surface: 'desktop' }, new AbortController().signal);
      const expectShared = (questions: SentQuestions, keys: string[]) => {
        for (const key of keys) expect(questions[key]!.instructions).toContain(shared);
        for (const { instructions } of Object.values(questions)) expect(instructions ?? '').not.toMatch(exclusion);
      };
      const mixed = 'Åbn Chrome og find flybilletter';

      expect((await h.sendChat('Åbn Chrome')).body).toContain('event: delta\ndata: {"text":"Opened Google Chrome."}');
      expect(sent).toHaveLength(1);
      expect(h.piInputs).toEqual([]);
      expectShared(sent[0]!.questions, ['target', 'whole_request']);

      expect(await speak('Åbn Edge')).toMatchObject({ terminalStatus: 'completed', reply: 'Opened Microsoft Edge.' });
      expect(sent).toHaveLength(2);
      expectShared(sent[1]!.questions, ['target', 'whole_request', 'win_app_route']);

      await h.sendChat(mixed);
      expect((await speak(mixed))?.terminalStatus).not.toBe('completed');
      expect(h.piInputs.map((input) => input.text)).toEqual([mixed]);
      expect(h.pc.commands.filter(({ command }) => command === 'open_app').map(({ arguments: args }) => args))
        .toEqual([{ app: 'Chrome' }, { app: 'Edge' }]);
    });

    it('tells PI about the opened app when the next message was steered in while it was still opening', async () => {
      const h = pcHarness({
        onDecision: pcDecision('pc_app_open', 'Spotify'),
        async *piStream() { yield 'Playing.'; },
      });
      const channel = h.app.workspaceCommands.desktopPc;
      const receipt = channel.receipt.bind(channel);
      // The app is still opening until the PC's receipt is released.
      const held = new Promise<() => void>((resolve) => {
        vi.spyOn(channel, 'receipt').mockImplementation((...args) => {
          resolve(() => { receipt(...args); });
          return true;
        });
      });

      const turn = h.sendChat('Åbn Spotify');
      const release = await Promise.race([
        held,
        turn.then((response) => { throw new Error(`The turn ended without reaching the PC: ${response.body}`); }),
      ]);
      const steered = await h.app.inject({
        method: 'POST', url: `/conversation/sessions/${h.sessionId}/steer`,
        headers: { authorization: 'Bearer a.b.c' }, payload: { text: 'and play jazz' },
      });
      expect(steered.statusCode).toBe(202);
      release();
      await turn;

      expect(h.piInputs).toMatchObject([{ text: 'and play jazz', fastPathNote: expect.stringContaining('Opened Spotify.') }]);
      expect(h.pc.commands).toHaveLength(1);
    });

    it.each([
      ['asks for more than the open', 'Åbn Spotify og spil jazz', { whole_request: noul(0.02) }, 0],
      ['names an app the PC does not have', 'Åbn Photoshop', {}, 1],
      ['cannot be checked', 'Åbn Spotify', 'outage', 0],
    ] as const)('gives PI a Chat message that %s', async (_case, text, overrides, sent) => {
      const h = pcHarness({
        onDecision: async (body) => {
          if (overrides === 'outage') return new Response('', { status: 500 });
          const reply = await pcDecision('pc_app_open', text.includes('Photoshop') ? 'Photoshop' : 'Spotify')(body)
            .json() as { answers: Record<string, unknown> };
          return new Response(JSON.stringify({ answers: { ...reply.answers, ...overrides } }),
            { status: 200, headers: { 'content-type': 'application/json' } });
        },
        async *piStream() { yield 'On it.'; },
      });

      await h.sendChat(text);

      expect(h.piInputs.map((input) => [input.text, input.fastPathNote])).toEqual([[text, undefined]]);
      expect(h.pc.commands).toHaveLength(sent);
      expect(h.messages.at(-1)).toMatchObject({ text: 'On it.', model: 'pi' });
    });

    it('opens an app from a Live voice turn and cancels the pending PC command on Stop', async () => {
      const classifier = voiceClassifier(pcDecision('pc_app_open', 'Notepad'));
      const h = pcHarness({ reflexClassifier: classifier, async *piStream() {} });
      const origin: WindowsTurnOrigin = { ownerId: h.owner, clientId: h.lease, surface: 'desktop' };
      const speak = (signal: AbortSignal) =>
        startWindowsVoiceFastPath(voiceRequest(h), classifier, 'Open Notepad', randomUUID(), origin, signal);

      expect(await speak(new AbortController().signal))
        .toMatchObject({ terminalStatus: 'completed', reply: 'Opened Notepad.' });

      h.pc.mode = 'silent';
      const stop = new AbortController();
      const pending = speak(stop.signal);
      await vi.waitFor(() => expect(h.pc.commands).toHaveLength(2), { timeout: 5_000 });
      stop.abort();
      expect((await pending).terminalStatus).not.toBe('completed');
      expect(h.pc.cancelled).toHaveLength(1);
    });

    /** The real pc_act planner against a scripted Decision endpoint: one entry per step it is asked to choose. */
    function scriptedPcAct(script: Array<Record<string, string>>, confidence = 0.99, validate = false): PcActPlanner {
      return createJevPcActPlanner(
        async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
        (async (_: unknown, init?: RequestInit) => {
          const next = script.shift() ?? {};
          if (validate) {
            // Includes previousActions and state.elements. No continuity evidence reaches grounding or history.
            expect.soft(String(init?.body)).not.toMatch(/controlRef|[a-f0-9]{32}:\d/u);
            const { questions } = JSON.parse(String(init?.body)) as DecisionBody;
            for (const [key, value] of Object.entries(next)) {
              if (questions?.[key]?.type === 'noul') continue;
              expect.soft(Object.keys(questions?.[key]?.criteria ?? {}), key).toContain(value);
            }
          }
          const answers = Object.fromEntries(
            Object.entries(next).map(([key, value]) => [
              key, ['win_app_single_action', 'win_app_explicit_save', 'whole_request'].includes(key) ? noul(Number(value)) : choice(value, confidence),
            ]));
          return new Response(JSON.stringify({ answers }), { status: 200, headers: { 'content-type': 'application/json' } });
        }) as typeof fetch,
      );
    }

    function proofPlanner(script: Array<Record<string, string>>, answer: OwnerResponse, finish?: string) {
      const owner = offlineOwner(answer, finish);
      return { ...scriptedPcAct(script, 0.99, true), ...owner };
    }

    it('asks Decision for the written name of what to click, keeping a quoted name whole', async () => {
      const asked: Array<Record<string, string>> = [];
      const planner = createJevPcActPlanner(
        async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
        (async (_input: unknown, init?: RequestInit) => {
          const criteria = (JSON.parse(String(init?.body)) as DecisionBody).questions!.written_name!.criteria!;
          asked.push(criteria);
          const name = Object.keys(criteria).find((key) => criteria[key] === '"Start demo"')!;
          return new Response(JSON.stringify({ answers: {
            operation: choice('click', 0.99), target: choice('element_0', 0.99), written_name: choice(name, 0.99),
          } }), { status: 200, headers: { 'content-type': 'application/json' } });
        }) as typeof fetch,
      );
      const decide = (goal: string) => planner.decide({
        goal, step: 1, previousActions: [],
        snapshot: { snapshotId: randomUUID(), application: 'vscode', elements: [{ index: 0, role: 'button', name: 'Run' }] },
      }, new AbortController().signal);

      expect(await decide('Klik på Start demo')).toMatchObject({ operation: 'click', label: 'Start demo' });
      expect(await decide('Click "Start demo"')).toMatchObject({ label: 'Start demo' });
      expect(Object.values(asked[1]!)).toEqual([expect.any(String), '"Start demo"']);
    });

    it.each([
      ['jev', 'https://api.typesafe.ai/v1/systemone', 'jev-latest', 'jev-key'],
      ['microsoft', 'https://foundry.invalid/providers/microsoft/v1/systemone', 'decision-1.1', 'entra-token'],
    ] as const)('sends Chat PC and browser decisions to the selected %s provider, wired as the server wires it',
      async (provider, url, model, token) => {
        const sent: Array<[string, string, string | null]> = [];
        const routes = [pcDecision('pc_app_open', 'Notepad'), pcDecision('pc_app_act'), pcDecision('pc_app_act')];
        const steps: Array<Record<string, string>> = [{ owner_intent: 'ordered', operation: 'click', target: 'element_0' }, { operation: 'done' }];
        const decisions = createDecisionResolver({
          getProvider: async () => provider,
          getJevApiKey: async () => 'jev-key',
          microsoft: {
            hosts: ['https://foundry.invalid'], deployment: microsoftDecisionDeployment, getToken: async () => 'entra-token',
          },
          fetcher: (async (input: unknown, init?: RequestInit) => {
            const body = JSON.parse(String(init?.body)) as DecisionBody & { model: string; state: { text?: string } };
            sent.push([String(input), body.model, new Headers(init?.headers).get('authorization')]);
            if (body.state.text !== undefined) return routes.shift()!(body);
            const answers = Object.fromEntries(
              Object.entries(steps.shift() ?? {}).map(([key, value]) => [key, choice(value, 0.99)]));
            return new Response(JSON.stringify({ answers }), { status: 200, headers: { 'content-type': 'application/json' } });
          }) as typeof fetch,
        });
        const h = pcHarness({
          reflexClassifier: createJevReflexClassifier(
            decisions.resolve, decisions.fetch, undefined, decisions.singleAttemptFetch),
          pcActPlanner: createJevPcActPlanner(decisions.resolve, decisions.fetch),
          async *piStream(input, { callTool }) {
            await callTool('control_windows', { request: input.text });
            yield 'Checked.';
          },
        });

        for (const text of ['Open Notepad', 'Click the text editor']) await h.sendChat(text);
        expect(h.pc.commands.map(({ command }) => command)).toContain('uia_act');
        await createJevBrowserPlanner(decisions.resolve, decisions.fetch).decide({
          goal: 'Click Home', step: 0, previousActions: [],
          snapshot: { snapshotId: 's1', title: 'Example', url: 'https://example.com/', elements: [] },
        } as never, new AbortController().signal);

        expect(sent.length).toBeGreaterThanOrEqual(5);
        expect(new Set(sent.map((request) => JSON.stringify(request))))
          .toEqual(new Set([JSON.stringify([url, model, `Bearer ${token}`])]));
      });

    /** The real Decision wiring for one provider, over a scripted endpoint: `answer` changes or fails the replies. */
    function providerClassifier(
      provider: 'jev' | 'microsoft', answer: () => Record<string, unknown> | 'outage',
    ): ReflexClassifier {
      const decisions = createDecisionResolver({
        getProvider: async () => provider,
        getJevApiKey: async () => 'jev-key',
        microsoft: {
          hosts: ['https://foundry.invalid'], deployment: microsoftDecisionDeployment, getToken: async () => 'entra-token',
        },
        fetcher: (async (_url: unknown, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as DecisionBody;
          const overrides = answer();
          if (overrides === 'outage') return new Response('', { status: 500 });
          const reply = await pcDecision('pc_app_open', 'Notepad')(body).json() as { answers: Record<string, unknown> };
          return new Response(JSON.stringify({ answers: { ...reply.answers, ...overrides } }),
            { status: 200, headers: { 'content-type': 'application/json' } });
        }) as typeof fetch,
      });
      return createJevReflexClassifier(decisions.resolve, decisions.fetch, undefined, decisions.singleAttemptFetch);
    }

    it.each(['jev', 'microsoft'] as const)(
      'marks only a compound spoken request with nothing sent for PI, with the %s provider', async (provider) => {
        let overrides: Record<string, unknown> = {};
        const classifier = providerClassifier(provider, () => overrides);
        const h = pcHarness({ reflexClassifier: classifier, async *piStream() {} });
        const origin: WindowsTurnOrigin = { ownerId: h.owner, clientId: h.lease, surface: 'desktop' };
        const speak = (text: string, signal = new AbortController().signal) =>
          startWindowsVoiceFastPath(voiceRequest(h), classifier, text, randomUUID(), origin, signal);

        overrides = { whole_request: noul(0.02) };
        expect(await speak('Open Notepad and type hello')).toMatchObject({ piHandOff: true });
        expect(h.pc.commands).toEqual([]);

        const stopped = new AbortController();
        stopped.abort();
        expect(await speak('Open Notepad and type hello', stopped.signal)).not.toHaveProperty('piHandOff');
        for (const refused of [
          { addressed: noul(0.01) }, { target: choice('main_agent', 0.99), needs_confirmation: noul(0.99) },
        ]) {
          overrides = { whole_request: noul(0.02), ...refused };
          expect(await speak('Open Notepad and type hello')).not.toHaveProperty('piHandOff');
        }
        expect(h.pc.commands).toEqual([]);

        overrides = {};
        const single = await speak('Open Notepad');
        expect(single).toMatchObject({ terminalStatus: 'completed' });
        expect(single).not.toHaveProperty('piHandOff');
        expect(h.pc.commands.map(({ command }) => command)).toEqual(['open_app']);

        h.pc.mode = 'silent';
        const cancel = new AbortController();
        const sent = speak('Open Notepad', cancel.signal);
        await vi.waitFor(() => expect(h.pc.commands).toHaveLength(2), { timeout: 5_000 });
        cancel.abort();
        expect(await sent).not.toHaveProperty('piHandOff');
      });

    it.each(['jev', 'microsoft'] as const)(
      'gives PI words it cannot place only as a follow-up with nothing sent, with the %s provider', async (provider) => {
        const unplaced = { target: choice('main_agent', 0.99) };
        let overrides: Record<string, unknown> | 'outage' = unplaced;
        const classifier = providerClassifier(provider, () => overrides);
        const h = pcHarness({ reflexClassifier: classifier, async *piStream() {} });
        const origin: WindowsTurnOrigin = { ownerId: h.owner, clientId: h.lease, surface: 'desktop' };
        const speak = (followUp?: true, text = 'No, the other one') => startWindowsVoiceFastPath(voiceRequest(h),
          classifier, text, randomUUID(), origin, new AbortController().signal, followUp ? { followUp } : {});

        expect(await speak(true)).toMatchObject({ piHandOff: true, followUpHandOff: true });
        expect(await speak()).not.toHaveProperty('piHandOff');
        for (const refused of [
          { addressed: noul(0.01) }, { needs_confirmation: noul(0.99) }, 'outage' as const,
        ]) {
          overrides = refused === 'outage' ? refused : { ...unplaced, ...refused };
          expect(await speak(true)).not.toHaveProperty('piHandOff');
        }
        expect(h.pc.commands).toEqual([]);

        overrides = {};
        expect(await speak(true, 'Open Notepad')).not.toHaveProperty('piHandOff');
        expect(h.pc.commands.map(({ command }) => command)).toEqual(['open_app']);
      });

    it.each(['voice', 'chat'] as const)(
      'carries one PC journey from %s: switch app, click, type, scroll, stop and return', async (input) => {
        const steps = [
          { owner_intent: 'ordered', operation: 'click', target: 'element_0' }, { operation: 'done' },
          { owner_intent: 'scroll', operation: 'scroll_down', target: 'element_0' }, { operation: 'done' },
          { owner_intent: 'scroll', operation: 'scroll_down', target: 'element_0' },
        ];
        // Answered by what was said: Chat asks once before PI and control_windows asks again.
        const route = (body: DecisionBody) => {
          const said = (body as { state?: { text?: string } }).state?.text;
          return (said === 'Open Notepad' ? pcDecision('pc_app_open', 'Notepad')
            : said === 'Go back to Visual Studio Code' ? pcDecision('pc_app_open', 'Visual Studio Code')
              : pcDecision('pc_app_act'))(body);
        };
        const classifier = voiceClassifier(route);
        const h = pcHarness({
          pcActPlanner: scriptedPcAct(steps),
          ...(input === 'voice' ? { reflexClassifier: classifier } : { onDecision: route }),
          async *piStream(turn, { callTool, turnSignal }) {
            if (input === 'chat') await callTool('control_windows', { request: turn.text }, { signal: turnSignal });
            yield 'Checked.';
          },
        });
        const channel = h.app.workspaceCommands.desktopPc;
        const receipt = channel.receipt.bind(channel);
        let hold = false;
        vi.spyOn(channel, 'receipt').mockImplementation((...args) =>
          !(hold && h.pc.commands.at(-1)?.command === 'uia_act') && receipt(...args));
        let spoken = 9_000;
        const run = (text: string, signal = new AbortController().signal) => {
          if (input === 'chat') return h.sendChat(text);
          // Live stores what Dan said under a numeric id, which binds the turn's one write.
          const id = String(spoken += 1);
          h.messages.push({ id, sessionId: '101', role: 'dan', text, model: null, at: new Date() });
          return startWindowsVoiceFastPath(voiceRequest(h), classifier, text, id,
            { ownerId: h.owner, clientId: h.lease, surface: 'desktop' }, signal);
        };

        for (const text of [
          'Open Notepad', 'Click the text editor', 'Type "buy milk tomorrow" into the text editor', 'Scroll down',
        ]) await run(text);

        hold = true;
        const stop = new AbortController();
        const pending = run('Scroll down', stop.signal);
        await vi.waitFor(() => expect(steps).toHaveLength(0), { timeout: 5_000 });
        await vi.waitFor(() => expect(h.pc.commands.at(-1)?.command).toBe('uia_act'), { timeout: 5_000 });
        const sent = h.pc.commands.length;
        if (input === 'voice') stop.abort();
        else {
          const message = [...h.messages].reverse().find((entry) => entry.role === 'dan')!;
          const cancelled = await h.app.inject({
            method: 'POST', url: `/conversation/sessions/${h.sessionId}/turns/${message.id}/cancel`,
            headers: { authorization: 'Bearer a.b.c' },
          });
          expect(cancelled.json()).toEqual({ cancelled: true });
        }
        // Well inside the PC command timeout, which also cancels and would otherwise look like a working Stop.
        await vi.waitFor(() => expect(h.pc.cancelled).toHaveLength(1), { timeout: 5_000 });
        const stopped = await pending;
        if (input === 'voice') expect(stopped).toMatchObject({ terminalStatus: 'unverified' });
        expect(h.pc.commands).toHaveLength(sent);

        hold = false;
        await run('Go back to Visual Studio Code');

        // The quoted write goes into a new tab, so what the open tab already holds stays.
        expect(h.pc.commands
          .filter(({ command }) => command === 'open_app' || command === 'uia_act')
          .map(({ command, arguments: args }) => [command, args.action ?? args.app]))
          .toEqual([
            ['open_app', 'Notepad'], ['uia_act', 'click'], ['open_app', 'Notepad'], ['uia_act', 'type_focused'],
            ['uia_act', 'scroll_down'], ['uia_act', 'scroll_down'], ['open_app', 'Visual Studio Code'],
          ]);
        expect(h.pc.typed).toEqual(['buy milk tomorrow']);
      });

    it('does not tell Dan an app opened when Windows left it behind or never confirmed it', () => {
      expect(pcAppTerminal('pc_open', 'ok', { launched: true, inFront: false, app: 'Notepad' }))
        .toEqual({ status: 'unverified', reply: 'Started Notepad, but could not confirm that it is in front.' });
      expect(pcAppTerminal('pc_open', 'ok', { launched: true, verified: false, app: 'Codex' })).toEqual({
        status: 'unverified', reply: 'Asked Windows to start Codex, but I could not confirm that it opened in front.',
      });
    });

    it('never tells Dan that typed text was sent', () => {
      expect(pcAppTerminal('pc_act', 'ok', { status: 'unverified', steps: 3, textEntered: true, submission: 'unverified' }))
        .toMatchObject({ status: 'unverified', reply: expect.stringContaining('cannot verify') });
      expect(pcAppTerminal('pc_act', 'ok', { status: 'completed', steps: 2, textEntered: true, submission: 'not_attempted' }))
        .toEqual({ status: 'completed', reply: 'Typed it in the app on your PC; I pressed nothing after it.' });
      // A click that could not be checked must not be told as typing.
      const unchecked = 'Jarvis clicked "Start demo" once but could not read the window to check what happened.';
      expect(pcAppTerminal('pc_act', 'ok', {
        status: 'unverified', steps: 1, textEntered: false, submission: 'unverified', result: unchecked,
      })).toEqual({ status: 'unverified', reply: unchecked });
    });

    it('presses nothing once Stop arrives while pc_act is choosing', async () => {
      const stop = new AbortController();
      const decide = vi.fn<PcActPlanner['decide']>(async () => {
        stop.abort();
        return { intent: { kind: 'named' }, operation: 'click', confidence: 0.99, targetIndex: 1 };
      });
      const classifier = voiceClassifier(pcDecision('pc_app_act'));
      const h = pcHarness({ reflexClassifier: classifier, pcActPlanner: { decide }, async *piStream() {} });
      const outcome = await startWindowsVoiceFastPath(
        voiceRequest(h), classifier, 'Click the File menu', randomUUID(),
        { ownerId: h.owner, clientId: h.lease, surface: 'desktop' }, stop.signal,
      );

      expect(decide).toHaveBeenCalledTimes(1);
      expect(h.pc.commands.map(({ command }) => command)).toEqual(['active_window', 'uia_snapshot']);
      expect(outcome.terminalStatus).not.toBe('completed');
    });

    it('never runs a Windows turn on a different computer, and leaves other turns unchanged', async () => {
      const decisionBodies: DecisionBody[] = [];
      let direct: Record<string, unknown> | undefined;
      const h = pcHarness({
        pcClient: randomUUID(),
        onDecision: (body) => {
          decisionBodies.push(body);
          return decisionResponse(body);
        },
        async *piStream(input, { callTool }) {
          if (input.text === 'Open Notepad') await callTool('control_windows', { request: input.text });
          else direct = (await callTool('pc_open', { target: 'app', value: 'Notepad' })).body;
          yield 'Checked.';
        },
      });

      await h.sendChat('Open Notepad');
      expect(decisionBodies).toHaveLength(1);
      expect(JSON.stringify(decisionBodies[0])).not.toContain('pc_app_');
      expect(decisionBodies[0]!.questions).not.toHaveProperty('app_name');

      await h.sendChat('Open the Notepad app');
      expect(direct).toMatchObject({ outcome: 'refused', result: { refused: pcNotOriginComputer } });
      expect(h.pc.commands).toHaveLength(0);

      await h.sendChat('Open Notepad on my PC', { windows: false });
      expect(direct).toMatchObject({ outcome: 'ok' });
      expect(h.pc.commands).toEqual([{ command: 'open_app', arguments: { app: 'Notepad' } }]);
    });

    /**
     * Decision's answers for a message that asks for these apps now. `only` when it asks for nothing else, `together`
     * false when Dan gives the opens an order, `steps` the opening each named app waits behind.
     */
    function alsoOpens(
      apps: string | readonly string[], options: {
        only?: boolean; together?: boolean; count?: number; needsSuccess?: boolean;
        steps?: Readonly<Record<string, number | 'blocked'>>; newDocument?: string;
      } = {},
    ) {
      const names = [apps].flat();
      return async (body: DecisionBody) => {
        const reply = await pcDecision('pc_app_open', names[0], 0.99, options.only ? 0.99 : 0.02)(body)
          .json() as { answers: Record<string, unknown> };
        const answers: Record<string, unknown> = {
          ...reply.answers,
          independent_app_open: noul(0.99),
          app_opens_together: noul(options.together ?? !options.steps ? 0.99 : 0.02),
          only_app_opens: noul(options.only ? 0.99 : 0.02),
          app_open_count: choice(`count_${options.count ?? names.length}`, 0.99),
          ...(body.questions?.app_order_needs_success
            ? { app_order_needs_success: noul(options.needsSuccess === false ? 0.02 : 0.98) } : {}),
        };
        for (const [key, { criteria }] of Object.entries(body.questions ?? {})) {
          if (!key.startsWith('app_at_') || !criteria) continue;
          const id = Object.keys(criteria).find((choiceId) => names.some((name) => criteria[choiceId] === JSON.stringify(name)));
          answers[key] = choice(id ?? 'none', 0.99);
          if (id && options.newDocument && criteria[id] === JSON.stringify(options.newDocument)) {
            answers.app_new_document = choice(`word_${key.slice('app_at_'.length)}`, 0.99);
          }
          const step = options.steps?.[names.find((name) => criteria[id ?? ''] === JSON.stringify(name)) ?? ''] ?? 1;
          const stepKey = key.replace('app_at_', 'app_step_at_');
          const offered = body.questions?.[stepKey]?.criteria;
          const wanted = step === 'blocked' ? step : `step_${step}`;
          if (offered) answers[stepKey] = choice(wanted in offered ? wanted : 'blocked', 0.99);
        }
        return new Response(JSON.stringify({ answers }), { status: 200, headers: { 'content-type': 'application/json' } });
      };
    }

    /**
     * The same answers as Jev sends them when it is less sure of a name: a probability for every choice, and a
     * confidence of (n·p−1)/(n−1) from the largest. `spread` gives each name its own share and the share of "none".
     */
    function spread(
      decide: (body: DecisionBody) => Promise<Response>, shares: Readonly<Record<string, readonly [number, number]>>,
    ) {
      return async (body: DecisionBody) => {
        const { answers } = await (await decide(body)).json() as { answers: Record<string, { choice?: string }> };
        for (const [key, { criteria }] of Object.entries(body.questions ?? {})) {
          const id = answers[key]?.choice ?? '';
          const share = key.startsWith('app_at_')
            ? Object.entries(shares).find(([name]) => criteria?.[id] === JSON.stringify(name))?.[1] : undefined;
          if (!share) continue;
          const [chosen, none] = share;
          const options = Object.keys(criteria!);
          const others = options.filter((option) => option !== id && option !== 'none');
          const probabilities = Object.fromEntries([
            [id, chosen], ['none', others.length ? none : 1 - chosen],
            ...others.map((option) => [option, (1 - chosen - none) / others.length]),
          ]);
          Object.assign(answers[key]!, {
            probabilities, confidence: (options.length * chosen - 1) / (options.length - 1),
          });
        }
        return new Response(JSON.stringify({ answers }), { status: 200, headers: { 'content-type': 'application/json' } });
      };
    }

    it.each([
      // The real message: both names counted, neither choice reached confidence 0.9, so PI started them after 11 s.
      ['both names surely start where Jev says, under confidence 0.9', { Spotify: [0.86, 0.04], Chrome: [0.93, 0.07] },
        ['Spotify', 'Chrome'], { appsNamed: 2, appsUnsure: 0, appsSplit: 0 }],
      ['where one name ends is split', { Spotify: [0.6, 0.02], Chrome: [0.93, 0.07] },
        ['Chrome'], { appsNamed: 1, appsUnsure: 1, appsSplit: 1 }],
      ['it is not sure that any name starts there', { Spotify: [0.8, 0.2], Chrome: [0.85, 0.15] },
        [], { appsNamed: 0, appsUnsure: 2, appsSplit: 0 }],
    ] as const)('names apps from every choice\'s probability when %s', async (_case, shares, sent, logged) => {
      const lines: string[] = [];
      const h = pcHarness({
        onDecision: spread(alsoOpens(['Spotify', 'Chrome'], { only: true }), shares),
        onLog: (line) => { lines.push(line); },
        async *piStream() { yield 'On it.'; },
      });

      await h.sendChat('Åbn Spotify og Chrome');

      expect(opened(h)).toEqual(sent);
      expect(h.piInputs).toHaveLength(sent.length === 2 ? 0 : 1);
      expect(JSON.parse(lines.find((line) => line.includes('"reflex.decision"'))!))
        .toMatchObject({ ...logged, appsCounted: 2 });
    });

    function heldReceipts(h: ReturnType<typeof pcHarness>) {
      const channel = h.app.workspaceCommands.desktopPc;
      const receipt = channel.receipt.bind(channel);
      const held: Array<() => void> = [];
      const spy = vi.spyOn(channel, 'receipt').mockImplementation((...args) => {
        held.push(() => { receipt(...args); });
        return true;
      });
      return () => { spy.mockRestore(); held.splice(0).forEach((release) => release()); };
    }

    const launches = (h: ReturnType<typeof pcHarness>) =>
      h.pc.commands.filter(({ command }) => command === 'open_app').length;

    const flight = 'Åbn Chrome og find en billig flybillet fra København til Barcelona i næste uge, helst uden mellemlanding';

    it('opens the app at once, gives PI the whole Chat message, and holds PI\'s PC work for the one receipt', async () => {
      const results: Array<Record<string, unknown>> = [];
      let asked = false;
      const h = pcHarness({
        onDecision: alsoOpens('Chrome'),
        async *piStream(_input, { callTool }) {
          asked = true;
          results.push((await callTool('pc_media', { action: 'mute' })).body);
          for (const value of ['Google Chrome', 'chrome browser']) {
            results.push((await callTool('pc_open', { target: 'app', value })).body);
          }
          yield 'Searching.';
        },
      });
      const release = heldReceipts(h);

      const turn = h.sendChat(flight);
      await vi.waitFor(() => expect(asked).toBe(true), { timeout: 10_000 });
      expect(h.piInputs.map((input) => [input.text, input.fastPathNote])).toEqual(
        [[flight, expect.stringContaining('Opening Chrome for this message now. Not confirmed yet. Do not open it again.')]]);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(results).toEqual([]);
      expect(h.pc.commands).toEqual([{ command: 'open_app', arguments: { app: 'Chrome' } }]);

      release();
      expect((await turn).statusCode).toBe(200);

      expect(results).toMatchObject([
        { outcome: 'ok' },
        { outcome: 'ok', result: { app: 'Google Chrome', alreadyOpened: true } },
        { outcome: 'ok', result: { alreadyOpened: true } },
      ]);
      expect(launches(h)).toBe(1);
      expect(h.pc.commands.at(-1)).toMatchObject({ command: 'media' });
      expect(h.messages.at(-1)).toMatchObject({ text: 'Searching.', model: 'pi' });
    });

    it.each([
      ['the PC does not have the app', 'Photoshop', 'healthy', 'I could not open Photoshop', 2],
      ['the receipt proves nothing', 'Chrome', 'garbled', 'Chrome may or may not have opened', 1],
    ] as const)('tells Dan the truth in Chat when %s', async (_case, app, mode, said, opens) => {
      const h = pcHarness({
        onDecision: alsoOpens(app),
        async *piStream(_input, { callTool }) {
          await callTool('pc_open', { target: 'app', value: app });
          yield 'Searching.';
        },
      });
      h.pc.mode = mode;

      await h.sendChat(`Åbn ${app} og find en billig flybillet`);

      expect(h.messages.at(-1)!.text).toContain('Searching.');
      expect(h.messages.at(-1)!.text).toContain(said);
      // Only a refusal, where nothing happened, leaves the app open to another try.
      expect(launches(h)).toBe(opens);
    });

    /** Well past 200 characters and 40 words, over several lines, with work to be done in Dan's order. */
    const orderedRequest = [
      'Åbn Visual Studio Code, mens du gør resten af det her for mig i den rækkefølge jeg skriver det:',
      '',
      '1. Find en billig flybillet fra København til Barcelona i næste uge, helst uden mellemlanding og med afgang om formiddagen.',
      '2. Når du har fundet den, så tjek min kalender for onsdag og torsdag og se, om afgangen passer med mine møder.',
      '3. Skriv derefter en kort note med pris, afgangstid og flyselskab.',
      '4. Og slå til sidst lyden fra på computeren, når noten er skrevet.',
    ].join('\n');

    it('opens the app a long multi-line Chat message asks for once, and gives PI every instruction in order', async () => {
      const bodies: DecisionBody[] = [];
      let asked = false;
      const h = pcHarness({
        onDecision: (body) => { bodies.push(body); return alsoOpens('Visual Studio Code')(body); },
        async *piStream(_input, { callTool }) {
          asked = true;
          await callTool('pc_open', { target: 'app', value: 'Visual Studio Code' });
          await callTool('pc_media', { action: 'mute' });
          yield 'Done in order.';
        },
      });
      const release = heldReceipts(h);

      const turn = h.sendChat(orderedRequest);
      await vi.waitFor(() => expect(asked).toBe(true), { timeout: 10_000 });
      await new Promise((resolve) => setTimeout(resolve, 50));
      // Nothing that depends on the message's later steps runs ahead of PI.
      expect(h.pc.commands).toEqual([{ command: 'open_app', arguments: { app: 'Visual Studio Code' } }]);
      release();
      expect((await turn).statusCode).toBe(200);

      expect(orderedRequest.length).toBeGreaterThan(200);
      expect(h.piInputs.map((input) => input.text)).toEqual([orderedRequest]);
      expect(h.piInputs[0]!.fastPathNote).toContain('Opening Visual Studio Code for this message now.');
      expect(bodies).toHaveLength(1);
      expect((bodies[0] as { state: { text: string } }).state.text).toBe(orderedRequest);
      expect(launches(h)).toBe(1);
      expect(h.pc.commands.map(({ command }) => command).filter((command) => command === 'media')).toHaveLength(1);
      expect(h.pc.commands.at(-1)).toMatchObject({ command: 'media' });
    });

    const filler = (count: number) => Array.from({ length: count }, (_, index) => `ord${index}`).join(' ');

    it('finds apps far apart in a long message, and leaves one past the Decision budget to PI', async () => {
      const bodies: DecisionBody[] = [];
      const h = pcHarness({
        onDecision: (body) => { bodies.push(body); return alsoOpens(['Chrome', 'Spotify'])(body); },
        async *piStream() { yield 'On it.'; },
      });
      const long = `Åbn Chrome og læs det her: ${filler(200)} og åbn Spotify`;
      const tooLong = `Åbn Chrome og læs det her: ${filler(1_200)} og åbn Spotify`;

      await h.sendChat(long);
      expect(Object.values(bodies[0]!.questions ?? {})
        .every(({ criteria }) => Object.keys(criteria ?? {}).length <= 255)).toBe(true);
      expect(h.pc.commands.map(({ arguments: args }) => args)).toEqual([{ app: 'Chrome' }, { app: 'Spotify' }]);

      await h.sendChat(tooLong);
      expect(Object.keys(bodies[1]?.questions ?? {}).filter((key) => key.startsWith('app_at_'))).toEqual([]);
      expect(launches(h)).toBe(2);
      expect(h.piInputs.map((input) => input.text)).toEqual([long, tooLong]);
      expect(h.piInputs[1]!.fastPathNote).toBeUndefined();
    });

    function liveHost(h: ReturnType<typeof pcHarness>, piRuns: PiVoiceTurn[]): VoiceToolHost {
      return {
        app: h.app, request: voiceRequest(h), log: h.app.log, clock: { now: () => 0 }, language: 'da',
        sessionSignal: new AbortController().signal, ownerId: h.owner, ownerSessionId: undefined,
        uiNavSessionId: 'voice-nav', voiceScope: 'windows',
        piTurns: {
          run: async (turn: PiVoiceTurn) => {
            piRuns.push(turn);
            return { outcome: 'ok', reply: 'Searching.', acknowledged: true };
          },
          cancel: () => {},
        },
        windowsControlTiming: { beginAttempt: () => undefined }, iphoneVision: undefined,
        captureWindowsScreen: () => undefined, getActiveUiNavSession: () => undefined, emitToolState: () => {},
        refreshProactiveContext: async () => undefined, formatVoiceConversationContext: () => undefined,
      } as unknown as VoiceToolHost;
    }

    const speak = (
      h: ReturnType<typeof pcHarness>, piRuns: PiVoiceTurn[], tool: string, text: string,
      signal = new AbortController().signal,
    ) =>
      handOffToPi(createVoiceToolExecutor(liveHost(h, piRuns))).execute({
        request: {
          tool: tool as typeof VOICE_TOOL_ASK_JARVIS, callId: 'call-1', turnId: 'turn-1', text,
          messageId: '4711', sessionId: '101', carPlay: false, typed: false,
          windowsOrigin: { ownerId: h.owner, clientId: h.lease, surface: 'desktop' },
        },
        signal, isCurrent: () => true, dispatched: () => {},
      });

    const opened = (h: ReturnType<typeof pcHarness>) =>
      h.pc.commands.filter(({ command }) => command === 'open_app').map(({ arguments: args }) => args.app);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
    const liveTools = [VOICE_TOOL_CONTROL_WINDOWS, VOICE_TOOL_ASK_JARVIS];

    it.each([
      ['Open Spotify then Chrome', ['Spotify', 'Chrome']],
      ['Open Chrome after Spotify', ['Chrome', 'Spotify']],
    ])('sends Chat "%s" in Dan\'s order itself, the second only after the first receipt', async (text, named) => {
      const bodies: DecisionBody[] = [];
      const h = pcHarness({
        onDecision: (body) => { bodies.push(body); return alsoOpens(named, { only: true, steps: { Chrome: 2 } })(body); },
        async *piStream() {},
      });
      const release = heldReceipts(h);

      const turn = h.sendChat(text);
      await vi.waitFor(() => expect(launches(h)).toBe(1), { timeout: 10_000 });
      await settle();
      expect(opened(h)).toEqual(['Spotify']);
      release();

      expect((await turn).statusCode).toBe(200);
      expect(opened(h)).toEqual(['Spotify', 'Chrome']);
      expect(h.messages.at(-1)).toMatchObject({ text: 'Opened Spotify and Google Chrome.' });
      expect(h.piInputs).toEqual([]);
      expect(bodies).toHaveLength(1);
    });

    it.each(liveTools)('keeps an ordered pair in Live %s, without PI and once when the handoff repeats', async (tool) => {
      const piRuns: PiVoiceTurn[] = [];
      const h = pcHarness({
        onDecision: alsoOpens(['Chrome', 'Spotify'], { only: true, steps: { Chrome: 2 } }), async *piStream() {},
      });
      const release = heldReceipts(h);

      const spoken = speak(h, piRuns, tool, 'Open Chrome after Spotify');
      await vi.waitFor(() => expect(launches(h)).toBe(1), { timeout: 10_000 });
      await settle();
      expect(opened(h)).toEqual(['Spotify']);
      release();
      const first = await spoken;
      await speak(h, piRuns, tool, 'Open Chrome after Spotify');

      expect(first).toMatchObject({ kind: 'output', output: { ok: true } });
      expect(opened(h)).toEqual(['Spotify', 'Chrome']);
      expect(piRuns).toEqual([]);
    });

    it.each([
      ['needs the first', true, 'healthy', ['Photoshop', 'Chrome'], ['Photoshop'],
        'I did not open Chrome because Photoshop did not open.'],
      ['cannot prove the first', true, 'garbled', ['Spotify', 'Chrome'], ['Spotify'],
        'I did not open Chrome because Spotify may not have opened.'],
      ['only states the order', false, 'healthy', ['Photoshop', 'Chrome'], ['Photoshop', 'Chrome'],
        'Opened Google Chrome.'],
    ] as const)('holds or sends the second app when Dan %s', async (_case, needsSuccess, mode, apps, sent, said) => {
      const piRuns: PiVoiceTurn[] = [];
      const decide = alsoOpens(apps, { only: true, needsSuccess, steps: { Chrome: 2 } });
      const chat = pcHarness({ onDecision: decide, async *piStream() {} });
      const live = pcHarness({ onDecision: decide, async *piStream() {} });
      chat.pc.mode = mode;
      live.pc.mode = mode;

      await chat.sendChat(`Open ${apps[0]} then Chrome`);
      const spoken = await speak(live, piRuns, VOICE_TOOL_CONTROL_WINDOWS, `Open ${apps[0]} then Chrome`);

      expect([opened(chat), opened(live)]).toEqual([sent, sent]);
      expect(chat.messages.at(-1)!.text).toContain(said);
      expect(JSON.stringify(spoken)).toContain(said);
      expect([...chat.piInputs, ...piRuns]).toEqual([]);
    });

    it('never sends a second app early when the first name is unknown', async () => {
      const piRuns: PiVoiceTurn[] = [];
      const decide = alsoOpens(['Chrome'], { only: true, count: 2, steps: { Chrome: 2 } });
      const chat = pcHarness({ onDecision: decide, async *piStream() { yield 'On it.'; } });
      const live = pcHarness({ onDecision: decide, async *piStream() {} });

      await chat.sendChat('Open that editor, then Chrome');
      await speak(live, piRuns, VOICE_TOOL_CONTROL_WINDOWS, 'Open that editor, then Chrome');

      expect([opened(chat), opened(live)]).toEqual([[], []]);
      expect(chat.piInputs).toHaveLength(1);
      expect(piRuns).toHaveLength(1);
    });

    it('opens the ready app now and leaves one that waits on other work to PI, never both', async () => {
      const piRuns: PiVoiceTurn[] = [];
      const decide = alsoOpens(['Spotify', 'Chrome'], { steps: { Chrome: 'blocked' } });
      const chat = pcHarness({ onDecision: decide, async *piStream() { yield 'On it.'; } });
      const live = pcHarness({ onDecision: decide, async *piStream() {} });
      const text = 'Open Spotify, and Chrome once you know which flight it is';

      await chat.sendChat(text);
      await speak(live, piRuns, VOICE_TOOL_ASK_JARVIS, text);
      await settle();

      expect([opened(chat), opened(live)]).toEqual([['Spotify'], ['Spotify']]);
      expect(chat.piInputs[0]!.fastPathNote).toContain('Opening Spotify for this message now.');
      expect(piRuns[0]!.fastPath?.note).toContain('Opening Spotify for this message now.');
    });

    it.each(['supported', 'older'] as const)(
      'opens "a new tab" itself in Chat and Live with no planner, and tells the truth on a %s PC app',
      async (mode) => {
        const piRuns: PiVoiceTurn[] = [];
        const decide = alsoOpens('Notepad', { only: true, newDocument: 'Notepad' });
        const chat = pcHarness({ onDecision: decide, async *piStream() {} });
        const live = pcHarness({ onDecision: decide, async *piStream() {} });
        chat.pc.newDocuments = mode;
        live.pc.newDocuments = mode;

        await chat.sendChat('Open Notepad in a new tab');
        const spoken = await speak(live, piRuns, VOICE_TOOL_CONTROL_WINDOWS, 'Open Notepad in a new tab');

        const sent = [{ command: 'open_app', arguments: { app: 'Notepad', newDocument: true } }];
        expect([chat.pc.commands, live.pc.commands]).toStrictEqual([sent, sent]);
        const said = mode === 'older' ? 'nothing was typed' : 'Opened Notepad.';
        expect(chat.messages.at(-1)!.text).toContain(said);
        expect(JSON.stringify(spoken)).toContain(said);
        expect([...chat.piInputs, ...piRuns]).toEqual([]);
      },
    );

    it('opens a website in the internal browser itself for a whole Chat message, without the planner', async () => {
      const h = pcHarness({
        onDecision: (body) => {
          const overrides: Record<string, unknown> = { target: choice('group_tools', 0.99), whole_request: noul(0.99) };
          for (const [key, { criteria }] of Object.entries(body.questions ?? {})) {
            const web = Object.keys(criteria ?? {}).find((id) => id === 'open_web_youtube');
            if (web) overrides[key] = choice(web, 0.99);
          }
          return decisionResponse(body, overrides);
        },
        onBrowserFrame: (frame) => frame.kind === 'open' ? { tabId: frame.tabId } : {
          tabId: frame.tabId, snapshotId: randomUUID(), title: 'YouTube', url: 'https://www.youtube.com/', elements: [],
        },
        async *piStream() { yield 'Not used.'; },
      });

      await h.sendChat('Open YouTube');

      expect(h.browserDispatches.filter(({ kind }) => kind === 'open')).toHaveLength(1);
      expect(h.piInputs).toEqual([]);
      expect(h.messages.at(-1)).toMatchObject({ role: 'jarvis', model: null });
    });

    it('keeps more than four openings in Dan\'s order in Chat and Live without the planner', async () => {
      const piRuns: PiVoiceTurn[] = [];
      const apps = ['Paint', 'Spotify', 'Codex', 'Notepad', 'Chrome', 'Edge'];
      const decide = alsoOpens(apps, {
        only: true, needsSuccess: false, steps: { Spotify: 2, Codex: 3, Notepad: 4, Chrome: 5, Edge: 6 },
      });
      const chat = pcHarness({ onDecision: decide, async *piStream() {} });
      const live = pcHarness({ onDecision: decide, async *piStream() {} });
      const text = 'Open Paint, then Spotify, then Codex, then Notepad, then Chrome, then Edge';

      await chat.sendChat(text);
      await speak(live, piRuns, VOICE_TOOL_CONTROL_WINDOWS, text);

      expect([opened(chat), opened(live)]).toEqual([apps, apps]);
      expect([...chat.piInputs, ...piRuns]).toEqual([]);
    });

    it('runs ordered opens beside PI\'s other work, without PI waiting to be given the message', async () => {
      let asked = false;
      const h = pcHarness({
        onDecision: alsoOpens(['Spotify', 'Chrome'], { steps: { Chrome: 2 } }),
        async *piStream(_input, { callTool }) {
          asked = true;
          await callTool('pc_media', { action: 'mute' });
          yield 'Done.';
        },
      });
      const release = heldReceipts(h);

      const turn = h.sendChat('Open Spotify then Chrome, and find a flight');
      await vi.waitFor(() => expect(asked).toBe(true), { timeout: 10_000 });
      await settle();
      expect(h.pc.commands.map(({ command }) => command)).toEqual(['open_app']);
      release();
      expect((await turn).statusCode).toBe(200);

      // PI's own PC call waits behind both launches.
      expect(h.pc.commands.map(({ command }) => command).filter((command) => command === 'open_app' || command === 'media'))
        .toEqual(['open_app', 'open_app', 'media']);
      expect(h.piInputs[0]!.fastPathNote).toContain('Opening Spotify and Chrome');
    });

    it('sends nothing more once Dan stops a Chat or Live turn between two ordered apps', async () => {
      const decide = alsoOpens(['Spotify', 'Chrome'], { only: true, needsSuccess: false, steps: { Chrome: 2 } });
      const chat = pcHarness({ onDecision: decide, async *piStream() {} });
      const releaseChat = heldReceipts(chat);
      const turn = chat.sendChat('Open Spotify then Chrome');
      await vi.waitFor(() => expect(launches(chat)).toBe(1), { timeout: 10_000 });
      const stopped = await chat.app.inject({
        method: 'POST', url: `/conversation/sessions/${chat.sessionId}/turns/${chat.messages[0]!.id}/cancel`,
        headers: { authorization: 'Bearer a.b.c' },
      });
      releaseChat();
      await turn;

      const stop = new AbortController();
      const live = pcHarness({ onDecision: decide, async *piStream() {} });
      const releaseLive = heldReceipts(live);
      const spoken = speak(live, [], VOICE_TOOL_CONTROL_WINDOWS, 'Open Spotify then Chrome', stop.signal);
      await vi.waitFor(() => expect(launches(live)).toBe(1), { timeout: 10_000 });
      stop.abort();
      releaseLive();
      await spoken.catch(() => undefined);
      await settle();

      expect(stopped.json()).toEqual({ cancelled: true });
      expect([opened(chat), opened(live)]).toEqual([['Spotify'], ['Spotify']]);
    });

    it.each([
      ['pc_app_close', 'Close Notepad', ['close_app'], 'Asked the app to close'],
      ['mute', 'Mute my PC', ['media'], 'Sent the media key to your PC.'],
    ])('sends Chat\'s %s itself, without PI', async (route, text, sent, said) => {
      const bodies: DecisionBody[] = [];
      const h = pcHarness({
        onDecision: (body) => {
          bodies.push(body);
          if (route !== 'mute') return pcDecision(route, 'Notepad')(body);
          const overrides: Record<string, unknown> = { whole_request: noul(0.99) };
          for (const [key, { criteria }] of Object.entries(body.questions ?? {})) {
            const id = Object.keys(criteria ?? {}).find((choiceId) => criteria![choiceId]!.includes('"mute"'));
            if (id) overrides[key] = choice(id, 0.99);
            else if (criteria && 'group_tools' in criteria) overrides[key] = choice('group_tools', 0.99);
          }
          return decisionResponse(body, overrides);
        },
        async *piStream() { yield 'On it.'; },
      });

      await h.sendChat(text);

      expect(h.pc.commands.map(({ command }) => command)).toEqual(sent);
      expect(h.messages.at(-1)!.text).toContain(said);
      expect(h.piInputs).toEqual([]);
      expect(bodies).toHaveLength(1);
    });

    it.each(['Open Spotify and Chrome', 'Åbn Spotify og Chrome'])(
      'answers Chat "%s" from one Decision request, with every launch sent before any receipt and no PI',
      async (text) => {
        const bodies: DecisionBody[] = [];
        const h = pcHarness({
          onDecision: (body) => { bodies.push(body); return alsoOpens(['Spotify', 'Chrome'], { only: true })(body); },
          async *piStream() {},
        });
        const release = heldReceipts(h);

        const turn = h.sendChat(text);
        await vi.waitFor(() => expect(launches(h)).toBe(2), { timeout: 10_000 });
        release();

        expect((await turn).statusCode).toBe(200);
        expect(h.pc.commands.filter(({ command }) => command === 'open_app').map(({ arguments: args }) => args))
          .toEqual([{ app: 'Spotify' }, { app: 'Chrome' }]);
        expect(h.messages.at(-1)).toMatchObject({ text: 'Opened Spotify and Google Chrome.' });
        expect(h.piInputs).toEqual([]);
        expect(bodies).toHaveLength(1);
      },
    );

    it.each([
      ['a control call', VOICE_TOOL_CONTROL_WINDOWS, { status: 'completed', message: 'Opened Spotify and Google Chrome.' }],
      ['a direct ask_jarvis call', VOICE_TOOL_ASK_JARVIS, { outcome: 'ok', answer: 'Opened Spotify and Google Chrome.' }],
    ] as const)('opens every app for %s in Live Voice without PI', async (_case, tool, output) => {
      const piRuns: PiVoiceTurn[] = [];
      const h = pcHarness({ onDecision: alsoOpens(['Spotify', 'Chrome'], { only: true }), async *piStream() {} });
      const release = heldReceipts(h);

      const spoken = speak(h, piRuns, tool, 'Åbn Spotify og Chrome');
      await vi.waitFor(() => expect(launches(h)).toBe(2), { timeout: 10_000 });
      release();

      expect(await spoken).toMatchObject({ kind: 'output', output: { ok: true, ...output } });
      expect(piRuns).toEqual([]);
      expect(launches(h)).toBe(2);
    });

    it('launches an app named twice only once', async () => {
      const h = pcHarness({
        onDecision: alsoOpens(['Chrome', 'Google Chrome', 'Spotify'], { only: true, count: 2 }),
        async *piStream() {},
      });

      await h.sendChat('Open Chrome, Google Chrome and Spotify');

      expect(h.pc.commands.map(({ arguments: args }) => args)).toEqual([{ app: 'Chrome' }, { app: 'Spotify' }]);
      expect(h.piInputs).toEqual([]);
    });

    it('launches Notepad and Notepad++ as two apps, and gives a later open that app\'s own receipt', async () => {
      const results: Array<Record<string, unknown>> = [];
      const h = pcHarness({
        onDecision: alsoOpens(['Notepad', 'Notepad++']),
        async *piStream(_input, { callTool }) {
          for (const value of ['Notepad plus plus', 'notepad.exe']) {
            results.push((await callTool('pc_open', { target: 'app', value })).body);
          }
          yield 'Both are open.';
        },
      });

      await h.sendChat('Open Notepad and Notepad++ and find a flight');

      expect(h.pc.commands.filter(({ command }) => command === 'open_app').map(({ arguments: args }) => args))
        .toEqual([{ app: 'Notepad' }, { app: 'Notepad++' }]);
      expect(results).toMatchObject([
        { outcome: 'ok', result: { windowId: snapshotIdFor('window', 'notepad++') } },
        { outcome: 'ok', result: { windowId: snapshotIdFor('window', 'notepad') } },
      ]);
    });

    it.each([
      ['C#', 'C++', false], ['Visual C', 'Visual C#', false], ['C#', 'C sharp', true],
      ['C++.exe', 'C plus plus app', true], ['Notesblok', 'Notepad', true],
    ])('tells whether "%s" and "%s" are one app by their symbols or Danish name: %s', (first, second, same) => {
      expect(isSameApp(first, second)).toBe(same);
    });

    it.each([
      ['one app is missing', 'healthy', ['Photoshop', 'Chrome'],
        ['Opened Google Chrome.', 'I could not open Photoshop']],
      ['no receipt proves anything', 'garbled', ['Spotify', 'Chrome'],
        ['Spotify may or may not have opened', 'Chrome may or may not have opened']],
    ] as const)('reports each app truthfully when %s, without retrying', async (_case, mode, apps, said) => {
      const h = pcHarness({ onDecision: alsoOpens(apps, { only: true }), async *piStream() {} });
      h.pc.mode = mode;

      await h.sendChat(`Åbn ${apps[0]} og ${apps[1]}`);

      for (const part of said) expect(h.messages.at(-1)!.text).toContain(part);
      expect(launches(h)).toBe(2);
      expect(h.piInputs).toEqual([]);
    });

    it('asks PI for an app Decision could not name', async () => {
      const h = pcHarness({
        onDecision: alsoOpens('Spotify', { only: true, count: 2 }),
        async *piStream() { yield 'On it.'; },
      });

      await h.sendChat('Open Spotify and that other one');

      expect(opened(h)).toEqual(['Spotify']);
      expect(h.piInputs[0]!.fastPathNote).toContain('Opening Spotify for this message now.');
    });

    /** The same answers, with the route split between the two apps and one judgment less sure. */
    function lessSure(doubt: { together?: number; chromeName?: number; step?: number } = {}) {
      return async (body: DecisionBody) => {
        const { answers } = await (await alsoOpens(['Spotify', 'Chrome'], { only: true })(body)).json() as {
          answers: Record<string, { choice?: string; confidence?: number; noul?: number }>;
        };
        for (const [key, { criteria }] of Object.entries(body.questions ?? {})) {
          if (criteria && 'pc_app_open' in criteria) answers[key] = choice('pc_app_open', 0.7);
          const chosen = criteria?.[answers[key]?.choice ?? ''];
          if (key.startsWith('app_at_') && chosen === '"Chrome"' && doubt.chromeName !== undefined) {
            answers[key]!.confidence = doubt.chromeName;
          }
          if (key.startsWith('app_step_at_') && answers[key] && doubt.step !== undefined) {
            answers[key].confidence = doubt.step;
          }
        }
        if (doubt.together !== undefined) answers.app_opens_together = noul(doubt.together);
        return new Response(JSON.stringify({ answers }), { status: 200, headers: { 'content-type': 'application/json' } });
      };
    }

    it.each([
      ['only the route is split between them', {}, ['Spotify', 'Chrome'],
        { reason: 'executed', appTogether: '≥0.9', appsNamed: 2, appsUnsure: 0, appsHeld: 0 }],
      ['each app is sure to start at once although "together" is not', { together: 0.7 }, ['Spotify', 'Chrome'],
        { reason: 'executed', appTogether: '0.5–0.8', appsNamed: 2, appsHeld: 0 }],
      ['neither their order nor "together" is sure', { together: 0.7, step: 0.6 }, [],
        { reason: 'low_confidence', appTogether: '0.5–0.8', appsNamed: 2, appsHeld: 2 }],
      ['the steps contradict "together"', { together: 0.3 }, [],
        { appTogether: '<0.5', appsNamed: 2, appsHeld: 2 }],
      ['one name is unsure', { chromeName: 0.6 }, ['Spotify'],
        { reason: 'app_opens_selected', appTogether: '≥0.9', appsNamed: 1, appsUnsure: 1 }],
    ] as const)('launches what is sure and logs which gate decided when %s', async (_case, doubt, sent, logged) => {
      const lines: string[] = [];
      const h = pcHarness({
        onDecision: lessSure(doubt), onLog: (line) => { lines.push(line); },
        async *piStream() { yield 'On it.'; },
      });

      await h.sendChat('Åbn Spotify og Chrome');

      expect(opened(h)).toEqual(sent);
      expect(h.piInputs).toHaveLength(sent.length === 2 ? 0 : 1);
      const decisions = lines.filter((line) => line.includes('"reflex.decision"'));
      expect(decisions).toHaveLength(1);
      expect(JSON.parse(decisions[0]!)).toMatchObject({ ...logged, appsCounted: 2, appIndependent: '≥0.9' });
      expect(decisions[0]).not.toMatch(/Spotify|Chrome/u);
      const steps = lines.filter((line) => line.includes('"app.open_step"'));
      expect(steps.join()).not.toMatch(/Spotify|Chrome/u);
      expect(steps.filter((line) => line.includes('"dispatched"'))).toHaveLength(sent.length);
    });

    it('opens two apps beside PI for a long message whose later steps depend on them', async () => {
      const message = [
        'Open Chrome and Spotify now.',
        '',
        'When both are open, find a cheap flight from Copenhagen to Barcelona next week, preferably direct and in the morning,',
        'then check my calendar for Wednesday and Thursday, write a short note with the price and the airline,',
        'and only when the note is written, mute the sound on the computer.',
      ].join('\n');
      const results: Array<Record<string, unknown>> = [];
      let asked = false;
      const h = pcHarness({
        onDecision: alsoOpens(['Chrome', 'Spotify']),
        async *piStream(_input, { callTool }) {
          asked = true;
          for (const value of ['Google Chrome', 'Spotify']) {
            results.push((await callTool('pc_open', { target: 'app', value })).body);
          }
          results.push((await callTool('pc_media', { action: 'mute' })).body);
          yield 'Done in order.';
        },
      });
      const release = heldReceipts(h);

      const turn = h.sendChat(message);
      await vi.waitFor(() => expect(asked).toBe(true), { timeout: 10_000 });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(h.pc.commands.map(({ arguments: args }) => args)).toEqual([{ app: 'Chrome' }, { app: 'Spotify' }]);
      expect(results).toEqual([]);
      release();
      expect((await turn).statusCode).toBe(200);

      expect(message.length).toBeGreaterThan(200);
      expect(h.piInputs.map((input) => input.text)).toEqual([message]);
      expect(h.piInputs[0]!.fastPathNote)
        .toContain('Opening Chrome and Spotify for this message now. Not confirmed yet. Do not open them again.');
      expect(results).toMatchObject([{ outcome: 'ok' }, { outcome: 'ok' }, { outcome: 'ok' }]);
      expect(launches(h)).toBe(2);
      expect(h.pc.commands.map(({ command }) => command)).toContain('focus_window');
      expect(h.pc.commands.at(-1)).toMatchObject({ command: 'media' });
    });

    it.each([
      ['a control call handed to PI', VOICE_TOOL_CONTROL_WINDOWS],
      ['a direct ask_jarvis call', VOICE_TOOL_ASK_JARVIS],
    ] as const)('passes a long multi-line spoken request to PI whole, with one launch, for %s', async (_case, tool) => {
      const piRuns: PiVoiceTurn[] = [];
      const h = pcHarness({ onDecision: alsoOpens('Visual Studio Code'), async *piStream() {} });
      const host = {
        app: h.app, request: voiceRequest(h), log: h.app.log, clock: { now: () => 0 }, language: 'da',
        sessionSignal: new AbortController().signal, ownerId: h.owner, ownerSessionId: undefined,
        uiNavSessionId: 'voice-nav', voiceScope: 'windows',
        piTurns: {
          run: async (turn: PiVoiceTurn) => {
            piRuns.push(turn);
            return { outcome: 'ok', reply: 'Done in order.', acknowledged: true };
          },
          cancel: () => {},
        },
        windowsControlTiming: { beginAttempt: () => undefined }, iphoneVision: undefined,
        captureWindowsScreen: () => undefined, getActiveUiNavSession: () => undefined, emitToolState: () => {},
        refreshProactiveContext: async () => undefined, formatVoiceConversationContext: () => undefined,
      } as unknown as VoiceToolHost;

      const result = await handOffToPi(createVoiceToolExecutor(host)).execute({
        request: {
          tool, callId: 'call-1', turnId: 'turn-1', text: orderedRequest, messageId: '4711', sessionId: '101',
          carPlay: false, typed: false,
          windowsOrigin: { ownerId: h.owner, clientId: h.lease, surface: 'desktop' },
        },
        signal: new AbortController().signal, isCurrent: () => true, dispatched: () => {},
      });

      expect(result).toMatchObject({ kind: 'output', output: { ok: true, answer: 'Done in order.' } });
      expect(piRuns).toHaveLength(1);
      expect(piRuns[0]).toMatchObject({
        text: orderedRequest,
        fastPath: { note: expect.stringContaining('Opening Visual Studio Code for this message now.') },
      });
      expect(h.pc.commands).toEqual([{ command: 'open_app', arguments: { app: 'Visual Studio Code' } }]);
    });

    it.each([
      ['a control call handed to PI', VOICE_TOOL_CONTROL_WINDOWS, 'healthy'],
      ['a direct ask_jarvis call', VOICE_TOOL_ASK_JARVIS, 'healthy'],
      ['a direct ask_jarvis call whose receipt proves nothing', VOICE_TOOL_ASK_JARVIS, 'garbled'],
    ] as const)('opens the app once beside PI for %s in Live Voice', async (_case, tool, mode) => {
      const decisions: DecisionBody[] = [];
      const piRuns: PiVoiceTurn[] = [];
      const h = pcHarness({
        onDecision: (body) => { decisions.push(body); return alsoOpens('Chrome')(body); },
        async *piStream() {},
      });
      const host = {
        app: h.app, request: voiceRequest(h), log: h.app.log, clock: { now: () => 0 }, language: 'da',
        sessionSignal: new AbortController().signal, ownerId: h.owner, ownerSessionId: undefined,
        uiNavSessionId: 'voice-nav', voiceScope: 'windows',
        piTurns: {
          run: async (turn: PiVoiceTurn) => {
            piRuns.push(turn);
            return { outcome: 'ok', reply: 'Searching.', acknowledged: true };
          },
          cancel: () => {},
        },
        windowsControlTiming: { beginAttempt: () => undefined }, iphoneVision: undefined,
        captureWindowsScreen: () => undefined, getActiveUiNavSession: () => undefined, emitToolState: () => {},
        refreshProactiveContext: async () => undefined, formatVoiceConversationContext: () => undefined,
      } as unknown as VoiceToolHost;
      const release = heldReceipts(h);
      h.pc.mode = mode;
      let settled = false;

      const spoken = handOffToPi(createVoiceToolExecutor(host)).execute({
        request: {
          tool, callId: 'call-1', turnId: 'turn-1', text: flight, messageId: '4711', sessionId: '101',
          carPlay: false, typed: false,
          windowsOrigin: { ownerId: h.owner, clientId: h.lease, surface: 'desktop' },
        },
        signal: new AbortController().signal, isCurrent: () => true, dispatched: () => {},
      }).finally(() => { settled = true; });
      await vi.waitFor(() => expect(piRuns).toHaveLength(1), { timeout: 10_000 });

      expect(piRuns[0]).toMatchObject({
        text: flight, fastPath: { note: expect.stringContaining('Opening Chrome for this message now.') },
      });
      expect(h.pc.commands).toEqual([{ command: 'open_app', arguments: { app: 'Chrome' } }]);
      expect(settled).toBe(false);
      release();
      const result = await spoken;

      expect(result).toMatchObject({ kind: 'output', output: { ok: true, answer: 'Searching.' } });
      if (mode === 'healthy') expect(result).not.toHaveProperty('output.appLaunchProblem');
      else expect(result).toHaveProperty('output.appLaunchProblem', expect.stringContaining('may or may not have opened'));
      expect(decisions).toHaveLength(1);
      expect(launches(h)).toBe(1);
    });

    it.each([
      ['Chat', 'Open Notepad and write my calendar for next week in a new blank tab',
        'Mon 09:00 Standup; Wed 13:00 Dentist'],
      ['Chat', 'Åbn Notepad og skriv mine opgaver fra vaulten i en ny tom fane',
        'Ring til tandlægen; Skriv rapporten'],
      ['Live Voice', 'Åbn Notepad og skriv min kalender for næste uge i en ny tom fane',
        'Man 09:00 Standup; Ons 13:00 Tandlæge'],
      ['Live Voice', 'Open Notepad and write my vault tasks in a new blank tab', 'Call the dentist; Finish the report'],
      // Decision names the new document itself, so the one launch already makes it.
      ['Chat', 'Åbn Notesblok i en ny tom fane og skriv præcis to linjer, Fyrtårn på første linje og Havbrise på '
        + 'anden linje. Gem ikke dokumentet.', 'Fyrtårn\nHavbrise', 'Notesblok'],
      ['Live Voice', 'Åbn Notesblok i en ny tom fane og skriv præcis to linjer, Fyrtårn på første linje og Havbrise '
        + 'på anden linje. Gem ikke dokumentet.', 'Fyrtårn\nHavbrise', 'Notesblok'],
    ] as const)(
      'opens Notepad at once in %s for "%s", reads meanwhile, and writes once into a new empty document',
      async (channel, message, content, blank?: string) => {
        const goal = `In Notepad, open a new blank tab with Ctrl+T, then type "${content}" into the text editor`;
        // The planner is not offered the chord that would open a second tab beside the empty one.
        expect(keySequencesFor('notepad', goal).flat()).toContain('Ctrl+T');
        expect(keySequencesFor('notepad', goal, true).flat()).not.toContain('Ctrl+T');
        let finishRead = () => {};
        const read = new Promise<void>((resolve) => { finishRead = resolve; });
        let reading = false;
        const readTool: RegisteredTool = {
          name: 'dan_read', moduleId: 'test-extra', description: 'Stands in for the calendar or Vault task read',
          inputSchema: { type: 'object' },
          execute: async () => { reading = true; await read; return { content }; },
        };
        const notes: unknown[] = [];
        const written: unknown[] = [];
        const opened: unknown[] = [];
        const work = async (call: (name: string, payload: Record<string, unknown>) => Promise<unknown>) => {
          await call('dan_read', {});
          opened.push(await call('pc_open', { target: 'app', value: 'Notepad', newDocument: true }));
          opened.push(await call('pc_open', { target: 'app', value: 'Notepad' }));
          written.push(await call('pc_act', { goal }));
        };
        const lines = content.includes('\n');
        const script = scriptedPcAct([
          lines ? typeIntoEditor : { operation: 'type_focused', text_value: 'value_0' },
          { operation: 'done' },
        ]);
        const decide = vi.fn<PcActPlanner['decide']>((input, signal) => script.decide(input, signal));
        const h = pcHarness({
          extraTools: [readTool],
          onDecision: alsoOpens(blank ?? 'Notepad', blank ? { newDocument: blank } : {}),
          pcActPlanner: { decide },
          async *piStream(input, { callTool }) {
            notes.push(input.fastPathNote);
            await work(async (name, payload) => (await callTool(name, payload)).body);
            yield 'Written.';
          },
        });
        const release = heldReceipts(h);
        // Production stores the spoken message before PI runs; pc_act verifies it.
        if (channel === 'Live Voice') {
          h.messages.push({ id: '4711', sessionId: '101', role: 'dan', text: message, model: null, at: new Date() });
        }

        const turn = channel === 'Chat'
          ? h.sendChat(message)
          : handOffToPi(createVoiceToolExecutor({
            ...liveHost(h, []),
            piTurns: createPiVoiceTurns({
              agent: {
                async *stream(input) {
                  notes.push(input.fastPathNote);
                  await work(async (name, payload) => (await h.app.inject({
                    method: 'POST', url: `/tools/${name}`, payload,
                    headers: {
                      authorization: `Bearer ${h.piToken}`, 'content-type': 'application/json',
                      'x-jarvis-pi': 'turn', 'x-jarvis-message-id': '4711',
                    },
                  })).json());
                  yield 'Written.';
                },
              },
              signal: new AbortController().signal, speak: () => {}, busy: () => {}, log: () => {},
            }),
          })).execute({
            request: {
              tool: VOICE_TOOL_ASK_JARVIS, callId: 'call-1', turnId: 'turn-1', text: message,
              messageId: '4711', sessionId: '101', carPlay: false, typed: false,
              windowsOrigin: { ownerId: h.owner, clientId: h.lease, surface: 'desktop' },
            },
            signal: new AbortController().signal, isCurrent: () => true, dispatched: () => {},
          });

        // The launch is sent and the read is running, although neither has answered.
        await vi.waitFor(() => expect(reading).toBe(true), { timeout: 10_000 });
        const launch = blank ? { app: blank, newDocument: true } : { app: 'Notepad' };
        expect(h.pc.commands).toStrictEqual([{ command: 'open_app', arguments: launch }]);
        expect(notes).toEqual([expect.stringContaining(`Opening ${launch.app} for this message now.`)]);
        expect(notes[0]).toContain(blank ? `A new empty document is being made in ${blank}` : 'newDocument true first');
        finishRead();
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(h.pc.commands).toHaveLength(1);
        expect(h.pc.typed).toEqual([]);
        release();
        await turn;

        expect(written).toMatchObject([{ outcome: 'ok' }]);
        expect(opened).toMatchObject([
          { outcome: 'ok', result: { newDocument: true, ...(blank ? { alreadyOpened: true } : {}) } },
          { outcome: 'ok', result: { newDocument: true, alreadyOpened: true } },
        ]);
        expect(h.pc.commands.filter(({ command }) => command === 'open_app').map(({ arguments: args }) => args))
          .toStrictEqual(blank ? [launch] : [launch, { app: 'Notepad', newDocument: true }]);
        expect(h.pc.typed).toEqual([content]);
        const inputs = h.pc.commands.filter(({ command }) => command === 'uia_act').map(({ arguments: args }) => args);
        expect(inputs).toMatchObject([{ action: lines ? 'type' : 'type_focused', text: content }]);
        expect(decide.mock.calls.map(([input]) => input.newDocument)).toEqual([true, true]);
      },
    );

    const writing = 'Write my vault tasks in a new Notepad tab';
    const taskLines = 'Call the dentist\nFinish the report\nBook the train';
    const typeIntoEditor = { owner_intent: 'text', operation: 'type', target: 'element_0', text_value: 'value_0' };

    const literalMessage = 'Åbn Notesblok i en ny tom fane og skriv præcis to linjer, Fyrtårn på første linje og '
      + 'Havbrise på anden linje. Gem ikke dokumentet.';

    /** `alsoOpens` for that message, plus Decision's labels when the lines are asked for. */
    function literalDecision(
      options: { literal?: boolean; unsureWords?: boolean; unsureName?: boolean; splitName?: boolean; app?: string } = {},
    ) {
      const app = options.app ?? 'Notesblok';
      const sure = alsoOpens(app, { newDocument: app });
      const opens = options.splitName ? spread(sure, { [app]: [0.85, 0.05] }) : sure;
      return async (body: DecisionBody) => {
        const tokens = (body as { state?: { tokens?: readonly string[] } }).state?.tokens;
        const words = tokens ? {
          literal_lines: choice('count_2', 0.99),
          literal_in_order: noul(options.unsureWords ? 0.02 : 0.99),
          ...Object.fromEntries(['Fyrtårn', 'Havbrise'].map((word) =>
            [`literal_at_${tokens.indexOf(word)}`, choice('line_start', 0.99)])),
        } : {};
        if (!body.questions?.app_literal_write) return decisionResponse(body, words);
        const { answers } = await (await opens(body)).json() as { answers: Record<string, unknown> };
        for (const [key, value] of Object.entries(answers)) {
          if (options.unsureName && key.startsWith('app_at_')) answers[key] = { ...value as object, confidence: 0.4 };
        }
        return new Response(JSON.stringify({ answers: {
          ...answers, ...words, app_literal_write: noul(options.literal === false ? 0.02 : 0.99),
        } }), { status: 200, headers: { 'content-type': 'application/json' } });
      };
    }

    const literalChannels = ['Chat', 'Live control_windows', 'Live ask_jarvis'] as const;

    it('still selects the words to type when Decision takes about as long as the app opens', async () => {
      const classifier = createJevReflexClassifier(
        async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
        (async (_url: unknown, init?: RequestInit) => {
          await delay(1_500, undefined, { signal: init!.signal! });
          return decisionResponse(JSON.parse(String(init?.body)) as DecisionBody, {
            literal_lines: choice('count_1', 0.99), literal_in_order: noul(0.99),
            literal_at_4: choice('line_start', 0.99), literal_at_5: choice('line_next', 0.99),
          });
        }) as typeof fetch,
      );
      expect(await classifier.literalText!('Open Notepad and write hello world', new AbortController().signal))
        .toBe('hello world');
    });

    /** One owner turn. Simulate PI either using the receipt or checking it again before writing. */
    function literalTurn(
      channel: typeof literalChannels[number], decide: (body: DecisionBody) => Promise<Response>,
      message = literalMessage, useReceipt = false,
    ) {
      const bodies: DecisionBody[] = [];
      const piNotes: Array<string | undefined> = [];
      const piResults: unknown[] = [];
      const work = async (call: (name: string, payload: Record<string, unknown>) => Promise<unknown>) => {
        if (!useReceipt) piResults.push(await call('pc_open', { target: 'app', value: 'Notesblok', newDocument: true }));
        piResults.push(await call('pc_act', { goal: 'Type "Fyrtårn\nHavbrise" into the text editor' }));
      };
      // What stopped the real message: the PC showed the empty tab and the step decision never typed.
      const step = vi.fn<PcActPlanner['decide']>(async () => ({ operation: 'blocked', confidence: 0.99 }));
      const h = pcHarness({
        onDecision: (body) => { bodies.push(body); return decide(body); },
        pcActPlanner: { decide: step },
        async *piStream(input, { callTool }) {
          piNotes.push(input.fastPathNote);
          await work(async (name, payload) => (await callTool(name, payload)).body);
          yield 'Written.';
        },
      });
      const run = async () => {
        if (channel === 'Chat') return h.sendChat(message);
        // Production stores the spoken message before anything runs; pc_act verifies it.
        h.messages.push({ id: '4711', sessionId: h.sessionId, role: 'dan', text: message, model: null, at: new Date() });
        return handOffToPi(createVoiceToolExecutor({
          ...liveHost(h, []),
          piTurns: createPiVoiceTurns({
            agent: {
              async *stream(input) {
                piNotes.push(input.fastPathNote);
                await work(async (name, payload) => (await h.app.inject({
                  method: 'POST', url: `/tools/${name}`, payload,
                  headers: {
                    authorization: `Bearer ${h.piToken}`, 'content-type': 'application/json',
                    'x-jarvis-pi': 'turn', 'x-jarvis-message-id': '4711',
                  },
                })).json());
                yield 'Written.';
              },
            },
            signal: new AbortController().signal, speak: () => {}, busy: () => {}, log: () => {},
          }),
        })).execute({
          request: {
            tool: channel === 'Live ask_jarvis' ? VOICE_TOOL_ASK_JARVIS : VOICE_TOOL_CONTROL_WINDOWS,
            callId: 'call-1', turnId: 'turn-1', text: message, messageId: '4711', sessionId: h.sessionId,
            carPlay: false, typed: false, windowsOrigin: { ownerId: h.owner, clientId: h.lease, surface: 'desktop' },
          },
          signal: new AbortController().signal, isCurrent: () => true, dispatched: () => {},
        });
      };
      return { h, run, bodies, piNotes, piResults, step };
    }

    const inputs = (h: ReturnType<typeof pcHarness>) =>
      h.pc.commands.filter(({ command }) => command === 'uia_act').map(({ arguments: args }) => args);

    it.each([
      ['Live control_windows', 'Visual Studio Code', 'Open Visual Studio Code and type hello  world.', 'hello  world'],
      ['Live ask_jarvis', 'Notesblok', 'Kan du åbne Notesblok og skrive Sø  én?', 'Sø  én'],
      ['Chat', 'Notepad++', 'Open Notepad++ and write “A  B”.', 'A  B'],
    ] as const)('selects the words in the first %s decision even when a second request would fail', async (channel, app, message, value) => {
      const decide = literalDecision({ app });
      const { h, run, bodies, piNotes, step } = literalTurn(channel, async (body) => {
        if (!body.questions?.app_literal_write) return new Response(null, { status: 503 });
        const { answers } = await (await decide(body)).json() as { answers: Record<string, unknown> };
        const tokens = (body as { state: { tokens?: string[] } }).state.tokens;
        const start = tokens?.indexOf(value.split(' ')[0]!) ?? -1;
        return decisionResponse(body, { ...answers,
          literal_lines: choice('count_1', 0.99), literal_in_order: noul(0.99),
          [`literal_at_${start}`]: choice('line_start', 0.99), [`literal_at_${start + 1}`]: choice('line_next', 0.99),
        });
      }, message);
      const release = heldReceipts(h);
      const turn = run();
      await vi.waitFor(() => expect(launches(h)).toBe(1), { timeout: 10_000 });
      expect(inputs(h)).toEqual([]);
      release();
      await turn;

      expect(bodies).toHaveLength(1);
      expect(bodies[0]!.questions).toHaveProperty('literal_lines');
      expect(piNotes).toEqual([]);
      expect(step).not.toHaveBeenCalled();
      expect(launches(h)).toBe(1);
      expect(inputs(h)).toMatchObject([{ text: value }]);
      expect(h.pc.typed).toEqual([value]);
    });

    it('can use an already verified document directly when Live hands the words to PI', async () => {
      const { h, run, bodies, piNotes, piResults } = literalTurn(
        'Live control_windows', literalDecision({ unsureWords: true }), literalMessage, true);
      await run();
      expect(bodies).toHaveLength(1);
      expect(piNotes).toEqual([expect.stringContaining('"newDocument":true')]);
      expect(piNotes[0]).not.toMatch(/windowId|Fyrtårn|Havbrise|pc_act/u);
      expect(piResults).toMatchObject([{ outcome: 'ok', result: { textEntered: true } }]);
      expect(launches(h)).toBe(1);
      expect(h.pc.typed).toEqual(['Fyrtårn\nHavbrise']);
    });

    it('never guesses at an uncertain word in unquoted speech or retries the selector', async () => {
      const runs: PiVoiceTurn[] = [];
      const decide = literalDecision({ app: 'Notepad' });
      const h = pcHarness({
        onDecision: async body => {
          const { answers } = await (await decide(body)).json() as { answers: Record<string, unknown> };
          return decisionResponse(body, { ...answers,
            literal_lines: choice('count_1', 0.99), literal_in_order: noul(0.99),
            literal_at_4: choice('line_start', 0.99), literal_at_5: choice('line_next', 0.42),
          });
        },
        async *piStream() {},
      });
      const message = 'Open Notepad and write hello world.';
      await speak(h, runs, VOICE_TOOL_CONTROL_WINDOWS, message);
      expect(h.getDecisionCalls()).toBe(1);
      expect(runs).toMatchObject([{ text: message, fastPath: { note: expect.stringContaining('"newDocument":true') } }]);
      expect(opened(h)).toEqual(['Notepad']);
      expect(inputs(h)).toEqual([]);
    });

    it('still selects exact words while opening when the phrasing did not trigger batching', async () => {
      const { h, run, bodies, piNotes } = literalTurn('Chat', literalDecision(),
        'Ny tom fane i Notesblok, to linjer tak, Fyrtårn og så Havbrise.');
      await run();
      expect(bodies).toHaveLength(2);
      expect(bodies[0]!.questions).not.toHaveProperty('literal_lines');
      expect(bodies[1]!.questions).toHaveProperty('literal_lines');
      expect(piNotes).toEqual([]);
      expect(launches(h)).toBe(1);
      expect(h.pc.typed).toEqual(['Fyrtårn\nHavbrise']);
    });

    it('sends no input if Dan stops between selection and the app receipt', async () => {
      const runs: PiVoiceTurn[] = [];
      const h = pcHarness({ onDecision: literalDecision(), async *piStream() {} });
      const stop = new AbortController();
      const release = heldReceipts(h);
      const running = speak(h, runs, VOICE_TOOL_CONTROL_WINDOWS, literalMessage, stop.signal);
      await vi.waitFor(() => expect(launches(h)).toBe(1), { timeout: 10_000 });
      stop.abort();
      release();
      await running;
      expect(h.getDecisionCalls()).toBe(1);
      expect(inputs(h)).toEqual([]);
      expect(runs).toEqual([]);
    });

    it.each(literalChannels)(
      'opens one new tab and types the given lines once in %s, without PI or a lookup', async (channel) => {
        const { h, run, bodies, piNotes, step } = literalTurn(channel, literalDecision());
        const release = heldReceipts(h);

        const turn = run();
        await vi.waitFor(() => expect(launches(h)).toBe(1), { timeout: 10_000 });
        await settle();
        // Nothing is typed until the PC proves the empty document.
        expect(h.pc.commands).toStrictEqual(
          [{ command: 'open_app', arguments: { app: 'Notesblok', newDocument: true } }]);
        release();
        const result = await turn;

        expect(piNotes).toEqual([]);
        expect(launches(h)).toBe(1);
        expect(h.pc.typed).toEqual(['Fyrtårn\nHavbrise']);
        expect(inputs(h)).toMatchObject([{ action: 'type', text: 'Fyrtårn\nHavbrise' }]);
        // The same decision chose the app and marked both lines, with no second transport.
        expect(bodies).toHaveLength(1);
        expect(bodies[0]!.questions).toHaveProperty('literal_lines');
        expect(step).not.toHaveBeenCalled();
        // The PC reports the app by its own name.
        const opened = 'Opened Notepad. Typed it in the app on your PC; I pressed nothing after it.';
        if (channel === 'Chat') expect(h.messages.at(-1)).toMatchObject({ text: opened, model: null });
        else {
          expect(result).toMatchObject({
            output: channel === 'Live ask_jarvis' ? { ok: true, answer: opened } : { ok: true, message: opened },
          });
        }
      },
    );

    it('writes once without PI when Jev is surely right about the name but under confidence 0.9', async () => {
      const { h, run, piNotes, step } = literalTurn('Chat', literalDecision({ splitName: true }));

      await run();

      expect(piNotes).toEqual([]);
      expect(step).not.toHaveBeenCalled();
      expect(launches(h)).toBe(1);
      expect(h.pc.typed).toEqual(['Fyrtårn\nHavbrise']);
    });

    // Chat has the focus when the new tab is first looked at, or Dan has gone on to another app.
    it.each([
      ['raises the new tab past Jarvis and writes once', 'jarvis', ['Fyrtårn\nHavbrise']],
      ['writes nothing and takes no focus from another app', 'spotify', []],
    ])('%s', async (_case, front, typed) => {
      const { h, run, piNotes, step } = literalTurn('Chat', literalDecision());
      const release = heldReceipts(h);

      const turn = run();
      await vi.waitFor(() => expect(launches(h)).toBe(1), { timeout: 10_000 });
      h.pc.switchTo(front);
      release();
      await turn;

      const tab = snapshotIdFor('window', 'notepad:document:0');
      expect(piNotes).toEqual([]);
      expect(step).not.toHaveBeenCalled();
      expect(launches(h)).toBe(1);
      expect(h.pc.typed).toEqual(typed);
      expect(inputs(h)).toHaveLength(typed.length);
      const from = snapshotIdFor('window', 'jarvis');
      expect(h.pc.commands.filter(({ command }) => command === 'focus_window').map(({ arguments: args }) => args))
        .toEqual(typed.length ? [{ windowId: tab, from }] : []);
      expect(h.messages.at(-1)!.text).toContain(typed.length ? 'Typed it' : 'Nothing was typed');
    });

    // Dan's own order: open Notepad, then ask for the words while Jarvis holds the focus.
    it.each([
      ['types once in a new tab, in Chat', 'Chat', ['hej Dan']],
      ['types once in a new tab, in Live control_windows', 'Live control_windows', ['hej Dan']],
      ['types once in a new tab, in Live ask_jarvis', 'Live ask_jarvis', ['hej Dan']],
      ['makes no tab when Decision says it asks for more, in Live control_windows', 'Live control_windows', []],
      ['lowercase Notepad in Chat', 'Chat', ['hej dan'], true],
      ['lowercase Notepad in Live control_windows', 'Live control_windows', ['hej dan'], true],
      ['lowercase Notepad in Live ask_jarvis', 'Live ask_jarvis', ['hej dan'], true],
      ['offline lowercase Notepad in Chat', 'Chat', ['hej dan'], true, true],
      ['offline lowercase Notepad in Live control_windows', 'Live control_windows', ['hej dan'], true, true],
      ['offline lowercase Notepad in Live ask_jarvis', 'Live ask_jarvis', ['hej dan'], true, true],
    ] as const)(
      'behind Jarvis, "Skriv hej Dan" %s', async (_case, channel, typed, lowercase = false, proof = false) => {
        const words = lowercase ? 'skriv hej dan' : 'Skriv hej Dan';
        const goal = lowercase ? 'Type "hej dan" into Notepad' : 'Type "hej Dan" into Notepad';
        let opening = true;
        const planner = proof ? proofPlanner([], requested([ownerStep('text', 'hej dan')])) : undefined;
        const h = pcHarness({
          ...(planner ? { pcActPlanner: planner } : {}),
          onDecision: async (body) => {
            const state = (body as { state: { text: string; tokens?: readonly string[] } }).state;
            if (state.tokens) {
              return decisionResponse(body, {
                literal_lines: choice('count_1', 0.99), literal_in_order: noul(0.99),
                literal_only_write: noul(typed.length ? 0.99 : 0.02),
                literal_at_0: choice('none', 0.99), literal_at_1: choice('line_start', 0.99),
                literal_at_2: choice('line_next', 0.99),
              });
            }
            return opening
              ? alsoOpens(lowercase ? 'notepad' : 'Notesblok', { only: true })(body) : pcDecision('pc_app_act')(body);
          },
          async *piStream(_input, { callTool }) {
            await callTool('pc_act', { goal });
            yield 'Written.';
          },
        });
        const live = createVoiceToolExecutor({
          ...liveHost(h, []),
          piTurns: createPiVoiceTurns({
            agent: {
              async *stream() {
                await h.app.inject({
                  method: 'POST', url: '/tools/pc_act', payload: { goal },
                  headers: {
                    authorization: `Bearer ${h.piToken}`, 'content-type': 'application/json',
                    'x-jarvis-pi': 'turn', 'x-jarvis-message-id': '4712',
                  },
                });
                yield 'Written.';
              },
            },
            signal: new AbortController().signal, speak: () => {}, busy: () => {}, log: () => {},
          }),
        });
        const say = async (text: string, id: string, tool: string) => {
          if (channel === 'Chat') return h.sendChat(text);
          h.messages.push({ id, sessionId: '101', role: 'dan', text, model: null, at: new Date() });
          return handOffToPi(live).execute({
            request: {
              tool: tool as typeof VOICE_TOOL_ASK_JARVIS, callId: `call-${id}`, turnId: `turn-${id}`, text,
              messageId: id, sessionId: '101', carPlay: false, typed: false,
              windowsOrigin: { ownerId: h.owner, clientId: h.lease, surface: 'desktop' },
            },
            signal: new AbortController().signal, isCurrent: () => true, dispatched: () => {},
          });
        };

        await say(lowercase ? 'åben notepad' : 'Åbn Notesblok', '4711', VOICE_TOOL_CONTROL_WINDOWS);
        opening = false;
        h.pc.switchTo('jarvis');
        const before = h.pc.commands.length;
        await say(words, '4712', channel === 'Live ask_jarvis' ? VOICE_TOOL_ASK_JARVIS : VOICE_TOOL_CONTROL_WINDOWS);

        const followUp = h.pc.commands.slice(before);
        const sent = (command: string) =>
          followUp.filter((entry) => entry.command === command).map(({ arguments: args }) => args);
        const from = snapshotIdFor('window', 'jarvis');
        expect(sent('previous_window')).toEqual([{ from }]);
        expect(sent('focus_window')[0]).toEqual({ windowId: snapshotIdFor('window', 'notepad'), from });
        expect(sent('open_app')).toEqual(typed.length ? [{ app: 'Notepad', newDocument: true }] : []);
        planner?.check(words);
        // One line is typed at the cursor of the proven empty tab, which the PC checks.
        expect(sent('uia_act')).toMatchObject(typed.map((text) => ({ action: 'type_focused', text })));
        expect(h.pc.typed).toEqual(typed);
      },
    );

    it('does not treat an unscoped whole-tab request as an exact match', async () => {
      const h = pcHarness({
        pcActPlanner: {
          decide: async ({ previousActions }) => previousActions.length
            ? { operation: 'done', confidence: 0.99 }
            : { intent: { kind: 'text' }, operation: 'type', targetIndex: 0, text: 'hej Dan', confidence: 0.99 },
        },
        async *piStream(_input, { callTool }) {
          await callTool('pc_act', { goal: 'Type "hej Dan" into Notepad', replaceText: true });
          yield 'Replaced.';
        },
      });
      h.pc.switchTo('notepad');

      const reply = await h.sendChat('Replace what my Notepad tab says with hej Dan');

      expect(h.pc.commands.filter(({ command }) => command === 'open_app')).toEqual([]);
      expect(h.pc.commands.filter(({ command }) => command === 'uia_act')).toHaveLength(0);
      expect(reply.body).not.toContain('Replaced.');
    });

    const startDemo: PcActPlanner = {
      decide: async ({ snapshot }) => {
        const index = snapshot.elements.findIndex(({ name }) => name === 'Start demo');
        return index < 0
          ? { operation: 'blocked', confidence: 0.99 }
          : { intent: { kind: 'named' }, operation: 'click', targetIndex: index, confidence: 0.99 };
      },
    };
    const demoButton = ['Start demo', 400, 300] as const;
    const demoStarted = [['Demo running', 400, 300]] as const;
    // What Jev also answers about its click. One click is only called done when it is asked once and nothing follows it.
    const judging = (
      planner: PcActPlanner, extent: { readonly times?: number; readonly completes?: true } = { completes: true },
    ): PcActPlanner => ({
      decide: async (input, signal) => {
        const decision = await planner.decide(input, signal);
        return decision && !('failure' in decision) && decision.operation === 'click'
          ? { ...decision, ...extent } : decision;
      },
    });

    // Dan moves to another app as the PC takes this command.
    function movesOn(h: ReturnType<typeof pcHarness>, command: string, after?: string): void {
      const record = h.pc.commands.push.bind(h.pc.commands);
      h.pc.commands.push = (...sent) => {
        if (sent[0]?.command === command && (!after || h.pc.commands.some((entry) => entry.command === after)))
          h.pc.switchTo('spotify');
        return record(...sent);
      };
    }

    it('opens no tab and types nothing once Dan moves on after his window was raised', async () => {
      const results: unknown[] = [];
      const h = pcHarness({
        onDecision: pcDecision('pc_app_act'),
        async *piStream(_input, { callTool }) {
          results.push((await callTool('pc_act', { goal: 'Type "hej Dan" into Notepad' })).body);
          yield 'Done.';
        },
      });
      h.pc.switchTo('notepad');
      h.pc.switchTo('jarvis');
      movesOn(h, 'active_window', 'focus_window');

      await h.sendChat('Skriv "hej Dan"');

      expect(results).toMatchObject([{ outcome: 'refused', result: { refused: expect.stringContaining('moved to another') } }]);
      expect(h.pc.commands.filter(({ command }) => command === 'open_app' || command === 'uia_act')).toEqual([]);
      expect(h.pc.typed).toEqual([]);
    });

    it('takes no older window once the one Dan left for Jarvis is gone', async () => {
      const results: unknown[] = [];
      const h = pcHarness({
        onDecision: pcDecision('pc_app_act'), pcActPlanner: startDemo,
        async *piStream(_input, { callTool }) {
          results.push((await callTool('pc_act', { goal: 'Click "Start demo"' })).body);
          yield 'Done.';
        },
      });
      h.pc.painted = { application: 'vscode', labels: [demoButton], after: demoStarted };
      h.pc.switchTo('vscode');
      h.pc.switchTo('spotify');
      h.pc.switchTo('jarvis');
      h.pc.closeBehind('spotify');

      await h.sendChat('Klik på Start demo');

      expect(results).toMatchObject([{ outcome: 'refused' }]);
      expect(h.pc.commands.filter(({ command }) =>
        ['focus_window', 'window_text', 'uia_act', 'click_point'].includes(command))).toEqual([]);
      expect(h.pc.clicked).toEqual([]);
    });

    // Only Voice carries the window it last used into the next request.
    it.each([
      ['stays off the window Dan went to since, and off the one it last used', 'spotify', false,
        { outcome: 'refused', result: { refused: expect.stringContaining('window it last used') } }],
      ['takes neither when the window Dan went to since is closed', 'spotify', true,
        { outcome: 'refused', result: { refused: expect.stringContaining('Jarvis itself') } }],
      ['clicks in the window it last used when Dan came straight back', undefined, false, { outcome: 'ok' }],
    ] as const)('behind Jarvis, a spoken follow-up click %s', async (_case, wentTo, closed, second) => {
      const results: unknown[] = [];
      const h = pcHarness({
        onDecision: pcDecision('pc_app_act'),
        pcActPlanner: {
          decide: async (input, signal) => input.previousActions.length
            ? { operation: 'done', confidence: 0.99 }
            : startDemo.decide(input, signal),
        },
      });
      let messageId = '';
      const live = createVoiceToolExecutor({
        ...liveHost(h, []),
        piTurns: createPiVoiceTurns({
          agent: {
            async *stream(input) {
              results.push((await pcTurn.run(input.pcTurn!, async () => h.app.inject({
                method: 'POST', url: '/tools/pc_act', payload: { goal: 'Click "Start demo"' },
                headers: {
                  authorization: `Bearer ${h.piToken}`, 'content-type': 'application/json',
                  'x-jarvis-pi': 'turn', 'x-jarvis-message-id': messageId,
                },
              }))).json());
              yield 'Done.';
            },
          },
          signal: new AbortController().signal, speak: () => {}, busy: () => {}, log: () => {},
        }),
      });
      const say = async (id: string) => {
        messageId = id;
        h.messages.push({ id, sessionId: '101', role: 'dan', text: 'Klik på Start demo', model: null, at: new Date() });
        await handOffToPi(live).execute({
          request: {
            tool: VOICE_TOOL_ASK_JARVIS, callId: `call-${id}`, turnId: `turn-${id}`, text: 'Klik på Start demo',
            messageId: id, sessionId: '101', carPlay: false, typed: false,
            windowsOrigin: { ownerId: h.owner, clientId: h.lease, surface: 'desktop' },
          },
          signal: new AbortController().signal, isCurrent: () => true, dispatched: () => {},
        });
      };
      const controls = [['button', 'Start demo'], ['button', 'Run'], ['edit', 'Search']] as const;
      h.pc.listed = { vscode: controls, spotify: controls };
      h.pc.switchTo('vscode');
      await say('4711');
      if (wentTo) h.pc.switchTo(wentTo);
      h.pc.switchTo('jarvis');
      if (wentTo && closed) h.pc.closeBehind(wentTo);
      const before = h.pc.commands.length;

      await say('4712');

      const later = h.pc.commands.slice(before);
      expect(results).toMatchObject([{ outcome: 'ok' }, second]);
      expect(later.filter(({ command }) => command === 'uia_act' || command === 'click_point'))
        .toHaveLength(second.outcome === 'ok' ? 1 : 0);
      if (wentTo) {
        expect(later.filter(({ command }) => command === 'focus_window').map(({ arguments: args }) => args.windowId))
          .toEqual(closed ? [] : [snapshotIdFor('window', wentTo)]);
      }
    });

    // Fast-path receipts outlive a harness. Independent utterances must have independent ids.
    let demoMessage = 920_000;
    // Dan asks with Jarvis in front of the window; its button is painted beside controls accessibility lists.
    async function clickDemo(channel: 'Chat' | 'Live control_windows' | 'Live ask_jarvis', options: {
      readonly painted?: PaintedWindow; readonly front?: string; readonly calls?: number;
      readonly retryGoal?: string; readonly concurrent?: boolean;
      readonly afterClick?: (pc: FakePc) => void;
      readonly controlRefs?: FakePc['controlRefs'];
      readonly vision?: PcActVisionModel; readonly movesOnAt?: string; readonly listed?: FakePc['listed'];
      readonly goal?: string; readonly words?: string; readonly planner?: PcActPlanner; readonly points?: PcPointModel;
      readonly capture?: FakePc['captureMode'];
      readonly editor?: { text: string; selected: boolean };
      readonly replaceText?: boolean;
    }) {
      const { goal = 'Click "Start demo"', words = 'Klik på Start demo' } = options;
      const payload = (call: number) => ({ goal: call ? options.retryGoal ?? goal : goal,
        ...(options.replaceText ? { replaceText: true } : {}) });
      const results: unknown[] = [];
      const h = pcHarness({
        onDecision: pcDecision('pc_app_act'),
        pcActPlanner: options.planner ?? startDemo,
        ...(options.controlRefs ? { onLog: (line: string) => {
          expect.soft(line).not.toMatch(/controlRef|[a-f0-9]{32}:\d/u);
        } } : {}),
        ...(options.vision ? { pcActVisionModel: options.vision } : {}),
        ...(options.points ? { pcPointModel: options.points } : {}),
        async *piStream(_input, { callTool }) {
          const invoke = async (call: number) => results.push((await callTool('pc_act', payload(call))).body);
          if (options.concurrent) await Promise.all([invoke(0), invoke(1)]);
          else for (let call = 0; call < (options.calls ?? 1); call += 1) await invoke(call);
          yield 'Done.';
        },
      });
      if (options.editor) h.pc.editor = options.editor;
      if (options.painted) h.pc.painted = options.painted;
      h.pc.captureMode = options.capture ?? 'current';
      h.pc.listed = options.listed;
      if (options.controlRefs) h.pc.controlRefs = options.controlRefs;
      h.pc.switchTo(options.front ?? 'vscode');
      h.pc.switchTo('jarvis');
      if (options.movesOnAt) movesOn(h, options.movesOnAt);
      if (options.afterClick) {
        const record = h.pc.commands.push.bind(h.pc.commands);
        h.pc.commands.push = (...sent) => {
          if (sent.some(row => row.command === 'uia_snapshot') && h.pc.commands.some(row => row.command === 'uia_act'))
            options.afterClick!(h.pc);
          return record(...sent);
        };
      }
      let reply: unknown;
      // The voice model asking `ask_jarvis` too, for the utterance it has already asked about.
      let askAgain = async (): Promise<unknown> => undefined;
      if (channel === 'Chat') reply = (await h.sendChat(words)).body;
      else {
        const messageId = String(++demoMessage);
        h.messages.push({ id: messageId, sessionId: '101', role: 'dan', text: words, model: null, at: new Date() });
        const executor = handOffToPi(createVoiceToolExecutor({
          ...liveHost(h, []),
          piTurns: createPiVoiceTurns({
            agent: {
              async *stream(input) {
                for (let call = 0; call < (options.calls ?? 1); call += 1) {
                  results.push((await pcTurn.run(input.pcTurn!, async () => h.app.inject({
                    method: 'POST', url: '/tools/pc_act', payload: payload(call),
                    headers: {
                      authorization: `Bearer ${h.piToken}`, 'content-type': 'application/json',
                      'x-jarvis-pi': 'turn', 'x-jarvis-message-id': messageId, 'x-jarvis-pi-channel': 'voice',
                    },
                  }))).json());
                }
                yield 'Done.';
              },
            },
            signal: new AbortController().signal, speak: () => {}, busy: () => {}, log: () => {},
          }),
        }));
        const ask = (tool: string, callId: string) => executor.execute({
          request: {
            tool, callId, turnId: 'turn-1', text: words, messageId, sessionId: '101',
            carPlay: false, typed: false, windowsOrigin: { ownerId: h.owner, clientId: h.lease, surface: 'desktop' },
          },
          signal: new AbortController().signal, isCurrent: () => true, dispatched: () => {},
        });
        reply = await ask(channel === 'Live ask_jarvis' ? VOICE_TOOL_ASK_JARVIS : VOICE_TOOL_CONTROL_WINDOWS, 'call-1');
        askAgain = () => ask(VOICE_TOOL_ASK_JARVIS, 'call-2');
      }
      const sent = (command: string) => h.pc.commands.filter((entry) => entry.command === command);
      return { h, results, sent, reply, askAgain };
    }

    it.each(['Chat', 'Live control_windows', 'Live ask_jarvis'] as const)(
      '%s checks the original request once before accepting a proposed list, even on retry', async (channel) => {
        const decide = vi.fn(async () => ({
          operation: 'click' as const, targetIndex: 0, times: 1, completes: true as const, confidence: 1,
        }));
        const next = vi.fn<PcPointModel['next']>().mockResolvedValue({
          kind: 'click', x: 105, y: 20, target: '3', plan: Array<string>(7).fill('3'), step: 1,
        });
        const { sent, results, reply } = await clickDemo(channel, {
          words: 'klik på 7', goal: 'Press 3 repeatedly', calls: 2, planner: { decide }, points: { next },
          painted: { application: 'vscode', labels: [['7', 10, 10], ['3', 100, 10]] },
        });
        expect(decide).toHaveBeenCalledTimes(1);
        expect(decide).toHaveBeenCalledWith(expect.objectContaining({ goal: 'klik på 7', ownerMessage: 'klik på 7' }), expect.anything());
        expect([...sent('click_point'), ...sent('uia_act')]).toEqual([]);
        if (channel !== 'Chat') expect(reply).toMatchObject({ output: { ok: false, status: 'refused' } });
        if (channel !== 'Live control_windows') expect(results).toMatchObject([{ outcome: 'refused' }, { outcome: 'refused' }]);
      });

    it.each(['normal', 'replace', 'select', 'retry keys'] as const)(
      'preserves existing text across two Chat requests and a %s attempt', async attempt => {
        const type = { owner_intent: 'text', operation: 'type', target: 'element_0', text_value: 'value_0' };
        const select = { operation: 'keys', key_sequence: 'keys_5', owner_intent: 'keys_5' };
        const focused = { owner_intent: 'text', operation: 'type_focused', text_value: 'value_0' };
        const done = { operation: 'done' };
        // Even when both choices mistakenly select everything, replacement remains unauthorized.
        const script = [type, done, ...(attempt === 'select' ? [select, focused, done] :
          attempt === 'replace' ? [type, type, done] : attempt === 'retry keys' ? [type, select, focused, done] : [type])];
        let turn = 0;
        const h = pcHarness({
          pcPointModel: { next: async () => ({ kind: 'other' }) },
          pcActPlanner: scriptedPcAct(script), onDecision: pcDecision('pc_app_act'),
          async *piStream(input, { callTool }) {
            await callTool('pc_act', { goal: input.text });
            if (++turn === 2 && (attempt === 'retry keys' || attempt === 'replace'))
              await callTool('pc_act', attempt === 'replace' ? { goal: 'Replace with "second"', replaceText: true }
                : { goal: input.text });
            yield 'Done.';
          },
        });
        h.pc.switchTo('notepad');
        h.pc.editor = { text: '', selected: false };
        await h.sendChat('Type "first" in Notepad, do not overwrite');
        const reply = await h.sendChat('Type "second" in Notepad, do not overwrite');
        expect(h.pc.typed).toEqual(['first']);
        expect(h.pc.editor.text).toBe('first');
        const actions = h.pc.commands.filter(c => c.command === 'uia_act').map(c => c.arguments.action);
        expect(actions).toEqual(['type', attempt === 'select' ? 'keys' : 'type']);
        expect(reply.body).not.toContain('Done.');
      });

    it('does not count the open as proof of the requested click in Chat', async () => {
      const results: unknown[] = [];
      const h = pcHarness({
        pcPointModel: { next: async () => ({ kind: 'none' }) },
        pcActPlanner: startDemo,
        async *piStream(_input, { callTool }) {
          results.push((await callTool('pc_open', { target: 'app', value: 'Visual Studio Code' })).body);
          results.push((await callTool('pc_act', { goal: 'Click "Start demo"' })).body);
          yield 'Done.';
        },
      });
      const reply = await h.sendChat('Open Visual Studio Code and click Start demo');
      expect(results).toMatchObject([{ outcome: 'ok' }, { outcome: 'refused' }]);
      expect(h.pc.clicked).toEqual([]);
      expect(reply.body).not.toContain('Done.');
      expect(reply.body).toContain('clicked nothing');
    });

    const numericKeys = [['7', 10, 10], ['3', 100, 10], ['8', 200, 10]] as const;
    const paintedKeys: PaintedWindow = { application: 'vscode', labels: numericKeys,
      after: clicked => [...numericKeys, [String(clicked.length) + ' entered', 50, 150]] };
    it.each(['old', 'changed', 'lost', 'unavailable', 'moved'] as const)(
      'Live reports a refusal without input with a %s capture', async capture => {
        const { h, sent, reply } = await clickDemo('Live ask_jarvis', {
          words: 'klik på 7', goal: 'klik på 7', painted: paintedKeys,
          ...(capture === 'moved' ? { movesOnAt: 'window_capture' } : { capture }),
          planner: scriptedPcAct([{ owner_intent: 'named', operation: 'click', target: 'none', written_name: 'name_1', completes: 'yes' }]),
          points: { next: async () => ({ kind: 'click', x: 105, y: 20, target: '7' }) },
        });
        expect(sent('click_point')).toHaveLength(0);
        expect(h.pc.clicked).toEqual([]);
        expect(reply).toMatchObject({ output: { ok: false, status: 'refused', doNotRetry: true } });
        if (capture === 'old') expect(JSON.stringify(reply)).toContain('Update');
      });

    it.each([15, 105])('asks the host to check the original label beyond the preview at x=%i', async x => {
      const labels = [...Array.from({ length: 100 }, (_, i) => ['Item', 500, i * 6] as const), ...numericKeys];
      const { h, sent, reply } = await clickDemo('Live ask_jarvis', {
        words: 'klik på 7', goal: 'klik på 7', painted: { application: 'vscode', labels, after: demoStarted },
        planner: scriptedPcAct([{ owner_intent: 'named', operation: 'click', target: 'none', written_name: 'name_1', completes: 'yes' }]),
        points: { next: vi.fn<PcPointModel['next']>()
          .mockResolvedValueOnce({ kind: 'click', x, y: 20, target: '7' }).mockResolvedValue({ kind: 'done' }) },
      });
      expect(sent('click_point').map(c => c.arguments.expectedLabel)).toEqual(['7']);
      expect(h.pc.clicked).toEqual(x === 15 ? ['7'] : []);
      if (x === 105) expect(reply).toMatchObject({ output: { ok: false, status: 'refused' } });
    });

    it.each(['Kan du klikke på 7?', 'Klicke auf 7', 'Activate 7', 'Click Enter'])('RECHECK no wrong digit for %s', async words => {
      const label = words === 'Click Enter' ? 'Enter' : '7';
      const { h, reply } = await clickDemo('Chat', {
        words, goal: words, capture: 'unavailable',
        painted: { application: 'vscode', labels: [[label, 10, 10], ['3', 100, 10]], after: demoStarted },
        listed: { vscode: [['button', 'File'], ['button', 'Edit'], ['button', 'Help']] },
        planner: scriptedPcAct([{ operation: 'click', target: 'none', times: 'once', completes: 'yes' }]),
        points: { next: vi.fn<PcPointModel['next']>().mockResolvedValueOnce({ kind: 'click', target: label, x: 105, y: 20 })
          .mockResolvedValue({ kind: 'done' }) },
      });
      expect.soft(h.pc.clicked).toEqual([]);
      expect(reply).not.toContain('Done.');
    });

    it('RECHECK keyboard before click', async () => {
      const words = 'Press Ctrl+A then click 7';
      const { sent } = await clickDemo('Chat', {
        words, goal: words, painted: paintedKeys, listed: { vscode: [['button', '7'], ['button', '3']] },
        points: { next: async () => ({ kind: 'other' }) },
        planner: scriptedPcAct([{ owner_intent: 'ordered', operation: 'keys', key_sequence: 'keys_5', completes: 'no' },
          { owner_intent: 'ordered', operation: 'click', target: 'element_0', completes: 'yes' }, { operation: 'done' }]),
      });
      expect(sent('uia_act').map(c => c.arguments.keys ?? c.arguments.elementIndex)).toEqual([['Ctrl+A'], 0]);
    });

    it('RECHECK separate matching labels', async () => {
      const words = 'Click the left 7 then the right 7';
      const { sent } = await clickDemo('Chat', {
        words, goal: words, painted: { application: 'vscode', labels: [['7', 10, 10], ['7', 100, 10]],
          after: clicked => [['7', 10, 10], ['7', 100, 10], [String(clicked.length), 50, 150]] },
        points: { next: vi.fn<PcPointModel['next']>()
          .mockResolvedValueOnce({ kind: 'click', target: '7', plan: ['7', '7'], step: 1, x: 15, y: 20 })
          .mockResolvedValueOnce({ kind: 'click', target: '7', step: 2, x: 105, y: 20 })
          .mockResolvedValue({ kind: 'done' }) },
        planner: scriptedPcAct([{ owner_intent: 'ordered', operation: 'click', target: 'element_0', times: 'once', completes: 'no' },
          { owner_intent: 'ordered', operation: 'click', target: 'element_1', times: 'once', completes: 'yes' }]),
      });
      expect(sent('click_point').map(c => c.arguments.x)).toEqual([15, 105]);
    });

    it.each(['none', 'takeover', 'ok'])('RECHECK second call %s', async kind => {
      const results: unknown[] = [];
      const h = pcHarness({
        pcPointModel: { next: vi.fn<PcPointModel['next']>()
          .mockResolvedValueOnce({ kind: 'click', target: '7', plan: ['7', '8'], step: 1, x: 15, y: 20 })
          .mockResolvedValueOnce({ kind: 'done' })
          .mockResolvedValueOnce(kind === 'none' ? { kind: 'none' } : { kind: 'click', target: '8', step: 2, x: 205, y: 20 })
          .mockResolvedValue({ kind: 'done' }) },
        pcActPlanner: scriptedPcAct([{ owner_intent: 'ordered', operation: 'click', target: 'element_0', times: 'once', completes: 'no' },
          { owner_intent: 'ordered', operation: 'click', target: 'element_2', times: 'once', completes: 'yes' }]),
        async *piStream(_input, { callTool }) {
          results.push((await callTool('pc_act', { goal: 'Click 7' })).body);
          if (kind === 'takeover') h.pc.takenOver = true;
          results.push((await callTool('pc_act', { goal: 'Click 8' })).body);
          yield 'Done.';
        },
      });
      h.pc.switchTo('vscode');
      h.pc.painted = paintedKeys;
      const reply = await h.sendChat('Click 7 then 8');
      expect(h.pc.clicked).toEqual(kind === 'ok' ? ['7', '8'] : ['7']);
      if (kind !== 'ok') {
        expect(reply.body).not.toContain('Done.');
        expect(h.messages.at(-1)?.text).toContain('1 of 2');
      } else expect(reply.body).toContain('Done.');
    });

    it.each(['Chat', 'Live control_windows', 'Live ask_jarvis'] as const)(
      'RECHECK fresh Notepad write once without replacement through %s', async channel => {
        const words = 'Skriv "hej Dan" i Notesblok';
        const editor = { text: 'first', selected: false };
        const verifyReplacement = vi.fn(async () => 'first');
        const { h, sent } = await clickDemo(channel, {
          words, goal: words, front: 'notepad', editor,
          planner: { ...scriptedPcAct([{ operation: 'done' }]), verifyReplacement },
        });
        expect(sent('open_app').map(row => row.arguments)).toEqual([{ app: 'Notepad', newDocument: true }]);
        expect(sent('uia_act').map(row => row.arguments)).toMatchObject([{ action: 'type_focused', text: 'hej Dan' }]);
        expect(h.pc.typed).toEqual(['hej Dan']);
        expect(editor.text).toBe('first');
        expect(verifyReplacement).not.toHaveBeenCalled();
      });

    const exactEdit = {
      whole_request: '1', win_app_single_action: '1', win_app_explicit_save: '0', win_app_control_action: 'replace',
      win_app_control_target: 't_0', win_app_match_source: 'quote_0', win_app_text_span: 'quote_1',
    };
    it.each(['Chat', 'Live control_windows', 'Live ask_jarvis'] as const)(
      'RECHECK exact replacement and changed selection on %s', async channel => {
        for (const selected of [false, true]) {
          const words = 'Replace "first" with "hej Dan" in Notepad';
          const editor = { text: 'first', selected };
          const { sent, reply } = await clickDemo(channel, {
            words, goal: words, front: 'notepad', editor, replaceText: true,
            planner: scriptedPcAct([
              { owner_intent: 'text', operation: 'type', target: 'element_0', text_value: 'value_1' }, exactEdit, { operation: 'done' },
            ]),
          });
          expect(sent('open_app')).toEqual([]);
          expect(sent('uia_act').map(({ arguments: args }) => args))
            .toMatchObject([{ action: 'type', text: 'hej Dan', confirmed: true, replace: true }]);
          expect(editor.text).toBe(selected ? 'first' : 'hej Dan');
          if (selected) expect(JSON.stringify(reply)).not.toContain('Done.');
        }
      });

    it.each(['Chat', 'Live control_windows', 'Live ask_jarvis'] as const)(
      'RECHECK edit boundaries on %s', async channel => {
        for (const action of ['none', 'ambiguous', 'unsupported', 'append']) {
          const words = 'Type "second" in Notepad, do not overwrite "first"';
          const editor = { text: 'first', selected: false };
          const { sent, reply } = await clickDemo(channel, {
            words, goal: 'Replace with "second"', front: 'notepad', editor, replaceText: true,
            planner: scriptedPcAct([
              { owner_intent: 'text', operation: 'type', target: 'element_0', text_value: 'value_0' },
              { ...exactEdit, win_app_control_action: action }, { operation: 'done' },
            ]),
          });
          expect(sent('uia_act')).toHaveLength(0);
          expect(editor.text).toBe('first');
          expect(JSON.stringify(reply)).not.toContain('Done.');
        }
      });

    it.each([350, 105])('RECHECK independent icon evidence at %i', async x => {
      const words = 'Press the gear';
      const { sent } = await clickDemo('Chat', {
        words, goal: words, painted: paintedKeys,
        planner: scriptedPcAct([{ owner_intent: 'description', operation: 'click', target: 'none', written_name: 'none', completes: 'yes' }]),
        points: { next: vi.fn<PcPointModel['next']>().mockResolvedValueOnce({ kind: 'click', target: 'gear', x, y: 20 })
          .mockResolvedValue({ kind: 'done' }) },
        vision: { locateElements: async () => [{ index: 0, role: 'button', name: 'gear',
          bounds: { x: 0.26, y: 0.01, width: 0.05, height: 0.04 } }] },
      });
      expect(sent('click_point').map(row => row.arguments.x)).toEqual(x === 350 ? [350] : []);
    });

    it.each(['Chat', 'Live ask_jarvis'] as const)(
      'RECHECK keeps a verified receipt after duplicate refusal or done in %s', async channel => {
        for (const kind of ['none', 'done'] as const) {
          const words = 'Click 7';
          const { sent, reply } = await clickDemo(channel, {
            words, goal: words, painted: paintedKeys, calls: 2,
            planner: scriptedPcAct([{ owner_intent: 'ordered', operation: 'click', target: 'element_0', times: 'once', completes: 'yes' }]),
            points: { next: vi.fn<PcPointModel['next']>()
              .mockResolvedValueOnce({ kind: 'click', target: '7', x: 15, y: 20, completes: true })
              .mockResolvedValueOnce({ kind: 'done' })
              .mockResolvedValue({ kind }) },
          });
          expect(sent('click_point')).toHaveLength(1);
          expect(JSON.stringify(reply)).toContain('Done.');
          expect(JSON.stringify(reply)).not.toContain('unverified');
        }
      });

    it('RECHECK first flag against explicit no overwrite', async () => {
      const h = pcHarness({
        pcPointModel: { next: async () => ({ kind: 'other' }) },
        pcActPlanner: scriptedPcAct([{ owner_intent: 'text', operation: 'type', target: 'element_0', text_value: 'value_0' }, { operation: 'done' }]),
        async *piStream(input, { callTool }) {
          await callTool('pc_act', { goal: input.text, replaceText: true });
          yield 'Done.';
        },
      });
      h.pc.switchTo('notepad');
      h.pc.editor = { text: 'first', selected: false };
      await h.sendChat('Type "second" in Notepad, do not overwrite');
      expect(h.pc.editor.text).toBe('first');
    });



    it.each([
      ['Click Type', 'Type'], ['Click "Type"', 'Type'], ['Click Paste', 'Paste'], ['Click "Paste"', 'Paste'],
      ['Klik på Indsæt', 'Indsæt'], ['Klik på "Indsæt"', 'Indsæt'], ['Hit 7', '7'], ['Use the 7 button', '7'],
      ['Haz clic en 7', '7'], ['Klicke auf 7', '7'], ['klik på 7', '7'],
    ])('RECHECK refuses a shortcut substituted for %s', async (words, label) => {
      const planner = scriptedPcAct([{ operation: 'keys', key_sequence: 'keys_5' }, { operation: 'done' }]);
      const { sent, reply } = await clickDemo('Chat', {
        words, goal: words, planner, painted: { application: 'vscode', labels: [[label, 10, 10]] },
        points: { next: async () => ({ kind: 'other' }) },
      });
      expect(sent('click_point')).toHaveLength(0);
      expect(sent('uia_act')).toHaveLength(0);
      expect(reply).not.toContain('Done.');
    });

    it.each(['Chat', 'Live control_windows', 'Live ask_jarvis'] as const)(
      'RECHECK binds the second fallback action on %s', async path => {
        for (const correct of [false, true]) {
          const words = 'Click 7 then press Ctrl+A';
          const { sent, reply } = await clickDemo(path, {
            words, goal: words, painted: paintedKeys, listed: { vscode: [['button', '7'], ['button', '3']] },
            points: { next: async () => ({ kind: 'other' }) },
            planner: scriptedPcAct([{ owner_intent: 'ordered', operation: 'click', target: 'element_0', completes: 'no' },
              correct ? { owner_intent: 'ordered', operation: 'keys', key_sequence: 'keys_5', completes: 'yes' }
                : { owner_intent: 'ordered', operation: 'click', target: 'element_1', completes: 'yes' }, { operation: 'done' }]),
          });
          expect(sent('uia_act').map(c => c.arguments.keys ?? c.arguments.elementIndex)).toEqual(correct ? [0, ['Ctrl+A']] : [0]);
          if (!correct) expect(JSON.stringify(reply)).not.toContain('Done.');
        }
      });

    it.each([['Press Ctrl+A', 'Ctrl+A', 'keys_5', 'Ctrl+A'], ['Press Escape', 'Escape', 'keys_10', 'Escape']])(
      'RECHECK a visible name does not override explicit %s', async (words, name, key, chord) => {
        const { sent } = await clickDemo('Chat', {
          words, goal: words, painted: { application: 'vscode', labels: [[name, 10, 10]] },
          points: { next: async () => ({ kind: 'other' }) },
          planner: scriptedPcAct([{ owner_intent: key, operation: 'keys', key_sequence: key }, { operation: 'done' }]),
        });
        expect(sent('uia_act').map(c => c.arguments.keys)).toEqual([[chord]]);
      });

    it('RECHECK allows an independently chosen keyboard operation even with All on screen', async () => {
      const words = 'Select all';
      const keys = { operation: 'keys', key_sequence: 'keys_5', completes: 'yes', owner_intent: 'keys_5' };
      const { sent } = await clickDemo('Chat', {
        words, goal: words, painted: { application: 'vscode', labels: [['All', 10, 10]] },
        points: { next: async () => ({ kind: 'other' }) },
        planner: scriptedPcAct([keys, { operation: 'done' }]),
      });
      expect(sent('uia_act').map(c => c.arguments.keys)).toEqual([['Ctrl+A']]);
    });

    it('RECHECK other cannot turn a quoted button name into text', async () => {
      const words = 'Click "Type"';
      const { sent } = await clickDemo('Chat', {
        words, goal: words, painted: { application: 'vscode', labels: [['Type', 10, 10]] },
        points: { next: async () => ({ kind: 'other' }) },
        planner: scriptedPcAct([{ operation: 'type_focused', text_value: 'value_0' }, { operation: 'done' }]),
      });
      expect(sent('uia_act')).toHaveLength(0);
    });

    it.each(['Chat', 'Live control_windows', 'Live ask_jarvis'] as const)(
      'RECHECK switches from a verified painted button to a named shortcut through %s', async channel => {
        const words = 'Click 7 then press Ctrl+A';
        const { sent } = await clickDemo(channel, {
          words, goal: words, painted: paintedKeys,
          points: { next: vi.fn<PcPointModel['next']>()
            .mockResolvedValueOnce({ kind: 'click', target: '7', plan: ['7'], x: 15, y: 20, completes: true })
            .mockResolvedValue({ kind: 'other' }) },
          planner: scriptedPcAct([{ owner_intent: 'ordered', operation: 'click', target: 'element_0', completes: 'no' },
            { owner_intent: 'ordered', operation: 'keys', key_sequence: 'keys_5', completes: 'yes' }, { operation: 'done' }]),
        });
        expect(sent('click_point').map(row => row.arguments.x)).toEqual([15]);
        expect(sent('uia_act').map(row => row.arguments.keys)).toEqual([['Ctrl+A']]);
      });

    it.each(['keys', 'click'] as const)(
      'RECHECK a missing end judgment for one control cannot add a second %s', async operation => {
        const words = 'Click 7';
        const { sent, reply } = await clickDemo('Live ask_jarvis', {
          words, goal: words, painted: paintedKeys, listed: { vscode: [['button', '7'], ['button', '3']] },
          points: { next: async () => ({ kind: 'other' }) },
          planner: scriptedPcAct([{ owner_intent: 'ordered', operation: 'click', target: 'element_0', times: 'once' },
            operation === 'keys' ? { operation, owner_intent: 'keys_5', key_sequence: 'keys_5', completes: 'yes' }
              : { operation, target: 'element_1', owner_intent: 'description', written_name: 'none', completes: 'yes' }, { operation: 'done' }]),
        });
        expect(sent('uia_act').map(row => row.arguments.elementIndex)).toEqual([0]);
        expect(reply).toMatchObject({ output: { status: 'unverified', uncertainEffect: true, doNotRetry: true } });
      });

    it.each(['keys', 'click'] as const)(
      'RECHECK an incorrect continuation for one control cannot add a second %s', async operation => {
        const words = 'Click 7';
        const { sent, reply } = await clickDemo('Live ask_jarvis', {
          words, goal: words, painted: paintedKeys, listed: { vscode: [['button', '7'], ['button', '3']] },
          points: { next: async () => ({ kind: 'other' }) },
          planner: scriptedPcAct([{ owner_intent: 'ordered', operation: 'click', target: 'element_0', times: 'once', completes: 'no' },
            operation === 'keys' ? { operation, owner_intent: 'keys_5', key_sequence: 'keys_5', completes: 'yes' }
              : { operation, target: 'element_1', owner_intent: 'description', written_name: 'none', completes: 'yes' }, { operation: 'done' }]),
        });
        expect(sent('uia_act').map(row => row.arguments.elementIndex)).toEqual([0]);
        expect(reply).toMatchObject({ output: { status: 'unverified', uncertainEffect: true, doNotRetry: true } });
      });

    it.each([['Click 7', '7'], ['Klik på "Fortsæt"', 'Fortsæt'], ['Activate Next', 'Next']])(
      'RECHECK no visible reference for %s cannot substitute a shortcut', async (words, label) => {
        const { sent, reply } = await clickDemo('Live ask_jarvis', {
          words, goal: words, painted: { application: 'vscode', labels: [['File', 10, 10]] },
          listed: { vscode: [['button', 'File'], ['button', 'Edit'], ['button', 'Help']] },
          points: { next: async () => ({ kind: 'other' }) },
          planner: proofPlanner([{ operation: 'keys', owner_intent: 'keys_5', key_sequence: 'keys_5', completes: 'yes' },
            { operation: 'done' }], requested([ownerStep('click', label)])),
        });
        expect(sent('uia_act')).toHaveLength(0);
        expect(sent('click_point')).toHaveLength(0);
        expect(reply).toMatchObject({ output: { status: 'refused', doNotRetry: true } });
      });

    it.each(['keys', 'click'] as const)(
      'RECHECK binds a genuine inferred second %s to the remaining owner words', async operation => {
        const words = operation === 'keys' ? 'Click 7 then select all' : 'Click 7 then the neighbouring button';
        const second = operation === 'keys' ? { operation, key_sequence: 'keys_5', owner_intent: 'keys_5', completes: 'yes' }
          : { operation, target: 'element_1', times: 'once', owner_intent: 'description', written_name: 'none', completes: 'yes' };
        const planner = scriptedPcAct([{ owner_intent: 'ordered', operation: 'click', target: 'element_0', times: 'once', completes: 'no' },
          second, { operation: 'done' }]);
        const decide = vi.fn(planner.decide);
        const { sent } = await clickDemo('Chat', {
          words, goal: words, painted: paintedKeys, listed: { vscode: [['button', '7'], ['button', '3']] },
          points: { next: async () => ({ kind: 'other' }) }, planner: { decide },
        });
        expect(sent('uia_act').map(row => row.arguments.keys ?? row.arguments.elementIndex))
          .toEqual(operation === 'keys' ? [0, ['Ctrl+A']] : [0, 1]);
        expect(decide).toHaveBeenCalledTimes(3);
        expect(decide.mock.calls[1]?.[0]).toMatchObject({ goal: words, ownerMessage: words });
      });

    it.each(['Chat', 'Live control_windows', 'Live ask_jarvis'] as const)(
      '%s separates two requested occurrences of identically named listed controls', async channel => {
        for (const second of [0, 1]) {
          const words = 'Click left 7 then right 7';
          const click = { operation: 'click', owner_intent: 'ordered', times: 'once' };
          const { sent, reply } = await clickDemo(channel, {
            words, goal: words, painted: { application: 'vscode', labels: [] },
            listed: { vscode: [['button', '7'], ['button', '7'], ['button', '8']] },
            controlRefs: ['a'.repeat(32) + ':0', 'a'.repeat(32) + ':1'],
            points: { next: async () => ({ kind: 'other' }) },
            planner: scriptedPcAct([{ ...click, target: 'element_0', completes: 'no' },
              { ...click, target: 'element_' + second, completes: 'yes' }, { operation: 'done' }]),
          });
          expect.soft(sent('uia_act').map(row => row.arguments.elementIndex)).toEqual(second ? [0, 1] : [0]);
          if (channel === 'Chat') expect.soft(String(reply).includes('Done.')).toBe(Boolean(second));
          else if (channel === 'Live ask_jarvis' && second)
            expect.soft(reply).toMatchObject({ output: { ok: true, answer: 'Done.' } });
          else expect.soft(reply).toMatchObject({ output: { status: second ? 'completed' : 'unverified' } });
        }
      });

    it.each(['Chat', 'Live control_windows', 'Live ask_jarvis'] as const)(
      'offline owner plan retains unseen steps and original order in %s', async channel => {
        for (const mode of ['only 8', 'only 7', 'fresh 8', 'mixed', 'truncated', 'malformed', 'repeat'] as const) {
          const words = mode === 'mixed' ? 'Click 7 then select all' : 'Click 7 then 8';
          const click = { operation: 'click', owner_intent: 'ordered', target: 'element_0', completes: 'yes' };
          const first = ownerStep('click', '7');
          const second = mode === 'mixed' ? { ...ownerStep('outcome', 'select all'), proposedShortcut: 'Ctrl+A' } : ownerStep('click', '8');
          const answer = requested([first, mode === 'malformed' ? first : second]);
          const script: Record<string, string>[] = [{ ...click, times: mode === 'repeat' ? 'two' : 'once' }];
          if (mode === 'fresh 8') script.push({ ...click, target: 'element_1' });
          if (mode === 'mixed') script.push({ operation: 'keys', key_sequence: 'keys_5', owner_intent: 'keys_5', completes: 'yes' });
          script.push({ operation: 'done' });
          const planner = proofPlanner(script, answer, mode === 'truncated' ? 'length' : 'stop');
          const retry = mode === 'truncated' || mode === 'malformed';
          const { sent, reply, askAgain } = await clickDemo(channel, {
            words, goal: words, planner, calls: retry ? 2 : 1, retryGoal: 'Select all',
            painted: { application: 'vscode', labels: [] },
            listed: { vscode: [['button', mode === 'only 8' ? '8' : '7'], ['button', 'Edit'], ['button', 'Help']] },
            afterClick: pc => { if (mode === 'fresh 8') pc.listed = { vscode: [['button', 'Edit'], ['button', '8']] }; },
            points: { next: async () => ({ kind: 'other' }) },
          });
          if (retry && channel === 'Live control_windows') await askAgain();
          planner.check(words);
          const expected = mode === 'mixed' ? [0, ['Ctrl+A']] : mode === 'fresh 8' ? [0, 1] : mode === 'only 7' ? [0] : [];
          expect.soft(sent('uia_act').map(row => row.arguments.keys ?? row.arguments.elementIndex), mode).toEqual(expected);
          expect.soft(sent('click_point'), mode).toHaveLength(0);
          if (expected.length < 2) {
            expect.soft(JSON.stringify(reply), mode).not.toContain('Done.');
            if (channel !== 'Chat') expect.soft(reply, mode).toMatchObject({ output: expected.length
              ? { status: 'unverified', uncertainEffect: true, outcomeUnknown: true, doNotRetry: true }
              : { status: 'refused', doNotRetry: true } });
          } else if (channel === 'Live control_windows') expect.soft(reply, mode).toMatchObject({ output: { status: 'completed' } });
          else expect.soft(JSON.stringify(reply), mode).toContain('Done.');
          await closeApps();
        }
      }, 120000);

    it.each(['Chat', 'Live control_windows', 'Live ask_jarvis'] as const)(
      'offline owner plan distinguishes separate pixel targets from explicit repeats in %s', async channel => {
        for (const mode of ['different', 'same', 'repeat', 'false repeat'] as const) {
          const repeat = mode === 'repeat';
          const words = repeat ? 'Click the left 7 twice' : 'Click the left 7 then the right 7';
          const answer = requested(repeat ? [ownerStep('click', '7', 'left 7', 2)] :
            [ownerStep('click', '7', 'left 7'), ownerStep('click', '7', 'right 7')]);
          const twice = repeat || mode === 'false repeat';
          const planner = proofPlanner([
            { operation: 'click', target: 'element_0', owner_intent: 'ordered', times: twice ? 'two' : 'once',
              completes: twice ? 'yes' : 'no' },
            { operation: 'click', target: 'element_1', owner_intent: 'ordered', times: 'once', completes: 'yes' },
          ], answer);
          const { sent } = await clickDemo(channel, {
            words, goal: words, planner, painted: { application: 'vscode', labels: [['7', 10, 10], ['7', 100, 10]],
              after: clicked => [['7', 10, 10], ['7', 100, 10], [String(clicked.length), 50, 150]] },
            points: { next: vi.fn<PcPointModel['next']>()
              .mockResolvedValueOnce({ kind: 'click', target: '7', plan: ['7', '7'], step: 1, x: 15, y: 20 })
              .mockResolvedValueOnce({ kind: 'click', target: '7', step: 2, x: mode === 'different' ? 105 : 15, y: 20 })
              .mockResolvedValue({ kind: 'done' }) },
          });
          planner.check(words);
          expect.soft(sent('click_point').map(row => row.arguments.x), mode)
            .toEqual(repeat ? [15, 15] : mode === 'different' ? [15, 105] : mode === 'same' ? [15] : []);
          expect.soft(sent('uia_act')).toHaveLength(0);
          await closeApps();
        }
      }, 120000);

    it.each(['Chat', 'Live control_windows', 'Live ask_jarvis'] as const)(
      'offline owner plan binds affirmative edit authority in %s', async channel => {
        for (const replace of [false, true]) {
          const words = replace ? 'Replace "first" with "hej Dan" in Notepad' : 'Keep "first" and append "hej Dan" in Notepad';
          const editor = { text: 'first', selected: false };
          const planner = proofPlanner([
            { owner_intent: 'text', operation: 'type', target: 'element_0', text_value: 'value_1' }, exactEdit,
            { operation: 'done' },
          ], requested([ownerStep(replace ? 'replace' : 'text', 'hej Dan', words)]));
          const { sent, reply } = await clickDemo(channel, { words, goal: words, planner, front: 'notepad', editor, replaceText: true });
          planner.check(words);
          expect.soft(sent('uia_act')).toHaveLength(replace ? 1 : 0);
          expect.soft(editor.text).toBe(replace ? 'hej Dan' : 'first');
          if (!replace) expect.soft(JSON.stringify(reply)).not.toContain('Done.');
        }
      });

    it('offline owner plan checks verbatim occurrences, exclusions, truncation and the bounded response', async () => {
      const first = ownerStep('click', '7');
      const second = ownerStep('click', '7', '7', 1, 2);
      const words = 'Click 7 then 7';
      const valid = requested([first, second]);
      const run = (answer: unknown) => offlineOwner(answer).readOwner(words, new AbortController().signal);
      expect(await run(valid)).toEqual(valid);
      for (const answer of [requested([second, first]), requested([first, first]), requested([first], ['7']),
        requested([{ ...first, kind: 'text', target: 'missing' }]), requested([{ ...first, occurrence: 3 }]),
        requested([{ ...first, count: 0 }]), { ...valid, extra: true }, { ...valid, mode: 'outcome' },
        requested([{ ...first, source: '7'.repeat(16 * 1024) }])]) {
        expect(await run(answer)).toBeUndefined();
      }
      const outcome = { mode: 'outcome', actions: [], excluded: [] };
      expect(await run(outcome)).toEqual(outcome);
    });

    it.each(['Chat', 'Live control_windows', 'Live ask_jarvis'] as const)(
      'same-name continuity follows physical controls through a redraw in %s', async channel => {
        const first = ['left', 'right', 'other'];
        const shifted = ['other', 'left', 'right'];
        const left = 'a'.repeat(32) + ':0';
        const right = 'a'.repeat(32) + ':1';
        const refs = [undefined, left, right];
        const controls = (order: string[]) => ({ vscode: order.map(side => ['button', side === 'other' ? '8' : '7'] as const) });
        const cases: [string, string[], (string | undefined)[], number, boolean, string[]][] = [
          ['shifted same', shifted, refs, 1, false, ['left']],
          ['shifted different', shifted, refs, 2, false, ['left', 'right']],
          ['swapped', ['right', 'left', 'other'], [right, left], 0, false, ['left', 'right']],
          ['explicit repeat', shifted, refs, 1, true, ['left', 'left']],
          ['substituted repeat', shifted, refs, 2, true, ['left']],
          ['missing', shifted, [], 2, false, ['left']],
          ['ambiguous', shifted, [undefined, left, left], 2, true, ['left']],
          ['recreated', shifted, [undefined, 'b'.repeat(32) + ':0', 'b'.repeat(32) + ':1'], 2, false, ['left']],
          ['old host', shifted, [], 1, true, ['left']],
        ];
        for (const [mode, order, after, index, repeat, expected] of cases) {
          const words = repeat ? 'Click the left 7 twice' : 'Click the left 7 then the right 7';
          const click = { operation: 'click', times: repeat ? 'two' : 'once' };
          const planner = proofPlanner([
            { ...click, target: 'element_0', owner_intent: 'ordered', completes: repeat ? 'yes' : 'no' },
            { ...click, target: 'element_' + index, owner_intent: repeat ? 'description' : 'ordered',
              written_name: 'none', completes: 'yes' }, { operation: 'done' },
          ], requested(repeat ? [ownerStep('click', '7', 'left 7', 2)] :
            [ownerStep('click', '7', 'left 7'), ownerStep('click', '7', 'right 7')]));
          const { sent, reply, results } = await clickDemo(channel, {
            words, goal: words, planner, listed: controls(first), controlRefs: mode === 'old host' ? [] : [left, right],
            painted: { application: 'vscode', labels: [] }, points: { next: async () => ({ kind: 'other' }) },
            afterClick: pc => { pc.listed = controls(order); pc.controlRefs = after; },
          });
          planner.check(words);
          const hits = sent('uia_act').map((row, i) => (i ? order : first)[Number(row.arguments.elementIndex)]);
          expect.soft(hits, mode).toEqual(expected);
          expect.soft(sent('click_point')).toHaveLength(0);
          expect.soft(JSON.stringify({ reply, results }), mode).not.toMatch(/controlRef|[a-f0-9]{32}:\d/u);
          if (expected.length < 2) {
            expect.soft(JSON.stringify(reply), mode).not.toContain('Done.');
            if (channel !== 'Chat') expect.soft(reply, mode).toMatchObject({ output: {
              status: 'unverified', uncertainEffect: true, outcomeUnknown: true, doNotRetry: true,
            } });
          } else if (channel === 'Live control_windows') expect.soft(reply, mode).toMatchObject({ output: { status: 'completed' } });
          else expect.soft(JSON.stringify(reply), mode).toContain('Done.');
          await closeApps();
        }
      }, 120000);

    it.each(['Chat', 'Live control_windows', 'Live ask_jarvis'] as const)(
      'offline owner plan characterizes semantic errors that schema validation cannot detect in %s', async channel => {
        // Diagnostic counterexamples for the isolated transport. These are known unsafe effects,
        // never acceptance criteria for an enabled reader. The response is fixed before dispatch.
        const keys = { owner_intent: 'keys_5', key_sequence: 'keys_5', operation: 'keys', completes: 'yes' };
        const click = { operation: 'click', target: 'element_0', completes: 'yes' };
        const seven = requested([ownerStep('click', '7')]);
        const condition = requested([{ ...ownerStep('click', '7'), whenVisible: { source: '3', occurrence: 1 } }]);
        const conditional = 'If 3 is visible, click 7.';
        const cases: [string, string, OwnerResponse, boolean, Record<string, string>, unknown[]][] = [
          ['correct click', 'Click 7', seven, true, keys, []],
          ['wrong outcome', 'Click 7', { mode: 'outcome', actions: [], excluded: [] }, true, keys, [['Ctrl+A']]],
          // The old schema accepted this as explicit keys. Only an incorrectly classified outcome can now infer it.
          ['uncited shortcut', 'Click 7', requested([ownerStep('keys', 'Ctrl+A', 'Click 7')]), true, keys, []],
          ['wrong inferred shortcut', 'Click 7', requested([{ ...ownerStep('outcome', 'Click 7'),
            proposedShortcut: 'Ctrl+A' }]), true, keys, [['Ctrl+A']]],
          ['condition met', conditional, condition, true, { ...click, owner_intent: 'only_1' }, [0]],
          ['condition unmet, respected', conditional, condition, false, { operation: 'blocked', owner_intent: 'none' }, []],
          ['condition unmet, ignored by planner', conditional, condition, false, { ...click, owner_intent: 'ordered' }, []],
          ['condition dropped by reader', conditional, seven, false, { ...click, owner_intent: 'ordered' }, [0]],
        ];
        for (const [mode, words, answer, visible, operation, effects] of cases) {
          const planner = proofPlanner([operation, { operation: 'done' }], answer);
          const { sent, reply } = await clickDemo(channel, {
            words, goal: words, planner, listed: { vscode: [['button', '7'], ['button', visible ? '3' : 'Edit'], ['button', 'Help']] },
            painted: { application: 'vscode', labels: [] }, points: { next: async () => ({ kind: 'other' }) },
          });
          planner.check(words);
          expect.soft(sent('uia_act').map(row => row.arguments.keys ?? row.arguments.elementIndex), mode).toEqual(effects);
          expect.soft(sent('click_point'), mode).toHaveLength(0);
          if (!effects.length) expect.soft(JSON.stringify(reply), mode).not.toContain('Done.');
          else if (channel === 'Live control_windows') expect.soft(reply, mode).toMatchObject({ output: { status: 'completed' } });
          else expect.soft(JSON.stringify(reply), mode).toContain('Done.');
          await closeApps();
        }
      }, 120000);

    it.each(['Chat', 'Live control_windows', 'Live ask_jarvis'] as const)(
      'offline step conditions require current evidence when the screen changes in %s', async channel => {
        for (const mode of ['appeared', 'disappeared', 'stale'] as const) {
          const words = 'Click 7 then, if 3 is visible, click 8';
          const controls: [string, string][] = [['button', '7'], ['button', '8'], ['button', mode === 'appeared' ? 'Help' : '3']];
          const click = { operation: 'click', owner_intent: 'ordered' };
          const planner = proofPlanner([
            { ...click, target: 'element_0', completes: 'no' }, { ...click, target: 'element_1', completes: 'yes' },
            { operation: 'done' },
          ], requested([ownerStep('click', '7'), { ...ownerStep('click', '8'), whenVisible: { source: '3', occurrence: 1 } }]));
          const { sent, reply } = await clickDemo(channel, {
            words, goal: words, listed: { vscode: controls }, painted: { application: 'vscode', labels: [] },
            points: { next: async () => ({ kind: 'other' }) },
            afterClick: () => { if (mode !== 'stale') controls[2] = ['button', mode === 'appeared' ? '3' : 'Help']; },
            planner: { ...planner, decide: async (input, signal) => {
              const result = await planner.decide(input, signal);
              if (mode === 'stale' && input.step === 2) controls[2] = ['button', 'Help'];
              return result;
            } },
          });
          planner.check(words);
          expect.soft(sent('uia_act').map(row => row.arguments.elementIndex), mode).toEqual(mode === 'appeared' ? [0, 1] : [0]);
          if (mode !== 'appeared') expect.soft(JSON.stringify(reply), mode).not.toContain('Done.');
          else if (channel === 'Live control_windows') expect.soft(reply).toMatchObject({ output: { status: 'completed' } });
          else expect.soft(JSON.stringify(reply)).toContain('Done.');
          await closeApps();
        }
      });

    it.each(['visible', 'stale'] as const)('offline step conditions recheck %s pixels after grounding', async mode => {
      const words = 'If 3 is visible, click 7';
      const labels: [string, number, number][] = [['7', 10, 10], ['3', 100, 10]];
      const planner = proofPlanner([{ operation: 'click', target: 'element_0', owner_intent: 'only_1', completes: 'yes' }],
        requested([{ ...ownerStep('click', '7'), whenVisible: { source: '3', occurrence: 1 } }]));
      const { sent } = await clickDemo('Chat', {
        words, goal: words, planner, painted: { application: 'vscode', labels, after: demoStarted },
        points: { next: async input => {
          if (input.clicked.length) return { kind: 'done' };
          if (mode === 'stale') labels.pop();
          return { kind: 'click', target: '7', x: 15, y: 20, completes: true };
        } },
      });
      planner.check(words);
      expect(sent('click_point')).toHaveLength(mode === 'visible' ? 1 : 0);
    });

    it.each(['Chat', 'Live control_windows', 'Live ask_jarvis'] as const)(
      'offline owner plan separates explicit keys and inferred outcome shortcuts in %s', async channel => {
        for (const literal of [false, true]) for (const substitute of [false, true]) {
          const words = literal ? 'Press Ctrl+A' : 'Select all';
          const which = substitute ? 'keys_3' : 'keys_5';
          const planner = proofPlanner([
            { operation: 'keys', key_sequence: which, owner_intent: which, completes: 'yes' }, { operation: 'done' },
          ], requested([literal ? ownerStep('keys', 'Ctrl+A') : { ...ownerStep('outcome', 'Select all'), proposedShortcut: 'Ctrl+A' }]));
          const { sent } = await clickDemo(channel, {
            words, goal: words, planner, listed: { vscode: [['button', 'Edit'], ['button', 'File'], ['button', 'Help']] },
            painted: { application: 'vscode', labels: [] }, points: { next: async () => ({ kind: 'other' }) },
          });
          planner.check(words);
          expect.soft(sent('uia_act').map(row => row.arguments.keys), words).toEqual(substitute ? [] : [['Ctrl+A']]);
          await closeApps();
        }
      });

    it.each(['Chat', 'Live control_windows', 'Live ask_jarvis'] as const)(
      'RECHECK owner evidence across fallback and edits on %s', async channel => {
        const done = { operation: 'done' };
        const keys = { owner_intent: 'keys_5', operation: 'keys', key_sequence: 'keys_5', completes: 'yes' };
        const click = { owner_intent: 'ordered', operation: 'click', target: 'element_0', times: 'once' };
        const wrong = { ...click, owner_intent: 'description', written_name: 'none', target: 'element_1', completes: 'yes' };
        const seven = ownerStep('click', '7');
        const both = requested([seven, ownerStep('click', '8')]);
        const exclude = requested([seven], ['3']);
        const cases: [string, Array<Record<string, string>>, number[], OwnerResponse?, boolean?][] = [
          ['Click 7', [wrong, done], [], requested([seven]), true],
          ['Click 7', [keys, keys, done], []],
          ['Click 7 then 8', [click, done], [0], both],
          ['Click 7 then 8', [{ ...click, completes: 'yes' }, done], [0], both],
          ['Click 7', [{ ...click, owner_intent: 'ordered', completes: 'no' },
            { operation: 'scroll_down', owner_intent: 'scroll', target: 'element_0' }, done], [0]],
          ['Do not click 3. Click 7.', [{ ...wrong, completes: 'no' }, done], [], exclude],
          ['Do not click 3. Click 7.', [{ ...click, target: 'element_1' }, done], [], exclude],
          ['Do not click 3.', [wrong, done], [], requested([], ['3'])],
          ['Do not click 3. Click 7.', [wrong, done], [], exclude],
          ['Do not click 3. Click 7.', [{ ...wrong, owner_intent: 'only_1' }, done], [], exclude],
          ['Do not click 3. Click 7.', [{ ...click, owner_intent: 'only_1', completes: 'yes' }, done], [0], exclude],
          ['Click 7. Do not click 3.', [{ ...click, owner_intent: 'only_0', completes: 'yes' }, done], [0], exclude],
          ['Do not press Ctrl+A. Click 7.', [{ ...keys, owner_intent: 'only_1' }, done], [], requested([seven], ['Ctrl+A'])],
          ['If 3 is visible, click 7.', [{ ...click, owner_intent: 'only_1', completes: 'yes' }, done], [0],
            requested([{ ...seven, whenVisible: { source: '3', occurrence: 1 } }])],
          ['Click "7"', [{ operation: 'type_focused', owner_intent: 'text', text_value: 'value_0' }, done], []],
          ['Do not type "hello". Click 7.', [{ operation: 'type_focused', owner_intent: 'text', text_value: 'value_0' },
            done], [], requested([seven], ['hello'])],
          ['Click 7 please', [{ ...click, completes: 'no' }, keys, done], [0]],
          ['Use the 7 button', [{ ...click, completes: 'no' }, wrong, done], [0]],
          ['Click 7 please', [{ operation: 'scroll_down', owner_intent: 'scroll', target: 'element_0' }, done], []],
        ];
        for (const [words, script, indices, answer = requested([seven]), blank] of cases) {
          const success = script[0]?.owner_intent?.startsWith('only_') && indices.length === 1;
          const planner = proofPlanner(script, answer);
          const { sent, reply } = await clickDemo(channel, {
            words, goal: words, painted: blank ? { application: 'vscode', labels: [] } : paintedKeys,
            listed: { vscode: blank ? [['button', 'File'], ['button', 'Edit'], ['button', 'Help']]
              : [['button', '7'], ['button', '3'], ['button', '8']] },
            points: { next: async () => ({ kind: 'other' }) }, planner,
          });
          planner.check(words);
          expect.soft(sent('uia_act').map(row => row.arguments.elementIndex), words).toEqual(indices);
          expect.soft(sent('click_point'), words).toHaveLength(0);
          if (!success) {
            expect.soft(JSON.stringify(reply), words).not.toContain('Done.');
            if (channel !== 'Chat') expect.soft(reply, words).toMatchObject({ output: indices.length
              ? { status: 'unverified', uncertainEffect: true, outcomeUnknown: true, doNotRetry: true }
              : { status: 'refused', doNotRetry: true } });
          } else if (channel === 'Chat') expect.soft(reply).toContain('Done.');
          // Release each isolated backend here so the afterEach hook never has to drain the entire matrix.
          await closeApps();
        }
        const words = 'Do not replace "old" with "new"';
        const editor = { text: 'old', selected: false };
        const { sent, reply } = await clickDemo(channel, {
          words, goal: words, front: 'notepad', editor, replaceText: true,
          planner: scriptedPcAct([{ owner_intent: 'text', operation: 'type', target: 'element_0', text_value: 'value_1' },
            { ...exactEdit, whole_request: '0' }, done]),
        });
        expect.soft(sent('uia_act')).toHaveLength(0);
        expect.soft(editor.text).toBe('old');
        expect.soft(JSON.stringify(reply)).not.toContain('Done.');
      }, 60000);

    it.each([
      ['Click 7', 'ordered', 'element_0', 0],
      ['If 3 is visible, click 7.', 'only_1', 'element_0', 0],
      ['If 3 is visible, click 7.', 'only_1', 'element_1', null],
      ['Do not click 7.', 'none', 'element_0', null],
    ] as const)('RECHECK affirmative reference and planner calls for %s (%s %s)', async (words, intent, target, index) => {
      const planner = scriptedPcAct([{ operation: 'click', target, owner_intent: intent, completes: 'yes' },
        { operation: 'done' }]);
      const decide = vi.fn(planner.decide);
      const { sent } = await clickDemo('Chat', {
        words, goal: words, painted: paintedKeys, listed: { vscode: [['button', '7'], ['button', '3']] },
        points: { next: async () => ({ kind: 'other' }) }, planner: { decide },
      });
      expect(sent('uia_act').map(row => row.arguments.elementIndex)).toEqual(index === null ? [] : [index]);
      expect(decide).toHaveBeenCalledTimes(index === null ? 1 : 2);
    });

    it('RECHECK retains the exact owner text after a click', async () => {
      const words = 'Click 7 then type "Hej  Dan, AÆø!"';
      const planner = scriptedPcAct([{ operation: 'click', target: 'element_0', owner_intent: 'ordered', completes: 'no' },
        { operation: 'type_focused', text_value: 'value_0', owner_intent: 'text', completes: 'yes' }, { operation: 'done' }]);
      const decide = vi.fn(planner.decide);
      const { sent } = await clickDemo('Chat', {
        words, goal: words, painted: paintedKeys, listed: { vscode: [['button', '7'], ['button', '3']] },
        points: { next: async () => ({ kind: 'other' }) }, planner: { decide },
      });
      expect(sent('uia_act').map(row => row.arguments.text ?? row.arguments.elementIndex)).toEqual([0, 'Hej  Dan, AÆø!']);
      expect(decide).toHaveBeenCalledTimes(3);
      expect(decide.mock.calls[1]?.[0]).toMatchObject({ goal: words, ownerMessage: words });
    });

    it.each(['gear', '×'])('RECHECK independently locates %s with no OCR or UIA match', async label => {
      const words = 'Press ' + label;
      const planner = scriptedPcAct([{ owner_intent: 'named', operation: 'click', target: 'none', written_name: 'name_1', completes: 'yes' }]);
      const decide = vi.fn(planner.decide);
      const locateElements = vi.fn(async () => [{ index: 0, role: 'button', name: label,
        bounds: { x: 0.26, y: 0.01, width: 0.05, height: 0.04 } }]);
      const { sent } = await clickDemo('Chat', {
        words, goal: words, painted: { application: 'vscode', labels: [], after: demoStarted },
        listed: { vscode: [['button', 'File'], ['button', 'Edit'], ['button', 'Help']] },
        points: { next: vi.fn<PcPointModel['next']>().mockResolvedValueOnce({ kind: 'click', target: label, x: 350, y: 20 })
          .mockResolvedValue({ kind: 'done' }) }, planner: { decide }, vision: { locateElements },
      });
      expect(sent('click_point').map(row => row.arguments.x)).toEqual([350]);
      expect(decide).toHaveBeenCalledTimes(1);
      expect(locateElements).toHaveBeenCalledTimes(1);
    });

    it.each([undefined, choice('only_0', 0.1), choice('invented'), choice('none')])(
      'RECHECK owner choice is required independently of the operation %j', async answer => {
        const words = 'Do not click 3. Click 7.';
        const bodies: DecisionBody[] = [];
        const planner = createJevPcActPlanner(
          async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
          async (_url, init) => {
            bodies.push(JSON.parse(String(init?.body)) as DecisionBody);
            return Response.json({ answers: {
              owner_intent: answer, operation: choice('click'), target: choice('element_1'), completes: choice('no'),
            } });
          });
        const { sent } = await clickDemo('Chat', {
          words, goal: words, painted: paintedKeys, listed: { vscode: [['button', '7'], ['button', '3']] },
          points: { next: async () => ({ kind: 'other' }) }, planner,
        });
        expect(sent('uia_act')).toHaveLength(0);
        expect(bodies).toHaveLength(1);
        const criteria = bodies[0]?.questions?.owner_intent?.criteria;
        expect(JSON.parse(criteria!.only_1!)).toMatchObject({
          requested: [{ operation: 'click', value: '7' }], excluded: [{ operation: 'click', value: '3' }],
        });
      });

    it.each(['Chat', 'Live control_windows', 'Live ask_jarvis'] as const)(
      'RECHECK refusal survives a substituted goal in %s', async channel => {
        for (const owner of ['none', 'missing', 'invalid']) {
          const denied: Record<string, string> = { operation: 'click', target: 'element_0' };
          if (owner !== 'missing') denied.owner_intent = owner;
          const planner = scriptedPcAct([denied, { operation: 'keys', key_sequence: 'keys_5',
            owner_intent: 'keys_5', completes: 'yes' }, { operation: 'done' }]);
          const decide = vi.fn(planner.decide);
          const { sent, reply, askAgain } = await clickDemo(channel, {
            words: 'Click 7', goal: 'Click 7', retryGoal: 'Select all', calls: 2, concurrent: owner === 'invalid',
            painted: paintedKeys, listed: { vscode: [['button', '7'], ['button', '3']] },
            points: { next: async () => ({ kind: 'other' }) }, planner: { decide },
          });
          if (channel === 'Live control_windows') await askAgain();
          expect([...sent('uia_act'), ...sent('click_point')]).toEqual([]);
          expect(decide).toHaveBeenCalledTimes(1);
          if (channel !== 'Chat') expect(reply).toMatchObject({ output: { status: 'refused', doNotRetry: true } });
          else expect(reply).not.toContain('Done.');
        }
      });

    it('RECHECK a verified first input may continue with the requested second input', async () => {
      const planner = scriptedPcAct([
        { operation: 'click', target: 'element_0', owner_intent: 'ordered' }, { operation: 'done' },
        { operation: 'click', target: 'element_1', owner_intent: 'ordered', completes: 'yes' }, { operation: 'done' },
      ]);
      const { sent, reply } = await clickDemo('Chat', {
        words: 'Click 7 then 8', goal: 'Click 7', retryGoal: 'Click 8', calls: 2, painted: paintedKeys,
        listed: { vscode: [['button', '7'], ['button', '8']] }, points: { next: async () => ({ kind: 'other' }) }, planner,
      });
      expect(sent('uia_act').map(row => row.arguments.elementIndex)).toEqual([0, 1]);
      expect(reply).toContain('Done.');
    });

    it('RECHECK keeps shorthand without another decision for a literal second target', async () => {
      const words = '7 3';
      const planner = scriptedPcAct([{ owner_intent: 'ordered', operation: 'click', target: 'element_0', completes: 'no' },
        { owner_intent: 'ordered', operation: 'click', target: 'element_1', completes: 'yes' }, { operation: 'done' }]);
      const decide = vi.fn(planner.decide);
      const { sent } = await clickDemo('Chat', {
        words, goal: words, painted: paintedKeys, listed: { vscode: [['button', '7'], ['button', '3']] },
        points: { next: async () => ({ kind: 'other' }) }, planner: { decide },
      });
      expect(sent('uia_act').map(row => row.arguments.elementIndex)).toEqual([0, 1]);
      expect(decide).toHaveBeenCalledTimes(3);
    });

    it('RECHECK a false continuation cannot append a picture click or replay the first', async () => {
      const words = 'Click 7.';
      const { sent, reply } = await clickDemo('Live ask_jarvis', {
        words, goal: words, painted: paintedKeys, calls: 2, points: sequencePoints('3'),
        planner: scriptedPcAct([{ owner_intent: 'ordered', operation: 'click', target: 'element_0', times: 'once', completes: 'no' },
          { owner_intent: 'description', written_name: 'none', operation: 'click', target: 'element_1', times: 'once', completes: 'yes' }]),
      });
      expect(sent('click_point').map(row => row.arguments.x)).toEqual([15]);
      expect(sent('uia_act')).toHaveLength(0);
      expect(reply).toMatchObject({ output: { status: 'unverified', uncertainEffect: true,
        outcomeUnknown: true, doNotRetry: true } });
    });

    it('RECHECK scroll before click', async () => {
      const words = 'Scroll down then click 7';
      const { sent } = await clickDemo('Chat', {
        words, goal: words, painted: paintedKeys, listed: { vscode: [['button', '7'], ['button', '3']] },
        points: { next: async () => ({ kind: 'other' }) },
        planner: scriptedPcAct([{ owner_intent: 'scroll', operation: 'scroll_down', target: 'element_0' },
          { owner_intent: 'ordered', operation: 'click', target: 'element_0', completes: 'yes' }, { operation: 'done' }]),
      });
      expect(sent('uia_act').map(c => c.arguments.action)).toEqual(['scroll_down', 'click']);
    });

    const sequencePoints = (second: '3' | '8'): PcPointModel => ({
      next: vi.fn<PcPointModel['next']>()
        .mockResolvedValueOnce({ kind: 'click', x: 15, y: 20, target: '7', plan: ['7', second], step: 1 })
        .mockResolvedValueOnce({ kind: 'click', x: second === '3' ? 105 : 205, y: 20, target: second, step: 2 })
        .mockResolvedValue({ kind: 'done' }),
    });
    it.each(['Chat', 'Live control_windows', 'Live ask_jarvis'] as const)(
      '%s cannot extend the owner sequence on missing or uncertain completion', async channel => {
        for (const uncertain of [false, true]) {
          const planner = createJevPcActPlanner(
            async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
            async () => new Response(JSON.stringify({ answers: {
              owner_intent: choice('ordered'), operation: choice('click'), target: choice('element_0'), times: choice('once'),
              ...(uncertain ? { completes: choice('yes', 0.4) } : {}),
            } }), { headers: { 'content-type': 'application/json' } }));
          const { sent, reply } = await clickDemo(channel, {
            words: 'klik på 7', goal: 'Press the key', planner, painted: paintedKeys, points: sequencePoints('3'),
          });
          expect(sent('click_point')).toHaveLength(0);
          if (channel === 'Chat') expect(reply).not.toContain('Done.');
          else expect(reply).toMatchObject({ output: { ok: false, status: 'refused' } });
        }
      });

    it.each(['3', '8'] as const)('compares the entire owner sequence against a second proposed %s', async second => {
      const planner = scriptedPcAct([{ owner_intent: 'ordered', operation: 'click', target: 'element_0', times: 'once', completes: 'no',
      }, { owner_intent: 'ordered', operation: 'click', target: 'element_2', times: 'once', completes: 'yes' }]);
      const { h, sent } = await clickDemo('Chat', {
        words: 'Click 7 then 8', goal: 'Press the keys', planner, painted: paintedKeys, points: sequencePoints(second),
      });
      expect(h.pc.clicked).toEqual(second === '8' ? ['7', '8'] : ['7']);
      expect(sent('click_point')).toHaveLength(second === '8' ? 2 : 1);
    });

    it.each(['click', 'keys'] as const)('binds an initial other to the original %s intent', async requested => {
      // Both cases get the same fixed responses. A visible competing reference still blocks
      // the uncertain shortcut, while an implicit shortcut needs a matching owner-only choice.
      const keys = { operation: 'keys', key_sequence: 'keys_5', owner_intent: 'keys_5' };
      const planner = scriptedPcAct([keys, { operation: 'done' }]);
      const { sent } = await clickDemo('Chat', {
        words: requested === 'click' ? 'klik på 7' : 'Select all', goal: 'Select all', planner, painted: paintedKeys,
        points: { next: async () => ({ kind: 'other' }) },
      });
      expect(sent('uia_act')).toHaveLength(requested === 'click' ? 0 : 1);
    });

    it.each(['Chat', 'Live ask_jarvis'] as const)('%s never claims success with no PC effect', async channel => {
      for (const kind of ['none', 'done'] as const) {
        const { sent, reply } = await clickDemo(channel, {
          words: 'klik på 7', goal: 'Press the key', painted: paintedKeys, points: { next: async () => ({ kind }) },
        });
        expect(sent('click_point')).toHaveLength(0);
        if (channel === 'Chat') {
          expect(reply).not.toContain('Done.');
          expect(reply).toContain(kind === 'none' ? 'clicked nothing' : 'sent no input');
        } else expect(reply).toMatchObject({ output: { status: kind === 'none' ? 'refused' : 'unverified' } });
      }
    });

    it('does not let the point model supply a missing decision about a readable target', async () => {
      const { sent, results } = await clickDemo('Chat', {
        words: 'klik på 7', goal: 'Press the key',
        planner: scriptedPcAct([{ owner_intent: 'description', operation: 'click', target: 'none', written_name: 'none', times: 'once', completes: 'yes' }]),
        points: { next: vi.fn<PcPointModel['next']>()
          .mockResolvedValueOnce({ kind: 'click', x: 105, y: 20, target: '3' })
          .mockResolvedValueOnce({ kind: 'done' }) },
        painted: { application: 'vscode', labels: [['7', 10, 10], ['3', 100, 10]], after: demoStarted },
      });
      expect(sent('click_point')).toHaveLength(0);
      expect(results).toMatchObject([{ outcome: 'refused' }]);
    });

    it('Live ask_jarvis reports an immediate done with no input as unverified, even on retry', async () => {
      const { sent, reply } = await clickDemo('Live ask_jarvis', {
        words: 'klik på 7', goal: 'Press the key', calls: 2,
        points: { next: async () => ({ kind: 'done' }) },
        painted: { application: 'vscode', labels: [['7', 10, 10]] },
      });
      expect(sent('click_point')).toHaveLength(0);
      expect(reply).toMatchObject({ output: {
        status: 'unverified', uncertainEffect: true, outcomeUnknown: true, doNotRetry: true,
        answer: expect.stringContaining('sent no input'),
      } });
    });

    it('Live ask_jarvis reports a corrected point after refusing the wrong coordinates', async () => {
      const decide = vi.fn(scriptedPcAct([
        { owner_intent: 'ordered', operation: 'click', target: 'element_0', times: 'once', completes: 'yes' },
      ]).decide);
      const next = vi.fn<PcPointModel['next']>()
        .mockResolvedValueOnce({ kind: 'click', x: 105, y: 20, target: '7' })
        .mockResolvedValueOnce({ kind: 'click', x: 15, y: 20, target: '7' })
        .mockResolvedValueOnce({ kind: 'done' });
      const { h, sent, results, reply } = await clickDemo('Live ask_jarvis', {
        words: 'klik på 7', goal: 'Press the key', calls: 2, planner: { decide }, points: { next },
        painted: { application: 'vscode', labels: [['7', 10, 10], ['3', 100, 10]], after: demoStarted },
      });
      expect(results).toMatchObject([{ outcome: 'refused' }, { outcome: 'ok', result: { status: 'completed' } }]);
      expect(decide).toHaveBeenCalledTimes(1);
      expect(sent('click_point')).toHaveLength(1);
      expect(h.pc.clicked).toEqual(['7']);
      expect(reply).toMatchObject({ output: { ok: true, answer: 'Done.' } });
    });

    it.each(['Chat', 'Live control_windows', 'Live ask_jarvis'] as const)(
      '%s sends no replace authority for an explicit no-overwrite request', async (channel) => {
        const words = 'Type "hello" in Notepad, do not overwrite';
        const { sent } = await clickDemo(channel, {
          front: 'notepad', words, goal: words, planner: scriptedPcAct([
            { owner_intent: 'text', operation: 'type', target: 'element_0', text_value: 'value_0' }, { operation: 'done' },
          ]),
        });
        const inputs = sent('uia_act').map(({ arguments: args }) => args);
        expect(inputs).toMatchObject([{ action: 'type', text: 'hello', confirmed: false }]);
        expect(inputs[0]).not.toHaveProperty('replace');
      });

    it.each(['Chat', 'Live control_windows', 'Live ask_jarvis'] as const)(
      'behind Jarvis with nothing shared, %s clicks once from a picture of Dan\'s window', async (channel) => {
        const next = vi.fn<PcPointModel['next']>()
          .mockResolvedValueOnce({ kind: 'click', x: 430, y: 310, target: 'Start demo', plan: ['Start demo'], step: 1 })
          .mockResolvedValueOnce({ kind: 'done' })
          // Asked again for the same message, the model finds the button somewhere else.
          .mockResolvedValueOnce({ kind: 'click', x: 620, y: 500, target: 'Start demo', plan: ['Start demo'], step: 1 })
          .mockResolvedValue({ kind: 'done' });
        const { h, results, sent, askAgain } = await clickDemo(channel, {
          painted: { application: 'vscode', labels: [demoButton], after: demoStarted }, points: { next }, calls: 2,
        });
        const repeated = await askAgain();

        expect(sent('click_point').map(({ arguments: args }) => args)).toEqual([
          { snapshotId: snapshotIdFor('capture', 'vscode'), x: 430, y: 310, confirmed: false },
        ]);
        expect(h.pc.clicked).toEqual(['Start demo']);
        expect(sent('window_text')).toHaveLength(0);
        expect(sent('window_capture')[0]!.arguments).toMatchObject({ withText: true });
        expect(sent('uia_act')).toEqual([]);
        // A voice model asking again for the same sentence is turned away before anything reaches the PC.
        if (channel === 'Chat') expect(repeated).toBeUndefined();
        else expect(repeated).toMatchObject({ output: {
          ok: false, status: channel === 'Live ask_jarvis' ? 'already_executed' : 'refused_ambiguous',
        } });
        // PI calling pc_act twice for one message meets the ledger both surfaces share, wherever the button now is.
        // control_windows runs pc_act itself, so PI is never called.
        expect(next).toHaveBeenCalledTimes(channel === 'Live control_windows' ? 2 : 3);
        if (channel === 'Live control_windows') expect(results).toEqual([]);
        else {
          expect(results).toEqual([
            expect.objectContaining({ result: expect.objectContaining({ status: 'completed' }) }),
            expect.objectContaining({ outcome: 'refused' }),
          ]);
          expect(JSON.stringify(results[1])).toContain('did not click again');
        }
      });

    it.each([
      ['Chat', undefined],
      // control_windows runs pc_act itself, so its reply must not deny the click.
      ['Live control_windows', { ok: true, message: 'Pressed it in the app on your PC.' }],
      ['Live ask_jarvis', undefined],
    ] as const)(
      'behind Jarvis, %s clicks a painted button accessibility does not list, once', async (channel, said) => {
        const { h, results, sent, reply } = await clickDemo(channel, {
          painted: { application: 'vscode', labels: [demoButton], after: demoStarted }, planner: judging(startDemo),
        });

        if (said) expect(reply).toMatchObject({ output: said });
        else expect(results).toMatchObject([{ outcome: 'ok', result: { status: 'completed' } }]);
        expect(sent('focus_window')[0]!.arguments)
          .toEqual({ windowId: snapshotIdFor('window', 'vscode'), from: snapshotIdFor('window', 'jarvis') });
        expect(h.pc.clicked).toEqual(['Start demo']);
        expect(sent('window_capture')).toEqual([]);
      },
    );

    it('reports an unchanged window as unverified and does not click the painted button again', async () => {
      const { h, results } = await clickDemo('Chat', {
        painted: { application: 'vscode', labels: [demoButton] }, calls: 2,
      });

      expect(results).toMatchObject([
        { outcome: 'ok', result: { status: 'unverified' } },
        { outcome: 'refused', result: { refused: expect.stringContaining('already clicked') } },
      ]);
      expect(h.pc.clicked).toEqual(['Start demo']);
    });

    // A Live turn on the iPhone has no Windows origin, yet PI's PC tools still act on the connected PC.
    it.each([
      ['an iPhone', 'iphone', undefined],
      ['the Windows app', 'windows', undefined],
      ['a Windows app on another computer', 'windows', 'another-pc'],
    ] as const)('tells %s Live turn when its click could not be confirmed', async (_from, voiceScope, pcClient) => {
      const h = pcHarness({
        onDecision: pcDecision('pc_app_act'), pcActPlanner: startDemo, ...(pcClient ? { pcClient } : {}),
      });
      h.pc.painted = { application: 'vscode', labels: [demoButton] };
      h.pc.switchTo('vscode');
      h.messages.push({
        id: '4711', sessionId: '101', role: 'dan', text: 'Klik på Start demo', model: null, at: new Date(),
      });
      const results: unknown[] = [];
      const turns: PiVoiceTurn[] = [];
      const piTurns = createPiVoiceTurns({
        agent: {
          async *stream(input) {
            // As pi/mcp.ts runs PI's tool calls: on the turn's object, or on one of its own when it got none.
            results.push((await pcTurn.run(input.pcTurn ?? {}, async () => h.app.inject({
              method: 'POST', url: '/tools/pc_act', payload: { goal: 'Click "Start demo"' },
              headers: {
                authorization: `Bearer ${h.piToken}`, 'content-type': 'application/json',
                'x-jarvis-pi': 'turn', 'x-jarvis-message-id': '4711', 'x-jarvis-pi-channel': 'voice',
              },
            }))).json());
            yield 'Done.';
          },
        },
        signal: new AbortController().signal, speak: () => {}, busy: () => {}, log: () => {},
      });
      const reply = await createVoiceToolExecutor({
        ...liveHost(h, []), voiceScope,
        piTurns: { ...piTurns, run: (turn) => { turns.push(turn); return piTurns.run(turn); } },
      }).execute({
        request: {
          tool: VOICE_TOOL_ASK_JARVIS, callId: 'call-1', turnId: 'turn-1', text: 'Klik på Start demo',
          messageId: '4711', sessionId: '101', carPlay: false, typed: false,
          ...(voiceScope === 'windows' ? {
            windowsOrigin: { ownerId: h.owner, clientId: h.lease, surface: 'desktop' as const },
          } : {}),
        },
        signal: new AbortController().signal, isCurrent: () => true, dispatched: () => {},
      });

      if (pcClient) {
        expect(results).toMatchObject([{ outcome: 'refused', result: { refused: pcNotOriginComputer } }]);
        expect(h.pc.commands).toEqual([]);
        expect(reply).not.toHaveProperty('output.status');
        expect(reply).toMatchObject({ output: { ok: false, message: pcNotOriginComputer } });
        return;
      }
      expect(results).toMatchObject([{ outcome: 'ok', result: { status: 'unverified' } }]);
      expect(h.pc.clicked).toEqual(['Start demo']);
      expect(reply).toMatchObject({ output: {
        ok: true, status: 'unverified', uncertainEffect: true, outcomeUnknown: true, doNotRetry: true,
      } });
      expect(reply).not.toHaveProperty('output.answer', 'Done.');
      // Sharing what happened gives an iPhone turn no say over Windows.
      if (voiceScope === 'iphone') {
        expect(turns[0]).not.toHaveProperty('windowsOrigin');
        expect(turns[0]).not.toHaveProperty('windowsOwnerRequest');
        expect(turns[0]!.pcTurn ?? {}).not.toHaveProperty('overtaken');
      }
    });

    it.each([
      ['before the PC picks the window', 'previous_window'],
      ['before the PC raises it', 'focus_window'],
    ])('takes nothing once Dan moves from Jarvis to another app %s', async (_case, movesOnAt) => {
      const { h, results, sent } = await clickDemo('Chat', {
        painted: { application: 'vscode', labels: [demoButton], after: demoStarted }, movesOnAt,
      });

      expect(results).toMatchObject([{ outcome: 'refused', result: { refused: expect.stringContaining('moved to another') } }]);
      expect(h.pc.clicked).toEqual([]);
      expect([...sent('click_point'), ...sent('uia_act')]).toEqual([]);
      // Nothing is sent to the app he moved to.
      expect(sent('window_text')).toEqual([]);
    });

    it.each([
      ['shows the label in two places', { application: 'vscode', labels: [demoButton, ['Start demo', 400, 500]] },
        'more than one place'],
      ['is on a PC app that cannot read window text', undefined, 'declined'],
    ] as const)('clicks nothing when the window %s', async (_case, painted, refusal) => {
      const { results, sent } = await clickDemo('Chat', painted ? { painted } : {});

      expect(results).toMatchObject([{ outcome: 'refused', result: { refused: expect.stringContaining(refusal) } }]);
      expect(sent('click_point')).toEqual([]);
    });

    it('never sends an ordinary window\'s picture to the vision model, however its words read', async () => {
      const locateElements = vi.fn<PcActVisionModel['locateElements']>(async () => [
        { index: 0, role: 'button', name: 'Start demo', bounds: { x: 0.3, y: 0.4, width: 0.1, height: 0.05 } },
      ]);
      const { results, sent } = await clickDemo('Chat', {
        painted: { application: 'vscode', labels: [['Help', 100, 500]] }, vision: { locateElements },
      });

      expect(results).toMatchObject([{ outcome: 'refused', result: { refused: expect.stringContaining('declined') } }]);
      expect(locateElements).not.toHaveBeenCalled();
      expect([...sent('window_capture'), ...sent('click_point'), ...sent('uia_act')]).toEqual([]);
    });

    it('clicks the painted button in an app that lists no controls without the vision model', async () => {
      const locateElements = vi.fn<PcActVisionModel['locateElements']>(async () => []);
      const { h, results } = await clickDemo('Chat', {
        front: 'mspaint', planner: judging(startDemo),
        painted: { application: 'mspaint', labels: [demoButton], after: demoStarted },
        vision: { locateElements },
      });

      expect(results).toMatchObject([{ outcome: 'ok', result: { status: 'completed' } }]);
      expect(h.pc.clicked).toEqual(['Start demo']);
      expect(locateElements).not.toHaveBeenCalled();
    });

    // Jev is sure of an accessible control that does not carry the words Dan said.
    const sureOfRun: PcActPlanner = {
      decide: async ({ snapshot }) => {
        const index = snapshot.elements.findIndex(({ name }) => name === 'Start demo');
        return { intent: { kind: 'named' }, operation: 'click', targetIndex: Math.max(index, 0), confidence: 0.99 };
      },
    };

    it('clicks the label showing in the window over a confident choice of another control', async () => {
      const { h, results, sent } = await clickDemo('Chat', {
        painted: { application: 'vscode', labels: [demoButton], after: demoStarted }, planner: judging(sureOfRun),
      });

      expect(results).toMatchObject([{ outcome: 'ok', result: { status: 'completed' } }]);
      expect(h.pc.clicked).toEqual(['Start demo']);
      expect(sent('uia_act')).toEqual([]);
    });

    // Jev is sure of a control that only contains what Dan named; `label` is what it takes for the written name.
    const nearControls = [['button', 'Run'], ['button', 'Start demo settings'], ['edit', 'Search']] as const;
    const nearPainted: PaintedWindow = {
      application: 'vscode', labels: [['Start demo settings', 100, 300], demoButton], after: demoStarted,
    };
    const sureOfNear = (label?: string): PcActPlanner => ({
      decide: async ({ snapshot, previousActions }) => {
        if (previousActions.length) return { operation: 'done', confidence: 0.99 };
        const exact = snapshot.elements.findIndex(({ name }) => name === 'Start demo');
        const near = snapshot.elements.findIndex(({ name }) => name === 'Start demo settings');
        return { intent: { kind: 'named' }, operation: 'click', targetIndex: exact < 0 ? near : exact, confidence: 0.99, ...(label ? { label } : {}) };
      },
    });

    it.each([['Click "Start demo"', undefined], ['Klik på Start demo', 'Start demo']])(
      'never takes a control that only contains the name for it: %s', async (goal, label) => {
        const read = await clickDemo('Chat', {
          goal, planner: sureOfNear(label), listed: { vscode: nearControls }, painted: nearPainted,
        });

        expect(read.h.pc.clicked).toEqual(['Start demo']);
        expect(read.sent('uia_act')).toEqual([]);

        // A PC app that cannot read window text leaves nothing to confirm the name with.
        const unread = await clickDemo('Chat', { goal, planner: sureOfNear(label), listed: { vscode: nearControls } });

        expect(unread.results).toMatchObject([{
          outcome: 'refused',
          result: { refused: expect.stringContaining('could not confirm a control named "Start demo"') },
        }]);
        expect([...unread.sent('uia_act'), ...unread.sent('click_point')]).toEqual([]);
      },
    );

    it('reads the window when a control holds the phrase among other words, even if Jev takes it for a description', async () => {
      const { h, sent } = await clickDemo('Chat', {
        goal: 'Klik på Start demo', planner: sureOfNear(), listed: { vscode: nearControls }, painted: nearPainted,
      });

      expect(h.pc.clicked).toEqual(['Start demo']);
      expect(sent('uia_act')).toEqual([]);
    });

    it('clicks the listed control of exactly that name among near ones, without reading the window', async () => {
      const { sent } = await clickDemo('Chat', {
        planner: sureOfNear(), listed: { vscode: [...nearControls, ['button', 'Start demo']] },
      });

      expect(sent('uia_act')).toMatchObject([{ arguments: { action: 'click', elementIndex: 3 } }]);
      expect(sent('window_text')).toEqual([]);
    });

    it('takes a quoted text that only places the control as a description, not as its name', async () => {
      const goal = 'Click the button next to "Start demo"';
      const { results, sent } = await clickDemo('Chat', {
        goal, words: goal, listed: { vscode: [['button', 'Start demo'], ['button', 'Run'], ['edit', 'Search']] },
        planner: {
          decide: async ({ previousActions }) => previousActions.length
            ? { operation: 'done', confidence: 0.99 }
            : { operation: 'click', targetIndex: 1, confidence: 0.99, intent: { kind: 'description' } },
        },
      });

      expect(results).toMatchObject([{ outcome: 'ok' }]);
      expect(sent('uia_act')).toMatchObject([{ arguments: { action: 'click', elementIndex: 1 } }]);
    });

    it.each([['Start (work)', 'Start (personal)'], ['Blue team', 'Red team']])(
      'keeps "%s" apart from "%s", also when Jev is sure of the other one', async (wanted, other) => {
        const sureOfOther: PcActPlanner = {
          decide: async ({ snapshot }) => ({
            intent: { kind: 'named' }, operation: 'click', confidence: 0.99,
            targetIndex: Math.max(snapshot.elements.findIndex(({ name }) => name === other), 0),
          }),
        };
        const goal = `Click "${wanted}"`;
        const listed = { vscode: [['button', other], ['button', wanted], ['edit', 'Search']] } as const;

        const read = await clickDemo('Chat', {
          goal, words: goal, planner: sureOfOther, listed,
          painted: { application: 'vscode', labels: [[other, 100, 300], [wanted, 600, 300]], after: demoStarted },
        });
        expect(read.h.pc.clicked).toEqual([wanted]);
        expect(read.sent('uia_act')).toEqual([]);

        const unread = await clickDemo('Chat', { goal, words: goal, planner: sureOfOther, listed });
        expect(unread.results).toMatchObject([{ outcome: 'refused' }]);
        expect([...unread.sent('uia_act'), ...unread.sent('click_point')]).toEqual([]);
      },
    );

    it.each([
      ['refuses a name the window shows twice', [demoButton, ['Start demo', 400, 500]], [], 'refused'],
      ['clicks the one the window shows', [demoButton], ['Start demo'], 'ok'],
    ] as const)('reads the window when two controls carry the name, and %s', async (_case, labels, clicked, outcome) => {
      const { h, results, sent } = await clickDemo('Chat', {
        listed: { vscode: [['button', 'Start demo'], ['button', 'Start demo'], ['edit', 'Search']] },
        painted: { application: 'vscode', labels, after: demoStarted },
      });

      expect(results).toMatchObject([{ outcome }]);
      expect(h.pc.clicked).toEqual(clicked);
      expect(sent('uia_act')).toEqual([]);
    });

    it('takes a vision name that repeats its role for the written name', async () => {
      const locateElements = vi.fn<PcActVisionModel['locateElements']>(async () => [{
        index: 0, role: 'button', name: 'Record button', bounds: { x: 390 / 1280, y: 290 / 720, width: 80 / 1280, height: 40 / 720 },
      }]);
      const { h, results } = await clickDemo('Chat', {
        front: 'mspaint', goal: 'Click "Record"', words: 'Click "Record"', planner: sureOfRun, vision: { locateElements },
        painted: { application: 'mspaint', labels: [['Idle', 400, 300]], after: [['Recording', 400, 300]] },
      });

      expect(results).toMatchObject([{ outcome: 'ok' }]);
      expect(h.pc.clicked).toEqual(['Idle']);
    });

    it('leaves the choice among several quoted values to Jev', async () => {
      const goal = 'In the "Export" dialog click "Preview"';
      const preview = scriptedPcAct([
        { operation: 'click', target: 'element_1', owner_intent: 'only_1' }, { operation: 'done' },
      ]);
      const { sent } = await clickDemo('Chat', {
        goal, words: goal, planner: preview,
        listed: { vscode: [['button', 'Export'], ['button', 'Preview'], ['button', 'Cancel']] },
      });

      expect(sent('uia_act')).toMatchObject([{ arguments: { action: 'click', elementIndex: 1 } }]);
    });

    const synced = (when: string) => [demoButton, [`Synced ${when}`, 700, 40]] as const;

    it.each([
      ['control_windows', 'Live control_windows', {
        ok: false, status: 'unverified', uncertainEffect: true, doNotRetry: true,
        message: expect.stringContaining('nothing changed there'),
      }],
      // The PC's unverified receipt supersedes PI's unsupported claim of completion.
      ['ask_jarvis', 'Live ask_jarvis', { ok: true, status: 'unverified', uncertainEffect: true, doNotRetry: true }],
    ] as const)('takes a change elsewhere in the window as no proof, telling Live %s so', async (_case, channel, said) => {
      const { h, reply } = await clickDemo(channel, {
        painted: { application: 'vscode', labels: synced('just now'), after: synced('a minute ago') },
      });

      expect(reply).toMatchObject({ output: said });
      expect(h.pc.clicked).toEqual(['Start demo']);
    });

    it('reports only part done when the request asked for more', async () => {
      const { h, results } = await clickDemo('Chat', {
        painted: { application: 'vscode', labels: [demoButton], after: demoStarted },
        goal: 'Click "Start demo" and then close the window', words: 'Klik på Start demo og luk vinduet',
      });

      expect(results).toMatchObject([{
        outcome: 'ok', result: { status: 'unverified', result: expect.stringContaining('nothing more of the request') },
      }]);
      expect(h.pc.clicked).toEqual(['Start demo']);
    });

    const once = { completes: true } as const;
    const twice = { completes: true, times: 2 } as const;
    it.each([
      ['completed once new words show there', '', once, 'Recording', 'completed', 'saw it change'],
      ['unverified when nothing new shows there', '', once, 'Idle', 'unverified', 'nothing changed there'],
      ['part done when asked twice', ' twice', twice, 'Recording', 'unverified', 'nothing more'],
      ['part done when more may follow', ' and then stop', {}, 'Recording', 'unverified', 'nothing more'],
    ] as const)('ends at one click the vision model found, %s', async (_case, rest, extent, after, status, said) => {
      const locateElements = vi.fn<PcActVisionModel['locateElements']>(async () => [{
        index: 0, role: 'button', name: 'Record', bounds: { x: 390 / 1280, y: 290 / 720, width: 80 / 1280, height: 40 / 720 },
      }]);
      const goal = `Click the record button${rest}`;
      const { h, results } = await clickDemo('Chat', {
        front: 'mspaint', goal, words: goal, planner: judging(sureOfRun, extent), vision: { locateElements },
        painted: { application: 'mspaint', labels: [['Idle', 400, 300]], after: [[after, 400, 300]] },
      });

      expect(results).toMatchObject([{ outcome: 'ok', result: { status, result: expect.stringContaining(said) } }]);
      expect(h.pc.clicked).toEqual(['Idle']);
      expect(locateElements).toHaveBeenCalledOnce();
    });

    it.each(literalChannels)(
      'hands %s to PI when Decision is unsure of the words, keeping the one open', async (channel) => {
        const { h, run, piNotes, piResults } = literalTurn(channel, literalDecision({ unsureWords: true }));

        await run();

        expect(piNotes).toEqual([expect.stringContaining('Notesblok')]);
        expect(piNotes[0]).not.toContain('Not confirmed yet');
        expect(piNotes[0]).toContain('"newDocument":true');
        expect(launches(h)).toBe(1);
        expect(piResults).toMatchObject([{ outcome: 'ok', result: { alreadyOpened: true } }, { outcome: 'ok' }]);
        expect(h.pc.typed).toEqual(['Fyrtårn\nHavbrise']);
        expect(inputs(h)).toHaveLength(1);
      },
    );

    it.each([
      ['the words need more than copying', { literal: false }],
      ['the app name is unsure', { unsureName: true }],
    ] as const)('selects no words itself in Chat when %s', async (_case, options) => {
      const { h, run, bodies, piNotes } = literalTurn('Chat', literalDecision(options));

      await run();

      // Even a full set of token labels cannot bypass the app or whole-request decision.
      expect(bodies).toHaveLength(1);
      expect(bodies[0]!.questions).toHaveProperty('app_literal_write');
      expect(piNotes).toHaveLength(1);
      expect(launches(h)).toBe(1);
      expect(h.pc.typed).toEqual(['Fyrtårn\nHavbrise']);
    });

    it.each(literalChannels)(
      'types nothing and does not ask PI again in %s when the open proves nothing', async (channel) => {
        const { h, run, piNotes } = literalTurn(channel, literalDecision());
        h.pc.mode = 'garbled';

        await run();

        expect(piNotes).toEqual([]);
        expect(launches(h)).toBe(1);
        expect(h.pc.typed).toEqual([]);
      },
    );

    it.each([
      ['vault tasks in straight quotes', `Type "${taskLines}" into the text editor`, taskLines],
      ['vault tasks with escaped breaks', `Type ${JSON.stringify(taskLines)} into the text editor`, taskLines],
      ['a calendar in curly quotes with CRLF', 'Type “Man 09:00 Standup\r\nOns 13:00 Tandlæge” into the text editor',
        'Man 09:00 Standup\nOns 13:00 Tandlæge'],
    ])('writes %s into a new empty document as one value, once', async (_case, goal, written) => {
      const results: unknown[] = [];
      const h = pcHarness({
        onDecision: pcDecision('pc_app_open', 'thing', 0.2),
        pcActPlanner: scriptedPcAct([typeIntoEditor, { operation: 'done' }, typeIntoEditor, typeIntoEditor]),
        async *piStream(_input, { callTool }) {
          await callTool('pc_open', { target: 'app', value: 'Notepad', newDocument: true });
          for (let attempt = 0; attempt < 3; attempt += 1) results.push((await callTool('pc_act', { goal })).body);
          yield 'Checked.';
        },
      });

      await h.sendChat(writing);

      // Both later calls say the same: the refusal does not turn the written document into a failed one.
      const alreadyThere = {
        refused: expect.stringMatching(/first text is already in the new document and no extra text was added/u),
      };
      expect(results).toMatchObject([
        { outcome: 'ok' },
        { outcome: 'refused', result: alreadyThere },
        { outcome: 'refused', result: alreadyThere },
      ]);
      expect(JSON.stringify(results.slice(1))).not.toMatch(/nothing was typed|try again|pc_open/iu);
      expect(h.pc.typed).toEqual([written]);
      expect(h.pc.commands.filter(({ command }) => command === 'uia_act')).toHaveLength(1);
    });

    const twoLines = 'Fyrtårn\nHavbrise';
    const twoLineGoal = `Type ${JSON.stringify(twoLines)} into the text editor`;

    // Dan names the two lines; PI puts them in one quoted value.
    const dictated = 'Open Notepad in a new tab and write two lines, "Fyrtårn" and "Havbrise". Do not save.';

    const runThenWrite = 'Press the Run button, then write "Fyrtårn" in Notepad. Do not save.';
    const inNewTab = 'Press the Run button, then write "Fyrtårn" in a new Notepad tab. Do not save.';
    const asText = { owner_intent: 'text', operation: 'type_focused', text_value: 'value_0' };
    const whenOpen = (name: string) => `Press the Run button, then, if the ${name} is open, write "Fyrtårn" in Notepad.`;
    const conditionalPlan = (name: string) => requested([ownerStep('click', 'Run'),
      { ...ownerStep('text', 'Fyrtårn'), whenVisible: { source: name, occurrence: 1 } }]);

    // Scripted answers show what the code does with a judgment, not that a real model gives it.
    it.each<[string, string, string, Record<string, string> | undefined, string[], OwnerResponse?]>([
      ['Decision judges it text', runThenWrite, 'ordered', asText, ['Fyrtårn']],
      ['Decision judges it not asked for', runThenWrite, 'ordered', { ...asText, owner_intent: 'none' }, []],
      ['Decision judges it Ctrl+A', runThenWrite, 'ordered',
        { operation: 'keys', key_sequence: 'keys_5', owner_intent: 'keys_5' }, []],
      ['Decision judges it a click', runThenWrite, 'ordered', { ...asText, owner_intent: 'description' }, []],
      ['"tab" judged as no key press', inNewTab, 'only_0', asText, ['Fyrtårn']],
      ['"tab" judged as a requested key', inNewTab, 'ordered', asText, []],
      ['planned condition met', whenOpen('Text editor'), 'ordered', undefined, ['Fyrtårn'],
        conditionalPlan('Text editor')],
      ['planned condition unmet', whenOpen('Dialog'), 'ordered', undefined, [], conditionalPlan('Dialog')],
    ])('writes a new document after an earlier click only when the request allows it: %s', async (
      _case, message, clickIntent, judgment, typed, plan,
    ) => {
      const script = [{ owner_intent: clickIntent, operation: 'click', target: 'element_0', completes: 'no' },
        { operation: 'done' }, ...(judgment ? [judgment] : [])];
      const steps = script.length;
      const asked = plan ? proofPlanner(script, plan) : scriptedPcAct(script, 0.99, true);
      const decide = vi.fn<PcActPlanner['decide']>((input, signal) => asked.decide(input, signal));
      const results: unknown[] = [];
      const h = pcHarness({
        onDecision: pcDecision('pc_app_open', 'thing', 0.2),
        pcActPlanner: { ...asked, decide },
        async *piStream(_input, { callTool }) {
          results.push((await callTool('pc_act', { goal: 'Click the Run button' })).body);
          await callTool('pc_open', { target: 'app', value: 'Notepad', newDocument: true });
          results.push((await callTool('pc_act', { goal: 'Type "Fyrtårn" into the text editor' })).body);
          yield 'Checked.';
        },
      });

      await h.sendChat(message);

      expect(h.pc.typed).toEqual(typed);
      expect(h.pc.commands.filter(({ command }) => command === 'uia_act')
        .map(({ arguments: args }) => args.action)).toEqual(['click', ...typed.map(() => 'type_focused')]);
      expect(results).toMatchObject([{ outcome: 'ok' }, { outcome: typed.length ? 'ok' : 'refused' }]);
      expect(decide).toHaveBeenCalledTimes(steps);
    });

    it.each([
      ['the two lines', dictated, `${twoLineGoal}. Do not save.`, twoLines, 'type'],
      ['one line', dictated, 'Type "Fyrtårn" into the text editor', 'Fyrtårn', 'type_focused'],
    ])('writes %s Dan said in one write, without asking Jev', async (_case, message, goal, written, action) => {
      const results: unknown[] = [];
      const decide = vi.fn<PcActPlanner['decide']>(async () => ({ operation: 'blocked', confidence: 0.99 }));
      const h = pcHarness({
        onDecision: pcDecision('pc_app_open', 'thing', 0.2),
        pcActPlanner: { decide },
        async *piStream(_input, { callTool }) {
          await callTool('pc_open', { target: 'app', value: 'Notepad', newDocument: true });
          results.push((await callTool('pc_act', { goal })).body);
          yield 'Checked.';
        },
      });

      await h.sendChat(message);

      expect(results).toMatchObject([{ outcome: 'ok', result: { steps: 1, textEntered: true } }]);
      expect(decide).not.toHaveBeenCalled();
      expect(h.pc.typed).toEqual([written]);
      const inputs = h.pc.commands.filter(({ command }) => command === 'uia_act');
      expect(inputs.map(({ arguments: args }) => args)).toMatchObject([{ action }]);
    });

    it('never sends the two lines again after the PC refuses the editor', async () => {
      const results: unknown[] = [];
      const stops: PcActStop[] = [];
      const h = pcHarness({
        onDecision: pcDecision('pc_app_open', 'thing', 0.2),
        onPcActStop: (stop) => stops.push(stop),
        async *piStream(_input, { callTool }) {
          await callTool('pc_open', { target: 'app', value: 'Notepad', newDocument: true });
          for (let attempt = 0; attempt < 2; attempt += 1)
            results.push((await callTool('pc_act', { goal: twoLineGoal })).body);
          yield 'Checked.';
        },
      });
      const record = h.pc.commands.push.bind(h.pc.commands);
      h.pc.commands.push = (...sent) => {
        if (sent[0]?.command === 'uia_act') (sent[0].arguments as Record<string, unknown>).snapshotId = 'outdated';
        return record(...sent);
      };

      await h.sendChat(dictated);

      expect(results).toMatchObject([{ outcome: 'refused' }, { outcome: 'refused' }]);
      expect(h.pc.typed).toEqual([]);
      expect(h.pc.commands.filter(({ command }) => command === 'uia_act')).toHaveLength(1);
      expect(stops).toEqual([expect.objectContaining({ reason: 'pc_refused', multiline: true })]);
    });

    const editorOnly = [['control', 'Text editor']];

    it.each([
      ['a Danish editor among other controls', twoLineGoal, dictated,
        [['tab', 'Uden titel'], ['control', 'Teksteditor'], ['control', 'Statuslinje']], 1],
      ['Danish wording, lines on their own lines', `Skriv disse to linjer: “${twoLines}”. Gem ikke.`,
        `Skriv:\r\n${twoLines.replace('\n', '\r\n')}`, editorOnly, 0],
      ['a save is also asked', `${twoLineGoal} and save it`, dictated, editorOnly, undefined],
      ['something else is also asked', `${twoLineGoal}, then press Enter`, dictated, editorOnly, undefined],
      ['a second quoted value', `${twoLineGoal} into "Notepad"`, dictated, editorOnly, undefined],
      ['text Dan did not say', twoLineGoal, 'Write two lines about the sea', editorOnly, undefined],
      ['lines in another order', twoLineGoal, 'Write "Havbrise" and "Fyrtårn"', editorOnly, undefined],
      ['part of a word Dan said', twoLineGoal, 'Write "Fyrtårnet" and "Havbrise"', editorOnly, undefined],
      ['no message from Dan', twoLineGoal, undefined, editorOnly, undefined],
      ['no control named an editor', twoLineGoal, dictated, [['control', '']], undefined],
      ['two editors', twoLineGoal, dictated, [...editorOnly, ['edit', 'Text editor']], undefined],
    ])('binds several lines without Jev only when nothing is left to decide: %s', (
      _case, goal, message, controls, targetIndex,
    ) => {
      const elements = controls.map(([role, name], index) => ({ index, role: role!, name: name! }));

      expect(newDocumentWrite(goal, message, { snapshotId: 'snapshot', application: 'notepad', elements }))
        .toStrictEqual(targetIndex === undefined
          ? undefined : { operation: 'type', targetIndex, text: twoLines, confidence: 1, final: true });
    });

    it.each([
      ['Dan\'s unquoted words', 'Skriv hej Dan', { text: undefined, namesNotepad: false }],
      ['a quoted text in Notepad', 'Skriv "hej Dan" i Notesblok', { text: 'hej Dan', namesNotepad: true }],
      ['a quoted text for the editor', 'Type "hej Dan" into the text editor', { text: 'hej Dan', namesNotepad: false }],
      ['a write that also asks for Enter', 'Type "hej Dan" in the search field and press Enter', undefined],
      ['two quoted values', 'Write "hej" and "Dan"', undefined],
      ['no write at all', 'Click the Save button', undefined],
    ])('takes only a plain write as one for Notepad: %s', (_case, goal, request) => {
      expect(writeRequest(goal)).toStrictEqual(request);
    });

    it.each([
      ['Jev declines', 'declined', { operation: 'blocked' }, 0.99],
      ['Jev is unsure', 'low_confidence', typeIntoEditor, 0.4],
      ['Jev picks no control', 'no_control', { operation: 'type', target: 'none', text_value: 'value_0' }, 0.99],
      ['Jev calls it done before writing', 'done_without_input', { operation: 'done' }, 0.99],
    ] as const)('stops for good and records why when %s', async (_case, reason, answer, confidence) => {
      const results: unknown[] = [];
      const stops: PcActStop[] = [];
      const script: Array<Record<string, string>> = [answer, typeIntoEditor, typeIntoEditor];
      const h = pcHarness({
        onDecision: pcDecision('pc_app_open', 'thing', 0.2),
        pcActPlanner: scriptedPcAct(script, confidence),
        onPcActStop: (stop) => stops.push(stop),
        async *piStream(_input, { callTool }) {
          await callTool('pc_open', { target: 'app', value: 'Notepad', newDocument: true });
          for (let attempt = 0; attempt < 2; attempt += 1)
            results.push((await callTool('pc_act', { goal: twoLineGoal })).body);
          yield 'Checked.';
        },
      });

      await h.sendChat(writing);

      expect(results).toMatchObject([{ outcome: 'refused' }, { outcome: 'refused' }]);
      // PI calling again asks Jev nothing and sends nothing.
      expect(script).toHaveLength(2);
      expect(h.pc.commands.map(({ command }) => command)).toEqual(['open_app', 'uia_snapshot']);
      expect(stops).toEqual([expect.objectContaining(
        { reason, newDocument: true, quotedValues: 1, multiline: true })]);
      expect(JSON.stringify(stops)).not.toMatch(/Fyrt|Havbrise|editor/u);
    });

    it('records a stopped turn as cancelled and writes nothing afterwards', async () => {
      const results: unknown[] = [];
      const stops: PcActStop[] = [];
      const stop = new AbortController();
      const planner = scriptedPcAct([typeIntoEditor, typeIntoEditor]);
      const h = pcHarness({
        onDecision: pcDecision('pc_app_open', 'thing', 0.2),
        pcActPlanner: { decide: async (...args) => { stop.abort(); return planner.decide(...args); } },
        onPcActStop: (stopped) => stops.push(stopped),
        async *piStream(_input, { callTool }) {
          await callTool('pc_open', { target: 'app', value: 'Notepad', newDocument: true });
          await callTool('pc_act', { goal: twoLineGoal }, { signal: stop.signal }).catch(() => undefined);
          await vi.waitFor(() => expect(stops).toHaveLength(1));
          results.push((await callTool('pc_act', { goal: twoLineGoal })).body);
          yield 'Checked.';
        },
      });

      await h.sendChat(writing);

      expect(results).toMatchObject([{ outcome: 'refused' }]);
      expect(h.pc.typed).toEqual([]);
      expect(stops).toEqual([expect.objectContaining({ reason: 'cancelled' })]);
    });

    it('records an unconfirmed write as such and never sends it again', async () => {
      const results: unknown[] = [];
      const stops: PcActStop[] = [];
      const h = pcHarness({
        onDecision: pcDecision('pc_app_open', 'thing', 0.2),
        pcActPlanner: scriptedPcAct([typeIntoEditor, typeIntoEditor]),
        onPcActStop: (stop) => stops.push(stop),
        async *piStream(_input, { callTool }) {
          await callTool('pc_open', { target: 'app', value: 'Notepad', newDocument: true });
          for (let attempt = 0; attempt < 2; attempt += 1) {
            results.push((await callTool('pc_act', { goal: twoLineGoal })).body);
            h.pc.mode = 'healthy';
            h.pc.attach();
          }
          yield 'Checked.';
        },
      });
      // The PC goes away after the input left, before it answers.
      const record = h.pc.commands.push.bind(h.pc.commands);
      h.pc.commands.push = (...sent) => {
        if (sent[0]?.command === 'uia_act') h.pc.mode = 'drops';
        return record(...sent);
      };

      await h.sendChat(writing);

      expect(results).toMatchObject([{ outcome: 'error' }, { outcome: 'refused' }]);
      expect(h.pc.commands.filter(({ command }) => command === 'uia_act')).toHaveLength(1);
      expect(stops[0]).toMatchObject({ reason: 'write_unconfirmed', newDocument: true });
    });

    it('reports a new document that does not show the text as unconfirmed and adds nothing more', async () => {
      const results: unknown[] = [];
      const stops: PcActStop[] = [];
      const h = pcHarness({
        onDecision: pcDecision('pc_app_open', 'thing', 0.2),
        pcActPlanner: scriptedPcAct([typeIntoEditor, typeIntoEditor]),
        onPcActStop: (stop) => stops.push(stop),
        async *piStream(_input, { callTool }) {
          await callTool('pc_open', { target: 'app', value: 'Notepad', newDocument: true });
          for (let attempt = 0; attempt < 2; attempt += 1) {
            results.push((await callTool('pc_act', { goal: twoLineGoal })).body);
          }
          yield 'Checked.';
        },
      });
      h.pc.garblesDocuments = true;

      await h.sendChat(writing);

      expect(results).toMatchObject([{ outcome: 'error' }, { outcome: 'refused' }]);
      expect(JSON.stringify(results[0])).toContain('does not show exactly the requested text');
      expect(h.pc.commands.filter(({ command }) => command === 'uia_act')).toHaveLength(1);
      expect(stops[0]).toMatchObject({ reason: 'write_unconfirmed', newDocument: true });
    });

    it.each([
      ['an ordinary window', false, typeIntoEditor, `Type "${taskLines}" into Notepad`],
      ['an ordinary window, escaped', false, typeIntoEditor, `Type ${JSON.stringify(taskLines)} into Notepad`],
      ['typed keys', true, { operation: 'type_focused', text_value: 'value_0' }, `Type "${taskLines}" into Notepad`],
      ['a new document holding a card number split over lines', true, typeIntoEditor,
        'Type "411\n111\n111\n111\n111\n1" into Notepad'],
    ])('sends no text of several lines to %s', async (_case, newDocument, step, goal) => {
      const results: unknown[] = [];
      const h = pcHarness({
        onDecision: pcDecision('pc_app_open', 'thing', 0.2),
        pcActPlanner: scriptedPcAct([step, { operation: 'done' }]),
        async *piStream(_input, { callTool }) {
          await callTool('pc_open', { target: 'app', value: 'Notepad', ...(newDocument ? { newDocument } : {}) });
          results.push((await callTool('pc_act', { goal })).body);
          yield 'Checked.';
        },
      });

      await h.sendChat(writing);

      expect(results).toMatchObject([{ outcome: 'refused' }]);
      expect(h.pc.commands.filter(({ command }) => command === 'uia_act')).toEqual([]);
    });

    it.each([true, false])(
      'types nothing when an older PC app refuses newDocument, launched beside the turn: %s',
      async (beside) => {
        const results: unknown[] = [];
        const script = scriptedPcAct([{ operation: 'type_focused', text_value: 'value_0' }, { operation: 'done' }]);
        const h = pcHarness({
          onDecision: beside ? alsoOpens('Notepad') : pcDecision('pc_app_open', 'thing', 0.2),
          pcActPlanner: script,
          async *piStream(_input, { callTool }) {
            const call = async (name: string, payload: Record<string, unknown>) =>
              results.push((await callTool(name, payload)).body);
            const type = () => call('pc_act', { goal: 'Type "Call the dentist" into Notepad' });
            await call('pc_open', { target: 'app', value: 'Notepad', newDocument: true });
            await type();
            await call('pc_open', { target: 'app', value: 'Notepad' });
            await type();
            // The Notepad Dan already had open, with his text in it.
            await call('pc_open', { target: 'window', value: snapshotIdFor('window', 'notepad') });
            await type();
            yield 'Checked.';
          },
        });
        h.pc.newDocuments = 'older';

        await h.sendChat(writing);

        const refused = { outcome: 'refused' };
        const none = { newDocument: false, inFront: false, note: expect.stringContaining('nothing was typed') };
        expect(results).toMatchObject([
          { outcome: 'ok', result: none }, refused,
          { outcome: 'ok', result: { ...none, alreadyOpened: true } }, refused,
          { outcome: 'ok' }, refused,
        ]);
        expect(results[0]).not.toHaveProperty('result.windowId');
        const plain = { app: 'Notepad' };
        const asked = { app: 'Notepad', newDocument: true };
        expect(h.pc.commands.filter(({ command }) => command === 'open_app').map(({ arguments: args }) => args))
          .toStrictEqual(beside ? [plain, asked] : [asked]);
        expect(h.pc.commands.filter(({ command }) => command === 'uia_act')).toEqual([]);
      },
    );

    it('still writes into another app opened by name after a new document failed', async () => {
      const results: unknown[] = [];
      const h = pcHarness({
        onDecision: pcDecision('pc_app_open', 'thing', 0.2),
        pcActPlanner: scriptedPcAct([{ owner_intent: 'text', operation: 'type_focused', text_value: 'value_0' }, { operation: 'done' }]),
        async *piStream(_input, { callTool }) {
          await callTool('pc_open', { target: 'app', value: 'Notepad', newDocument: true });
          await callTool('pc_open', { target: 'app', value: 'Spotify' });
          results.push((await callTool('pc_act', { goal: 'Type "Jazz" into Spotify' })).body);
          yield 'Checked.';
        },
      });
      h.pc.newDocuments = 'older';

      await h.sendChat('Write my vault tasks in a new Notepad tab, then search Spotify for Jazz');

      expect(results).toMatchObject([{ outcome: 'ok' }]);
      expect(h.pc.typed).toEqual(['Jazz']);
    });

    it('does not drop newDocument on a window switch', async () => {
      const results: unknown[] = [];
      const h = pcHarness({
        onDecision: pcDecision('pc_app_open', 'thing', 0.2),
        pcActPlanner: scriptedPcAct([{ owner_intent: 'text', operation: 'type_focused', text_value: 'value_0' }, { operation: 'done' }]),
        async *piStream(_input, { callTool }) {
          const call = async (name: string, payload: Record<string, unknown>) =>
            results.push((await callTool(name, payload)).body);
          const type = () => call('pc_act', { goal: 'Type "Tasks" into Notepad' });
          const window = snapshotIdFor('window', 'notepad');
          await call('pc_open', { target: 'window', value: window });
          await call('pc_open', { target: 'window', value: window, newDocument: true });
          await type();
          await call('pc_open', { target: 'app', value: 'Notepad', newDocument: true });
          await type();
          yield 'Checked.';
        },
      });

      await h.sendChat(writing);

      expect(results).toMatchObject([
        { outcome: 'ok' }, { outcome: 'refused' }, { outcome: 'refused' },
        { outcome: 'ok', result: { newDocument: true } }, { outcome: 'ok' },
      ]);
      expect(h.pc.typed).toEqual(['Tasks']);
    });

    it.each(['unproven', 'garbled'] as const)(
      'types nothing and asks once when the new document is %s',
      async (failure) => {
        const results: Array<{ outcome?: string }> = [];
        const h = pcHarness({
          onDecision: pcDecision('pc_app_open', 'thing', 0.2),
          async *piStream(_input, { callTool }) {
            if (failure === 'garbled') h.pc.mode = 'garbled';
            const open = async () => (await callTool('pc_open', { target: 'app', value: 'Notepad', newDocument: true })).body;
            results.push(await open(), await open());
            h.pc.mode = 'healthy';
            results.push((await callTool('pc_act', { goal: 'Type "Tasks" into Notepad' })).body);
            yield 'Checked.';
          },
        });
        h.pc.newDocuments = 'unproven';

        await h.sendChat(writing);

        expect(results.at(-1)).toMatchObject({ outcome: 'refused' });
        expect(h.pc.commands.filter(({ command }) => command === 'open_app')).toHaveLength(1);
        expect(h.pc.typed).toEqual([]);
      },
    );

    const calendarGoal = 'In Notepad, type "Standup" into the text editor';
    const restoredWindow = snapshotIdFor('window', 'notepad');
    /** The tab is gone by the time of the write. */
    const loseDocuments = (h: ReturnType<typeof pcHarness>) =>
      (Reflect.get(h.pc, 'documents') as Map<string, unknown>).clear();
    /** Notepad is already showing a restored document. */
    const showRestoredNotepad = async (h: ReturnType<typeof pcHarness>) => {
      await h.app.workspaceCommands.desktopPc.request('open_app', { app: 'Notepad' }, new AbortController().signal);
      h.pc.commands.splice(0);
    };

    it.each(['unproven', 'older', 'lost'] as const)(
      'never writes over a restored Notepad tab when the new document is %s, however PI tries again',
      async (failure) => {
        const replies: Array<Record<string, unknown>> = [];
        const script: Array<Record<string, string>> = [];
        let retry = false;
        const h = pcHarness({
          onDecision: pcDecision('pc_app_open', 'thing', 0.2),
          pcActPlanner: scriptedPcAct(script),
          async *piStream(_input, { callTool }) {
            const call = async (name: string, payload: Record<string, unknown>) => {
              replies.push((await callTool(name, payload)).body);
            };
            const openNew = () => call('pc_open', { target: 'app', value: 'Notepad', newDocument: true });
            const write = async () => {
              script.splice(0, script.length, typeIntoEditor, { operation: 'done' });
              await call('pc_act', { goal: calendarGoal });
            };
            await openNew();
            if (!retry) {
              if (failure === 'lost') loseDocuments(h);
              await write();
              await call('pc_open', { target: 'window', value: restoredWindow });
              await write();
              await call('pc_open', { target: 'app', value: 'Notepad' });
              await openNew();
            }
            await write();
            yield 'Checked.';
          },
        });
        await showRestoredNotepad(h);
        h.pc.newDocuments = failure === 'lost' ? 'supported' : failure;

        await h.sendChat(writing);

        expect(replies.map(({ outcome }) => outcome)).toEqual(['ok', 'refused', 'ok', 'refused', 'ok', 'ok', 'refused']);
        // No refusal sends PI to the old window.
        expect(JSON.stringify(replies.filter(({ outcome }) => outcome === 'refused'))).not.toContain('pc_open');
        expect(h.pc.typed).toEqual([]);
        // One request for the tab, and never a plain open in its place.
        expect(h.pc.commands.filter(({ command }) => command === 'open_app').map(({ arguments: args }) => args))
          .toStrictEqual([{ app: 'Notepad', newDocument: true }]);

        retry = true;
        h.pc.newDocuments = 'supported';
        replies.splice(0);
        await h.sendChat('Try the calendar again in a new blank tab');

        expect(replies.map(({ outcome }) => outcome)).toEqual(['ok', 'ok']);
        expect(h.pc.typed).toEqual(['Standup']);
      },
    );

    it('writes nothing more into Notepad after its one write, by any window', async () => {
      const results: unknown[] = [];
      const h = pcHarness({
        onDecision: pcDecision('pc_app_open', 'thing', 0.2),
        pcActPlanner: scriptedPcAct([typeIntoEditor, { operation: 'done' }, typeIntoEditor]),
        async *piStream(_input, { callTool }) {
          const call = async (name: string, payload: Record<string, unknown>) =>
            results.push((await callTool(name, payload)).body);
          await call('pc_open', { target: 'app', value: 'Notepad', newDocument: true });
          await call('pc_act', { goal: calendarGoal });
          await call('pc_open', { target: 'window', value: restoredWindow });
          await call('pc_act', { goal: calendarGoal });
          yield 'Checked.';
        },
      });
      await showRestoredNotepad(h);

      await h.sendChat(writing);

      expect(results).toMatchObject([{ outcome: 'ok' }, { outcome: 'ok' }, { outcome: 'ok' }, { outcome: 'refused' }]);
      expect(h.pc.typed).toEqual(['Standup']);
    });

    it('writes into the new tab after another app of the request came forward', async () => {
      const results: unknown[] = [];
      const h = pcHarness({
        onDecision: pcDecision('pc_app_open', 'thing', 0.2),
        pcActPlanner: scriptedPcAct([typeIntoEditor, { operation: 'done' }]),
        async *piStream(_input, { callTool }) {
          const call = async (name: string, payload: Record<string, unknown>) =>
            results.push((await callTool(name, payload)).body);
          await call('pc_open', { target: 'app', value: 'Notepad', newDocument: true });
          await call('pc_open', { target: 'app', value: 'Spotify' });
          await call('pc_open', { target: 'app', value: 'Notepad' });
          await call('pc_act', { goal: calendarGoal });
          yield 'Checked.';
        },
      });

      await h.sendChat(writing);

      expect(results).toMatchObject([{ outcome: 'ok' }, { outcome: 'ok' }, { outcome: 'ok' }, { outcome: 'ok' }]);
      expect(h.pc.typed).toEqual(['Standup']);
    });

    it.each(['unproven', 'older', 'lost'] as const)(
      'holds a spoken follow-up of a %s new note away from Notepad until a new tab is proven',
      async (failure) => {
        const script: Array<Record<string, string>> = [];
        const replies: Array<Record<string, unknown>> = [];
        const typedBeforeProof: string[] = [];
        let turn = 1;
        const h = pcHarness({ pcActPlanner: scriptedPcAct(script) });
        await showRestoredNotepad(h);
        h.pc.newDocuments = failure === 'lost' ? 'supported' : failure;
        const executor = createVoiceToolExecutor({
          ...liveHost(h, []),
          piTurns: createPiVoiceTurns({
            agent: {
              async *stream(input) {
                const call = async (name: string, payload: Record<string, unknown>) => {
                  // Production runs PI's tool calls in the turn's own window scope, as the MCP bridge does.
                  replies.push((await pcTurn.run(input.pcTurn!, async () => h.app.inject({
                    method: 'POST', url: `/tools/${name}`, payload,
                    headers: {
                      authorization: `Bearer ${h.piToken}`, 'content-type': 'application/json',
                      'x-jarvis-pi': 'turn', 'x-jarvis-message-id': String(4710 + turn),
                    },
                  }))).json());
                };
                const openNew = () => call('pc_open', { target: 'app', value: 'Notepad', newDocument: true });
                const write = async () => {
                  script.splice(0, script.length, typeIntoEditor, { operation: 'done' });
                  await call('pc_act', { goal: calendarGoal });
                };
                if (turn === 1) {
                  await openNew();
                  if (failure === 'lost') {
                    loseDocuments(h);
                    await write();
                  }
                } else if (turn === 2) {
                  await write();
                  await call('pc_open', { target: 'window', value: restoredWindow });
                  await write();
                } else {
                  await write();
                  typedBeforeProof.push(...h.pc.typed);
                  h.pc.newDocuments = 'supported';
                  await openNew();
                  await write();
                }
                yield 'Checked.';
              },
            },
            signal: new AbortController().signal, speak: () => {}, busy: () => {}, log: () => {},
          }),
        });
        const say = async (text: string) => {
          const id = String(4710 + turn);
          h.messages.push({ id, sessionId: '101', role: 'dan', text, model: null, at: new Date() });
          await executor.execute({
            request: {
              tool: VOICE_TOOL_ASK_JARVIS, callId: `call-${turn}`, turnId: `turn-${turn}`, text, messageId: id,
              sessionId: '101', carPlay: false, typed: false,
              windowsOrigin: { ownerId: h.owner, clientId: h.lease, surface: 'desktop' },
            },
            signal: new AbortController().signal, isCurrent: () => true, dispatched: () => {},
          });
        };

        await say('Write my calendar in a new blank tab in Notepad');
        turn = 2;
        await say('Try again');
        turn = 3;
        await say('Write it now');

        expect(replies.map(({ outcome }) => outcome)).toEqual([
          'ok', ...(failure === 'lost' ? ['refused'] : []), 'refused', 'ok', 'refused', 'refused', 'ok', 'ok',
        ]);
        expect(typedBeforeProof).toEqual([]);
        expect(h.pc.typed).toEqual(['Standup']);
      },
    );

    it.each([
      ['Notepad', 'entered'],
      ['Notesblok', 'entered'],
      ['Notepad', 'unconfirmed'],
    ] as const)(
      'adds nothing by any window to a spoken new %s document whose write was %s',
      async (app, outcome) => {
        const script: Array<Record<string, string>> = [];
        const replies: Array<Record<string, unknown>> = [];
        let turn = 1;
        const h = pcHarness({ pcActPlanner: scriptedPcAct(script) });
        await showRestoredNotepad(h);
        if (outcome === 'unconfirmed') {
          // The PC goes away after the input left, before it answers.
          const record = h.pc.commands.push.bind(h.pc.commands);
          let loseReply = true;
          h.pc.commands.push = (...sent) => {
            if (loseReply && sent[0]?.command === 'uia_act') {
              h.pc.mode = 'drops';
              loseReply = false;
            }
            return record(...sent);
          };
        }
        const executor = createVoiceToolExecutor({
          ...liveHost(h, []),
          piTurns: createPiVoiceTurns({
            agent: {
              async *stream(input) {
                const call = async (name: string, payload: Record<string, unknown>) => {
                  replies.push((await pcTurn.run(input.pcTurn!, async () => h.app.inject({
                    method: 'POST', url: `/tools/${name}`, payload,
                    headers: {
                      authorization: `Bearer ${h.piToken}`, 'content-type': 'application/json',
                      'x-jarvis-pi': 'turn', 'x-jarvis-message-id': String(4710 + turn),
                    },
                  }))).json());
                };
                const write = async () => {
                  script.splice(0, script.length, typeIntoEditor, { operation: 'done' });
                  await call('pc_act', { goal: calendarGoal });
                };
                if (turn === 1) {
                  await call('pc_open', { target: 'app', value: app, newDocument: true });
                  await write();
                  if (outcome === 'unconfirmed') {
                    h.pc.mode = 'healthy';
                    h.pc.attach();
                  }
                }
                await write();
                await call('pc_open', { target: 'window', value: 'Untitled - Notepad' });
                await write();
                yield 'Checked.';
              },
            },
            signal: new AbortController().signal, speak: () => {}, busy: () => {}, log: () => {},
          }),
        });
        const say = async (text: string) => {
          const id = String(4710 + turn);
          h.messages.push({ id, sessionId: '101', role: 'dan', text, model: null, at: new Date() });
          await executor.execute({
            request: {
              tool: VOICE_TOOL_ASK_JARVIS, callId: `call-${turn}`, turnId: `turn-${turn}`, text, messageId: id,
              sessionId: '101', carPlay: false, typed: false,
              windowsOrigin: { ownerId: h.owner, clientId: h.lease, surface: 'desktop' },
            },
            signal: new AbortController().signal, isCurrent: () => true, dispatched: () => {},
          });
        };

        await say(`Write my calendar in a new blank tab in ${app}`);
        // Each later follow-up starts from whatever window the one before it left.
        for (turn = 2; turn <= 3; turn += 1) await say(`Add the dentist to ${app}`);

        const said = outcome === 'entered'
          ? /first text is already in the new document and no extra text was added/u
          : /could not confirm whether the text reached the new document, and added nothing more/u;
        const refused = replies.filter((reply) => reply.outcome === 'refused');
        // Turn one's second write, then every write after a switch by window name, in all three turns.
        expect(refused).toHaveLength(6);
        for (const reply of refused) expect(reply.confirmation).toMatch(said);
        expect(JSON.stringify(refused)).not.toMatch(/nothing was typed|try again|pc_open/iu);
        // The lost write itself stays unknown: neither done nor refused.
        expect(replies[1]).toMatchObject(outcome === 'entered'
          ? { outcome: 'ok' } : { outcome: 'error', result: { outcomeUnknown: true } });
        expect(h.pc.commands.filter(({ command }) => command === 'uia_act')).toHaveLength(1);
        expect(h.pc.typed).toEqual(outcome === 'entered' ? ['Standup'] : []);
      },
    );

    // The key_sequence choices are positions in the backend's list of offered shortcuts.
    const press = { save: 'keys_4', enter: 'keys_8', backspace: 'keys_11' };
    const keys = (key: keyof typeof press) => ({ operation: 'keys', key_sequence: press[key] });
    const clickInDialog = { operation: 'click', target: 'element_0' };
    const sentToApp = (h: ReturnType<typeof pcHarness>) => h.pc.commands
      .filter(({ command }) => command === 'uia_act').map(({ arguments: args }) => args.action);
    /** As Notepad does for an unsaved document: the save keys put another window in front. */
    const saveOpensDialog = (h: ReturnType<typeof pcHarness>) => {
      const record = h.pc.commands.push.bind(h.pc.commands);
      h.pc.commands.push = (...sent) => {
        if (sent[0]?.arguments.action === 'keys') {
          queueMicrotask(() => (Reflect.get(h.pc, 'bringToFront') as (app: string) => void).call(h.pc, 'spotify'));
        }
        return record(...sent);
      };
    };
    const saveNotClaimed = expect.stringMatching(/cannot verify that anything was saved: a Save As dialog may be open/u);

    it('saves in the same run as the write and leaves the Save As dialog to Dan', async () => {
      const results: unknown[] = [];
      const script: Array<Record<string, string>> = [typeIntoEditor, keys('save'), clickInDialog];
      const h = pcHarness({
        onDecision: pcDecision('pc_app_open', 'thing', 0.2),
        pcActPlanner: scriptedPcAct(script),
        async *piStream(_input, { callTool }) {
          await callTool('pc_open', { target: 'app', value: 'Notepad', newDocument: true });
          results.push((await callTool('pc_act', { goal: `${calendarGoal} and save it` })).body);
          yield 'Checked.';
        },
      });
      saveOpensDialog(h);

      await h.sendChat(writing);

      expect(results).toMatchObject([{
        outcome: 'ok', result: { status: 'unverified', textEntered: true, result: saveNotClaimed },
      }]);
      expect(sentToApp(h)).toEqual(['type', 'keys']);
      expect(h.pc.typed).toEqual(['Standup']);
      expect(script).toEqual([clickInDialog]);
    });

    it('saves on the next call, and still writes nothing more', async () => {
      const results: unknown[] = [];
      const script: Array<Record<string, string>> = [];
      const h = pcHarness({
        onDecision: pcDecision('pc_app_open', 'thing', 0.2),
        pcActPlanner: scriptedPcAct(script),
        async *piStream(_input, { callTool }) {
          await callTool('pc_open', { target: 'app', value: 'Notepad', newDocument: true });
          const run = async (goal: string, ...steps: Array<Record<string, string>>) => {
            script.splice(0, script.length, ...steps);
            results.push((await callTool('pc_act', { goal })).body);
          };
          await run(calendarGoal, typeIntoEditor, { operation: 'done' });
          await run('Save the Notepad document', keys('save'));
          await run('Press Enter in Notepad', keys('enter'));
          await run('Press Backspace in Notepad', keys('backspace'));
          await run(calendarGoal, typeIntoEditor);
          yield 'Checked.';
        },
      });

      await h.sendChat(writing);

      const written = { outcome: 'refused', result: { refused: expect.stringMatching(/first text is already/u) } };
      expect(results).toMatchObject([
        { outcome: 'ok' }, { outcome: 'ok', result: { result: saveNotClaimed, textEntered: false } },
        written, written, written,
      ]);
      expect(sentToApp(h)).toEqual(['type', 'keys']);
      expect(h.pc.typed).toEqual(['Standup']);
    });

    it('saves a spoken new document when asked, and only in that window', async () => {
      const script: Array<Record<string, string>> = [];
      const replies: Array<Record<string, unknown>> = [];
      let turn = 1;
      let openByName = false;
      const h = pcHarness({ pcActPlanner: scriptedPcAct(script) });
      await showRestoredNotepad(h);
      const executor = createVoiceToolExecutor({
        ...liveHost(h, []),
        piTurns: createPiVoiceTurns({
          agent: {
            async *stream(input) {
              const call = async (name: string, payload: Record<string, unknown>) => {
                replies.push((await pcTurn.run(input.pcTurn!, async () => h.app.inject({
                  method: 'POST', url: `/tools/${name}`, payload,
                  headers: {
                    authorization: `Bearer ${h.piToken}`, 'content-type': 'application/json',
                    'x-jarvis-pi': 'turn', 'x-jarvis-message-id': String(4710 + turn),
                  },
                }))).json());
              };
              const run = async (goal: string, ...steps: Array<Record<string, string>>) => {
                script.splice(0, script.length, ...steps);
                await call('pc_act', { goal });
              };
              if (turn === 1) {
                await call('pc_open', { target: 'app', value: 'Notepad', newDocument: true });
                await run(calendarGoal, typeIntoEditor, { operation: 'done' });
              } else if (turn === 3) {
                await run('Press Enter in Notepad', keys('enter'));
                await run(calendarGoal, typeIntoEditor);
              } else {
                if (openByName) await call('pc_open', { target: 'window', value: 'Untitled - Notepad' });
                await run('Save the Notepad document', keys('save'), clickInDialog);
              }
              yield 'Checked.';
            },
          },
          signal: new AbortController().signal, speak: () => {}, busy: () => {}, log: () => {},
        }),
      });
      const say = async (text: string) => {
        const id = String(4710 + turn);
        h.messages.push({ id, sessionId: '101', role: 'dan', text, model: null, at: new Date() });
        replies.splice(0);
        await executor.execute({
          request: {
            tool: VOICE_TOOL_ASK_JARVIS, callId: `call-${turn}`, turnId: `turn-${turn}`, text, messageId: id,
            sessionId: '101', carPlay: false, typed: false,
            windowsOrigin: { ownerId: h.owner, clientId: h.lease, surface: 'desktop' },
          },
          signal: new AbortController().signal, isCurrent: () => true, dispatched: () => {},
        });
        turn += 1;
        return [...replies];
      };

      await say('Write my calendar in a new blank tab in Notepad');
      expect(await say('Save it')).toMatchObject([
        { outcome: 'ok', result: { status: 'unverified', result: saveNotClaimed } },
      ]);
      expect(await say('Add the dentist')).toMatchObject([{ outcome: 'refused' }, { outcome: 'refused' }]);
      // Dan has another window in front, then PI reaches for a Notepad window by name.
      await h.app.workspaceCommands.desktopPc.request('open_app', { app: 'Spotify' }, new AbortController().signal);
      expect(await say('Save it')).toMatchObject([{ outcome: 'refused' }]);
      openByName = true;
      expect(await say('Save it')).toMatchObject([{ outcome: 'ok' }, { outcome: 'refused' }]);

      expect(sentToApp(h)).toEqual(['type', 'keys']);
      expect(h.pc.typed).toEqual(['Standup']);
    });

    it.each([
      [true, [['Ctrl+S'], ['Ctrl+Shift+S'], ['Ctrl+A', 'Ctrl+C'], ['Escape'], ['Shift+ArrowDown']]],
      [false, [['Enter'], ['Ctrl+V'], ['Ctrl+X'], ['Ctrl+Z'], ['Backspace'], ['Delete'], ['Alt+S'], ['s'], ['Ctrl+A', 'Delete']]],
    ])('counts keys as changing no text as the PC app does: %s', (expected, sequences) => {
      expect(sequences.map(changesNoText)).toEqual(sequences.map(() => expected));
    });

    it('leaves an app Decision cannot name to PI, which can still open it on the same computer', async () => {
      let receipt: Record<string, unknown> | undefined;
      let direct: Record<string, unknown> | undefined;
      const h = pcHarness({
        onDecision: pcDecision('pc_app_open', 'thing', 0.2),
        async *piStream(input, { callTool }) {
          receipt = (await callTool('control_windows', { request: input.text })).body;
          direct = (await callTool('pc_open', { target: 'app', value: 'Notepad' })).body;
          yield 'Checked.';
        },
      });

      await h.sendChat('Open that thing I write in');
      expect(receipt).not.toMatchObject({ result: { status: 'completed' } });
      expect(direct).toMatchObject({ outcome: 'ok' });
      expect(h.pc.commands).toEqual([{ command: 'open_app', arguments: { app: 'Notepad' } }]);
    });
  });
});
