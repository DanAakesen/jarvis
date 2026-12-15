import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import {
  isWorkspaceCommand,
  isWorkspaceControlContext,
  isWorkspaceNotePath,
  isWorkspaceSnapshot,
  type WorkspaceControlContext,
  type WorkspaceControlShowDataCapability,
  type WorkspaceSnapshot,
} from '@jarvis/contracts';
import { ToolFailure, ToolRefusal, type JarvisTool, type RegisteredTool, type ToolRegistry } from './tool-registry.js';
import { windowsTurn, type WindowsTurnOrigin } from './windows-origin.js';
import { WindowsV2Refusal, WorkspaceCommandBroker } from './workspace-commands.js';
import { WindowsShowDataError } from './windows-show-data.js';
import {
  buildResolverShowDataSnapshot,
  resolveAndDispatchWindowsShowData,
} from './windows-show-data-adapter.js';

const OWNER_ID = '12bcfab7-49ba-4cf7-8be7-780a13911f93';
const WINDOWS_CLIENT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_WINDOWS_CLIENT_ID = '22222222-2222-4222-8222-222222222222';

const FULL_CONTRACT_SHOW_DATA: readonly WorkspaceControlShowDataCapability[] = [
  { topic: 'steps', periods: ['today', 'week', 'month'] },
  { topic: 'sleep', periods: ['week', 'month', 'last_month'] },
  { topic: 'training', periods: ['week', 'month', 'last_month'], muscle: true },
  { topic: 'tasks', periods: ['today', 'tomorrow'], scopes: ['work', 'personal', 'all'], filters: ['overdue'] },
  { topic: 'calendar', periods: ['today', 'tomorrow', 'week', 'month', 'last_month'], filters: ['free'] },
  { topic: 'usage', periods: ['week', 'month', 'last_month'] },
  { topic: 'note' },
];

function makeV2Snapshot(options: {
  readonly revision?: string;
  readonly showData?: readonly WorkspaceControlShowDataCapability[] | undefined;
  readonly omitShowData?: boolean;
} = {}): WorkspaceSnapshot {
  const snapshot: WorkspaceSnapshot = {
    windows: [],
    device: { kind: 'desktop' },
    contextPanelOpen: false,
    controlContext: {
      version: 2,
      revision: options.revision ?? 'rev-1',
      surface: 'home',
      targets: [
        { ref: 'nav-home', label: 'Home', actions: ['select'] },
      ],
      recent: [],
      ...(options.omitShowData ? {} : { showData: options.showData ?? FULL_CONTRACT_SHOW_DATA }),
    },
  };
  expect(isWorkspaceSnapshot(snapshot)).toBe(true);
  return snapshot;
}

function makeV1Snapshot(revision = 'rev-v1'): WorkspaceSnapshot {
  const snapshot: WorkspaceSnapshot = {
    windows: [],
    device: { kind: 'desktop' },
    contextPanelOpen: false,
    controlContext: {
      revision,
      surface: 'home',
      targets: [
        { ref: 'nav-home', label: 'Home', actions: ['select'] },
      ],
      recent: [],
    },
  };
  expect(isWorkspaceSnapshot(snapshot)).toBe(true);
  return snapshot;
}

interface SentFrame {
  readonly event: string;
  readonly data: unknown;
}

function makeTool(
  name: string,
  execute: (input: unknown, request: FastifyRequest, signal: AbortSignal) => Promise<unknown>,
): JarvisTool {
  return {
    name,
    description: `Synthetic ${name}`,
    inputSchema: { type: 'object' },
    execute,
  };
}

function createCrossModuleHarness(options: {
  readonly initialNowMs?: number;
  readonly snapshot?: WorkspaceSnapshot;
  readonly tools?: readonly JarvisTool[];
  readonly inject?: (req: { method?: string; url: string; headers?: Record<string, string> }) => Promise<{ statusCode: number; body: unknown }> | { statusCode: number; body: unknown };
  readonly autoAck?: (broker: WorkspaceCommandBroker, sessionId: string, commandId: string) => void;
  readonly agentPrincipal?: { readonly kind: string; readonly objectId?: string };
} = {}) {
  let nowMs = options.initialNowMs ?? Date.parse('2026-04-19T09:00:00.000Z');
  const broker = new WorkspaceCommandBroker(() => nowMs);
  const sent: SentFrame[] = [];
  const otherSent: SentFrame[] = [];

  const conn = broker.connect(
    OWNER_ID,
    (event, data) => {
      sent.push({ event, data });
      if (event === 'workspace-command' && options.autoAck) {
        const command = (data as { command: { commandId: string } }).command;
        queueMicrotask(() => options.autoAck!(broker, conn.sessionId, command.commandId));
      }
      return true;
    },
    false,
    WINDOWS_CLIENT_ID,
  );

  const otherConn = broker.connect(
    OWNER_ID,
    (event, data) => {
      otherSent.push({ event, data });
      return true;
    },
    false,
    OTHER_WINDOWS_CLIENT_ID,
  );

  const initialSnapshot = options.snapshot ?? makeV2Snapshot();
  expect(broker.updateSnapshot(OWNER_ID, conn.sessionId, initialSnapshot, WINDOWS_CLIENT_ID)).toBe(true);
  expect(broker.updateSnapshot(OWNER_ID, otherConn.sessionId, makeV2Snapshot({ revision: 'other-rev-1' }), OTHER_WINDOWS_CLIENT_ID)).toBe(true);

  const toolMap = new Map<string, RegisteredTool>();
  for (const tool of options.tools ?? []) {
    toolMap.set(tool.name, { ...tool, moduleId: 'test' });
  }
  const registry: ToolRegistry = {
    list: () => [...toolMap.values()],
    get: (name: string) => toolMap.get(name),
  };

  const injectSpy = vi.fn(async (req: { method?: string; url: string; headers?: Record<string, string> }) => {
    if (!options.inject) {
      return { statusCode: 404, json: () => ({ error: 'Not found' }) };
    }
    const result = await options.inject(req);
    return { statusCode: result.statusCode, json: () => result.body };
  });

  const request = {
    headers: { authorization: 'Bearer owner-test-token' },
    principal: options.agentPrincipal
      ? undefined
      : { objectId: OWNER_ID, tenantId: 'tenant-1', scopes: [], roles: [], appId: 'app-1' },
    ...(options.agentPrincipal ? { agentPrincipal: options.agentPrincipal } : {}),
    server: {
      ownerObjectId: OWNER_ID,
      workspaceCommands: broker,
      jarvisTools: registry,
      hasRoute: ({ url }: { method: string; url: string }) => url === '/notes',
      inject: injectSpy,
    },
  } as unknown as FastifyRequest;

  const origin: WindowsTurnOrigin = { ownerId: OWNER_ID, clientId: WINDOWS_CLIENT_ID, surface: 'desktop' };

  return {
    broker,
    conn,
    otherConn,
    sent,
    otherSent,
    request,
    origin,
    injectSpy,
    setNowMs: (next: number) => { nowMs = next; },
    getNowMs: () => nowMs,
  };
}

describe('Windows show-data server-only adapter (#2563)', () => {
  it('resolves free day slots, validates with shared isWorkspaceCommand, dispatches once, and requires applied receipt before returning answer', async () => {
    const freeSlotsSpy = vi.fn(async () => ({
      durationMinutes: 60,
      slots: [
        { start: '2026-04-19T08:00:00.000Z', end: '2026-04-19T10:30:00.000Z' },
        { start: '2026-04-19T13:00:00.000Z', end: '2026-04-19T15:00:00.000Z' },
      ],
    }));
    const harness = createCrossModuleHarness({
      initialNowMs: Date.parse('2026-04-19T07:00:00.000Z'),
      tools: [makeTool('calendar_find_free_slots', freeSlotsSpy)],
      autoAck: (broker, sessionId, commandId) => {
        broker.acknowledge(OWNER_ID, sessionId, commandId, true, undefined, undefined, undefined, undefined, WINDOWS_CLIENT_ID);
      },
    });

    const result = await windowsTurn.run(harness.origin, () =>
      resolveAndDispatchWindowsShowData(
        harness.request,
        { topic: 'calendar', period: 'today', filter: 'free', durationMinutes: 60 },
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen', createCommandId: () => 'cmd-free-today-1' },
      ),
    );

    expect(freeSlotsSpy).toHaveBeenCalledTimes(1);
    expect(freeSlotsSpy.mock.calls[0]?.[0]).toEqual({
      startDateTime: '2026-04-18T22:00:00.000Z',
      endDateTime: '2026-04-19T22:00:00.000Z',
      durationMinutes: 60,
    });

    expect(harness.sent).toHaveLength(1);
    expect(harness.otherSent).toHaveLength(0);
    const wireCommand = (harness.sent[0]!.data as { command: unknown }).command;
    expect(isWorkspaceCommand(wireCommand)).toBe(true);
    expect(wireCommand).toEqual({
      commandId: 'cmd-free-today-1',
      operation: 'show-data',
      topic: 'calendar',
      period: 'today',
      filter: 'free',
      availability: {
        timeZone: 'Europe/Copenhagen',
        start: '2026-04-18T22:00:00.000Z',
        end: '2026-04-19T22:00:00.000Z',
        minimumMinutes: 60,
        slots: [
          { start: '2026-04-19T08:00:00.000Z', end: '2026-04-19T10:30:00.000Z' },
          { start: '2026-04-19T13:00:00.000Z', end: '2026-04-19T15:00:00.000Z' },
        ],
      },
    });

    expect(result.receipt).toEqual({
      applied: true,
      commandId: 'cmd-free-today-1',
      operation: 'show-data',
      topic: 'calendar',
      period: 'today',
      filter: 'free',
      sessionId: harness.conn.sessionId,
    });
    expect(result.answer.toLowerCase()).toContain('personal calendar');

    // Refused receipt must fail closed and never return an answer.
    const refusedHarness = createCrossModuleHarness({
      initialNowMs: Date.parse('2026-04-19T07:00:00.000Z'),
      tools: [makeTool('calendar_find_free_slots', freeSlotsSpy)],
      autoAck: (broker, sessionId, commandId) => {
        broker.acknowledge(OWNER_ID, sessionId, commandId, false, 'Calendar surface busy', 'refused', undefined, undefined, WINDOWS_CLIENT_ID);
      },
    });

    await expect(windowsTurn.run(refusedHarness.origin, () =>
      resolveAndDispatchWindowsShowData(
        refusedHarness.request,
        { topic: 'calendar', period: 'today', filter: 'free', durationMinutes: 60 },
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen' },
      ),
    )).rejects.toBeInstanceOf(ToolRefusal);

    // Disconnect before receipt must throw ToolFailure(outcomeUnknown: true) and withhold answer.
    const disconnectHarness = createCrossModuleHarness({
      initialNowMs: Date.parse('2026-04-19T07:00:00.000Z'),
      tools: [makeTool('calendar_find_free_slots', freeSlotsSpy)],
    });
    const pending = windowsTurn.run(disconnectHarness.origin, () =>
      resolveAndDispatchWindowsShowData(
        disconnectHarness.request,
        { topic: 'calendar', period: 'today', filter: 'free', durationMinutes: 60 },
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen' },
      ),
    );
    await vi.waitFor(() => expect(disconnectHarness.sent).toHaveLength(1));
    disconnectHarness.conn.close();
    const disconnectError = await pending.catch((error: unknown) => error);
    expect(disconnectError).toBeInstanceOf(ToolFailure);
    expect((disconnectError as ToolFailure).outcomeUnknown).toBe(true);
  });

  it('handles spring-forward 23h DST, fall-back 25h DST, and verified empty availability through shared contract validation', async () => {
    // Spring-forward in Europe/Copenhagen: 2026-03-29 (23 hours: 2026-03-28T23:00:00.000Z -> 2026-03-29T22:00:00.000Z)
    const springTool = vi.fn(async () => ({
      durationMinutes: 30,
      slots: [{ start: '2026-03-29T08:00:00.000Z', end: '2026-03-29T09:00:00.000Z' }],
    }));
    const springHarness = createCrossModuleHarness({
      initialNowMs: Date.parse('2026-03-29T06:00:00.000Z'),
      tools: [makeTool('calendar_find_free_slots', springTool)],
      autoAck: (broker, sessionId, commandId) => {
        broker.acknowledge(OWNER_ID, sessionId, commandId, true, undefined, undefined, undefined, undefined, WINDOWS_CLIENT_ID);
      },
    });

    const springResult = await windowsTurn.run(springHarness.origin, () =>
      resolveAndDispatchWindowsShowData(
        springHarness.request,
        { topic: 'calendar', period: 'today', filter: 'free', durationMinutes: 30 },
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen' },
      ),
    );
    const springCommand = (springHarness.sent[0]!.data as { command: Record<string, unknown> }).command;
    expect(isWorkspaceCommand(springCommand)).toBe(true);
    expect(springCommand.availability).toEqual({
      timeZone: 'Europe/Copenhagen',
      start: '2026-03-28T23:00:00.000Z',
      end: '2026-03-29T22:00:00.000Z',
      minimumMinutes: 30,
      slots: [{ start: '2026-03-29T08:00:00.000Z', end: '2026-03-29T09:00:00.000Z' }],
    });
    expect(springResult.receipt.applied).toBe(true);

    // Fall-back in Europe/Copenhagen: 2026-10-25 (25 hours: 2026-10-24T22:00:00.000Z -> 2026-10-25T23:00:00.000Z) with verified empty slots []
    const autumnEmptyTool = vi.fn(async () => ({
      durationMinutes: 45,
      slots: [],
    }));
    const autumnHarness = createCrossModuleHarness({
      initialNowMs: Date.parse('2026-10-24T12:00:00.000Z'),
      tools: [makeTool('calendar_find_free_slots', autumnEmptyTool)],
      autoAck: (broker, sessionId, commandId) => {
        broker.acknowledge(OWNER_ID, sessionId, commandId, true, undefined, undefined, undefined, undefined, WINDOWS_CLIENT_ID);
      },
    });

    const autumnResult = await windowsTurn.run(autumnHarness.origin, () =>
      resolveAndDispatchWindowsShowData(
        autumnHarness.request,
        { topic: 'calendar', period: 'tomorrow', filter: 'free', durationMinutes: 45 },
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen' },
      ),
    );
    const autumnCommand = (autumnHarness.sent[0]!.data as { command: Record<string, unknown> }).command;
    expect(isWorkspaceCommand(autumnCommand)).toBe(true);
    expect(autumnCommand.availability).toEqual({
      timeZone: 'Europe/Copenhagen',
      start: '2026-10-24T22:00:00.000Z',
      end: '2026-10-25T23:00:00.000Z',
      minimumMinutes: 45,
      slots: [],
    });
    expect(autumnResult.receipt.applied).toBe(true);
    expect(autumnResult.answer.toLowerCase()).toContain('no free');
    expect(autumnResult.answer.toLowerCase()).toContain('personal calendar');
  });

  it('resolves authoritative note paths and rejects model-supplied notePath or availability before any data access', async () => {
    const harness = createCrossModuleHarness({
      initialNowMs: Date.parse('2026-04-19T09:00:00.000Z'),
      inject: ({ url }) => {
        if (url.startsWith('/notes?query=')) {
          return {
            statusCode: 200,
            body: {
              notes: [
                {
                  path: 'Personal/Weekly Review.md',
                  title: 'Weekly Review',
                  updatedAt: '2026-04-18T18:00:00.000Z',
                },
              ],
              hasMore: false,
            },
          };
        }
        return { statusCode: 404, body: { error: 'Not found' } };
      },
      autoAck: (broker, sessionId, commandId) => {
        broker.acknowledge(OWNER_ID, sessionId, commandId, true, undefined, undefined, undefined, undefined, WINDOWS_CLIENT_ID);
      },
    });

    const result = await windowsTurn.run(harness.origin, () =>
      resolveAndDispatchWindowsShowData(
        harness.request,
        { topic: 'note', noteTitle: 'Weekly Review' },
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen', createCommandId: () => 'cmd-note-1' },
      ),
    );

    expect(harness.injectSpy).toHaveBeenCalledTimes(1);
    expect(harness.sent).toHaveLength(1);
    const wireCommand = (harness.sent[0]!.data as { command: unknown }).command;
    expect(isWorkspaceCommand(wireCommand)).toBe(true);
    expect(wireCommand).toEqual({
      commandId: 'cmd-note-1',
      operation: 'show-data',
      topic: 'note',
      notePath: 'Personal/Weekly Review.md',
    });
    expect(result.receipt).toEqual({
      applied: true,
      commandId: 'cmd-note-1',
      operation: 'show-data',
      topic: 'note',
      sessionId: harness.conn.sessionId,
    });

    // Model-supplied raw notePath and availability must be rejected before any data access or dispatch.
    const spyCountBefore = harness.injectSpy.mock.calls.length;
    await expect(windowsTurn.run(harness.origin, () =>
      resolveAndDispatchWindowsShowData(
        harness.request,
        { topic: 'note', notePath: 'Personal/Injected.md' } as never,
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen' },
      ),
    )).rejects.toBeInstanceOf(WindowsShowDataError);

    await expect(windowsTurn.run(harness.origin, () =>
      resolveAndDispatchWindowsShowData(
        harness.request,
        {
          topic: 'calendar',
          period: 'today',
          filter: 'free',
          availability: {
            timeZone: 'Europe/Copenhagen',
            start: '2026-04-18T22:00:00.000Z',
            end: '2026-04-19T22:00:00.000Z',
            minimumMinutes: 15,
            slots: [],
          },
        } as never,
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen' },
      ),
    )).rejects.toBeInstanceOf(WindowsShowDataError);

    // Tasks overdue + period must be rejected before any vault/task lookup or dispatch even when both are advertised.
    await expect(windowsTurn.run(harness.origin, () =>
      resolveAndDispatchWindowsShowData(
        harness.request,
        { topic: 'tasks', filter: 'overdue', period: 'today', intent: 'view' } as never,
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen' },
      ),
    )).rejects.toBeInstanceOf(WindowsShowDataError);

    expect(harness.injectSpy).toHaveBeenCalledTimes(spyCountBefore);
    expect(harness.sent).toHaveLength(1);
  });

  it('blocks hidden tiles, omitted showData, and mid-read capability drops with zero dispatch', async () => {
    const freeSlotsSpy = vi.fn(async () => ({ durationMinutes: 30, slots: [] }));

    // 1. v2 snapshot omitting optional showData entirely -> zero data access, zero dispatch.
    const noShowDataHarness = createCrossModuleHarness({
      snapshot: makeV2Snapshot({ omitShowData: true }),
      tools: [makeTool('calendar_find_free_slots', freeSlotsSpy)],
    });
    await expect(windowsTurn.run(noShowDataHarness.origin, () =>
      resolveAndDispatchWindowsShowData(
        noShowDataHarness.request,
        { topic: 'calendar', period: 'today', filter: 'free' },
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen' },
      ),
    )).rejects.toBeInstanceOf(ToolRefusal);
    expect(freeSlotsSpy).not.toHaveBeenCalled();
    expect(noShowDataHarness.sent).toHaveLength(0);

    // 2. Hidden tile: calendar advertised without filters:['free'] -> zero data access, zero dispatch.
    const hiddenFreeHarness = createCrossModuleHarness({
      snapshot: makeV2Snapshot({
        showData: [{ topic: 'calendar', periods: ['today', 'tomorrow'] }],
      }),
      tools: [makeTool('calendar_find_free_slots', freeSlotsSpy)],
    });
    await expect(windowsTurn.run(hiddenFreeHarness.origin, () =>
      resolveAndDispatchWindowsShowData(
        hiddenFreeHarness.request,
        { topic: 'calendar', period: 'today', filter: 'free' },
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen' },
      ),
    )).rejects.toBeInstanceOf(ToolRefusal);
    expect(freeSlotsSpy).not.toHaveBeenCalled();
    expect(hiddenFreeHarness.sent).toHaveLength(0);

    // 3. Tile becomes hidden during delayed async lookup even on the same revision -> caught by fresh assertSnapshotSupportsShowData.
    let releaseLookup!: () => void;
    const lookupStarted = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    let resolveSlots!: (value: unknown) => void;
    const delayedTool = vi.fn(async () => {
      releaseLookup();
      return await new Promise((resolve) => {
        resolveSlots = resolve;
      });
    });
    const midDropHarness = createCrossModuleHarness({
      initialNowMs: Date.parse('2026-04-19T08:00:00.000Z'),
      tools: [makeTool('calendar_find_free_slots', delayedTool)],
    });
    const pending = windowsTurn.run(midDropHarness.origin, () =>
      resolveAndDispatchWindowsShowData(
        midDropHarness.request,
        { topic: 'calendar', period: 'today', filter: 'free', durationMinutes: 30 },
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen' },
      ),
    );
    await lookupStarted;
    // Same revision, but calendar no longer advertises filters:['free'].
    expect(midDropHarness.broker.updateSnapshot(
      OWNER_ID,
      midDropHarness.conn.sessionId,
      makeV2Snapshot({
        revision: 'rev-1',
        showData: [{ topic: 'calendar', periods: ['today', 'tomorrow'] }],
      }),
      WINDOWS_CLIENT_ID,
    )).toBe(true);
    resolveSlots({ durationMinutes: 30, slots: [] });

    await expect(pending).rejects.toBeInstanceOf(ToolRefusal);
    expect(midDropHarness.sent).toHaveLength(0);
  });

  it('refuses stale revision, reconnect, and snapshot TTL expiry after a delayed async read with zero dispatch', async () => {
    // 1. Revision changes during delayed read.
    let signalStart!: () => void;
    const started = new Promise<void>((resolve) => { signalStart = resolve; });
    let finishRead!: (value: unknown) => void;
    const delayedTool = vi.fn(async () => {
      signalStart();
      return await new Promise((resolve) => { finishRead = resolve; });
    });

    const staleHarness = createCrossModuleHarness({
      initialNowMs: Date.parse('2026-04-19T08:00:00.000Z'),
      tools: [makeTool('calendar_find_free_slots', delayedTool)],
    });
    const pendingStale = windowsTurn.run(staleHarness.origin, () =>
      resolveAndDispatchWindowsShowData(
        staleHarness.request,
        { topic: 'calendar', period: 'today', filter: 'free', durationMinutes: 30 },
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen' },
      ),
    );
    await started;
    expect(staleHarness.broker.updateSnapshot(
      OWNER_ID,
      staleHarness.conn.sessionId,
      makeV2Snapshot({ revision: 'rev-2' }),
      WINDOWS_CLIENT_ID,
    )).toBe(true);
    finishRead({ durationMinutes: 30, slots: [] });

    await expect(pendingStale).rejects.toBeInstanceOf(ToolRefusal);
    expect(staleHarness.sent).toHaveLength(0);

    // 2. Client reconnects with a new SSE session during delayed read (even keeping the same revision).
    let signalReconnectStart!: () => void;
    const reconnectStarted = new Promise<void>((resolve) => { signalReconnectStart = resolve; });
    let finishReconnectRead!: (value: unknown) => void;
    const delayedReconnectTool = vi.fn(async () => {
      signalReconnectStart();
      return await new Promise((resolve) => { finishReconnectRead = resolve; });
    });

    const reconnectHarness = createCrossModuleHarness({
      initialNowMs: Date.parse('2026-04-19T08:00:00.000Z'),
      tools: [makeTool('calendar_find_free_slots', delayedReconnectTool)],
    });
    const reconnectedSent: SentFrame[] = [];
    const pendingReconnect = windowsTurn.run(reconnectHarness.origin, () =>
      resolveAndDispatchWindowsShowData(
        reconnectHarness.request,
        { topic: 'calendar', period: 'today', filter: 'free', durationMinutes: 30 },
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen' },
      ),
    );
    await reconnectStarted;
    reconnectHarness.conn.close();
    const freshConn = reconnectHarness.broker.connect(
      OWNER_ID,
      (event, data) => {
        reconnectedSent.push({ event, data });
        return true;
      },
      false,
      WINDOWS_CLIENT_ID,
    );
    expect(reconnectHarness.broker.updateSnapshot(
      OWNER_ID,
      freshConn.sessionId,
      makeV2Snapshot({ revision: 'rev-1' }),
      WINDOWS_CLIENT_ID,
    )).toBe(true);
    finishReconnectRead({ durationMinutes: 30, slots: [] });

    await expect(pendingReconnect).rejects.toBeInstanceOf(ToolRefusal);
    expect(reconnectHarness.sent).toHaveLength(0);
    expect(reconnectedSent).toHaveLength(0);

    // 3. Snapshot exceeds maxSnapshotAgeMs during delayed read.
    let signalTtlStart!: () => void;
    const ttlStarted = new Promise<void>((resolve) => { signalTtlStart = resolve; });
    let finishTtlRead!: (value: unknown) => void;
    const delayedTtlTool = vi.fn(async () => {
      signalTtlStart();
      return await new Promise((resolve) => { finishTtlRead = resolve; });
    });

    const ttlHarness = createCrossModuleHarness({
      initialNowMs: Date.parse('2026-04-19T08:00:00.000Z'),
      tools: [makeTool('calendar_find_free_slots', delayedTtlTool)],
    });
    const pendingTtl = windowsTurn.run(ttlHarness.origin, () =>
      resolveAndDispatchWindowsShowData(
        ttlHarness.request,
        { topic: 'calendar', period: 'today', filter: 'free', durationMinutes: 30 },
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen', maxSnapshotAgeMs: 5_000 },
      ),
    );
    await ttlStarted;
    ttlHarness.setNowMs(ttlHarness.getNowMs() + 10_000);
    finishTtlRead({ durationMinutes: 30, slots: [] });

    await expect(pendingTtl).rejects.toBeInstanceOf(ToolRefusal);
    expect(ttlHarness.sent).toHaveLength(0);
  });

  it('keeps v1 clients and PI requests at zero data access and zero dispatch', async () => {
    const toolSpy = vi.fn(async () => ({ durationMinutes: 15, slots: [] }));
    const v1Harness = createCrossModuleHarness({
      snapshot: makeV1Snapshot(),
      tools: [makeTool('calendar_find_free_slots', toolSpy)],
    });

    await expect(windowsTurn.run(v1Harness.origin, () =>
      resolveAndDispatchWindowsShowData(
        v1Harness.request,
        { topic: 'calendar', period: 'today', filter: 'free' },
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen' },
      ),
    )).rejects.toBeInstanceOf(ToolRefusal);

    expect(toolSpy).not.toHaveBeenCalled();
    expect(v1Harness.injectSpy).not.toHaveBeenCalled();
    expect(v1Harness.sent).toHaveLength(0);
    expect(v1Harness.otherSent).toHaveLength(0);

    // PI agent principal cannot invoke the v2 adapter even on a live v2 Windows session.
    const piHarness = createCrossModuleHarness({
      tools: [makeTool('calendar_find_free_slots', toolSpy)],
      agentPrincipal: { kind: 'jarvis-agent', objectId: randomUUID() },
    });
    await expect(windowsTurn.run(piHarness.origin, () =>
      resolveAndDispatchWindowsShowData(
        piHarness.request,
        { topic: 'calendar', period: 'today', filter: 'free' },
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen' },
      ),
    )).rejects.toBeInstanceOf(ToolRefusal);
    expect(toolSpy).not.toHaveBeenCalled();
    expect(piHarness.sent).toHaveLength(0);

    // Calling outside an active Windows turn fails closed before any data lookup or dispatch.
    const noOriginHarness = createCrossModuleHarness({
      tools: [makeTool('calendar_find_free_slots', toolSpy)],
    });
    await expect(
      resolveAndDispatchWindowsShowData(
        noOriginHarness.request,
        { topic: 'calendar', period: 'today', filter: 'free' },
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen' },
      ),
    ).rejects.toBeInstanceOf(ToolRefusal);
    expect(toolSpy).not.toHaveBeenCalled();
    expect(noOriginHarness.sent).toHaveLength(0);
  });

  it('propagates actual authenticated Chat and Voice principals to authorized data calls and rejects agent/service identities without creating an owner', async () => {
    // 1. Authenticated Chat request propagates exact request & principal to data tools.
    const seenRequests: FastifyRequest[] = [];
    const healthSpy = vi.fn(async (_args: Record<string, unknown>, req: FastifyRequest) => {
      seenRequests.push(req);
      return { items: [{ metric_date: '2026-04-19', value: 7400 }], total: 1, limit: 200, offset: 0, hasMore: false };
    });
    const chatHarness = createCrossModuleHarness({
      initialNowMs: Date.parse('2026-04-19T08:00:00.000Z'),
      tools: [makeTool('health_query', healthSpy)],
      autoAck: (broker, sessionId, commandId) => {
        broker.acknowledge(OWNER_ID, sessionId, commandId, true, undefined, undefined, undefined, undefined, WINDOWS_CLIENT_ID);
      },
    });
    const chatPrincipal = { objectId: OWNER_ID, tenantId: 'tenant-chat', upn: 'owner@example.com', name: 'Owner' };
    const chatRequest = Object.assign(Object.create(chatHarness.request) as FastifyRequest, {
      method: 'POST',
      routeOptions: { url: '/conversation/sessions/:sessionId/turns' },
      headers: { authorization: 'Bearer chat.owner.jwt' },
      principal: chatPrincipal,
    });
    const chatResult = await windowsTurn.run(chatHarness.origin, () =>
      resolveAndDispatchWindowsShowData(
        chatRequest,
        { topic: 'steps', period: 'today', intent: 'data' },
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen', createCommandId: () => 'cmd-chat-principal-1' },
      ),
    );
    expect(chatResult.receipt.applied).toBe(true);
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]).toBe(chatRequest);
    expect(seenRequests[0]?.principal).toBe(chatPrincipal);

    // 2. Authenticated Voice request (including prototype-wrapped startWindowsVoiceFastPath shape) propagates exact principal and subprotocol bearer.
    const voiceSeenRequests: FastifyRequest[] = [];
    const voiceSlotsSpy = vi.fn(async (_args: Record<string, unknown>, req: FastifyRequest) => {
      voiceSeenRequests.push(req);
      return {
        durationMinutes: 15,
        slots: [{ start: '2026-04-19T09:00:00.000Z', end: '2026-04-19T10:00:00.000Z' }],
      };
    });
    const voiceHarness = createCrossModuleHarness({
      initialNowMs: Date.parse('2026-04-19T08:00:00.000Z'),
      tools: [makeTool('calendar_find_free_slots', voiceSlotsSpy)],
      inject: async () => ({
        statusCode: 200,
        body: { items: [{ text: 'Call dentist', scope: 'personal', done: false, dueDate: '2026-04-19', dueAt: null }] },
      }),
      autoAck: (broker, sessionId, commandId) => {
        broker.acknowledge(OWNER_ID, sessionId, commandId, true, undefined, undefined, undefined, undefined, WINDOWS_CLIENT_ID);
      },
    });
    const voicePrincipal = { objectId: OWNER_ID, tenantId: 'tenant-voice', upn: 'owner@example.com', name: 'Owner' };
    const voiceServerWithTasksRoute = {
      ...voiceHarness.request.server,
      hasRoute: ({ url }: { method: string; url: string }) => url === '/vault/tasks',
    };
    const voiceBaseRequest = {
      method: 'GET',
      routeOptions: { url: '/voice' },
      headers: {
        upgrade: 'websocket',
        'sec-websocket-protocol': 'jarvis.voice.v2, jarvis.auth.hdr.pay.sig',
      },
      raw: { rawHeaders: ['Sec-WebSocket-Protocol', 'jarvis.voice.v2, jarvis.auth.hdr.pay.sig'] },
      principal: voicePrincipal,
      server: voiceServerWithTasksRoute,
    } as unknown as FastifyRequest;
    const voiceTurnRequest = Object.assign(Object.create(voiceBaseRequest) as FastifyRequest, {
      requireSharedScreenContext: true,
    });

    const voiceTasksRes = await windowsTurn.run(voiceHarness.origin, () =>
      resolveAndDispatchWindowsShowData(
        voiceTurnRequest,
        { topic: 'tasks', period: 'today', intent: 'data' },
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen', createCommandId: () => 'cmd-voice-tasks-1' },
      ),
    );
    expect(voiceTasksRes.receipt.applied).toBe(true);
    expect(voiceHarness.injectSpy).toHaveBeenCalledWith(expect.objectContaining({
      method: 'GET',
      url: '/vault/tasks?state=open',
      headers: { authorization: 'Bearer hdr.pay.sig' },
    }));

    const voiceCalRes = await windowsTurn.run(voiceHarness.origin, () =>
      resolveAndDispatchWindowsShowData(
        voiceTurnRequest,
        { topic: 'calendar', period: 'today', filter: 'free' },
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen', createCommandId: () => 'cmd-voice-cal-1' },
      ),
    );
    expect(voiceCalRes.receipt.applied).toBe(true);
    expect(voiceSeenRequests).toHaveLength(1);
    expect(voiceSeenRequests[0]).toBe(voiceTurnRequest);
    expect(voiceSeenRequests[0]?.principal).toBe(voicePrincipal);

    // 3. Reject agent identity (alone or alongside principal) and service/wake principals without ever synthesizing an owner.
    const blockedSpy = vi.fn(async () => ({ items: [], total: 0 }));
    const rejectedCases: Array<Record<string, unknown>> = [
      { principal: undefined, agentPrincipal: { kind: 'jarvis-agent', objectId: OWNER_ID } },
      { principal: { objectId: OWNER_ID }, agentPrincipal: { kind: 'jarvis-agent', objectId: OWNER_ID } },
      { principal: { objectId: OWNER_ID }, piMcpAccess: true },
      { principal: { objectId: OWNER_ID }, jarvisPi: 'wake' },
      { principal: { objectId: OWNER_ID }, runnerPrincipal: { kind: 'runner', objectId: 'runner-1' } },
    ];
    for (const overrides of rejectedCases) {
      const h = createCrossModuleHarness({ tools: [makeTool('health_query', blockedSpy)] });
      const badReq = Object.assign(Object.create(h.request) as FastifyRequest, overrides);
      await expect(windowsTurn.run(h.origin, () =>
        resolveAndDispatchWindowsShowData(
          badReq,
          { topic: 'steps', period: 'today', intent: 'data' },
          new AbortController().signal,
          { timeZone: 'Europe/Copenhagen' },
        ),
      )).rejects.toBeInstanceOf(ToolRefusal);
      expect(h.sent).toHaveLength(0);
      expect(h.injectSpy).not.toHaveBeenCalled();
    }
    expect(blockedSpy).not.toHaveBeenCalled();
  });

  it('preserves generic view when period is omitted if supported and refuses unsupported data defaults with zero silent substitution', async () => {
    // 1. Generic view with omitted period against topic advertised without periods (and with non-default periods) dispatches without period.
    const tasksOnlyHarness = createCrossModuleHarness({
      snapshot: makeV2Snapshot({
        showData: [{ topic: 'tasks' }],
      }),
      tools: [makeTool('vault_search', vi.fn(async () => ({ items: [] })))],
      autoAck: (broker, sessionId, commandId) => {
        broker.acknowledge(OWNER_ID, sessionId, commandId, true, undefined, undefined, undefined, undefined, WINDOWS_CLIENT_ID);
      },
    });
    const genericTasksResult = await windowsTurn.run(tasksOnlyHarness.origin, () =>
      resolveAndDispatchWindowsShowData(
        tasksOnlyHarness.request,
        { topic: 'tasks', intent: 'view' },
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen', createCommandId: () => 'cmd-generic-tasks-1' },
      ),
    );
    expect(genericTasksResult.receipt.applied).toBe(true);
    const genericCommand = (tasksOnlyHarness.sent[0]!.data as { command: Record<string, unknown> }).command;
    expect(genericCommand).toEqual({
      commandId: 'cmd-generic-tasks-1',
      operation: 'show-data',
      topic: 'tasks',
    });
    expect('period' in genericCommand).toBe(false);

    // 2. Unsupported data defaults (steps default 'today' when only 'month' or no periods advertised; sleep default 'week' when only 'month' advertised)
    //    must fail closed BEFORE any data lookup with ZERO silent substitution or dispatch.
    const healthSpy = vi.fn(async () => ({ items: [{ metric_date: '2026-04-19', value: 5000 }] }));
    for (const [showData, req] of [
      [[{ topic: 'steps', periods: ['month'] }], { topic: 'steps', intent: 'data' }],
      [[{ topic: 'steps' }], { topic: 'steps', intent: 'data' }],
      [[{ topic: 'sleep', periods: ['month'] }], { topic: 'sleep', intent: 'data' }],
    ] as const) {
      const h = createCrossModuleHarness({
        snapshot: makeV2Snapshot({ showData: [...showData] }),
        tools: [makeTool('health_query', healthSpy)],
      });
      await expect(windowsTurn.run(h.origin, () =>
        resolveAndDispatchWindowsShowData(
          h.request,
          req,
          new AbortController().signal,
          { timeZone: 'Europe/Copenhagen' },
        ),
      )).rejects.toSatisfy((error: unknown) =>
        error instanceof WindowsV2Refusal && error.v2Code === 'capability_unavailable',
      );
      expect(h.sent).toHaveLength(0);
    }
    expect(healthSpy).not.toHaveBeenCalled();
  });

  it('keeps 15-minute minimum with explicit label for unspecified personal free slots and rejects sub-15, partial, and unavailable data with zero dispatch', async () => {
    // 1. Unspecified durationMinutes enforces 15-minute minimum and returns explicit personal-calendar + minimum-length label.
    const freeSlotsSpy = vi.fn(async () => ({
      durationMinutes: 15,
      slots: [{ start: '2026-04-19T09:00:00.000Z', end: '2026-04-19T09:30:00.000Z' }],
    }));
    const minHarness = createCrossModuleHarness({
      initialNowMs: Date.parse('2026-04-19T07:00:00.000Z'),
      tools: [makeTool('calendar_find_free_slots', freeSlotsSpy)],
      autoAck: (broker, sessionId, commandId) => {
        broker.acknowledge(OWNER_ID, sessionId, commandId, true, undefined, undefined, undefined, undefined, WINDOWS_CLIENT_ID);
      },
    });
    const minResult = await windowsTurn.run(minHarness.origin, () =>
      resolveAndDispatchWindowsShowData(
        minHarness.request,
        { topic: 'calendar', period: 'today', filter: 'free' },
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen', createCommandId: () => 'cmd-free-min-15' },
      ),
    );
    expect(freeSlotsSpy).toHaveBeenCalledWith(
      expect.objectContaining({ durationMinutes: 15 }),
      minHarness.request,
      expect.any(AbortSignal),
    );
    const wireCommand = (minHarness.sent[0]!.data as { command: Record<string, unknown> }).command;
    expect(wireCommand).toMatchObject({
      topic: 'calendar',
      period: 'today',
      filter: 'free',
      availability: { minimumMinutes: 15 },
    });
    expect(minResult.answer).toContain('at least 15 minutes');
    expect(minResult.answer.toLowerCase()).toContain('personal calendar');
    expect(minResult.answer).toContain('Work calendar is not included.');

    // 2. Sub-15 durationMinutes fails closed with zero tool call and zero dispatch.
    const sub15Spy = vi.fn(async () => ({ durationMinutes: 10, slots: [] }));
    const sub15Harness = createCrossModuleHarness({
      tools: [makeTool('calendar_find_free_slots', sub15Spy)],
    });
    await expect(windowsTurn.run(sub15Harness.origin, () =>
      resolveAndDispatchWindowsShowData(
        sub15Harness.request,
        { topic: 'calendar', period: 'today', filter: 'free', durationMinutes: 10 },
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen' },
      ),
    )).rejects.toSatisfy((error: unknown) =>
      error instanceof WindowsShowDataError && error.code === 'invalid_request',
    );
    expect(sub15Spy).not.toHaveBeenCalled();
    expect(sub15Harness.sent).toHaveLength(0);

    // 3. Partial, truncated, and unavailable upstream data fail closed with zero dispatch or substitute.
    for (const toolImpl of [
      vi.fn(async () => ({ durationMinutes: 15, partial: true, slots: [{ start: '2026-04-19T09:00:00.000Z', end: '2026-04-19T10:00:00.000Z' }] })),
      vi.fn(async () => ({ durationMinutes: 15, truncated: true, slots: [{ start: '2026-04-19T09:00:00.000Z', end: '2026-04-19T10:00:00.000Z' }] })),
      vi.fn(async () => { throw new ToolFailure('Calendar backend unreachable.'); }),
    ]) {
      const failHarness = createCrossModuleHarness({
        initialNowMs: Date.parse('2026-04-19T07:00:00.000Z'),
        tools: [makeTool('calendar_find_free_slots', toolImpl)],
      });
      await expect(windowsTurn.run(failHarness.origin, () =>
        resolveAndDispatchWindowsShowData(
          failHarness.request,
          { topic: 'calendar', period: 'today', filter: 'free' },
          new AbortController().signal,
          { timeZone: 'Europe/Copenhagen' },
        ),
      )).rejects.toSatisfy((error: unknown) =>
        error instanceof WindowsShowDataError && error.code === 'upstream_unavailable',
      );
      expect(failHarness.sent).toHaveLength(0);
    }
  });

  it('passes through actual live WorkspaceSnapshot or validated WorkspaceControlContext matching useGuidedView.ts without manufacturing muscles/notePath flags', async () => {
    const liveSnapshot = makeV2Snapshot({ showData: FULL_CONTRACT_SHOW_DATA });
    const liveContext = liveSnapshot.controlContext!;
    expect(isWorkspaceSnapshot(liveSnapshot)).toBe(true);
    expect(isWorkspaceControlContext(liveContext)).toBe(true);

    // 1. Direct pass-through of both full WorkspaceSnapshot and validated WorkspaceControlContext without fabricating flags.
    const passedSnapshot = buildResolverShowDataSnapshot(liveSnapshot);
    expect(passedSnapshot).toBe(liveSnapshot);
    const passedContext = buildResolverShowDataSnapshot(liveContext);
    expect(passedContext).toBe(liveContext);

    const snapshotTraining = (passedSnapshot as WorkspaceSnapshot).controlContext!.showData!.find((c) => c.topic === 'training') as Record<string, unknown>;
    const snapshotNote = (passedSnapshot as WorkspaceSnapshot).controlContext!.showData!.find((c) => c.topic === 'note') as Record<string, unknown>;
    expect(snapshotTraining).toEqual({ topic: 'training', periods: ['week', 'month', 'last_month'], muscle: true });
    expect(Object.hasOwn(snapshotTraining, 'muscles')).toBe(false);
    expect(snapshotNote).toEqual({ topic: 'note' });
    expect(Object.hasOwn(snapshotNote, 'notePath')).toBe(false);

    // 2. Fabricated resolver-only flags (`muscles: true` / `notePath: true`) fail shared @jarvis/contracts validators and return undefined.
    const fabricatedTrainingContext = {
      ...liveContext,
      showData: [{ topic: 'training', periods: ['week'], muscles: true }],
    } as unknown as WorkspaceControlContext;
    const fabricatedNoteSnapshot = {
      ...liveSnapshot,
      controlContext: {
        ...liveContext,
        showData: [{ topic: 'note', notePath: true }],
      },
    } as unknown as WorkspaceSnapshot;
    expect(isWorkspaceControlContext(fabricatedTrainingContext)).toBe(false);
    expect(isWorkspaceSnapshot(fabricatedNoteSnapshot)).toBe(false);
    expect(buildResolverShowDataSnapshot(fabricatedTrainingContext)).toBeUndefined();
    expect(buildResolverShowDataSnapshot(fabricatedNoteSnapshot)).toBeUndefined();

    // 3. End-to-end adapter execution against real df73dd0ae useGuidedView.ts capabilities:
    //    training muscle:true + { topic: 'note' } (with special-character noteTitle) pass final shared wire validation.
    const trainingSpy = vi.fn(async () => ({
      items: [{
        gymDay: '2026-04-18',
        title: 'Upper Body',
        muscleGroups: ['Chest'],
      }],
    }));
    const trainingHarness = createCrossModuleHarness({
      snapshot: liveSnapshot,
      tools: [makeTool('gym_sessions', trainingSpy)],
      autoAck: (broker, sessionId, commandId) => {
        broker.acknowledge(OWNER_ID, sessionId, commandId, true, undefined, undefined, undefined, undefined, WINDOWS_CLIENT_ID);
      },
    });
    const trainingResult = await windowsTurn.run(trainingHarness.origin, () =>
      resolveAndDispatchWindowsShowData(
        trainingHarness.request,
        { topic: 'training', period: 'week', muscle: 'chest', intent: 'data' },
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen', createCommandId: () => 'cmd-train-muscle' },
      ),
    );
    expect(trainingResult.receipt).toMatchObject({ applied: true, topic: 'training', period: 'week' });
    const trainingWire = (trainingHarness.sent[0]!.data as { command: Record<string, unknown> }).command;
    expect(trainingWire).toEqual({
      commandId: 'cmd-train-muscle',
      operation: 'show-data',
      topic: 'training',
      period: 'week',
      muscle: 'Chest',
    });
    expect(isWorkspaceCommand(trainingWire)).toBe(true);

    // Omitting `muscle: true` on training fails closed before tool call or dispatch.
    const noMuscleSpy = vi.fn(async () => ({ items: [] }));
    const noMuscleHarness = createCrossModuleHarness({
      snapshot: makeV2Snapshot({ showData: [{ topic: 'training', periods: ['week', 'month', 'last_month'] }] }),
      tools: [makeTool('gym_sessions', noMuscleSpy)],
    });
    await expect(windowsTurn.run(noMuscleHarness.origin, () =>
      resolveAndDispatchWindowsShowData(
        noMuscleHarness.request,
        { topic: 'training', period: 'week', muscle: 'chest', intent: 'data' },
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen' },
      ),
    )).rejects.toMatchObject({ v2Code: 'capability_unavailable' });
    expect(noMuscleSpy).not.toHaveBeenCalled();
    expect(noMuscleHarness.sent).toHaveLength(0);

    // Note resolution against `{ topic: 'note' }` with special-character noteTitle passes final shared validators.
    const noteUrls: string[] = [];
    const noteHarness = createCrossModuleHarness({
      snapshot: liveSnapshot,
      inject: ({ url }) => {
        noteUrls.push(url);
        if (url.startsWith('/notes?')) {
          return {
            statusCode: 200,
            body: {
              notes: [{
                path: 'Personal/Sprint Plan.md',
                title: 'Sprint? #1 100% Plan',
                updatedAt: '2026-04-18T10:00:00.000Z',
              }],
              hasMore: false,
            },
          };
        }
        return { statusCode: 404, body: {} };
      },
      autoAck: (broker, sessionId, commandId) => {
        broker.acknowledge(OWNER_ID, sessionId, commandId, true, undefined, undefined, undefined, undefined, WINDOWS_CLIENT_ID);
      },
    });
    const noteResult = await windowsTurn.run(noteHarness.origin, () =>
      resolveAndDispatchWindowsShowData(
        noteHarness.request,
        { topic: 'note', noteTitle: 'Sprint? #1 100% Plan', intent: 'view' },
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen', createCommandId: () => 'cmd-note-special' },
      ),
    );
    expect(noteUrls[0]).toContain(`query=${encodeURIComponent('Sprint? #1 100% Plan')}`);
    expect(noteResult.receipt).toMatchObject({ applied: true, topic: 'note' });
    const noteWire = (noteHarness.sent[0]!.data as { command: Record<string, unknown> }).command;
    expect(noteWire).toEqual({
      commandId: 'cmd-note-special',
      operation: 'show-data',
      topic: 'note',
      notePath: 'Personal/Sprint Plan.md',
    });
    expect(isWorkspaceNotePath(noteWire.notePath)).toBe(true);
    expect(isWorkspaceCommand(noteWire)).toBe(true);
  });
});
