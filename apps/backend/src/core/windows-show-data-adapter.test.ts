import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyRequest } from 'fastify';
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
import { runModelToolCall } from './tool-origin.js';
import { GoogleApiError, type GoogleApiClient } from '../google/api-client.js';
import { createGoogleModule } from '../google/tools.js';
import { calendarDiscovery, type CalendarProvider } from '../proactive/sources/calendar-reader.js';
import { createGitHubVaultClient } from '../vault/github-client.js';
import { createVaultModule, VaultHistoryAuthorizationError, type VaultNoteHistoryReader } from '../vault/index.js';
import type { VaultIndexStore } from '../database/memory-store.js';
import { windowsTurn, type WindowsTurnOrigin } from './windows-origin.js';
import { validateWindowsShowDataCommand } from './windows-app-decision.js';
import { WindowsV2DispatchError, WindowsV2Refusal, WorkspaceCommandBroker } from './workspace-commands.js';

vi.mock('./windows-app-decision.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./windows-app-decision.js')>();
  return {
    ...actual,
    validateWindowsShowDataCommand: vi.fn(actual.validateWindowsShowDataCommand),
  };
});
import { WindowsShowDataError } from './windows-show-data.js';
import {
  buildResolverShowDataSnapshot,
  resolveAndDispatchWindowsShowData,
} from './windows-show-data-adapter.js';

function makeHealthQueryPayload(
  items: readonly Record<string, unknown>[],
  options: {
    readonly status?: 'available' | 'empty' | 'partial';
    readonly next?: Record<string, unknown> | null;
    readonly detailMetricsTruncated?: boolean;
  } = {},
) {
  const next = options.next ?? null;
  const detailMetricsTruncated = options.detailMetricsTruncated === true;
  const status = options.status ?? (next || detailMetricsTruncated ? 'partial' : items.length > 0 ? 'available' : 'empty');
  return {
    status,
    items: [...items],
    coverage: {
      returned: items.length,
      hasMore: next !== null,
      next,
      sourceCompleteness: 'unknown' as const,
      ...(detailMetricsTruncated ? { detailMetricsTruncated: true } : {}),
    },
  };
}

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
  readonly routes?: readonly string[];
  readonly vaultNoteHistory?: VaultNoteHistoryReader;
  readonly ownerObjectId?: string | null;
  readonly principal?: { readonly objectId: string; readonly tenantId?: string } | null;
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

  const allowedRoutes = new Set(options.routes ?? ['/notes']);
  const request = {
    headers: { authorization: 'Bearer owner-test-token' },
    principal: options.principal !== undefined
      ? (options.principal ?? undefined)
      : options.agentPrincipal
        ? undefined
        : { objectId: OWNER_ID, tenantId: 'tenant-1', scopes: [], roles: [], appId: 'app-1' },
    ...(options.agentPrincipal ? { agentPrincipal: options.agentPrincipal } : {}),
    server: {
      ownerObjectId: options.ownerObjectId === null ? undefined : (options.ownerObjectId ?? OWNER_ID),
      workspaceCommands: broker,
      jarvisTools: registry,
      ...(options.vaultNoteHistory ? { vaultNoteHistory: options.vaultNoteHistory } : {}),
      hasRoute: ({ url }: { method: string; url: string }) => allowedRoutes.has(url),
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
    const freeSlotsSpy = vi.fn<(input: unknown) => Promise<unknown>>(async () => ({
      timeZone: 'Europe/Copenhagen',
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
      ownerId: OWNER_ID,
      clientId: WINDOWS_CLIENT_ID,
      operation: 'show-data',
      topic: 'calendar',
      period: 'today',
      filter: 'free',
      sessionId: harness.conn.sessionId,
      commandDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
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
      timeZone: 'Europe/Copenhagen',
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
      timeZone: 'Europe/Copenhagen',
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
      ownerId: OWNER_ID,
      clientId: WINDOWS_CLIENT_ID,
      operation: 'show-data',
      topic: 'note',
      sessionId: harness.conn.sessionId,
      commandDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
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
    resolveSlots({ timeZone: 'Europe/Copenhagen', durationMinutes: 30, slots: [] });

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
    finishRead({ timeZone: 'Europe/Copenhagen', durationMinutes: 30, slots: [] });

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
    finishReconnectRead({ timeZone: 'Europe/Copenhagen', durationMinutes: 30, slots: [] });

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
    finishTtlRead({ timeZone: 'Europe/Copenhagen', durationMinutes: 30, slots: [] });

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
    const healthSpy = vi.fn(async (_args: unknown, req: FastifyRequest) => {
      seenRequests.push(req);
      return makeHealthQueryPayload([{ metric_date: '2026-04-19', value: 7400 }]);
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
    const voiceSlotsSpy = vi.fn(async (_args: unknown, req: FastifyRequest) => {
      voiceSeenRequests.push(req);
      return {
        timeZone: 'Europe/Copenhagen',
        durationMinutes: 15,
        slots: [{
          start: '2026-04-19T09:00:00.000Z',
          end: '2026-04-19T10:00:00.000Z',
          startLocal: '2026-04-19 11:00',
          endLocal: '2026-04-19 12:00',
        }],
        truncated: false,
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
    const vaultSearchSpy = vi.fn(async () => ({ items: [] }));
    const tasksOnlyHarness = createCrossModuleHarness({
      snapshot: makeV2Snapshot({
        showData: [{ topic: 'tasks' }],
      }),
      routes: ['/notes', '/vault/tasks'],
      tools: [makeTool('vault_search', vaultSearchSpy)],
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
    expect(vaultSearchSpy).not.toHaveBeenCalled();
    expect(tasksOnlyHarness.injectSpy).not.toHaveBeenCalled();
    const genericCommand = (tasksOnlyHarness.sent[0]!.data as { command: Record<string, unknown> }).command;
    expect(genericCommand).toEqual({
      commandId: 'cmd-generic-tasks-1',
      operation: 'show-data',
      topic: 'tasks',
    });
    expect('period' in genericCommand).toBe(false);

    // 1b. Generic omitted-period views for defaulted topics (steps default 'today', sleep default 'month')
    //     succeed against restricted snapshots (non-default period only or no periods advertised) with ZERO reads and no period on the wire.
    const viewHealthSpy = vi.fn(async () =>
      makeHealthQueryPayload([{ sleep_date: '2026-04-19', asleep_hours: 7.4 }]),
    );
    for (const [label, showData, topic] of [
      ['steps-month-only', [{ topic: 'steps', periods: ['month'] }], 'steps'],
      ['steps-omitted-periods', [{ topic: 'steps' }], 'steps'],
      ['sleep-month-only', [{ topic: 'sleep', periods: ['month'] }], 'sleep'],
      ['sleep-week-only', [{ topic: 'sleep', periods: ['week'] }], 'sleep'],
      ['sleep-omitted-periods', [{ topic: 'sleep' }], 'sleep'],
    ] as const) {
      const h = createCrossModuleHarness({
        snapshot: makeV2Snapshot({ showData: [...showData] }),
        tools: [makeTool('health_query', viewHealthSpy)],
        autoAck: (broker, sessionId, commandId) => {
          broker.acknowledge(OWNER_ID, sessionId, commandId, true, undefined, undefined, undefined, undefined, WINDOWS_CLIENT_ID);
        },
      });
      const res = await windowsTurn.run(h.origin, () =>
        resolveAndDispatchWindowsShowData(
          h.request,
          { topic, intent: 'view' },
          new AbortController().signal,
          { timeZone: 'Europe/Copenhagen', createCommandId: () => `cmd-view-${label}` },
        ),
      );
      expect(res.receipt.applied, label).toBe(true);
      const wire = (h.sent[0]!.data as { command: Record<string, unknown> }).command;
      expect(wire, label).toEqual({
        commandId: `cmd-view-${label}`,
        operation: 'show-data',
        topic,
      });
      expect('period' in wire, label).toBe(false);
    }
    expect(viewHealthSpy).not.toHaveBeenCalled();

    // 2. Sleep data default ('month') SUCCEEDS on month-only capability (reads health once and dispatches period: 'month').
    const sleepMonthSpy = vi.fn<(input: unknown) => Promise<unknown>>(async () =>
      makeHealthQueryPayload([
        { sleep_date: '2026-04-18', asleep_hours: 7.5 },
        { sleep_date: '2026-04-19', asleep_hours: 8.0 },
      ]),
    );
    const sleepMonthHarness = createCrossModuleHarness({
      initialNowMs: Date.parse('2026-04-19T08:00:00.000Z'),
      snapshot: makeV2Snapshot({ showData: [{ topic: 'sleep', periods: ['month'] }] }),
      tools: [makeTool('health_query', sleepMonthSpy)],
      autoAck: (broker, sessionId, commandId) => {
        broker.acknowledge(OWNER_ID, sessionId, commandId, true, undefined, undefined, undefined, undefined, WINDOWS_CLIENT_ID);
      },
    });
    const sleepMonthResult = await windowsTurn.run(sleepMonthHarness.origin, () =>
      resolveAndDispatchWindowsShowData(
        sleepMonthHarness.request,
        { topic: 'sleep', intent: 'data' },
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen', createCommandId: () => 'cmd-sleep-default-month' },
      ),
    );
    expect(sleepMonthResult.receipt.applied).toBe(true);
    expect(sleepMonthSpy).toHaveBeenCalledTimes(1);
    expect(sleepMonthSpy.mock.calls[0]?.[0]).toEqual({
      source: 'daily.health.sleep',
      startDate: '2026-03-21',
      endDate: '2026-04-19',
      limit: 100,
    });
    expect(sleepMonthResult.answer).toContain('2 retained Apple Health nights');
    expect(sleepMonthResult.answer).toContain('average 7 h 45 min');
    expect(sleepMonthResult.answer).not.toContain('No retained Apple Health sleep records');
    expect((sleepMonthHarness.sent[0]!.data as { command: Record<string, unknown> }).command).toEqual({
      commandId: 'cmd-sleep-default-month',
      operation: 'show-data',
      topic: 'sleep',
      period: 'month',
    });

    // 3. Unsupported data defaults (steps default 'today' when only 'month' or no periods advertised;
    //    sleep default 'month' when only 'week' or no periods advertised) and explicit unsupported periods
    //    must fail closed BEFORE any data lookup with ZERO silent substitution or dispatch.
    const healthSpy = vi.fn(async () =>
      makeHealthQueryPayload([{ metric_date: '2026-04-19', value: 5000 }]),
    );
    for (const [showData, req] of [
      [[{ topic: 'steps', periods: ['month'] }], { topic: 'steps', intent: 'data' }],
      [[{ topic: 'steps' }], { topic: 'steps', intent: 'data' }],
      [[{ topic: 'sleep', periods: ['week'] }], { topic: 'sleep', intent: 'data' }],
      [[{ topic: 'sleep' }], { topic: 'sleep', intent: 'data' }],
      [[{ topic: 'steps', periods: ['month'] }], { topic: 'steps', period: 'today', intent: 'view' }],
      [[{ topic: 'sleep', periods: ['month'] }], { topic: 'sleep', period: 'week', intent: 'view' }],
      [[{ topic: 'sleep', periods: ['month'] }], { topic: 'sleep', period: 'week', intent: 'data' }],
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

  it('keeps 15-minute minimum with explicit label for unspecified personal free slots and rejects sub-15, partial, missing/wrong timeZone, and unavailable data with zero dispatch', async () => {
    // 1. Unspecified durationMinutes enforces 15-minute minimum and returns explicit personal-calendar + minimum-length label.
    const freeSlotsSpy = vi.fn(async () => ({
      timeZone: 'Europe/Copenhagen',
      durationMinutes: 15,
      slots: [{
        start: '2026-04-19T09:00:00.000Z',
        end: '2026-04-19T09:30:00.000Z',
        startLocal: '2026-04-19 11:00',
        endLocal: '2026-04-19 11:30',
      }],
      truncated: false,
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
    expect(sub15Harness.otherSent).toHaveLength(0);

    // 3. Partial, truncated, missing/wrong timeZone, and unavailable upstream data fail closed with zero dispatch, zero retries, and zero substitute.
    for (const [label, toolImpl] of [
      [
        'partial',
        vi.fn(async () => ({
          timeZone: 'Europe/Copenhagen',
          durationMinutes: 15,
          partial: true,
          truncated: false,
          slots: [{ start: '2026-04-19T09:00:00.000Z', end: '2026-04-19T10:00:00.000Z' }],
        })),
      ],
      [
        'truncated',
        vi.fn(async () => ({
          timeZone: 'Europe/Copenhagen',
          durationMinutes: 15,
          truncated: true,
          slots: [{ start: '2026-04-19T09:00:00.000Z', end: '2026-04-19T10:00:00.000Z' }],
        })),
      ],
      [
        'missing-timeZone',
        vi.fn(async () => ({
          durationMinutes: 15,
          truncated: false,
          slots: [{ start: '2026-04-19T09:00:00.000Z', end: '2026-04-19T10:00:00.000Z' }],
        })),
      ],
      [
        'wrong-timeZone',
        vi.fn(async () => ({
          timeZone: 'America/New_York',
          durationMinutes: 15,
          truncated: false,
          slots: [{ start: '2026-04-19T09:00:00.000Z', end: '2026-04-19T10:00:00.000Z' }],
        })),
      ],
      [
        'upstream-failure',
        vi.fn(async () => { throw new ToolFailure('Calendar backend unreachable.'); }),
      ],
    ] as const) {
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
      ), label).rejects.toSatisfy((error: unknown) =>
        error instanceof WindowsShowDataError && error.code === 'upstream_unavailable',
      );
      expect(toolImpl, label).toHaveBeenCalledTimes(1);
      expect(failHarness.sent, label).toHaveLength(0);
      expect(failHarness.otherSent, label).toHaveLength(0);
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
        id: '11111111-1111-4111-8111-111111111101',
        sessionType: 'chest_triceps_core',
        muscleGroups: ['Chest', 'Triceps', 'Core'],
        title: null,
        startedAt: '2026-04-18T10:00:00.000Z',
        durationMinutes: 55,
        note: null,
        deletedAt: null,
        updatedAt: '2026-04-18T11:00:00.000Z',
        revision: 1,
        vault: 'synced',
      }],
      limited: false,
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
    expect(trainingSpy).toHaveBeenCalledTimes(1);
    expect(trainingHarness.sent).toHaveLength(1);
    expect(trainingResult.receipt).toMatchObject({ applied: true, topic: 'training', period: 'week' });
    expect(trainingResult.answer).toContain('1 Chest manual training session');
    expect(trainingResult.answer).toContain('2026-04-18');
    expect(trainingResult.answer).toContain('total 55 min');
    const trainingWire = (trainingHarness.sent[0]!.data as { command: Record<string, unknown> }).command;
    expect(trainingWire).toEqual({
      commandId: 'cmd-train-muscle',
      operation: 'show-data',
      topic: 'training',
      period: 'week',
      muscle: 'Chest',
    });
    expect(isWorkspaceCommand(trainingWire)).toBe(true);

    // Malformed upstream gym_sessions entry (legacy gymDay without ISO startedAt) fails closed with zero dispatch.
    const malformedTrainingSpy = vi.fn(async () => ({
      items: [{
        id: '11111111-1111-4111-8111-111111111199',
        gymDay: '2026-04-18',
        muscleGroups: ['Chest'],
        durationMinutes: 55,
        deletedAt: null,
      }],
      limited: false,
    }));
    const malformedTrainingHarness = createCrossModuleHarness({
      snapshot: liveSnapshot,
      tools: [makeTool('gym_sessions', malformedTrainingSpy)],
    });
    await expect(windowsTurn.run(malformedTrainingHarness.origin, () =>
      resolveAndDispatchWindowsShowData(
        malformedTrainingHarness.request,
        { topic: 'training', period: 'week', muscle: 'chest', intent: 'data' },
        new AbortController().signal,
        { timeZone: 'Europe/Copenhagen' },
      ),
    )).rejects.toSatisfy((error: unknown) =>
      error instanceof WindowsShowDataError &&
      error.code === 'upstream_unavailable' &&
      /startedAt/i.test(error.message),
    );
    expect(malformedTrainingSpy).toHaveBeenCalledTimes(1);
    expect(malformedTrainingHarness.sent).toHaveLength(0);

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

  describe('real calendar_find_free_slots -> resolver -> adapter -> broker integration (#2563)', () => {
    const ownedCalendars = [
      { id: 'fixture.owner@gmail.com', primary: true, accessRole: 'owner' },
      { id: 'fixture@group.calendar.google.com', dataOwner: 'fixture.owner@gmail.com', accessRole: 'reader' },
      { id: 'work@example.test', accessRole: 'owner' },
    ];

    function makeRealGoogleTools(options: {
      readonly now: () => Date;
      readonly timeZone?: string;
      readonly primaryEvents?: readonly Record<string, unknown>[];
      readonly secondaryEvents?: readonly Record<string, unknown>[];
      readonly calendarProviders?: readonly CalendarProvider[];
      readonly failPath?: (path: string) => GoogleApiError | undefined;
    }) {
      const requestedPaths: string[] = [];
      const requestedQueries: Array<{
        readonly path: string;
        readonly timeMin: string | null;
        readonly timeMax: string | null;
      }> = [];
      const googleClient: GoogleApiClient = {
        calendarProviders: options.calendarProviders ? [...options.calendarProviders] : [],
        async request(_api, path, { signal }) {
          signal?.throwIfAborted();
          const [basePath, rawQuery = ''] = path.split('?');
          const params = new URLSearchParams(rawQuery);
          requestedPaths.push(basePath!);
          requestedQueries.push({
            path: basePath!,
            timeMin: params.get('timeMin'),
            timeMax: params.get('timeMax'),
          });
          const failure = options.failPath?.(basePath!);
          if (failure) throw failure;
          if (basePath === '/users/me/calendarList') {
            return { items: ownedCalendars };
          }
          if (basePath === '/calendars/primary/events') {
            return { items: options.primaryEvents ? [...options.primaryEvents] : [] };
          }
          if (basePath === '/calendars/fixture%40group.calendar.google.com/events') {
            return { items: options.secondaryEvents ? [...options.secondaryEvents] : [] };
          }
          throw new GoogleApiError('not-found', 404);
        },
      };
      const googleModule = createGoogleModule(googleClient, {
        timeZone: options.timeZone ?? 'Europe/Copenhagen',
        now: options.now,
      });
      return {
        tools: googleModule.tools,
        requestedPaths,
        requestedQueries,
      };
    }

    it('fails closed with zero dispatch and no ordinary-day substitution when a configured personal calendar is unreadable or truncated, while preserving legacy reads', async () => {
      const fixedNow = Date.parse('2026-04-19T08:00:00.000Z');
      const primaryEvent = {
        id: 'evt-1',
        summary: 'Morning walk',
        start: { dateTime: '2026-04-19T09:00:00+02:00' },
        end: { dateTime: '2026-04-19T10:00:00+02:00' },
      };

      // 1. Secondary configured personal calendar fails (503) -> explicit upstream failure, zero dispatch, no substitution.
      const unreadableSecondary = makeRealGoogleTools({
        now: () => new Date(fixedNow),
        primaryEvents: [primaryEvent],
        failPath: (path) =>
          path === '/calendars/fixture%40group.calendar.google.com/events'
            ? new GoogleApiError('unavailable', 503)
            : undefined,
      });
      const secondaryHarness = createCrossModuleHarness({
        initialNowMs: fixedNow,
        tools: unreadableSecondary.tools,
      });
      await expect(windowsTurn.run(secondaryHarness.origin, () =>
        resolveAndDispatchWindowsShowData(
          secondaryHarness.request,
          { topic: 'calendar', period: 'today', filter: 'free', durationMinutes: 30 },
          new AbortController().signal,
          { timeZone: 'Europe/Copenhagen' },
        ),
      )).rejects.toSatisfy((error: unknown) =>
        error instanceof WindowsShowDataError && error.code === 'upstream_unavailable',
      );
      expect(secondaryHarness.sent).toHaveLength(0);
      expect(secondaryHarness.otherSent).toHaveLength(0);

      // 1b. Shared calendarDiscovery with /users/me/calendarList 403: legacy agenda succeeds with primary only
      //     and caches the degraded discovery result; strict free-slot reuses that cached degraded discovery
      //     (no second /users/me/calendarList call) and rejects upstream_unavailable with zero dispatch or answer.
      const list403Setup = makeRealGoogleTools({
        now: () => new Date(fixedNow),
        primaryEvents: [primaryEvent],
        failPath: (path) =>
          path === '/users/me/calendarList'
            ? new GoogleApiError('forbidden', 403)
            : undefined,
      });
      const list403Harness = createCrossModuleHarness({
        initialNowMs: fixedNow,
        tools: list403Setup.tools,
      });
      const list403AgendaTool = list403Setup.tools.find((tool) => tool.name === 'calendar_today_agenda')!;
      await calendarDiscovery.run({}, async () => {
        const legacyAgenda = await list403AgendaTool.execute({}, list403Harness.request, new AbortController().signal) as {
          events: Array<{ id: string }>;
        };
        expect(legacyAgenda.events.map((item) => item.id)).toContain('evt-1');
        expect(list403Setup.requestedPaths).toContain('/calendars/primary/events');
        expect(list403Setup.requestedPaths).not.toContain('/calendars/fixture%40group.calendar.google.com/events');
        expect(list403Setup.requestedPaths.filter((path) => path === '/users/me/calendarList')).toHaveLength(1);

        let returnedValue: unknown;
        await expect(windowsTurn.run(list403Harness.origin, async () => {
          returnedValue = await resolveAndDispatchWindowsShowData(
            list403Harness.request,
            { topic: 'calendar', period: 'today', filter: 'free', durationMinutes: 30 },
            new AbortController().signal,
            { timeZone: 'Europe/Copenhagen' },
          );
          return returnedValue;
        })).rejects.toSatisfy((error: unknown) =>
          error instanceof WindowsShowDataError && error.code === 'upstream_unavailable',
        );
        expect(returnedValue).toBeUndefined();
        // Strict free-slot consumed the cached degraded discovery result instead of re-querying calendarList.
        expect(list403Setup.requestedPaths.filter((path) => path === '/users/me/calendarList')).toHaveLength(1);
      });
      expect(list403Harness.sent).toHaveLength(0);
      expect(list403Harness.otherSent).toHaveLength(0);

      // 1c. Secondary calendar returning 403 or 404: best-effort legacy agenda skips it and returns primary events,
      //     while strict free-slot rejects upstream_unavailable with zero dispatch to either client.
      for (const [kind, status] of [['forbidden', 403], ['not-found', 404]] as const) {
        const staleSecondarySetup = makeRealGoogleTools({
          now: () => new Date(fixedNow),
          primaryEvents: [primaryEvent],
          failPath: (path) =>
            path === '/calendars/fixture%40group.calendar.google.com/events'
              ? new GoogleApiError(kind, status)
              : undefined,
        });
        const staleSecondaryHarness = createCrossModuleHarness({
          initialNowMs: fixedNow,
          tools: staleSecondarySetup.tools,
        });
        const staleAgendaTool = staleSecondarySetup.tools.find((tool) => tool.name === 'calendar_today_agenda')!;
        const legacyAgenda = await staleAgendaTool.execute({}, staleSecondaryHarness.request, new AbortController().signal) as {
          events: Array<{ id: string }>;
        };
        expect(legacyAgenda.events.map((item) => item.id), `${kind}-${status}`).toContain('evt-1');

        await expect(windowsTurn.run(staleSecondaryHarness.origin, () =>
          resolveAndDispatchWindowsShowData(
            staleSecondaryHarness.request,
            { topic: 'calendar', period: 'today', filter: 'free', durationMinutes: 30 },
            new AbortController().signal,
            { timeZone: 'Europe/Copenhagen' },
          ),
        ), `${kind}-${status}`).rejects.toSatisfy((error: unknown) =>
          error instanceof WindowsShowDataError && error.code === 'upstream_unavailable',
        );
        expect(staleSecondaryHarness.sent, `${kind}-${status}`).toHaveLength(0);
        expect(staleSecondaryHarness.otherSent, `${kind}-${status}`).toHaveLength(0);
      }

      // 2. Best-effort external personal calendar provider fails discovery -> free-slot show-data fails closed with
      //    zero dispatch even inside a shared calendarDiscovery scope, while legacy calendar_today_agenda still works.
      const failingProvider: CalendarProvider = {
        bestEffort: true,
        discover: async () => { throw new Error('Optional personal provider unavailable'); },
      };
      const providerOutage = makeRealGoogleTools({
        now: () => new Date(fixedNow),
        primaryEvents: [primaryEvent],
        calendarProviders: [failingProvider],
      });
      const providerHarness = createCrossModuleHarness({
        initialNowMs: fixedNow,
        tools: providerOutage.tools,
      });
      const agendaTool = providerOutage.tools.find((tool) => tool.name === 'calendar_today_agenda')!;
      await calendarDiscovery.run({}, async () => {
        const legacyAgenda = await agendaTool.execute({}, providerHarness.request, new AbortController().signal) as {
          events: Array<{ id: string }>;
        };
        expect(legacyAgenda.events.map((item) => item.id)).toContain('evt-1');

        await expect(windowsTurn.run(providerHarness.origin, () =>
          resolveAndDispatchWindowsShowData(
            providerHarness.request,
            { topic: 'calendar', period: 'today', filter: 'free', durationMinutes: 30 },
            new AbortController().signal,
            { timeZone: 'Europe/Copenhagen' },
          ),
        )).rejects.toSatisfy((error: unknown) =>
          error instanceof WindowsShowDataError && error.code === 'upstream_unavailable',
        );
      });
      expect(providerHarness.sent).toHaveLength(0);
      expect(providerHarness.otherSent).toHaveLength(0);

      // 3. Connected personal provider returns a truncated range -> explicit failure, zero dispatch, no substitution.
      const truncatedProvider: CalendarProvider = {
        bestEffort: true,
        discover: async () => ({
          state: 'connected',
          calendars: () => [{
            key: 'icloud:personal',
            range: async () => ({ events: [], incomplete: false, truncated: true }),
            exact: async () => undefined,
          }],
        }),
      };
      const truncatedSetup = makeRealGoogleTools({
        now: () => new Date(fixedNow),
        primaryEvents: [primaryEvent],
        calendarProviders: [truncatedProvider],
      });
      const truncatedHarness = createCrossModuleHarness({
        initialNowMs: fixedNow,
        tools: truncatedSetup.tools,
      });
      await expect(windowsTurn.run(truncatedHarness.origin, () =>
        resolveAndDispatchWindowsShowData(
          truncatedHarness.request,
          { topic: 'calendar', period: 'today', filter: 'free', durationMinutes: 30 },
          new AbortController().signal,
          { timeZone: 'Europe/Copenhagen' },
        ),
      )).rejects.toSatisfy((error: unknown) =>
        error instanceof WindowsShowDataError && error.code === 'upstream_unavailable',
      );
      expect(truncatedHarness.sent).toHaveLength(0);
      expect(truncatedHarness.otherSent).toHaveLength(0);
    });

    it('dispatches verified show-data commands for genuinely complete empty, fully busy, and DST transition days', async () => {
      const assertCompleteDayDispatch = (params: {
        readonly label: string;
        readonly harness: ReturnType<typeof createCrossModuleHarness>;
        readonly google: ReturnType<typeof makeRealGoogleTools>;
        readonly ackResults: ReadonlyArray<{ readonly commandId: string; readonly status: string }>;
        readonly commandId: string;
        readonly expectedStart: string;
        readonly expectedEnd: string;
        readonly expectedHours: 23 | 24 | 25;
      }) => {
        expect(Date.parse(params.expectedEnd) - Date.parse(params.expectedStart), params.label)
          .toBe(params.expectedHours * 3_600_000);
        expect(params.harness.sent, params.label).toHaveLength(1);
        expect(params.harness.sent[0]!.event, params.label).toBe('workspace-command');
        expect(params.ackResults, params.label).toEqual([
          { commandId: params.commandId, status: 'accepted' },
        ]);
        expect(params.harness.otherSent, params.label).toHaveLength(0);
        expect(params.google.requestedPaths.some((path) => path.includes('work%40')), params.label).toBe(false);
        const expectedWindow = { timeMin: params.expectedStart, timeMax: params.expectedEnd };
        expect(params.google.requestedQueries, params.label).toContainEqual({
          path: '/calendars/primary/events',
          ...expectedWindow,
        });
        expect(params.google.requestedQueries, params.label).toContainEqual({
          path: '/calendars/fixture%40group.calendar.google.com/events',
          ...expectedWindow,
        });
      };

      // 1. Genuinely complete calendar with 0 free slots (fully busy across primary + secondary personal calendars).
      const busyNow = Date.parse('2026-04-19T08:00:00.000Z');
      const busyGoogle = makeRealGoogleTools({
        now: () => new Date(busyNow),
        primaryEvents: [{
          id: 'busy-morning',
          summary: 'Morning block',
          start: { dateTime: '2026-04-19T00:00:00+02:00' },
          end: { dateTime: '2026-04-19T13:00:00+02:00' },
        }],
        secondaryEvents: [{
          id: 'busy-afternoon',
          summary: 'Afternoon block',
          start: { dateTime: '2026-04-19T12:45:00+02:00' },
          end: { dateTime: '2026-04-20T00:00:00+02:00' },
        }],
        calendarProviders: [{ bestEffort: true, discover: async () => ({ state: 'not_connected' }) }],
      });
      const busyAckResults: Array<{ readonly commandId: string; readonly status: string }> = [];
      const busyHarness = createCrossModuleHarness({
        initialNowMs: busyNow,
        tools: busyGoogle.tools,
        autoAck: (broker, sessionId, commandId) => {
          const ack = broker.acknowledge(OWNER_ID, sessionId, commandId, true, undefined, undefined, undefined, undefined, WINDOWS_CLIENT_ID);
          busyAckResults.push({ commandId, status: ack.status });
        },
      });
      const busyResult = await windowsTurn.run(busyHarness.origin, () =>
        resolveAndDispatchWindowsShowData(
          busyHarness.request,
          { topic: 'calendar', period: 'today', filter: 'free', durationMinutes: 30 },
          new AbortController().signal,
          { timeZone: 'Europe/Copenhagen', createCommandId: () => 'cmd-real-busy-0' },
        ),
      );
      expect(busyResult.receipt).toEqual({
        applied: true,
        commandId: 'cmd-real-busy-0',
        ownerId: OWNER_ID,
        clientId: WINDOWS_CLIENT_ID,
        operation: 'show-data',
        topic: 'calendar',
        period: 'today',
        filter: 'free',
        sessionId: busyHarness.conn.sessionId,
        commandDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      expect(busyResult.answer).toContain('No free periods of at least 30 minutes');
      expect(busyResult.answer).toContain('Work calendar is not included.');
      assertCompleteDayDispatch({
        label: 'busy-day',
        harness: busyHarness,
        google: busyGoogle,
        ackResults: busyAckResults,
        commandId: 'cmd-real-busy-0',
        expectedStart: '2026-04-18T22:00:00.000Z',
        expectedEnd: '2026-04-19T22:00:00.000Z',
        expectedHours: 24,
      });
      const busyWire = (busyHarness.sent[0]!.data as { command: Record<string, unknown> }).command;
      expect(isWorkspaceCommand(busyWire)).toBe(true);
      expect(busyWire).toMatchObject({
        commandId: 'cmd-real-busy-0',
        operation: 'show-data',
        topic: 'calendar',
        period: 'today',
        filter: 'free',
        availability: {
          timeZone: 'Europe/Copenhagen',
          start: '2026-04-18T22:00:00.000Z',
          end: '2026-04-19T22:00:00.000Z',
          minimumMinutes: 30,
          slots: [],
        },
      });

      // 2. Genuinely complete empty personal calendar -> full-day verified free slot.
      const emptyGoogle = makeRealGoogleTools({
        now: () => new Date(busyNow),
        calendarProviders: [{ bestEffort: true, discover: async () => ({ state: 'not_connected' }) }],
      });
      const emptyAckResults: Array<{ readonly commandId: string; readonly status: string }> = [];
      const emptyHarness = createCrossModuleHarness({
        initialNowMs: busyNow,
        tools: emptyGoogle.tools,
        autoAck: (broker, sessionId, commandId) => {
          const ack = broker.acknowledge(OWNER_ID, sessionId, commandId, true, undefined, undefined, undefined, undefined, WINDOWS_CLIENT_ID);
          emptyAckResults.push({ commandId, status: ack.status });
        },
      });
      const emptyResult = await windowsTurn.run(emptyHarness.origin, () =>
        resolveAndDispatchWindowsShowData(
          emptyHarness.request,
          { topic: 'calendar', period: 'today', filter: 'free', durationMinutes: 60 },
          new AbortController().signal,
          { timeZone: 'Europe/Copenhagen', createCommandId: () => 'cmd-real-empty-day' },
        ),
      );
      expect(emptyResult.receipt.applied).toBe(true);
      expect(emptyResult.answer).toContain('00:00–24:00');
      assertCompleteDayDispatch({
        label: 'empty-day',
        harness: emptyHarness,
        google: emptyGoogle,
        ackResults: emptyAckResults,
        commandId: 'cmd-real-empty-day',
        expectedStart: '2026-04-18T22:00:00.000Z',
        expectedEnd: '2026-04-19T22:00:00.000Z',
        expectedHours: 24,
      });
      const emptyWire = (emptyHarness.sent[0]!.data as { command: Record<string, unknown> }).command;
      expect(isWorkspaceCommand(emptyWire)).toBe(true);
      expect(emptyWire).toMatchObject({
        availability: {
          timeZone: 'Europe/Copenhagen',
          start: '2026-04-18T22:00:00.000Z',
          end: '2026-04-19T22:00:00.000Z',
          minimumMinutes: 60,
          slots: [{
            start: '2026-04-18T22:00:00.000Z',
            end: '2026-04-19T22:00:00.000Z',
          }],
        },
      });

      // 3. DST spring-forward (Europe/Copenhagen 2026-03-29: 23-hour day 2026-03-28T23:00Z..2026-03-29T22:00Z).
      const springNow = Date.parse('2026-03-29T07:00:00.000Z');
      const springGoogle = makeRealGoogleTools({
        now: () => new Date(springNow),
        primaryEvents: [{
          id: 'spring-event',
          summary: 'Brunch',
          start: { dateTime: '2026-03-29T10:00:00+02:00' },
          end: { dateTime: '2026-03-29T12:00:00+02:00' },
        }],
      });
      const springAckResults: Array<{ readonly commandId: string; readonly status: string }> = [];
      const springHarness = createCrossModuleHarness({
        initialNowMs: springNow,
        tools: springGoogle.tools,
        autoAck: (broker, sessionId, commandId) => {
          const ack = broker.acknowledge(OWNER_ID, sessionId, commandId, true, undefined, undefined, undefined, undefined, WINDOWS_CLIENT_ID);
          springAckResults.push({ commandId, status: ack.status });
        },
      });
      const springResult = await windowsTurn.run(springHarness.origin, () =>
        resolveAndDispatchWindowsShowData(
          springHarness.request,
          { topic: 'calendar', period: 'today', filter: 'free', durationMinutes: 60 },
          new AbortController().signal,
          { timeZone: 'Europe/Copenhagen', createCommandId: () => 'cmd-real-dst-spring' },
        ),
      );
      expect(springResult.receipt.applied).toBe(true);
      expect(springResult.answer).toContain('00:00–10:00, 12:00–24:00');
      assertCompleteDayDispatch({
        label: 'spring-23h-day',
        harness: springHarness,
        google: springGoogle,
        ackResults: springAckResults,
        commandId: 'cmd-real-dst-spring',
        expectedStart: '2026-03-28T23:00:00.000Z',
        expectedEnd: '2026-03-29T22:00:00.000Z',
        expectedHours: 23,
      });
      const springWire = (springHarness.sent[0]!.data as { command: Record<string, unknown> }).command;
      expect(isWorkspaceCommand(springWire)).toBe(true);
      expect(springWire).toMatchObject({
        availability: {
          timeZone: 'Europe/Copenhagen',
          start: '2026-03-28T23:00:00.000Z',
          end: '2026-03-29T22:00:00.000Z',
          minimumMinutes: 60,
          slots: [
            { start: '2026-03-28T23:00:00.000Z', end: '2026-03-29T08:00:00.000Z' },
            { start: '2026-03-29T10:00:00.000Z', end: '2026-03-29T22:00:00.000Z' },
          ],
        },
      });

      // 4. DST fall-back (Europe/Copenhagen 2026-10-25: 25-hour day 2026-10-24T22:00Z..2026-10-25T23:00Z).
      const fallNow = Date.parse('2026-10-25T07:00:00.000Z');
      const fallGoogle = makeRealGoogleTools({
        now: () => new Date(fallNow),
        secondaryEvents: [{
          id: 'fall-event',
          summary: 'Family lunch',
          start: { dateTime: '2026-10-25T09:00:00+01:00' },
          end: { dateTime: '2026-10-25T11:00:00+01:00' },
        }],
      });
      const fallAckResults: Array<{ readonly commandId: string; readonly status: string }> = [];
      const fallHarness = createCrossModuleHarness({
        initialNowMs: fallNow,
        tools: fallGoogle.tools,
        autoAck: (broker, sessionId, commandId) => {
          const ack = broker.acknowledge(OWNER_ID, sessionId, commandId, true, undefined, undefined, undefined, undefined, WINDOWS_CLIENT_ID);
          fallAckResults.push({ commandId, status: ack.status });
        },
      });
      const fallResult = await windowsTurn.run(fallHarness.origin, () =>
        resolveAndDispatchWindowsShowData(
          fallHarness.request,
          { topic: 'calendar', period: 'today', filter: 'free', durationMinutes: 60 },
          new AbortController().signal,
          { timeZone: 'Europe/Copenhagen', createCommandId: () => 'cmd-real-dst-fall' },
        ),
      );
      expect(fallResult.receipt.applied).toBe(true);
      expect(fallResult.answer).toContain('00:00–09:00, 11:00–24:00');
      assertCompleteDayDispatch({
        label: 'autumn-25h-day',
        harness: fallHarness,
        google: fallGoogle,
        ackResults: fallAckResults,
        commandId: 'cmd-real-dst-fall',
        expectedStart: '2026-10-24T22:00:00.000Z',
        expectedEnd: '2026-10-25T23:00:00.000Z',
        expectedHours: 25,
      });
      const fallWire = (fallHarness.sent[0]!.data as { command: Record<string, unknown> }).command;
      expect(isWorkspaceCommand(fallWire)).toBe(true);
      expect(fallWire).toMatchObject({
        availability: {
          timeZone: 'Europe/Copenhagen',
          start: '2026-10-24T22:00:00.000Z',
          end: '2026-10-25T23:00:00.000Z',
          minimumMinutes: 60,
          slots: [
            { start: '2026-10-24T22:00:00.000Z', end: '2026-10-25T08:00:00.000Z' },
            { start: '2026-10-25T10:00:00.000Z', end: '2026-10-25T23:00:00.000Z' },
          ],
        },
      });
    });
  });

  describe('domain correctness integration (history-backed yesterday note, incomplete data, timezone, abort, missing owner)', () => {
    it('resolves yesterday note from authoritative vaultNoteHistory without sync-time substitution and refuses incomplete, missing, unauthorized, or model-supplied paths with zero dispatch', async () => {
      const fixedNow = Date.parse('2026-04-19T09:00:00.000Z');
      // 1. Unique history-backed note from yesterday (Europe/Copenhagen 2026-04-18 = 2026-04-17T22:00Z..2026-04-18T22:00Z).
      const editedNotesSpy = vi.fn(async (_req: FastifyRequest, startUtc: Date, endUtcExclusive: Date) => {
        expect(startUtc.toISOString()).toBe('2026-04-17T22:00:00.000Z');
        expect(endUtcExclusive.toISOString()).toBe('2026-04-18T22:00:00.000Z');
        return {
          complete: true as const,
          notes: [{ path: 'Personal/Journal/2026-04-18.md', title: '2026-04-18' }],
        };
      });
      const vaultSearchSpy = vi.fn(async () => ({ items: [] }));
      const okHarness = createCrossModuleHarness({
        initialNowMs: fixedNow,
        vaultNoteHistory: { editedNotesInRange: editedNotesSpy },
        tools: [makeTool('vault_search', vaultSearchSpy)],
        autoAck: (broker, sessionId, commandId) => {
          broker.acknowledge(OWNER_ID, sessionId, commandId, true, undefined, undefined, undefined, undefined, WINDOWS_CLIENT_ID);
        },
      });

      const okResult = await windowsTurn.run(okHarness.origin, () =>
        resolveAndDispatchWindowsShowData(
          okHarness.request,
          { topic: 'note', period: 'yesterday', intent: 'view' },
          new AbortController().signal,
          { timeZone: 'Europe/Copenhagen', createCommandId: () => 'cmd-yesterday-history-1' },
        ),
      );
      expect(editedNotesSpy).toHaveBeenCalledTimes(1);
      expect(okHarness.injectSpy).not.toHaveBeenCalled();
      expect(vaultSearchSpy).not.toHaveBeenCalled();
      expect(okResult.receipt.applied).toBe(true);
      const wireCmd = (okHarness.sent[0]!.data as { command: Record<string, unknown> }).command;
      expect(isWorkspaceCommand(wireCmd)).toBe(true);
      expect(wireCmd).toEqual({
        commandId: 'cmd-yesterday-history-1',
        operation: 'show-data',
        topic: 'note',
        notePath: 'Personal/Journal/2026-04-18.md',
      });

      // 2. Incomplete commit history fails closed with zero dispatch and zero /notes sync-time fallback.
      const incompleteHarness = createCrossModuleHarness({
        initialNowMs: fixedNow,
        vaultNoteHistory: {
          editedNotesInRange: vi.fn(async () => ({
            complete: false as const,
            reason: 'history_page_limit_exceeded' as const,
          })),
        },
        inject: () => ({
          statusCode: 200,
          body: { notes: [{ path: 'Personal/WrongSyncFallback.md', title: 'Wrong', updatedAt: '2026-04-18T12:00:00.000Z' }], hasMore: false },
        }),
      });
      await expect(windowsTurn.run(incompleteHarness.origin, () =>
        resolveAndDispatchWindowsShowData(
          incompleteHarness.request,
          { topic: 'note', period: 'yesterday', intent: 'view' },
          new AbortController().signal,
          { timeZone: 'Europe/Copenhagen' },
        ),
      )).rejects.toSatisfy((error: unknown) =>
        error instanceof WindowsShowDataError && error.code === 'upstream_unavailable',
      );
      expect(incompleteHarness.injectSpy).not.toHaveBeenCalled();
      expect(incompleteHarness.sent).toHaveLength(0);

      // 2b. Malformed or legacy-shaped history payloads fail closed before note selection with zero dispatch.
      for (const [label, malformedPayload] of [
        ['null-notes', { complete: true, notes: null }],
        ['legacy-status-ok', { status: 'ok', notes: [{ path: 'Personal/Journal/2026-04-18.md', title: '2026-04-18' }] }],
      ] as const) {
        const malformedHarness = createCrossModuleHarness({
          initialNowMs: fixedNow,
          vaultNoteHistory: {
            editedNotesInRange: vi.fn(async () => malformedPayload as unknown as Awaited<ReturnType<VaultNoteHistoryReader['editedNotesInRange']>>),
          },
          inject: () => ({
            statusCode: 200,
            body: { notes: [{ path: 'Personal/WrongSyncFallback.md', title: 'Wrong', updatedAt: '2026-04-18T12:00:00.000Z' }], hasMore: false },
          }),
        });
        await expect(windowsTurn.run(malformedHarness.origin, () =>
          resolveAndDispatchWindowsShowData(
            malformedHarness.request,
            { topic: 'note', period: 'yesterday', intent: 'view' },
            new AbortController().signal,
            { timeZone: 'Europe/Copenhagen' },
          ),
        ), label).rejects.toSatisfy((error: unknown) =>
          error instanceof WindowsShowDataError && error.code === 'upstream_unavailable',
        );
        expect(malformedHarness.injectSpy, label).not.toHaveBeenCalled();
        expect(malformedHarness.sent, label).toHaveLength(0);
      }

      // 3. Missing vaultNoteHistory service fails closed with zero dispatch and zero /notes fallback.
      const missingHistoryHarness = createCrossModuleHarness({ initialNowMs: fixedNow });
      await expect(windowsTurn.run(missingHistoryHarness.origin, () =>
        resolveAndDispatchWindowsShowData(
          missingHistoryHarness.request,
          { topic: 'note', period: 'yesterday', intent: 'view' },
          new AbortController().signal,
          { timeZone: 'Europe/Copenhagen' },
        ),
      )).rejects.toSatisfy((error: unknown) =>
        error instanceof WindowsShowDataError && error.code === 'capability_unavailable',
      );
      expect(missingHistoryHarness.injectSpy).not.toHaveBeenCalled();
      expect(missingHistoryHarness.sent).toHaveLength(0);

      // 4. VaultHistoryAuthorizationError maps to unauthorized with zero dispatch.
      const deniedHistoryHarness = createCrossModuleHarness({
        initialNowMs: fixedNow,
        vaultNoteHistory: {
          editedNotesInRange: vi.fn(async () => {
            throw new VaultHistoryAuthorizationError();
          }),
        },
      });
      await expect(windowsTurn.run(deniedHistoryHarness.origin, () =>
        resolveAndDispatchWindowsShowData(
          deniedHistoryHarness.request,
          { topic: 'note', period: 'yesterday', intent: 'view' },
          new AbortController().signal,
          { timeZone: 'Europe/Copenhagen' },
        ),
      )).rejects.toSatisfy((error: unknown) =>
        error instanceof WindowsShowDataError && error.code === 'unauthorized',
      );
      expect(deniedHistoryHarness.sent).toHaveLength(0);

      // 5. Model-supplied notePath alongside period:'yesterday' is rejected before any history call or dispatch.
      const guardSpy = vi.fn(async () => ({ complete: true as const, notes: [] }));
      const forgedPathHarness = createCrossModuleHarness({
        initialNowMs: fixedNow,
        vaultNoteHistory: { editedNotesInRange: guardSpy },
      });
      await expect(windowsTurn.run(forgedPathHarness.origin, () =>
        resolveAndDispatchWindowsShowData(
          forgedPathHarness.request,
          { topic: 'note', period: 'yesterday', notePath: 'Personal/Forged.md' } as never,
          new AbortController().signal,
          { timeZone: 'Europe/Copenhagen' },
        ),
      )).rejects.toSatisfy((error: unknown) =>
        error instanceof WindowsShowDataError && error.code === 'invalid_request',
      );
      expect(guardSpy).not.toHaveBeenCalled();
      expect(forgedPathHarness.sent).toHaveLength(0);
    });

    it('handles health_query multi-page pagination and refuses incomplete health coverage, defensive truncated-empty calendar events, and mismatched calendar timezone before dispatch', async () => {
      const fixedNow = Date.parse('2026-04-19T08:00:00.000Z');

      // 0. Real health_query multi-page pagination (status:'partial', hasMore:true, next cursor -> final page hasMore:false, next:null)
      //    sums across pages and dispatches one command only to the originating client.
      const seenCursors: Array<unknown> = [];
      const paginatedHealthSpy = vi.fn(async (rawArgs: unknown) => {
        const args = rawArgs as Record<string, unknown>;
        seenCursors.push(args.cursor ?? null);
        if (!args.cursor) {
          return makeHealthQueryPayload(
            [
              { metric_date: '2026-04-13', value: 4100 },
              { metric_date: '2026-04-14', value: 5200 },
            ],
            { next: { metric_date: '2026-04-14', row_id: 2 } },
          );
        }
        return makeHealthQueryPayload([{ metric_date: '2026-04-15', value: 3300 }]);
      });
      const paginatedHarness = createCrossModuleHarness({
        initialNowMs: fixedNow,
        tools: [makeTool('health_query', paginatedHealthSpy)],
        autoAck: (broker, sessionId, commandId) => {
          broker.acknowledge(OWNER_ID, sessionId, commandId, true, undefined, undefined, undefined, undefined, WINDOWS_CLIENT_ID);
        },
      });
      const paginatedRes = await windowsTurn.run(paginatedHarness.origin, () =>
        resolveAndDispatchWindowsShowData(
          paginatedHarness.request,
          { topic: 'steps', period: 'week', intent: 'data' },
          new AbortController().signal,
          { timeZone: 'Europe/Copenhagen', createCommandId: () => 'cmd-health-paged-1' },
        ),
      );
      expect(paginatedHealthSpy).toHaveBeenCalledTimes(2);
      expect(seenCursors).toEqual([null, { metric_date: '2026-04-14', row_id: 2 }]);
      expect(paginatedRes.receipt.applied).toBe(true);
      expect(paginatedRes.answer).toContain('12,600');
      expect(paginatedRes.answer).toContain('3 days');
      expect(paginatedHarness.sent).toHaveLength(1);
      expect(paginatedHarness.otherSent).toHaveLength(0);

      // 1. Health partial coverage without continuation cursor & detailMetricsTruncated (real HealthQueryService shape) fail closed with zero dispatch.
      for (const payload of [
        makeHealthQueryPayload([{ metric_date: '2026-04-19', value: 4200 }], { status: 'partial', next: null }),
        makeHealthQueryPayload([{ metric_date: '2026-04-19', value: 4200 }], { detailMetricsTruncated: true }),
      ]) {
        const h = createCrossModuleHarness({
          initialNowMs: fixedNow,
          tools: [makeTool('health_query', vi.fn(async () => payload))],
        });
        await expect(windowsTurn.run(h.origin, () =>
          resolveAndDispatchWindowsShowData(
            h.request,
            { topic: 'steps', period: 'today', intent: 'data' },
            new AbortController().signal,
            { timeZone: 'Europe/Copenhagen' },
          ),
        )).rejects.toSatisfy((error: unknown) =>
          error instanceof WindowsShowDataError && error.code === 'upstream_unavailable',
        );
        expect(h.sent).toHaveLength(0);
        expect(h.otherSent).toHaveLength(0);
      }

      // 2. Calendar free-slot service returning mismatched timeZone fails closed before dispatch.
      const wrongZoneHarness = createCrossModuleHarness({
        initialNowMs: fixedNow,
        tools: [makeTool('calendar_find_free_slots', vi.fn(async () => ({
          timeZone: 'UTC',
          durationMinutes: 30,
          slots: [{ start: '2026-04-19T09:00:00.000Z', end: '2026-04-19T10:00:00.000Z' }],
        })))],
      });
      await expect(windowsTurn.run(wrongZoneHarness.origin, () =>
        resolveAndDispatchWindowsShowData(
          wrongZoneHarness.request,
          { topic: 'calendar', period: 'today', filter: 'free', durationMinutes: 30 },
          new AbortController().signal,
          { timeZone: 'Europe/Copenhagen' },
        ),
      )).rejects.toSatisfy((error: unknown) =>
        error instanceof WindowsShowDataError && error.code === 'upstream_unavailable',
      );
      expect(wrongZoneHarness.sent).toHaveLength(0);

      // 3. Calendar list events uses actual eventSummary fields (subject, startLocal/endLocal, allDay) and refuses
      //    mismatched timezone or (defensive-only) truncated-empty responses before dispatch.
      const listOkHarness = createCrossModuleHarness({
        initialNowMs: fixedNow,
        tools: [makeTool('calendar_list_events', vi.fn(async () => ({
          timeZone: 'Europe/Copenhagen',
          truncated: false,
          events: [{
            id: 'evt-dentist-1',
            subject: 'Dentist appointment',
            start: '2026-04-19T08:00:00.000Z',
            end: '2026-04-19T09:00:00.000Z',
            allDay: false,
            startLocal: '2026-04-19 10:00',
            endLocal: '2026-04-19 11:00',
          }],
        })))],
        autoAck: (broker, sessionId, commandId) => {
          broker.acknowledge(OWNER_ID, sessionId, commandId, true, undefined, undefined, undefined, undefined, WINDOWS_CLIENT_ID);
        },
      });
      const listOk = await windowsTurn.run(listOkHarness.origin, () =>
        resolveAndDispatchWindowsShowData(
          listOkHarness.request,
          { topic: 'calendar', period: 'today', intent: 'data' },
          new AbortController().signal,
          { timeZone: 'Europe/Copenhagen', createCommandId: () => 'cmd-cal-subject-1' },
        ),
      );
      expect(listOk.receipt.applied).toBe(true);
      expect(listOk.answer).toContain('Dentist appointment');
      expect(listOk.answer).toContain('2026-04-19 10:00');
      expect(listOkHarness.sent).toHaveLength(1);
      expect(listOkHarness.otherSent).toHaveLength(0);

      for (const badEventsPayload of [
        // Defensive-only guard: real calendar_list_events only sets truncated:true when events.length > maxResults.
        { timeZone: 'Europe/Copenhagen', truncated: true, events: [] },
        {
          timeZone: 'UTC',
          truncated: false,
          events: [{
            id: 'evt-dentist-utc',
            subject: 'Dentist appointment',
            start: '2026-04-19T08:00:00.000Z',
            end: '2026-04-19T09:00:00.000Z',
            allDay: false,
            startLocal: '2026-04-19 08:00',
            endLocal: '2026-04-19 09:00',
          }],
        },
      ]) {
        const badEventsHarness = createCrossModuleHarness({
          initialNowMs: fixedNow,
          tools: [makeTool('calendar_list_events', vi.fn(async () => badEventsPayload))],
        });
        await expect(windowsTurn.run(badEventsHarness.origin, () =>
          resolveAndDispatchWindowsShowData(
            badEventsHarness.request,
            { topic: 'calendar', period: 'today', intent: 'data' },
            new AbortController().signal,
            { timeZone: 'Europe/Copenhagen' },
          ),
        )).rejects.toSatisfy((error: unknown) =>
          error instanceof WindowsShowDataError && error.code === 'upstream_unavailable',
        );
        expect(badEventsHarness.sent).toHaveLength(0);
        expect(badEventsHarness.otherSent).toHaveLength(0);
      }
    });

    it('stops before dispatch on pre-aborted or mid-lookup aborted signals (even when upstream ignores signal and resolves late) and rejects missing owner configuration', async () => {
      const fixedNow = Date.parse('2026-04-19T08:00:00.000Z');

      // 1. Pre-aborted signal performs zero lookup and zero dispatch with exact pre-send cancellation contract.
      const preAbortedController = new AbortController();
      preAbortedController.abort();
      const untouchedSpy = vi.fn(async () => ({ complete: true as const, notes: [] }));
      const preAbortHarness = createCrossModuleHarness({
        initialNowMs: fixedNow,
        vaultNoteHistory: { editedNotesInRange: untouchedSpy },
      });
      await expect(windowsTurn.run(preAbortHarness.origin, () =>
        resolveAndDispatchWindowsShowData(
          preAbortHarness.request,
          { topic: 'note', period: 'yesterday', intent: 'view' },
          preAbortedController.signal,
          { timeZone: 'Europe/Copenhagen' },
        ),
      )).rejects.toSatisfy((error: unknown) =>
        error instanceof WindowsV2DispatchError &&
        error.dispatchState === 'not_sent' &&
        error.dispatchReason === 'cancelled_before_send',
      );
      expect(untouchedSpy).not.toHaveBeenCalled();
      expect(preAbortHarness.sent).toHaveLength(0);
      expect(preAbortHarness.otherSent).toHaveLength(0);

      // 2. Mid-lookup abort where upstream IGNORES AbortSignal and resolves LATE:
      //    must reject immediately with exact WindowsShowDataError('aborted') and dispatch ZERO commands even after late resolution.
      const midController = new AbortController();
      let markStarted!: () => void;
      const lookupStarted = new Promise<void>((resolve) => { markStarted = resolve; });
      let resolveLate!: (value: { complete: true; notes: Array<{ path: string; title: string; editedAt: Date }> }) => void;
      const latePromise = new Promise<{ complete: true; notes: Array<{ path: string; title: string; editedAt: Date }> }>((resolve) => {
        resolveLate = resolve;
      });
      const midAbortHarness = createCrossModuleHarness({
        initialNowMs: fixedNow,
        vaultNoteHistory: {
          editedNotesInRange: vi.fn(async () => {
            markStarted();
            // Intentionally ignore AbortSignal and resolve after the caller aborts.
            return await latePromise;
          }),
        },
        autoAck: (broker, sessionId, commandId) => {
          broker.acknowledge(OWNER_ID, sessionId, commandId, true, undefined, undefined, undefined, undefined, WINDOWS_CLIENT_ID);
        },
      });
      const pendingAbort = windowsTurn.run(midAbortHarness.origin, () =>
        resolveAndDispatchWindowsShowData(
          midAbortHarness.request,
          { topic: 'note', period: 'yesterday', intent: 'view' },
          midController.signal,
          { timeZone: 'Europe/Copenhagen', createCommandId: () => 'cmd-never-sent-after-abort' },
        ),
      );
      await lookupStarted;
      midController.abort();
      await expect(pendingAbort).rejects.toSatisfy((error: unknown) =>
        error instanceof WindowsShowDataError && error.code === 'aborted',
      );
      // Now resolve the ignored upstream promise late and flush microtasks: still zero dispatch.
      resolveLate({
        complete: true,
        notes: [{ path: 'Personal/Late Note.md', title: 'Late Note', editedAt: new Date('2026-04-18T15:00:00.000Z') }],
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(midAbortHarness.sent).toHaveLength(0);
      expect(midAbortHarness.otherSent).toHaveLength(0);

      // 3. Missing owner principal, mismatched principal, and missing server.ownerObjectId fail closed before any data lookup or dispatch.
      const guardHealthSpy = vi.fn(async () =>
        makeHealthQueryPayload([{ metric_date: '2026-04-19', value: 1234 }]),
      );
      for (const harnessOpts of [
        { principal: null },
        { principal: { objectId: '99999999-9999-4999-8999-999999999999', tenantId: 'other' } },
        { ownerObjectId: null },
      ]) {
        const missingOwnerHarness = createCrossModuleHarness({
          initialNowMs: fixedNow,
          tools: [makeTool('health_query', guardHealthSpy)],
          ...harnessOpts,
        });
        await expect(windowsTurn.run(missingOwnerHarness.origin, () =>
          resolveAndDispatchWindowsShowData(
            missingOwnerHarness.request,
            { topic: 'steps', period: 'today', intent: 'data' },
            new AbortController().signal,
            { timeZone: 'Europe/Copenhagen' },
          ),
        )).rejects.toBeInstanceOf(ToolRefusal);
        expect(missingOwnerHarness.sent).toHaveLength(0);
      }
      expect(guardHealthSpy).not.toHaveBeenCalled();
    });

    it('rejects smoke, agent/wake, tool-call, invalid options.target, post-async principal/origin drift, and unconfirmed receipts (withholding answer)', async () => {
      const fixedNow = Date.parse('2026-04-19T08:00:00.000Z');
      const healthSpy = vi.fn(async () =>
        makeHealthQueryPayload([{ metric_date: '2026-04-19', value: 5100 }]),
      );

      // 1. Smoke headers, smoke route, jarvisPi, and runModelToolCall (isJarvisToolCall) all fail closed before data lookup.
      const baseHarness = createCrossModuleHarness({
        initialNowMs: fixedNow,
        tools: [makeTool('health_query', healthSpy)],
      });
      const blockedRequests: FastifyRequest[] = [
        Object.assign(Object.create(baseHarness.request) as FastifyRequest, {
          headers: { 'x-jarvis-smoke': '1' },
        }),
        Object.assign(Object.create(baseHarness.request) as FastifyRequest, {
          routeOptions: { url: '/api/smoke/voice' },
        }),
        Object.assign(Object.create(baseHarness.request) as FastifyRequest, {
          jarvisPi: { kind: 'wake' },
        }),
      ];
      for (const req of blockedRequests) {
        await expect(windowsTurn.run(baseHarness.origin, () =>
          resolveAndDispatchWindowsShowData(
            req,
            { topic: 'steps', period: 'today', intent: 'data' },
            new AbortController().signal,
            { timeZone: 'Europe/Copenhagen' },
          ),
        )).rejects.toBeInstanceOf(ToolRefusal);
      }
      await expect(windowsTurn.run(baseHarness.origin, () =>
        runModelToolCall(baseHarness.request, () =>
          resolveAndDispatchWindowsShowData(
            baseHarness.request,
            { topic: 'steps', period: 'today', intent: 'data' },
            new AbortController().signal,
            { timeZone: 'Europe/Copenhagen' },
          ),
        ),
      )).rejects.toBeInstanceOf(ToolRefusal);
      expect(healthSpy).not.toHaveBeenCalled();
      expect(baseHarness.sent).toHaveLength(0);

      // 2. Invalid options.target fails closed before data lookup or dispatch.
      await expect(windowsTurn.run(baseHarness.origin, () =>
        resolveAndDispatchWindowsShowData(
          baseHarness.request,
          { topic: 'steps', period: 'today', intent: 'data' },
          new AbortController().signal,
          { timeZone: 'Europe/Copenhagen', target: 'bogus_target' as unknown as 'desktop' },
        ),
      )).rejects.toBeInstanceOf(ToolRefusal);
      expect(healthSpy).not.toHaveBeenCalled();
      expect(baseHarness.sent).toHaveLength(0);

      // 3. Principal mutating during async data lookup is caught on post-async recheck before dispatch.
      const driftHarness = createCrossModuleHarness({
        initialNowMs: fixedNow,
        tools: [makeTool('health_query', async () => {
          (driftHarness.request as unknown as { principal: unknown }).principal = {
            objectId: '99999999-9999-4999-8999-999999999999',
            tenantId: 'other',
          };
          return makeHealthQueryPayload([{ metric_date: '2026-04-19', value: 5100 }]);
        })],
      });
      await expect(windowsTurn.run(driftHarness.origin, () =>
        resolveAndDispatchWindowsShowData(
          driftHarness.request,
          { topic: 'steps', period: 'today', intent: 'data' },
          new AbortController().signal,
          { timeZone: 'Europe/Copenhagen' },
        ),
      )).rejects.toBeInstanceOf(ToolRefusal);
      expect(driftHarness.sent).toHaveLength(0);

      // 4. Forged/mismatched broker receipt (wrong commandId or wrong ownerId) throws ToolFailure and withholds answer.
      const forgedHarness = createCrossModuleHarness({
        initialNowMs: fixedNow,
        tools: [makeTool('health_query', healthSpy)],
      });
      vi.spyOn(forgedHarness.broker, 'dispatchWindowsShowDataV2').mockResolvedValueOnce({
        applied: true,
        commandId: 'cmd-wrong-id',
        ownerId: OWNER_ID,
        clientId: WINDOWS_CLIENT_ID,
        operation: 'show-data',
        topic: 'steps',
        period: 'today',
        commandDigest: 'digest-forged',
        sessionId: forgedHarness.conn.sessionId,
      });
      await expect(windowsTurn.run(forgedHarness.origin, () =>
        resolveAndDispatchWindowsShowData(
          forgedHarness.request,
          { topic: 'steps', period: 'today', intent: 'data' },
          new AbortController().signal,
          { timeZone: 'Europe/Copenhagen', createCommandId: () => 'cmd-expected-id' },
        ),
      )).rejects.toBeInstanceOf(ToolFailure);
    });

    it('resolves owner-local calendar week (Mon-Sun) and actual calendar month ranges and validates resolved wire commands with validateWindowsShowDataCommand', async () => {
      // Wednesday 2026-04-15 in Europe/Copenhagen -> week Mon 2026-04-13..Sun 2026-04-19; month 2026-04-01..2026-04-30.
      const midApril = Date.parse('2026-04-15T10:00:00.000Z');
      const seenRanges: Array<{ start: string; end: string }> = [];
      const listEventsSpy = vi.fn(async (rawInput: unknown) => {
        const input = rawInput as Record<string, unknown>;
        seenRanges.push({ start: String(input.start), end: String(input.end) });
        return {
          timeZone: 'Europe/Copenhagen',
          truncated: false,
          events: [{
            id: 'evt-sprint-1',
            subject: 'Sprint review',
            start: '2026-04-15T11:00:00.000Z',
            end: '2026-04-15T12:00:00.000Z',
            allDay: false,
            startLocal: '2026-04-15 13:00',
            endLocal: '2026-04-15 14:00',
          }],
        };
      });
      const calHarness = createCrossModuleHarness({
        initialNowMs: midApril,
        tools: [makeTool('calendar_list_events', listEventsSpy)],
        autoAck: (broker, sessionId, commandId) => {
          broker.acknowledge(OWNER_ID, sessionId, commandId, true, undefined, undefined, undefined, undefined, WINDOWS_CLIENT_ID);
        },
      });

      const weekRes = await windowsTurn.run(calHarness.origin, () =>
        resolveAndDispatchWindowsShowData(
          calHarness.request,
          { topic: 'calendar', period: 'week', intent: 'data' },
          new AbortController().signal,
          { timeZone: 'Europe/Copenhagen', createCommandId: () => 'cmd-cal-week-1' },
        ),
      );
      expect(weekRes.receipt.applied).toBe(true);
      expect(seenRanges[0]).toEqual({
        start: '2026-04-13',
        end: '2026-04-19',
      });
      const weekWire = (calHarness.sent[0]!.data as { command: Record<string, unknown> }).command;
      const weekWithoutId = Object.fromEntries(Object.entries(weekWire).filter(([key]) => key !== 'commandId'));
      expect(validateWindowsShowDataCommand(weekWithoutId)).toEqual({ ok: true });

      const monthRes = await windowsTurn.run(calHarness.origin, () =>
        resolveAndDispatchWindowsShowData(
          calHarness.request,
          { topic: 'calendar', period: 'month', intent: 'data' },
          new AbortController().signal,
          { timeZone: 'Europe/Copenhagen', createCommandId: () => 'cmd-cal-month-1' },
        ),
      );
      expect(monthRes.receipt.applied).toBe(true);
      expect(seenRanges[1]).toEqual({
        start: '2026-04-01',
        end: '2026-04-30',
      });
      const monthWire = (calHarness.sent[1]!.data as { command: Record<string, unknown> }).command;
      const monthWithoutId = Object.fromEntries(Object.entries(monthWire).filter(([key]) => key !== 'commandId'));
      expect(validateWindowsShowDataCommand(monthWithoutId)).toEqual({ ok: true });
      // Confirm validateWindowsShowDataCommand rejects caller-supplied commandId and invalid topic/period pairs.
      expect(validateWindowsShowDataCommand(monthWire).ok).toBe(false);
      expect(validateWindowsShowDataCommand({ operation: 'show-data', topic: 'steps', period: 'last_month' }).ok).toBe(false);
    });
  });

  describe('real calendar_list_events -> resolver -> adapter -> broker integration (#2563)', () => {
    const ownedCalendars = [
      { id: 'fixture.owner@gmail.com', primary: true, accessRole: 'owner' },
      { id: 'fixture@group.calendar.google.com', dataOwner: 'fixture.owner@gmail.com', accessRole: 'reader' },
      { id: 'work@example.test', accessRole: 'owner' },
    ];

    function makeRealCalendarListTools(options: {
      readonly now: () => Date;
      readonly timeZone?: string;
      readonly primaryEvents: readonly Record<string, unknown>[];
      readonly secondaryEvents?: readonly Record<string, unknown>[];
      readonly failCalendarList?: GoogleApiError;
      readonly failSecondary?: GoogleApiError;
    }) {
      const requestedPaths: string[] = [];
      const observedResults: Array<Record<string, unknown>> = [];
      const googleClient: GoogleApiClient = {
        calendarProviders: [],
        async request(_api, path, { signal }) {
          signal?.throwIfAborted();
          const [basePath, queryString = ''] = path.split('?');
          const params = new URLSearchParams(queryString);
          requestedPaths.push(basePath!);
          if (basePath === '/users/me/calendarList') {
            if (options.failCalendarList) throw options.failCalendarList;
            return { items: ownedCalendars };
          }
          if (basePath === '/calendars/primary/events') {
            const pageSize = Math.min(100, Number(params.get('maxResults') ?? '100'));
            const startIndex = Number(params.get('pageToken') ?? '0');
            const items = options.primaryEvents.slice(startIndex, startIndex + pageSize);
            const nextIndex = startIndex + items.length;
            return nextIndex < options.primaryEvents.length
              ? { items, nextPageToken: String(nextIndex) }
              : { items };
          }
          if (basePath === '/calendars/fixture%40group.calendar.google.com/events') {
            if (options.failSecondary) throw options.failSecondary;
            const secondary = options.secondaryEvents ?? [];
            const pageSize = Math.min(100, Number(params.get('maxResults') ?? '100'));
            const startIndex = Number(params.get('pageToken') ?? '0');
            const items = secondary.slice(startIndex, startIndex + pageSize);
            const nextIndex = startIndex + items.length;
            return nextIndex < secondary.length
              ? { items, nextPageToken: String(nextIndex) }
              : { items };
          }
          throw new GoogleApiError('not-found', 404);
        },
      };
      const googleModule = createGoogleModule(googleClient, {
        timeZone: options.timeZone ?? 'Europe/Copenhagen',
        now: options.now,
      });
      const tools = googleModule.tools.map((tool) =>
        tool.name !== 'calendar_list_events'
          ? tool
          : {
            ...tool,
            async execute(args: unknown, req: FastifyRequest, signal: AbortSignal) {
              const out = await tool.execute(args, req, signal);
              if (typeof out === 'object' && out !== null) {
                observedResults.push(out as Record<string, unknown>);
              }
              return out;
            },
          },
      );
      return {
        tools,
        requestedPaths,
        observedResults,
      };
    }

    it('runs actual createGoogleModule calendar_list_events through resolver and broker for normal and >100 truncated lists, sending one command only to the originating client', async () => {
      const fixedNow = Date.parse('2026-04-19T08:00:00.000Z');

      // 1. Complete normal list through real createGoogleModule (real eventSummary fields & timeZone), separate from strict free slots.
      const normalSetup = makeRealCalendarListTools({
        now: () => new Date(fixedNow),
        primaryEvents: [
          {
            id: 'evt-real-1',
            summary: 'Morning briefing',
            start: { dateTime: '2026-04-19T09:00:00+02:00' },
            end: { dateTime: '2026-04-19T09:30:00+02:00' },
          },
        ],
        secondaryEvents: [
          {
            id: 'evt-real-2',
            summary: 'Family lunch',
            start: { dateTime: '2026-04-19T12:30:00+02:00' },
            end: { dateTime: '2026-04-19T14:00:00+02:00' },
          },
        ],
      });
      const normalHarness = createCrossModuleHarness({
        initialNowMs: fixedNow,
        tools: normalSetup.tools,
        autoAck: (broker, sessionId, commandId) => {
          broker.acknowledge(OWNER_ID, sessionId, commandId, true, undefined, undefined, undefined, undefined, WINDOWS_CLIENT_ID);
        },
      });
      const normalRes = await windowsTurn.run(normalHarness.origin, () =>
        resolveAndDispatchWindowsShowData(
          normalHarness.request,
          { topic: 'calendar', period: 'today', intent: 'data' },
          new AbortController().signal,
          { timeZone: 'Europe/Copenhagen', createCommandId: () => 'cmd-cal-list-normal' },
        ),
      );
      expect(normalRes.receipt.applied).toBe(true);
      expect(normalRes.answer).toContain('2 personal calendar events for today (2026-04-19):');
      expect(normalRes.answer).toContain('19 April 2026 at 09:00 Morning briefing');
      expect(normalRes.answer).toContain('19 April 2026 at 12:30 Family lunch');
      expect(normalRes.answer).toContain('Work calendar is not included.');
      expect(normalRes.answer).not.toContain('list truncated');
      expect(normalHarness.sent).toHaveLength(1);
      expect(normalHarness.otherSent).toHaveLength(0);
      expect((normalHarness.sent[0]!.data as { command: Record<string, unknown> }).command).toEqual({
        commandId: 'cmd-cal-list-normal',
        operation: 'show-data',
        topic: 'calendar',
        period: 'today',
      });

      // 2. Complete >100 events list through real createGoogleModule -> capped at 100 with truncated:true ->
      //    resolver formats 'At least 100' + '(list truncated)' and dispatches one command only to originating client.
      const manyEvents = Array.from({ length: 105 }, (_unused, index) => {
        const startHour = 6 + Math.floor(index / 10);
        const startMin = (index % 10) * 5;
        const hh = String(startHour).padStart(2, '0');
        const mm = String(startMin).padStart(2, '0');
        const endMm = String(startMin + 4).padStart(2, '0');
        return {
          id: `evt-bulk-${index + 1}`,
          summary: `Synthetic Slot ${index + 1}`,
          start: { dateTime: `2026-04-19T${hh}:${mm}:00+02:00` },
          end: { dateTime: `2026-04-19T${hh}:${endMm}:00+02:00` },
        };
      });
      const cappedSetup = makeRealCalendarListTools({
        now: () => new Date(fixedNow),
        primaryEvents: manyEvents,
      });
      const cappedHarness = createCrossModuleHarness({
        initialNowMs: fixedNow,
        tools: cappedSetup.tools,
        autoAck: (broker, sessionId, commandId) => {
          broker.acknowledge(OWNER_ID, sessionId, commandId, true, undefined, undefined, undefined, undefined, WINDOWS_CLIENT_ID);
        },
      });
      const cappedRes = await windowsTurn.run(cappedHarness.origin, () =>
        resolveAndDispatchWindowsShowData(
          cappedHarness.request,
          { topic: 'calendar', period: 'today', intent: 'data' },
          new AbortController().signal,
          { timeZone: 'Europe/Copenhagen', createCommandId: () => 'cmd-cal-list-capped' },
        ),
      );
      expect(cappedRes.receipt.applied).toBe(true);
      expect(cappedSetup.observedResults).toHaveLength(1);
      expect(cappedSetup.observedResults[0]).toMatchObject({ truncated: true });
      expect('partial' in cappedSetup.observedResults[0]!).toBe(false);
      expect(normalSetup.observedResults).toHaveLength(1);
      expect('partial' in normalSetup.observedResults[0]!).toBe(false);
      expect(cappedRes.answer).toContain('At least 100 personal calendar events for today (2026-04-19):');
      expect(cappedRes.answer).toContain('(list truncated)');
      expect(cappedRes.answer).toContain('19 April 2026 at 06:00 Synthetic Slot 1');
      expect(cappedRes.answer).toContain('Work calendar is not included.');
      expect(cappedHarness.sent).toHaveLength(1);
      expect(cappedHarness.otherSent).toHaveLength(0);
      expect((cappedHarness.sent[0]!.data as { command: Record<string, unknown> }).command).toEqual({
        commandId: 'cmd-cal-list-capped',
        operation: 'show-data',
        topic: 'calendar',
        period: 'today',
      });

      // 3. Incomplete personalRange emits partial:true through real createGoogleModule and stops with zero sends
      //    across empty, nonempty, and nonempty + maxResults-truncated reads (paired 02b68b225 + 0042742b2).
      const incompleteCases: Array<{
        readonly label: string;
        readonly primaryEvents: readonly Record<string, unknown>[];
        readonly failCalendarList?: GoogleApiError;
        readonly failSecondary?: GoogleApiError;
        readonly expectedCount: number;
        readonly expectedTruncated: boolean;
      }> = [
        {
          label: 'empty-secondary-403',
          primaryEvents: [],
          failSecondary: new GoogleApiError('forbidden', 403),
          expectedCount: 0,
          expectedTruncated: false,
        },
        {
          label: 'nonempty-secondary-404',
          primaryEvents: [
            {
              id: 'evt-partial-1',
              summary: 'Morning briefing',
              start: { dateTime: '2026-04-19T09:00:00+02:00' },
              end: { dateTime: '2026-04-19T09:30:00+02:00' },
            },
          ],
          failSecondary: new GoogleApiError('not-found', 404),
          expectedCount: 1,
          expectedTruncated: false,
        },
        {
          label: 'nonempty-and-truncated-secondary-404',
          primaryEvents: manyEvents,
          failSecondary: new GoogleApiError('not-found', 404),
          expectedCount: 100,
          expectedTruncated: true,
        },
        {
          label: 'nonempty-and-truncated-calendarList-403',
          primaryEvents: manyEvents,
          failCalendarList: new GoogleApiError('forbidden', 403),
          expectedCount: 100,
          expectedTruncated: true,
        },
      ];
      for (const tc of incompleteCases) {
        const partialSetup = makeRealCalendarListTools({
          now: () => new Date(fixedNow),
          primaryEvents: tc.primaryEvents,
          ...(tc.failCalendarList ? { failCalendarList: tc.failCalendarList } : {}),
          ...(tc.failSecondary ? { failSecondary: tc.failSecondary } : {}),
        });
        const partialHarness = createCrossModuleHarness({
          initialNowMs: fixedNow,
          tools: partialSetup.tools,
          autoAck: (broker, sessionId, commandId) => {
            broker.acknowledge(OWNER_ID, sessionId, commandId, true, undefined, undefined, undefined, undefined, WINDOWS_CLIENT_ID);
          },
        });
        let caught: unknown;
        try {
          await windowsTurn.run(partialHarness.origin, () =>
            resolveAndDispatchWindowsShowData(
              partialHarness.request,
              { topic: 'calendar', period: 'today', intent: 'data' },
              new AbortController().signal,
              { timeZone: 'Europe/Copenhagen', createCommandId: () => `cmd-cal-partial-${tc.label}` },
            ),
          );
        } catch (err) {
          caught = err;
        }
        expect(partialSetup.observedResults, tc.label).toHaveLength(1);
        expect(partialSetup.observedResults[0], tc.label).toMatchObject({
          partial: true,
          truncated: tc.expectedTruncated,
        });
        expect((partialSetup.observedResults[0]!.events as unknown[]).length, tc.label).toBe(tc.expectedCount);
        expect(caught, tc.label).toBeInstanceOf(WindowsShowDataError);
        expect((caught as WindowsShowDataError).code, tc.label).toBe('upstream_unavailable');
        expect((caught as WindowsShowDataError).message, tc.label).toContain('incomplete');
        expect(partialHarness.sent, `${tc.label}:zero-sends`).toHaveLength(0);
        expect(partialHarness.otherSent, `${tc.label}:zero-other-sends`).toHaveLength(0);
      }

      // 4. Ordinary view intent dispatches show-data to the originating client with zero calendar data reads.
      const viewSetup = makeRealCalendarListTools({
        now: () => new Date(fixedNow),
        primaryEvents: [],
        failCalendarList: new GoogleApiError('forbidden', 403),
      });
      const viewHarness = createCrossModuleHarness({
        initialNowMs: fixedNow,
        tools: viewSetup.tools,
        autoAck: (broker, sessionId, commandId) => {
          broker.acknowledge(OWNER_ID, sessionId, commandId, true, undefined, undefined, undefined, undefined, WINDOWS_CLIENT_ID);
        },
      });
      const viewRes = await windowsTurn.run(viewHarness.origin, () =>
        resolveAndDispatchWindowsShowData(
          viewHarness.request,
          { topic: 'calendar', period: 'today', intent: 'view' },
          new AbortController().signal,
          { timeZone: 'Europe/Copenhagen', createCommandId: () => 'cmd-cal-view-noread' },
        ),
      );
      expect(viewRes.receipt.applied).toBe(true);
      expect(viewSetup.requestedPaths).toHaveLength(0);
      expect(viewSetup.observedResults).toHaveLength(0);
      expect(viewHarness.sent).toHaveLength(1);
      expect(viewHarness.otherSent).toHaveLength(0);
      expect((viewHarness.sent[0]!.data as { command: Record<string, unknown> }).command).toEqual({
        commandId: 'cmd-cal-view-noread',
        operation: 'show-data',
        topic: 'calendar',
        period: 'today',
      });
    });
  });

  describe('real registered vaultNoteHistory -> resolver -> adapter -> broker integration (#2563)', () => {
    const fixedNow = Date.parse('2026-04-19T08:00:00.000Z');
    const shaEdited = 'a'.repeat(40);
    const shaParent = 'b'.repeat(40);
    const blobReal = '1'.repeat(40);
    const blobStale = '2'.repeat(40);

    async function withRegisteredVaultHistory(
      options: {
        readonly onCommitsPage: (page: number, signal?: AbortSignal) => Promise<Response>;
        readonly onCommitDetail?: (sha: string) => Response;
      },
      run: (vaultNoteHistory: VaultNoteHistoryReader, commitCalls: number[]) => Promise<void>,
    ): Promise<void> {
      const commitCalls: number[] = [];
      const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/git/trees/')) {
          return new Response(JSON.stringify({
            truncated: false,
            tree: [
              { path: 'Work/Real Edited Note.md', sha: blobReal, type: 'blob', mode: '100644', size: 64 },
              { path: 'Work/Stale Sync Note.md', sha: blobStale, type: 'blob', mode: '100644', size: 64 },
            ],
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (url.includes('/commits?')) {
          const parsedUrl = new URL(url);
          const page = Number(parsedUrl.searchParams.get('page') ?? '1');
          commitCalls.push(page);
          return await options.onCommitsPage(page, init?.signal ?? undefined);
        }
        const detailMatch = /\/commits\/([0-9a-f]{40})$/u.exec(url);
        if (detailMatch && options.onCommitDetail) {
          return options.onCommitDetail(detailMatch[1]!);
        }
        return new Response('{}', { status: 404 });
      }) as typeof fetch;

      const client = createGitHubVaultClient({
        tokenIssuer: { issueForContentsWrite: async () => 'synthetic-vault-token' },
        fetcher,
      });
      // Conflicting sync timestamps: Stale Sync Note has yesterday's sync updatedAt while Real Edited Note has today's sync updatedAt.
      const indexStore = {
        files: async () => [
          { path: 'Work/Real Edited Note.md', blobSha: blobReal, titleMissing: false, embeddingMissing: false },
          { path: 'Work/Stale Sync Note.md', blobSha: blobStale, titleMissing: false, embeddingMissing: false },
        ],
        deleteFiles: async () => undefined,
        graphFiles: async () => [
          { path: 'Work/Real Edited Note.md', title: 'Real Edited Note', folder: 'Work', directory: 'Work', updatedAt: new Date('2026-04-19T07:30:00.000Z') },
          { path: 'Work/Stale Sync Note.md', title: 'Stale Sync Note', folder: 'Work', directory: 'Work', updatedAt: new Date('2026-04-18T11:00:00.000Z') },
        ],
      } as unknown as VaultIndexStore;

      const app = Fastify();
      app.decorate('ownerObjectId', OWNER_ID);
      const mod = createVaultModule({
        client,
        indexStore,
        memoryStore: { getSourceMessage: async () => null },
      });
      await mod.synchronize(new AbortController().signal);
      await mod.registerRoutes(app, {});
      try {
        expect(app.vaultNoteHistory).toBeDefined();
        await run(app.vaultNoteHistory!, commitCalls);
      } finally {
        await app.close();
      }
    }

    it('uses real registered vaultNoteHistory with conflicting sync timestamps, real owner/non-owner principals, incomplete history, and abort during pagination with zero /notes fallback', async () => {
      const decoyNotesInject = () => ({
        statusCode: 200,
        body: { notes: [{ path: 'Work/Stale Sync Note.md', title: 'Stale Sync Note' }] },
      });

      // 1. Conflicting sync timestamps + real owner principal -> selects Git-edited note, dispatches once to originating client, zero /notes fallback.
      await withRegisteredVaultHistory(
        {
          onCommitsPage: async () => new Response(JSON.stringify([
            {
              sha: shaEdited,
              commit: { committer: { date: '2026-04-18T14:20:00Z' }, message: 'Update synthetic note' },
              parents: [{ sha: shaParent }],
            },
          ]), { status: 200, headers: { 'content-type': 'application/json' } }),
          onCommitDetail: (sha) => new Response(JSON.stringify({
            sha,
            commit: { committer: { date: '2026-04-18T14:20:00Z' }, message: 'Update synthetic note' },
            parents: [{ sha: shaParent }],
            files: [{ filename: 'Work/Real Edited Note.md', status: 'modified', changes: 3 }],
          }), { status: 200, headers: { 'content-type': 'application/json' } }),
        },
        async (vaultNoteHistory, commitCalls) => {
          const okHarness = createCrossModuleHarness({
            initialNowMs: fixedNow,
            vaultNoteHistory,
            inject: decoyNotesInject,
            autoAck: (broker, sessionId, commandId) => {
              broker.acknowledge(OWNER_ID, sessionId, commandId, true, undefined, undefined, undefined, undefined, WINDOWS_CLIENT_ID);
            },
          });
          const res = await windowsTurn.run(okHarness.origin, () =>
            resolveAndDispatchWindowsShowData(
              okHarness.request,
              { topic: 'note', period: 'yesterday', intent: 'view' },
              new AbortController().signal,
              { timeZone: 'Europe/Copenhagen', createCommandId: () => 'cmd-real-history-1' },
            ),
          );
          expect(commitCalls).toEqual([1]);
          expect(res.receipt.applied).toBe(true);
          expect(res.answer).toContain('Real Edited Note');
          expect(res.answer).toContain('Git commit timestamps');
          expect(okHarness.sent).toHaveLength(1);
          expect(okHarness.otherSent).toHaveLength(0);
          expect((okHarness.sent[0]!.data as { command: Record<string, unknown> }).command).toEqual({
            commandId: 'cmd-real-history-1',
            operation: 'show-data',
            topic: 'note',
            notePath: 'Work/Real Edited Note.md',
          });
          expect(okHarness.injectSpy).not.toHaveBeenCalled();

          // 2. Real principal authorization: non-owner/agent identity is rejected by both adapter and real registered vaultNoteHistory.
          const agentHarness = createCrossModuleHarness({
            initialNowMs: fixedNow,
            vaultNoteHistory,
            agentPrincipal: { kind: 'jarvis-agent' },
            inject: decoyNotesInject,
          });
          await expect(windowsTurn.run(agentHarness.origin, () =>
            resolveAndDispatchWindowsShowData(
              agentHarness.request,
              { topic: 'note', period: 'yesterday', intent: 'view' },
              new AbortController().signal,
              { timeZone: 'Europe/Copenhagen' },
            ),
          )).rejects.toBeInstanceOf(ToolRefusal);
          await expect(
            vaultNoteHistory.editedNotesInRange(
              agentHarness.request,
              new Date('2026-04-17T22:00:00.000Z'),
              new Date('2026-04-18T22:00:00.000Z'),
              new AbortController().signal,
            ),
          ).rejects.toBeInstanceOf(VaultHistoryAuthorizationError);
          expect(agentHarness.sent).toHaveLength(0);
          expect(agentHarness.otherSent).toHaveLength(0);
          expect(agentHarness.injectSpy).not.toHaveBeenCalled();
        },
      );

      // 3. Incomplete history from real Git pagination limit (5 pages with rel="next") -> upstream_unavailable, zero dispatch, zero /notes fallback.
      await withRegisteredVaultHistory(
        {
          onCommitsPage: async (page) => {
            const pageSha = page.toString(16).padStart(40, '0');
            const nextParent = (page + 1).toString(16).padStart(40, '0');
            return new Response(JSON.stringify([
              {
                sha: pageSha,
                commit: { committer: { date: `2026-04-18T1${6 - page}:00:00Z` }, message: `Synthetic edit ${page}` },
                parents: [{ sha: nextParent }],
              },
            ]), {
              status: 200,
              headers: {
                'content-type': 'application/json',
                link: `<https://api.github.com/repos/owner/vault/commits?page=${page + 1}>; rel="next"`,
              },
            });
          },
        },
        async (vaultNoteHistory, commitCalls) => {
          const incompleteHarness = createCrossModuleHarness({
            initialNowMs: fixedNow,
            vaultNoteHistory,
            inject: decoyNotesInject,
          });
          await expect(windowsTurn.run(incompleteHarness.origin, () =>
            resolveAndDispatchWindowsShowData(
              incompleteHarness.request,
              { topic: 'note', period: 'yesterday', intent: 'view' },
              new AbortController().signal,
              { timeZone: 'Europe/Copenhagen' },
            ),
          )).rejects.toSatisfy((error: unknown) =>
            error instanceof WindowsShowDataError && error.code === 'upstream_unavailable',
          );
          expect(commitCalls).toEqual([1, 2, 3, 4, 5]);
          expect(incompleteHarness.sent).toHaveLength(0);
          expect(incompleteHarness.otherSent).toHaveLength(0);
          expect(incompleteHarness.injectSpy).not.toHaveBeenCalled();
        },
      );

      // 4. Abort during real Git commit pagination (page 1 returns rel="next"; abort fires while page 2 is in flight) ->
      //    exact WindowsShowDataError('aborted'), zero dispatch, zero /notes fallback.
      const abortController = new AbortController();
      let markPage2Started!: () => void;
      const page2Started = new Promise<void>((resolve) => { markPage2Started = resolve; });
      await withRegisteredVaultHistory(
        {
          onCommitsPage: async (page, signal) => {
            if (page === 1) {
              return new Response(JSON.stringify([
                {
                  sha: shaEdited,
                  commit: { committer: { date: '2026-04-18T14:20:00Z' }, message: 'Synthetic page 1' },
                  parents: [{ sha: shaParent }],
                },
              ]), {
                status: 200,
                headers: {
                  'content-type': 'application/json',
                  link: '<https://api.github.com/repos/owner/vault/commits?page=2>; rel="next"',
                },
              });
            }
            markPage2Started();
            return await new Promise<Response>((_resolve, reject) => {
              signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
            });
          },
        },
        async (vaultNoteHistory, commitCalls) => {
          const abortHarness = createCrossModuleHarness({
            initialNowMs: fixedNow,
            vaultNoteHistory,
            inject: decoyNotesInject,
          });
          const pending = windowsTurn.run(abortHarness.origin, () =>
            resolveAndDispatchWindowsShowData(
              abortHarness.request,
              { topic: 'note', period: 'yesterday', intent: 'view' },
              abortController.signal,
              { timeZone: 'Europe/Copenhagen' },
            ),
          );
          await page2Started;
          abortController.abort();
          await expect(pending).rejects.toSatisfy((error: unknown) =>
            error instanceof WindowsShowDataError && error.code === 'aborted',
          );
          expect(commitCalls).toEqual([1, 2]);
          expect(abortHarness.sent).toHaveLength(0);
          expect(abortHarness.otherSent).toHaveLength(0);
          expect(abortHarness.injectSpy).not.toHaveBeenCalled();
        },
      );
    });
  });

  describe('bf960bcb..972d2adea wire validation & wrong-target rejection in real resolveAndDispatchWindowsShowData (#2563)', () => {
    it('rejects wrong options.target before broker bind/data lookup/send and rejects plannerWireCheck failures inside resolveAndDispatchWindowsShowData before broker dispatch', async () => {
      const fixedNow = Date.parse('2026-04-19T08:00:00.000Z');

      // 1. Wrong target values fail closed with WindowsV2Refusal('invalid_command') BEFORE bind, data read, or send.
      for (const badTarget of ['mobile', '', null, 123]) {
        const healthSpy = vi.fn(async () =>
          makeHealthQueryPayload([{ metric_date: '2026-04-19', value: 6400 }]),
        );
        const targetHarness = createCrossModuleHarness({
          initialNowMs: fixedNow,
          tools: [makeTool('health_query', healthSpy)],
        });
        const bindSpy = vi.spyOn(targetHarness.broker, 'bindWindowsControlV2');
        const dispatchSpy = vi.spyOn(targetHarness.broker, 'dispatchWindowsShowDataV2');
        await expect(windowsTurn.run(targetHarness.origin, () =>
          resolveAndDispatchWindowsShowData(
            targetHarness.request,
            { topic: 'steps', period: 'today', intent: 'data' },
            new AbortController().signal,
            { timeZone: 'Europe/Copenhagen', target: badTarget as unknown as 'desktop' },
          ),
        )).rejects.toSatisfy((error: unknown) =>
          error instanceof WindowsV2Refusal && error.v2Code === 'invalid_command',
        );
        expect(bindSpy, `target=${String(badTarget)}`).not.toHaveBeenCalled();
        expect(healthSpy, `target=${String(badTarget)}`).not.toHaveBeenCalled();
        expect(dispatchSpy, `target=${String(badTarget)}`).not.toHaveBeenCalled();
        expect(targetHarness.sent, `target=${String(badTarget)}`).toHaveLength(0);
        expect(targetHarness.otherSent, `target=${String(badTarget)}`).toHaveLength(0);
      }

      // 2. plannerWireCheck failure inside real resolveAndDispatchWindowsShowData throws ToolRefusal BEFORE broker.dispatchWindowsShowDataV2 sends anything.
      const wireHealthSpy = vi.fn(async () =>
        makeHealthQueryPayload([{ metric_date: '2026-04-19', value: 7800 }]),
      );
      const wireHarness = createCrossModuleHarness({
        initialNowMs: fixedNow,
        tools: [makeTool('health_query', wireHealthSpy)],
        autoAck: (broker, sessionId, commandId) => {
          broker.acknowledge(OWNER_ID, sessionId, commandId, true, undefined, undefined, undefined, undefined, WINDOWS_CLIENT_ID);
        },
      });
      const dispatchSpy = vi.spyOn(wireHarness.broker, 'dispatchWindowsShowDataV2');
      const mockedValidate = vi.mocked(validateWindowsShowDataCommand);
      mockedValidate.mockClear();
      mockedValidate.mockReturnValueOnce({
        ok: false,
        reason: 'invalid_show_data_wire',
      });

      await expect(windowsTurn.run(wireHarness.origin, () =>
        resolveAndDispatchWindowsShowData(
          wireHarness.request,
          { topic: 'steps', period: 'today', intent: 'data' },
          new AbortController().signal,
          { timeZone: 'Europe/Copenhagen', target: 'desktop', createCommandId: () => 'cmd-wire-reject-1' },
        ),
      )).rejects.toSatisfy((error: unknown) =>
        error instanceof ToolRefusal &&
        error.message === 'The resolved Windows show-data command failed shared wire contract validation, so nothing was shown.',
      );

      expect(mockedValidate).toHaveBeenCalledTimes(1);
      expect(mockedValidate).toHaveBeenCalledWith({
        target: 'desktop',
        operation: 'show-data',
        topic: 'steps',
        period: 'today',
      });
      expect(dispatchSpy).not.toHaveBeenCalled();
      expect(wireHarness.sent).toHaveLength(0);
      expect(wireHarness.otherSent).toHaveLength(0);
    });
  });
});
