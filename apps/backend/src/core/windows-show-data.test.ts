import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';
import {
  isWorkspaceControlContext,
  isWorkspaceSnapshot,
  type UsageEntry,
  type UsageToolCallCount,
  type WorkspaceControlContext,
  type WorkspaceSnapshot,
} from '@jarvis/contracts';
import { AuthenticationDenied } from '../auth/verify.js';
import { HealthQueryService } from '../health/query.js';
import { gymTools } from '../health/tools/gym.js';
import { healthQueryTool } from '../health/tools/query.js';
import { createGitHubVaultClient } from '../vault/github-client.js';
import {
  createVaultModule,
  VaultHistoryAuthorizationError,
  type VaultNoteHistoryReader,
} from '../vault/index.js';
import type { VaultIndexStore } from '../database/memory-store.js';
import { VOICE_SUBPROTOCOL } from '../websocket.js';
import { ToolFailure, type JarvisTool, type RegisteredTool, type ToolRegistry } from './tool-registry.js';
import { getUsageTool, type UsageStore } from './usage.js';
import type { AzureUsageResponse, UsageBilling } from './usage-billing.js';
import {
  WindowsShowDataError,
  assertSnapshotSupportsShowData,
  isValidCalendarAvailability,
  isValidNotePath,
  isValidWindowsShowDataCommand,
  resolveWindowsShowData,
  validateWindowsDataRequest,
  type WindowsCalendarAvailability,
  type WindowsCapabilitySnapshotV2,
  type WindowsDataRequest,
} from './windows-show-data.js';
import { localDayStart, previousCalendarMonth } from './windows-show-data-time.js';

const FULL_V2_SNAPSHOT: WindowsCapabilitySnapshotV2 = {
  version: 2,
  showData: [
    { topic: 'steps', periods: ['today', 'week', 'month'] },
    { topic: 'sleep', periods: ['week', 'month', 'last_month'] },
    { topic: 'training', periods: ['week', 'month', 'last_month'], muscle: true },
    { topic: 'tasks', periods: ['today', 'tomorrow'], filters: ['overdue'], scopes: ['work', 'personal', 'all'] },
    { topic: 'calendar', periods: ['today', 'tomorrow', 'week', 'month', 'last_month'], filters: ['free'] },
    { topic: 'usage', periods: ['week', 'month', 'last_month'] },
    { topic: 'note' },
  ],
};

const REAL_V2_CONTROL_CONTEXT: WorkspaceControlContext = {
  version: 2,
  revision: 'rev-2563-1',
  surface: 'home',
  targets: [],
  recent: [],
  showData: FULL_V2_SNAPSHOT.showData,
};

const REAL_V2_WORKSPACE_SNAPSHOT: WorkspaceSnapshot = {
  windows: [],
  contextPanelOpen: false,
  device: { kind: 'desktop' },
  controlContext: REAL_V2_CONTROL_CONTEXT,
};

const OWNER_ID = '12bcfab7-49ba-4cf7-8be7-780a13911f93';

interface InjectResponse {
  readonly statusCode: number;
  readonly body: unknown;
}

interface MockFixtureOptions {
  readonly tools?: readonly JarvisTool[];
  readonly usageBilling?: UsageBilling | null;
  readonly usageStore?: UsageStore | null;
  readonly vaultNoteHistory?: VaultNoteHistoryReader | null;
  readonly routes?: readonly string[];
  readonly inject?: (opts: { method?: string; url: string; headers?: Record<string, string> }) => Promise<InjectResponse> | InjectResponse;
  readonly principal?: { readonly objectId: string } | null;
  readonly agentPrincipal?: { readonly kind: string; readonly objectId?: string } | null;
  readonly headers?: Record<string, string>;
  readonly method?: string;
  readonly routeUrl?: string;
  readonly extraRequest?: Record<string, unknown>;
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

function makeRequest(options: MockFixtureOptions = {}) {
  const toolMap = new Map<string, RegisteredTool>();
  for (const tool of options.tools ?? []) {
    toolMap.set(tool.name, { ...tool, moduleId: 'test' });
  }
  const registry: ToolRegistry = {
    list: () => [...toolMap.values()],
    get: (name: string) => toolMap.get(name),
  };
  const logCalls: unknown[] = [];
  const logSpy = {
    info: (...args: unknown[]) => { logCalls.push(args); },
    warn: (...args: unknown[]) => { logCalls.push(args); },
    error: (...args: unknown[]) => { logCalls.push(args); },
    debug: (...args: unknown[]) => { logCalls.push(args); },
  };
  const routeSet = new Set(options.routes ?? []);
  const injectSpy = options.inject
    ? vi.fn(async (req: { method?: string; url: string; headers?: Record<string, string> }) => {
      const res = await options.inject!(req);
      return {
        statusCode: res.statusCode,
        json: () => res.body,
      };
    })
    : undefined;

  const request = {
    method: options.method ?? 'POST',
    routeOptions: { url: options.routeUrl ?? '/conversation/sessions/1/turns' },
    headers: options.headers ?? { authorization: 'Bearer owner.jwt.token' },
    raw: { rawHeaders: [] as string[] },
    principal: options.principal === undefined ? { objectId: OWNER_ID } : options.principal,
    agentPrincipal: options.agentPrincipal ?? null,
    runnerPrincipal: null,
    pcBridgePrincipal: null,
    phoneEventGridPrincipal: null,
    deployPrincipal: null,
    healthConnectorPrincipal: null,
    nutritionExportPrincipal: null,
    piMcpAccess: false,
    log: logSpy,
    server: {
      ownerObjectId: OWNER_ID,
      jarvisTools: registry,
      usageBilling: options.usageBilling ?? null,
      usageStore: options.usageStore ?? null,
      ...(options.vaultNoteHistory ? { vaultNoteHistory: options.vaultNoteHistory } : {}),
      hasRoute: ({ method, url }: { method: string; url: string }) => routeSet.has(`${method.toUpperCase()} ${url}`),
      ...(injectSpy ? { inject: injectSpy } : {}),
    },
    ...(options.extraRequest ?? {}),
  } as unknown as FastifyRequest;

  return { request, logCalls, injectSpy };
}

async function expectShowDataError(
  promise: Promise<unknown>,
  expectedCode: WindowsShowDataError['code'],
): Promise<WindowsShowDataError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(WindowsShowDataError);
    const typed = error as WindowsShowDataError;
    expect(typed.code).toBe(expectedCode);
    return typed;
  }
  throw new Error(`Expected WindowsShowDataError(${expectedCode}), but promise resolved.`);
}

describe('windows-show-data contract validation', () => {
  it('validates notePath strictly per #2563 wire rules', () => {
    expect(isValidNotePath('Work/Q2 Plan.md')).toBe(true);
    expect(isValidNotePath('Personal/Café.MD')).toBe(true);
    expect(isValidNotePath('note.md')).toBe(true);

    // Reject NFD, length > 180, absolute, drive, backslash, dot/hidden segments, forbidden chars, non-.md
    expect(isValidNotePath(`Personal/Cafe\u0301.md`)).toBe(false);
    expect(isValidNotePath(`${'a'.repeat(178)}.md`)).toBe(false);
    expect(isValidNotePath('/Work/a.md')).toBe(false);
    expect(isValidNotePath('Work/a.md/')).toBe(false);
    expect(isValidNotePath('C:/Work/a.md')).toBe(false);
    expect(isValidNotePath('Work\\a.md')).toBe(false);
    expect(isValidNotePath('Work//a.md')).toBe(false);
    expect(isValidNotePath('Work/../a.md')).toBe(false);
    expect(isValidNotePath('Work/./a.md')).toBe(false);
    expect(isValidNotePath('.obsidian/a.md')).toBe(false);
    expect(isValidNotePath('Work/a?b.md')).toBe(false);
    expect(isValidNotePath('Work/a#b.md')).toBe(false);
    expect(isValidNotePath('Work/a%20b.md')).toBe(false);
    expect(isValidNotePath('Work/a\nb.md')).toBe(false);
    expect(isValidNotePath('Work/a.txt')).toBe(false);
  });

  it('rejects raw notePath, caller-supplied availability, and invalid v2 topic/period/modifier combinations', () => {
    const sampleAvailability: WindowsCalendarAvailability = {
      timeZone: 'Europe/Copenhagen',
      start: '2026-04-15T22:00:00.000Z',
      end: '2026-04-16T22:00:00.000Z',
      minimumMinutes: 15,
      slots: [],
    };
    const invalidInputs: unknown[] = [
      null,
      'steps',
      { topic: 'unknown' },
      { topic: 'note', notePath: 'Work/Secret.md' },
      { topic: 'note', period: 'yesterday', notePath: 'Work/Secret.md' },
      { topic: 'note' },
      { topic: 'note', period: 'today' },
      { topic: 'note', period: 'yesterday', noteTitle: 'Plan' },
      { topic: 'note', noteTitle: '   ' },
      { topic: 'steps', period: 'tomorrow' },
      { topic: 'steps', period: 'last_month' },
      { topic: 'sleep', period: 'today' },
      { topic: 'sleep', filter: 'free' },
      { topic: 'training', period: 'today' },
      { topic: 'training', muscle: 'Wings' },
      { topic: 'training', scope: 'work' },
      { topic: 'tasks', filter: 'free' },
      { topic: 'tasks', period: 'week' },
      { topic: 'tasks', period: 'today', filter: 'overdue' },
      { topic: 'calendar', filter: 'overdue' },
      { topic: 'calendar', filter: 'free' },
      { topic: 'calendar', period: 'week', filter: 'free' },
      { topic: 'calendar', period: 'month', filter: 'free' },
      { topic: 'calendar', period: 'last_month', filter: 'free' },
      { topic: 'calendar', period: 'today', durationMinutes: 30 },
      { topic: 'calendar', period: 'today', filter: 'free', durationMinutes: 14 },
      { topic: 'calendar', period: 'today', filter: 'free', durationMinutes: 481 },
      { topic: 'calendar', period: 'today', filter: 'free', durationMinutes: 30.5 },
      { topic: 'calendar', period: 'today', filter: 'free', durationMinutes: Number.NaN },
      { topic: 'calendar', period: 'tomorrow', filter: 'free', availability: sampleAvailability },
      { topic: 'calendar', period: 'today', availability: sampleAvailability },
      { topic: 'steps', period: 'today', availability: sampleAvailability },
      { topic: 'usage', period: 'today' },
      { topic: 'usage', period: 'tomorrow' },
      { topic: 'steps', intent: 'guess' },
    ];
    for (const candidate of invalidInputs) {
      expect(() => validateWindowsDataRequest(candidate)).toThrow(WindowsShowDataError);
    }

    // Valid v2 forms including tasks period, calendar last_month, and calendar free with boundary durationMinutes
    expect(validateWindowsDataRequest({ topic: 'tasks', period: 'tomorrow', scope: 'work' })).toEqual({
      topic: 'tasks',
      period: 'tomorrow',
      scope: 'work',
      intent: 'data',
    });
    expect(validateWindowsDataRequest({ topic: 'calendar', period: 'last_month' })).toEqual({
      topic: 'calendar',
      period: 'last_month',
      intent: 'data',
    });
    expect(validateWindowsDataRequest({ topic: 'calendar', period: 'today', filter: 'free', durationMinutes: 15 })).toEqual({
      topic: 'calendar',
      period: 'today',
      filter: 'free',
      durationMinutes: 15,
      intent: 'data',
    });
    expect(validateWindowsDataRequest({ topic: 'calendar', period: 'tomorrow', filter: 'free', durationMinutes: 480 })).toEqual({
      topic: 'calendar',
      period: 'tomorrow',
      filter: 'free',
      durationMinutes: 480,
      intent: 'data',
    });
  });

  it('validates availability invariants and rejects availability on every non-free command', () => {
    const validAvailability: WindowsCalendarAvailability = {
      timeZone: 'Europe/Copenhagen',
      start: '2026-04-15T22:00:00.000Z',
      end: '2026-04-16T22:00:00.000Z',
      minimumMinutes: 30,
      slots: [
        { start: '2026-04-16T07:00:00.000Z', end: '2026-04-16T08:00:00.000Z' },
        { start: '2026-04-16T08:00:00.000Z', end: '2026-04-16T08:30:00.000Z' },
      ],
    };
    expect(isValidCalendarAvailability(validAvailability)).toBe(true);
    expect(isValidCalendarAvailability({ ...validAvailability, slots: [] })).toBe(true);

    // DST 23h spring-forward and 25h fall-back days
    expect(isValidCalendarAvailability({
      timeZone: 'Europe/Copenhagen',
      start: '2026-03-28T23:00:00.000Z',
      end: '2026-03-29T22:00:00.000Z',
      minimumMinutes: 15,
      slots: [{ start: '2026-03-28T23:00:00.000Z', end: '2026-03-29T22:00:00.000Z' }],
    })).toBe(true);
    expect(isValidCalendarAvailability({
      timeZone: 'Europe/Copenhagen',
      start: '2026-10-24T22:00:00.000Z',
      end: '2026-10-25T23:00:00.000Z',
      minimumMinutes: 480,
      slots: [{ start: '2026-10-25T00:00:00.000Z', end: '2026-10-25T08:00:00.000Z' }],
    })).toBe(true);

    // Exactly 100 slots valid; 101 slots rejected
    const baseMs = Date.parse('2026-04-15T22:00:00.000Z');
    const makeSlots = (count: number) => Array.from({ length: count }, (_, idx) => ({
      start: new Date(baseMs + idx * 14 * 60_000).toISOString(),
      end: new Date(baseMs + idx * 14 * 60_000 + 15 * 60_000).toISOString(),
    }));
    // Overlapping 14m stride must fail; 15m disjoint stride up to 96 slots in 24h is valid, 100 slots fits in 25h fall-back day
    const fallBackBaseMs = Date.parse('2026-10-24T22:00:00.000Z');
    const hundredDisjoint = Array.from({ length: 100 }, (_, idx) => ({
      start: new Date(fallBackBaseMs + idx * 15 * 60_000).toISOString(),
      end: new Date(fallBackBaseMs + (idx + 1) * 15 * 60_000).toISOString(),
    }));
    expect(isValidCalendarAvailability({
      timeZone: 'Europe/Copenhagen',
      start: '2026-10-24T22:00:00.000Z',
      end: '2026-10-25T23:00:00.000Z',
      minimumMinutes: 15,
      slots: hundredDisjoint,
    })).toBe(true);
    expect(isValidCalendarAvailability({ ...validAvailability, slots: makeSlots(2) })).toBe(false);

    // Invalid availability variants
    const badAvailabilities: unknown[] = [
      { ...validAvailability, timeZone: '+02:00' },
      { ...validAvailability, timeZone: 'Mars/Olympus' },
      { ...validAvailability, start: '2026-04-15T22:00:00Z' }, // missing .000 ms
      { ...validAvailability, end: '2026-04-16T22:00:00.000+00:00' },
      { ...validAvailability, start: '2026-04-16T00:00:00.000Z' }, // partial day
      { ...validAvailability, end: '2026-04-17T22:00:00.000Z' }, // 2-day range
      { ...validAvailability, minimumMinutes: 14 },
      { ...validAvailability, minimumMinutes: 481 },
      { ...validAvailability, minimumMinutes: 30.5 },
      { ...validAvailability, slots: [{ start: '2026-04-16T07:00:00.000Z', end: '2026-04-16T07:29:00.000Z' }] }, // < 30m
      { ...validAvailability, slots: [{ start: '2026-04-15T21:59:00.000Z', end: '2026-04-16T01:00:00.000Z' }] }, // before start
      { ...validAvailability, slots: [{ start: '2026-04-16T21:00:00.000Z', end: '2026-04-16T22:01:00.000Z' }] }, // past end
      {
        ...validAvailability,
        slots: [
          { start: '2026-04-16T10:00:00.000Z', end: '2026-04-16T11:00:00.000Z' },
          { start: '2026-04-16T08:00:00.000Z', end: '2026-04-16T09:00:00.000Z' },
        ],
      }, // unsorted
      {
        ...validAvailability,
        slots: [
          { start: '2026-04-16T07:00:00.000Z', end: '2026-04-16T08:00:00.000Z', startLocal: '09:00' },
        ],
      }, // extra key
    ];
    for (const candidate of badAvailabilities) {
      expect(isValidCalendarAvailability(candidate)).toBe(false);
    }

    // Command validation: availability required on calendar free, rejected everywhere else
    expect(isValidWindowsShowDataCommand({
      operation: 'show-data',
      topic: 'calendar',
      period: 'tomorrow',
      filter: 'free',
      availability: validAvailability,
    })).toBe(true);
    expect(isValidWindowsShowDataCommand({
      operation: 'show-data',
      topic: 'calendar',
      period: 'tomorrow',
      filter: 'free',
    })).toBe(false);
    expect(isValidWindowsShowDataCommand({
      operation: 'show-data',
      topic: 'calendar',
      period: 'week',
      filter: 'free',
      availability: validAvailability,
    })).toBe(false);
    expect(isValidWindowsShowDataCommand({
      operation: 'show-data',
      topic: 'calendar',
      period: 'today',
      availability: validAvailability,
    })).toBe(false);
    expect(isValidWindowsShowDataCommand({
      operation: 'show-data',
      topic: 'steps',
      period: 'today',
      availability: validAvailability,
    })).toBe(false);
    expect(isValidWindowsShowDataCommand({
      operation: 'show-data',
      topic: 'tasks',
      period: 'today',
      availability: validAvailability,
    })).toBe(false);
    expect(isValidWindowsShowDataCommand({
      operation: 'show-data',
      topic: 'note',
      notePath: 'Work/Plan.md',
      availability: validAvailability,
    })).toBe(false);
    expect(isValidWindowsShowDataCommand({
      operation: 'show-data',
      commandId: 'cmd-1',
      topic: 'steps',
      period: 'today',
    })).toBe(false);
    expect(isValidWindowsShowDataCommand({
      operation: 'show-data',
      target: 'desktop',
      topic: 'steps',
      period: 'today',
    })).toBe(false);
  });

  it('normalizes canonical muscle group case-insensitively without phrase matching', () => {
    const parsed = validateWindowsDataRequest({ topic: 'training', period: 'last_month', muscle: '  chest ' });
    expect(parsed).toEqual({ topic: 'training', period: 'last_month', muscle: 'Chest', intent: 'data' });
  });
});

describe('windows-show-data v2 capability snapshot gating', () => {
  const fixedNow = () => new Date('2026-04-15T10:00:00Z');

  it('enforces version 2 snapshots, hidden steps tile, and exact modifiers without silent drops', async () => {
    const toolSpy = vi.fn(async () => ({ items: [], next: null, events: [], slots: [], timeZone: 'Europe/Copenhagen', truncated: false }));
    const { request } = makeRequest({
      tools: [
        makeTool('health_query', toolSpy),
        makeTool('gym_sessions', toolSpy),
        makeTool('calendar_find_free_slots', toolSpy),
        makeTool('calendar_list_events', toolSpy),
      ],
    });

    // Version 1 snapshot rejected
    await expectShowDataError(
      resolveWindowsShowData(request, { topic: 'sleep', period: 'week' }, new AbortController().signal, {
        now: fixedNow,
        snapshot: { version: 1, showData: [{ topic: 'sleep', periods: ['week'] }] } as unknown as WindowsCapabilitySnapshotV2,
      }),
      'capability_unavailable',
    );

    // Steps tile hidden (absent from showData) rejected
    const hiddenStepsSnapshot: WindowsCapabilitySnapshotV2 = {
      version: 2,
      showData: FULL_V2_SNAPSHOT.showData.filter((entry) => entry.topic !== 'steps'),
    };
    await expectShowDataError(
      resolveWindowsShowData(request, { topic: 'steps', period: 'today' }, new AbortController().signal, {
        now: fixedNow,
        snapshot: hiddenStepsSnapshot,
      }),
      'capability_unavailable',
    );

    // Calendar snapshot without filters:["free"] MUST reject free query and NEVER degrade to ordinary day grid
    const noFreeCalendarSnapshot: WindowsCapabilitySnapshotV2 = {
      version: 2,
      showData: [{ topic: 'calendar', periods: ['today', 'tomorrow', 'week', 'month', 'last_month'] }],
    };
    await expectShowDataError(
      resolveWindowsShowData(request, { topic: 'calendar', period: 'tomorrow', filter: 'free' }, new AbortController().signal, {
        now: fixedNow,
        snapshot: noFreeCalendarSnapshot,
      }),
      'capability_unavailable',
    );

    // Training muscle not advertised must not be silently dropped
    const noMuscleSnapshot: WindowsCapabilitySnapshotV2 = {
      version: 2,
      showData: [{ topic: 'training', periods: ['week', 'month', 'last_month'] }],
    };
    await expectShowDataError(
      resolveWindowsShowData(request, { topic: 'training', period: 'last_month', muscle: 'Chest' }, new AbortController().signal, {
        now: fixedNow,
        snapshot: noMuscleSnapshot,
      }),
      'capability_unavailable',
    );

    // Snapshot supplying availability must be rejected
    await expectShowDataError(
      resolveWindowsShowData(request, { topic: 'calendar', period: 'today' }, new AbortController().signal, {
        now: fixedNow,
        snapshot: {
          version: 2,
          showData: [{ topic: 'calendar', periods: ['today'], availability: { slots: [] } }],
        } as unknown as WindowsCapabilitySnapshotV2,
      }),
      'capability_unavailable',
    );

    // Fabricated snapshot flags (plural muscles, muscle:false, notePath:true) and missing note capability must be rejected
    const fabricatedSnapshots: unknown[] = [
      { version: 2, showData: [{ topic: 'training', periods: ['week', 'month', 'last_month'], muscles: true }] },
      { version: 2, showData: [{ topic: 'training', periods: ['week', 'month', 'last_month'], muscles: ['Chest'] }] },
      { version: 2, showData: [{ topic: 'training', periods: ['week', 'month', 'last_month'], muscle: false }] },
      { version: 2, showData: [{ topic: 'note', notePath: true }] },
      {
        ...REAL_V2_WORKSPACE_SNAPSHOT,
        controlContext: { ...REAL_V2_CONTROL_CONTEXT, showData: [{ topic: 'note', notePath: true }] },
      },
      {
        ...REAL_V2_WORKSPACE_SNAPSHOT,
        controlContext: { ...REAL_V2_CONTROL_CONTEXT, version: 1 },
      },
      {
        ...REAL_V2_WORKSPACE_SNAPSHOT,
        controlContext: { version: 2, revision: 'r1', surface: 'home', targets: [], recent: [] },
      },
    ];
    for (const badSnapshot of fabricatedSnapshots) {
      const reqInput: WindowsDataRequest = (badSnapshot as { showData?: Array<{ topic?: string }> }).showData?.[0]?.topic === 'training'
        ? { topic: 'training', period: 'last_month', muscle: 'Chest' }
        : { topic: 'note', period: 'yesterday' };
      await expectShowDataError(
        resolveWindowsShowData(request, reqInput, new AbortController().signal, {
          now: fixedNow,
          snapshot: badSnapshot as WindowsCapabilitySnapshotV2,
        }),
        'capability_unavailable',
      );
    }

    // Missing note capability in otherwise valid v2 snapshot must fail closed
    const noNoteSnapshot: WorkspaceSnapshot = {
      ...REAL_V2_WORKSPACE_SNAPSHOT,
      controlContext: {
        ...REAL_V2_CONTROL_CONTEXT,
        showData: FULL_V2_SNAPSHOT.showData.filter((entry) => entry.topic !== 'note'),
      },
    };
    expect(isWorkspaceSnapshot(noNoteSnapshot)).toBe(true);
    await expectShowDataError(
      resolveWindowsShowData(request, { topic: 'note', period: 'yesterday' }, new AbortController().signal, {
        now: fixedNow,
        snapshot: noNoteSnapshot,
      }),
      'capability_unavailable',
    );

    // Zero upstream tool calls happened because snapshot gate ran first
    expect(toolSpy).not.toHaveBeenCalled();

    // Real @jarvis/contracts wire shapes pass shared validator and broker-side gating
    expect(isWorkspaceControlContext(REAL_V2_CONTROL_CONTEXT)).toBe(true);
    expect(isWorkspaceSnapshot(REAL_V2_WORKSPACE_SNAPSHOT)).toBe(true);
    expect(() => assertSnapshotSupportsShowData(REAL_V2_WORKSPACE_SNAPSHOT, {
      operation: 'show-data',
      topic: 'training',
      period: 'last_month',
      muscle: 'Chest',
    })).not.toThrow();
    expect(() => assertSnapshotSupportsShowData(REAL_V2_CONTROL_CONTEXT, {
      operation: 'show-data',
      topic: 'note',
      notePath: 'Work/Plan.md',
    })).not.toThrow();
    expect(() => assertSnapshotSupportsShowData(FULL_V2_SNAPSHOT, {
      operation: 'show-data',
      topic: 'calendar',
      period: 'last_month',
    })).not.toThrow();
    expect(() => assertSnapshotSupportsShowData(noFreeCalendarSnapshot, {
      operation: 'show-data',
      topic: 'calendar',
      period: 'tomorrow',
      filter: 'free',
      availability: {
        timeZone: 'Europe/Copenhagen',
        start: '2026-04-15T22:00:00.000Z',
        end: '2026-04-16T22:00:00.000Z',
        minimumMinutes: 15,
        slots: [],
      },
    })).toThrow(WindowsShowDataError);
  });

  it('resolves authorized data, default periods, and intent:data/view against real WorkspaceSnapshot and WorkspaceControlContext', async () => {
    const healthSpy = vi.fn(async (input: unknown) => {
      const req = input as { source?: string };
      if (req.source === 'daily.health.sleep') {
        return {
          status: 'available',
          items: [{ sleep_date: '2026-04-14', asleep_hours: 7.5 }, { sleep_date: '2026-04-15', asleep_hours: 7.5 }],
          coverage: { hasMore: false, next: null },
        };
      }
      return {
        status: 'available',
        items: [{ metric_date: '2026-04-15', metric_name: 'step_count', value: 5200 }],
        coverage: { hasMore: false, next: null },
      };
    });
    const gymSpy = vi.fn(async () => ({
      items: [{ startedAt: '2026-04-10T15:00:00.000Z', muscleGroups: ['Chest'], durationMinutes: 50, deletedAt: null }],
      hasMore: false,
      limited: false,
    }));
    const calendarSpy = vi.fn(async () => ({
      timeZone: 'Europe/Copenhagen',
      events: [{ subject: 'Lunch', startLocal: '2026-04-15 12:30' }],
      truncated: false,
    }));
    const usageSpy = vi.fn(async () => ({
      period: 'current_month',
      from: '2026-04-01T00:00:00.000Z',
      to: '2026-04-15T10:00:00.000Z',
      total: { dkk: 12, usd: 1.75, estimatedEntries: 0, unverifiedEntries: 0, costStatus: 'measured' },
      unpricedToolCalls: [],
      truncated: false,
    }));
    const vaultNoteHistory: VaultNoteHistoryReader = {
      editedNotesInRange: vi.fn(async () => ({
        complete: true as const,
        notes: [{ path: 'Work/Daily Brief.md', title: 'Daily Brief' }],
      })),
    };
    const { request } = makeRequest({
      routes: ['GET /vault/tasks'],
      vaultNoteHistory,
      tools: [
        makeTool('health_query', healthSpy),
        makeTool('gym_sessions', gymSpy),
        makeTool('calendar_list_events', calendarSpy),
        makeTool('get_usage', usageSpy),
      ],
      inject: ({ url }) => {
        if (url.startsWith('/vault/tasks')) {
          return { statusCode: 200, body: { items: [{ text: 'Review brief', scope: 'work', done: false, dueDate: '2026-04-15', dueAt: null }], truncated: false } };
        }
        return { statusCode: 404, body: {} };
      },
    });

    // Default periods + intent: 'data' (default) with full WorkspaceSnapshot
    const stepsRes = await resolveWindowsShowData(request, { topic: 'steps' }, new AbortController().signal, {
      now: fixedNow,
      snapshot: REAL_V2_WORKSPACE_SNAPSHOT,
    });
    expect(stepsRes.command).toEqual({ operation: 'show-data', topic: 'steps', period: 'today' });
    expect(stepsRes.answer).toContain('5,200 steps');

    const sleepRes = await resolveWindowsShowData(request, { topic: 'sleep' }, new AbortController().signal, {
      now: fixedNow,
      snapshot: REAL_V2_WORKSPACE_SNAPSHOT,
    });
    expect(sleepRes.command).toEqual({ operation: 'show-data', topic: 'sleep', period: 'month' });
    expect(sleepRes.answer).toContain('the past 30 days');

    const trainingRes = await resolveWindowsShowData(request, { topic: 'training', muscle: 'Chest' }, new AbortController().signal, {
      now: fixedNow,
      snapshot: REAL_V2_WORKSPACE_SNAPSHOT,
    });
    expect(trainingRes.command).toEqual({ operation: 'show-data', topic: 'training', period: 'month', muscle: 'Chest' });
    expect(trainingRes.answer).toContain('Chest trained on 1 day');
    expect(trainingRes.answer).toContain('the past 30 days');

    const tasksRes = await resolveWindowsShowData(request, { topic: 'tasks' }, new AbortController().signal, {
      now: fixedNow,
      snapshot: REAL_V2_CONTROL_CONTEXT,
    });
    expect(tasksRes.command).toEqual({ operation: 'show-data', topic: 'tasks' });
    expect(tasksRes.answer).toContain('1 open Vault task');

    const calRes = await resolveWindowsShowData(request, { topic: 'calendar' }, new AbortController().signal, {
      now: fixedNow,
      snapshot: REAL_V2_WORKSPACE_SNAPSHOT,
    });
    expect(calRes.command).toEqual({ operation: 'show-data', topic: 'calendar', period: 'today' });

    const usageRes = await resolveWindowsShowData(request, { topic: 'usage' }, new AbortController().signal, {
      now: fixedNow,
      snapshot: REAL_V2_CONTROL_CONTEXT,
    });
    expect(usageRes.command).toEqual({ operation: 'show-data', topic: 'usage', period: 'month' });
    expect(usageRes.answer).toContain('month-to-date');

    const noteRes = await resolveWindowsShowData(request, { topic: 'note', period: 'yesterday' }, new AbortController().signal, {
      now: fixedNow,
      snapshot: REAL_V2_WORKSPACE_SNAPSHOT,
    });
    expect(noteRes.command).toEqual({ operation: 'show-data', topic: 'note', notePath: 'Work/Daily Brief.md' });

    // intent: 'view' with omitted period keeps period omitted (never forces an unsupported default)
    const gymCallsBefore = gymSpy.mock.calls.length;
    const weekOnlyTrainingSnapshot: WindowsCapabilitySnapshotV2 = {
      version: 2,
      showData: [{ topic: 'training', periods: ['week'], muscle: true }],
    };
    const trainingView = await resolveWindowsShowData(
      request,
      { topic: 'training', muscle: 'Chest', intent: 'view' },
      new AbortController().signal,
      { now: fixedNow, snapshot: weekOnlyTrainingSnapshot },
    );
    expect(trainingView.command).toEqual({ operation: 'show-data', topic: 'training', muscle: 'Chest' });
    expect('period' in trainingView.command).toBe(false);
    expect(trainingView.answer).toContain('Opening Chest training view');
    expect(gymSpy).toHaveBeenCalledTimes(gymCallsBefore);

    // intent: 'data' with omitted period checks the snapshot for the topic's data default and never substitutes an unadvertised period
    await expectShowDataError(
      resolveWindowsShowData(request, { topic: 'training', muscle: 'Chest', intent: 'data' }, new AbortController().signal, {
        now: fixedNow,
        snapshot: weekOnlyTrainingSnapshot,
      }),
      'capability_unavailable',
    );
    expect(gymSpy).toHaveBeenCalledTimes(gymCallsBefore);

    const noteView = await resolveWindowsShowData(
      request,
      { topic: 'note', period: 'yesterday', intent: 'view' },
      new AbortController().signal,
      { now: fixedNow, snapshot: REAL_V2_CONTROL_CONTEXT },
    );
    expect(noteView.command).toEqual({ operation: 'show-data', topic: 'note', notePath: 'Work/Daily Brief.md' });
  });
});

describe('windows-show-data authorization and abort handling', () => {
  const fixedNow = () => new Date('2026-04-15T10:00:00Z');

  it('rejects unauthenticated, wrong-owner, bare agent, service-principal, and background-wake requests before calling tools or billing', async () => {
    const toolSpy = vi.fn(async () => ({ status: 'empty', items: [], coverage: { hasMore: false, next: null } }));
    const azureSpy = vi.fn();
    const usageBilling: UsageBilling = {
      azure: azureSpy,
      github: vi.fn(),
      close: async () => undefined,
    };
    const cases: MockFixtureOptions[] = [
      { principal: null, agentPrincipal: null },
      { principal: { objectId: '00000000-0000-4000-8000-000000000001' } },
      { principal: null, agentPrincipal: { kind: 'jarvis-agent' } },
      { extraRequest: { runnerPrincipal: { kind: 'runner' } } },
      { extraRequest: { pcBridgePrincipal: { kind: 'pc' } } },
      { extraRequest: { phoneEventGridPrincipal: { kind: 'phone-event-grid' } } },
      { extraRequest: { deployPrincipal: { kind: 'deploy' } } },
      { extraRequest: { nutritionExportPrincipal: { kind: 'nutrition-export' } } },
      { extraRequest: { healthConnectorPrincipal: { kind: 'jarvis-daily-connector', objectId: OWNER_ID } } },
      { extraRequest: { piMcpAccess: true } },
      { principal: { objectId: OWNER_ID }, agentPrincipal: { kind: 'jarvis-agent' } },
      { principal: { objectId: OWNER_ID }, extraRequest: { jarvisPi: 'wake' } },
      { principal: null, agentPrincipal: { kind: 'jarvis-agent' }, extraRequest: { jarvisPi: 'wake' } },
      { principal: null, agentPrincipal: { kind: 'unknown-agent' } },
    ];
    for (const fixture of cases) {
      const { request } = makeRequest({
        ...fixture,
        usageBilling,
        tools: [makeTool('health_query', toolSpy), makeTool('get_usage', toolSpy)],
      });
      await expectShowDataError(
        resolveWindowsShowData(request, { topic: 'steps', period: 'today' }, new AbortController().signal, { now: fixedNow }),
        'unauthorized',
      );
      await expectShowDataError(
        resolveWindowsShowData(request, { topic: 'usage', period: 'month' }, new AbortController().signal, { now: fixedNow }),
        'unauthorized',
      );
    }
    expect(toolSpy).not.toHaveBeenCalled();
    expect(azureSpy).not.toHaveBeenCalled();
  });

  it('rejects agentPrincipal without owner credentials on note lookup and surfaces AuthenticationDenied from tools', async () => {
    const historySpy = vi.fn();
    const { request: agentReq } = makeRequest({
      principal: null,
      agentPrincipal: { kind: 'jarvis-agent' },
      headers: {},
      vaultNoteHistory: { editedNotesInRange: historySpy },
    });
    await expectShowDataError(
      resolveWindowsShowData(agentReq, { topic: 'note', period: 'yesterday' }, new AbortController().signal, { now: fixedNow }),
      'unauthorized',
    );
    expect(historySpy).not.toHaveBeenCalled();

    const { request: deniedToolReq } = makeRequest({
      tools: [makeTool('health_query', async () => { throw new AuthenticationDenied(403); })],
    });
    await expectShowDataError(
      resolveWindowsShowData(deniedToolReq, { topic: 'steps', period: 'today' }, new AbortController().signal, { now: fixedNow }),
      'unauthorized',
    );
  });

  it('honors pre-aborted and mid-flight AbortSignal without triggering downstream calls after cancellation', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const toolSpy = vi.fn(async () => ({ status: 'empty', items: [], coverage: { hasMore: false, next: null } }));
    const { request: req1 } = makeRequest({ tools: [makeTool('health_query', toolSpy)] });
    await expectShowDataError(
      resolveWindowsShowData(req1, { topic: 'steps', period: 'today' }, preAborted.signal, { now: fixedNow }),
      'aborted',
    );
    expect(toolSpy).not.toHaveBeenCalled();

    // Mid-flight abort during first health_query page must NOT invoke page 2
    const pageAbort = new AbortController();
    const pagedHealth = vi.fn(async () => {
      pageAbort.abort();
      return {
        status: 'available',
        items: [{ sleep_date: '2026-04-09', asleep_hours: 7 }],
        coverage: { hasMore: true, next: { date: '2026-04-09', key: '2026-04-09' } },
      };
    });
    const { request: reqPage } = makeRequest({ tools: [makeTool('health_query', pagedHealth)] });
    await expectShowDataError(
      resolveWindowsShowData(reqPage, { topic: 'sleep', period: 'week' }, pageAbort.signal, { now: fixedNow }),
      'aborted',
    );
    expect(pagedHealth).toHaveBeenCalledTimes(1);

    // Mid-flight abort during hanging tool call
    const controller = new AbortController();
    const { request: req2 } = makeRequest({
      tools: [makeTool('health_query', () => new Promise(() => { /* never settles */ }))],
    });
    const pendingTool = resolveWindowsShowData(req2, { topic: 'steps', period: 'today' }, controller.signal, { now: fixedNow });
    controller.abort();
    await expectShowDataError(pendingTool, 'aborted');

    // Mid-flight abort during hanging note history lookup
    const noteController = new AbortController();
    const { request: req3 } = makeRequest({
      vaultNoteHistory: {
        editedNotesInRange: () => new Promise(() => { /* never settles */ }),
      },
    });
    const pendingNote = resolveWindowsShowData(req3, { topic: 'note', period: 'yesterday' }, noteController.signal, { now: fixedNow });
    noteController.abort();
    await expectShowDataError(pendingNote, 'aborted');

    // Mid-flight abort after get_usage must NOT invoke usageBilling.azure
    const usageAbort = new AbortController();
    const azureSpy = vi.fn();
    const { request: req4 } = makeRequest({
      tools: [makeTool('get_usage', async () => {
        usageAbort.abort();
        return {
          period: 'current_month',
          from: '2026-04-01T00:00:00.000Z',
          to: '2026-04-15T10:00:00.000Z',
          total: { dkk: 10, usd: 1.5, estimatedEntries: 0, unverifiedEntries: 0, costStatus: 'measured' },
          truncated: false,
        };
      })],
      usageBilling: { azure: azureSpy, github: vi.fn(), close: async () => undefined },
    });
    await expectShowDataError(
      resolveWindowsShowData(req4, { topic: 'usage', period: 'month' }, usageAbort.signal, { now: fixedNow }),
      'aborted',
    );
    expect(azureSpy).not.toHaveBeenCalled();
  });
});

describe('windows-show-data topic resolvers', () => {
  const fixedNow = () => new Date('2026-04-15T10:00:00Z'); // 12:00 Europe/Copenhagen (CEST +02:00)

  it('resolves steps today from health_query without commandId and handles missing day honestly', async () => {
    const execute = vi.fn(async (input: unknown) => {
      expect(input).toEqual({
        source: 'daily.health.metrics',
        startDate: '2026-04-15',
        endDate: '2026-04-15',
        metric: 'step_count',
        limit: 100,
      });
      return {
        status: 'available',
        items: [{ metric_date: '2026-04-15', metric_name: 'step_count', value: 8420, unit: 'count' }],
        coverage: { hasMore: false, next: null },
      };
    });
    const { request, logCalls } = makeRequest({ tools: [makeTool('health_query', execute)] });
    const result = await resolveWindowsShowData(request, { topic: 'steps', period: 'today' }, new AbortController().signal, { now: fixedNow });

    expect(result.command).toEqual({ operation: 'show-data', topic: 'steps', period: 'today' });
    expect('commandId' in result.command).toBe(false);
    expect(result.answer).toContain('8,420 steps');
    expect(result.answer).toContain('2026-04-15');
    expect(logCalls).toHaveLength(0);

    // Empty observation must not invent zero steps
    const { request: emptyReq } = makeRequest({
      tools: [makeTool('health_query', async () => ({ status: 'empty', items: [], coverage: { hasMore: false, next: null } }))],
    });
    const empty = await resolveWindowsShowData(emptyReq, { topic: 'steps', period: 'today' }, new AbortController().signal, { now: fixedNow });
    expect(empty.answer).toContain('No retained Apple Health step records');
    expect(empty.answer).not.toContain('0 steps');
  });

  it('resolves sleep trend across coverage.next pagination and fails closed on partial, loop, or truncated pages', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce({
        status: 'available',
        items: [
          { sleep_date: '2026-04-09', asleep_hours: 6.5 },
          { sleep_date: '2026-04-10', asleep_hours: 6.75 },
        ],
        coverage: { hasMore: true, next: { date: '2026-04-10', key: '2026-04-10' } },
      })
      .mockResolvedValueOnce({
        status: 'available',
        items: [
          { sleep_date: '2026-04-13', total_sleep_hours: 7.5 },
          { sleep_date: '2026-04-15', asleep_hours: 8.0 },
        ],
        coverage: { hasMore: false, next: null },
      });
    const { request } = makeRequest({ tools: [makeTool('health_query', execute)] });
    const result = await resolveWindowsShowData(request, { topic: 'sleep' }, new AbortController().signal, { now: fixedNow });

    expect(result.command).toEqual({ operation: 'show-data', topic: 'sleep', period: 'month' });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ startDate: '2026-03-17', endDate: '2026-04-15' }),
      expect.anything(),
      expect.anything(),
    );
    expect(result.answer).toContain('4 retained Apple Health nights');
    expect(result.answer).toContain('the past 30 days');
    expect(result.answer).toContain('trending up');
    expect(result.answer).toContain('2026-04-15 8 h');

    // Cursor loop must fail closed instead of looping or returning partial totals
    const loopingHealth = vi.fn(async () => ({
      status: 'available',
      items: [{ sleep_date: '2026-04-10', asleep_hours: 7 }],
      coverage: { hasMore: true, next: { date: '2026-04-10', key: '2026-04-10' } },
    }));
    const { request: loopReq } = makeRequest({ tools: [makeTool('health_query', loopingHealth)] });
    await expectShowDataError(
      resolveWindowsShowData(loopReq, { topic: 'sleep', period: 'week' }, new AbortController().signal, { now: fixedNow }),
      'upstream_unavailable',
    );
    expect(loopingHealth).toHaveBeenCalledTimes(2);

    // status: 'partial' without next cursor, hasMore without next, detailMetricsTruncated, and missing coverage all fail closed
    const incompletePayloads = [
      { status: 'partial', items: [{ sleep_date: '2026-04-10', asleep_hours: 7 }], coverage: { hasMore: false, next: null } },
      { status: 'available', items: [{ sleep_date: '2026-04-10', asleep_hours: 7 }], coverage: { hasMore: true, next: null } },
      { status: 'available', items: [{ sleep_date: '2026-04-10', asleep_hours: 7 }], coverage: { hasMore: false, next: null, detailMetricsTruncated: true } },
      { items: [{ sleep_date: '2026-04-10', asleep_hours: 7 }], next: null }, // legacy invalid shape
    ];
    for (const payload of incompletePayloads) {
      const { request: badReq } = makeRequest({ tools: [makeTool('health_query', async () => payload)] });
      await expectShowDataError(
        resolveWindowsShowData(badReq, { topic: 'sleep', period: 'week' }, new AbortController().signal, { now: fixedNow }),
        'upstream_unavailable',
      );
    }
  });

  it('resolves Chest training from startedAt (no gymDay), guards limited/truncated coverage, and scopes to manual sessions', async () => {
    expect(previousCalendarMonth('2026-01-10')).toEqual({ monthKey: '2025-12', startDate: '2025-12-01', endDate: '2025-12-31' });
    expect(previousCalendarMonth('2024-03-05')).toEqual({ monthKey: '2024-02', startDate: '2024-02-01', endDate: '2024-02-29' });

    const execute = vi.fn(async (input: unknown) => {
      expect(input).toEqual({ operation: 'list', limit: 100, muscleGroup: 'Chest' });
      return {
        items: [
          { startedAt: '2026-04-02T16:00:00.000Z', muscleGroups: ['Chest', 'Triceps'], durationMinutes: 60, deletedAt: null },
          { startedAt: '2026-03-27T17:30:00.000Z', muscleGroups: ['Chest'], durationMinutes: 55, deletedAt: null },
          // 2026-03-13T23:30:00Z is 2026-03-14 00:30 CET in Europe/Copenhagen!
          { startedAt: '2026-03-13T23:30:00.000Z', muscleGroups: ['Chest', 'Core'], durationMinutes: 50, deletedAt: null },
          { startedAt: '2026-03-05T10:00:00.000Z', muscleGroups: ['Chest'], durationMinutes: 45, deletedAt: '2026-03-06T00:00:00Z' },
          { startedAt: '2026-02-28T10:00:00.000Z', muscleGroups: ['Chest'], durationMinutes: 60, deletedAt: null },
        ],
        hasMore: false,
        limited: false,
      };
    });
    const { request } = makeRequest({ tools: [makeTool('gym_sessions', execute)] });
    const result = await resolveWindowsShowData(
      request,
      { topic: 'training', period: 'last_month', muscle: 'chest' },
      new AbortController().signal,
      { now: fixedNow },
    );
    expect(result.command).toEqual({ operation: 'show-data', topic: 'training', period: 'last_month', muscle: 'Chest' });
    expect(result.answer).toContain('Chest trained on 2 days in last calendar month (2026-03)');
    expect(result.answer).toContain('2026-03-14, 2026-03-27');
    expect(result.answer).not.toContain('min');
    expect(result.answer).toContain('Apple Health workouts are not included');

    // Limited + empty, limited + never reached endDate, limited + zero matches inside window, and missing startedAt all fail closed
    const badGymPayloads = [
      { items: [], hasMore: true, limited: true },
      { items: [{ startedAt: '2026-04-10T10:00:00.000Z', muscleGroups: ['Chest'], durationMinutes: 40, deletedAt: null }], hasMore: true, limited: true },
      { items: [{ startedAt: '2026-03-20T10:00:00.000Z', muscleGroups: ['Back'], durationMinutes: 40, deletedAt: null }], hasMore: true, limited: true },
      { items: [{ gymDay: '2026-03-20', muscleGroups: ['Chest'], durationMinutes: 40, deletedAt: null }], hasMore: false, limited: false },
    ];
    for (const payload of badGymPayloads) {
      const { request: badReq } = makeRequest({ tools: [makeTool('gym_sessions', async () => payload)] });
      await expectShowDataError(
        resolveWindowsShowData(badReq, { topic: 'training', period: 'last_month', muscle: 'Chest' }, new AbortController().signal, { now: fixedNow }),
        'upstream_unavailable',
      );
    }

    // Limited + non-empty match within range explicitly labels "At least N ... (history truncated)"
    const { request: partialGymReq } = makeRequest({
      tools: [makeTool('gym_sessions', async () => ({
        items: [{ startedAt: '2026-03-20T10:00:00.000Z', muscleGroups: ['Chest'], durationMinutes: 45, deletedAt: null }],
        hasMore: true,
        limited: true,
      }))],
    });
    const partialGym = await resolveWindowsShowData(
      partialGymReq,
      { topic: 'training', period: 'last_month', muscle: 'Chest' },
      new AbortController().signal,
      { now: fixedNow },
    );
    expect(partialGym.answer).toContain('Chest trained on at least 1 day');
    expect(partialGym.answer).toContain('omitted by history limit');

    // Duplicate logs on one day count the muscle once; runs keep their own count and duration.
    const { request: dayReq } = makeRequest({
      tools: [makeTool('gym_sessions', async () => ({
        items: [
          { startedAt: '2026-03-20T07:00:00.000Z', muscleGroups: ['Chest'], durationMinutes: 45, deletedAt: null },
          { startedAt: '2026-03-20T18:00:00.000Z', muscleGroups: ['Chest', 'Back'], durationMinutes: 30, deletedAt: null },
          { startedAt: '2026-03-21T10:00:00.000Z', sessionType: 'running', durationMinutes: 25, deletedAt: null },
        ],
      }))],
    });
    const month = await resolveWindowsShowData(
      dayReq, { topic: 'training', period: 'last_month' }, new AbortController().signal, { now: fixedNow },
    );
    expect(month.answer).toContain('Muscle training logged on 1 day in last calendar month (2026-03) (2026-03-20); 1 manual run, total 25 min.');
  });

  it('resolves overdue Work tasks via owner /vault/tasks only, rejects truncated results, and never falls back to vault_search', async () => {
    const taskPayload = {
      items: [
        { text: 'Submit Q1 report', scope: 'work', done: false, dueDate: '2026-04-14', dueAt: null },
        // Saved dueDate Apr 14 with UTC midnight Apr 15 dueAt (02:00 CEST) must remain overdue on Copenhagen Apr 15, never today.
        { text: 'Cross-zone yesterday deadline', scope: 'work', done: false, dueDate: '2026-04-14', dueAt: '2026-04-15T00:00:00.000Z' },
        // Placed within the first 5 visible open Work rows so unfiltered preview directly exercises missing/invalid dueDate handling.
        { text: 'Undated with stray dueAt', scope: 'work', done: false, dueDate: null, dueAt: '2026-04-14T10:00:00Z' },
        { text: 'Invalid dueDate string', scope: 'work', done: false, dueDate: 'not-a-date', dueAt: '2026-04-14T10:00:00Z' },
        { text: 'Morning deadline', scope: 'work', done: false, dueDate: '2026-04-15', dueAt: '2026-04-15T09:00:00+02:00' },
        { text: 'Afternoon deadline', scope: 'work', done: false, dueDate: '2026-04-15', dueAt: '2026-04-15T16:00:00+02:00' },
        { text: 'Due today no time', scope: 'work', done: false, dueDate: '2026-04-15', dueAt: null },
        { text: 'Completed old work', scope: 'work', done: true, dueDate: '2026-04-01', dueAt: null },
        { text: 'Personal overdue', scope: 'personal', done: false, dueDate: '2026-04-10', dueAt: null },
      ],
      truncated: false,
    };
    const { request, injectSpy, logCalls } = makeRequest({
      routes: ['GET /vault/tasks'],
      inject: ({ url, headers }) => {
        expect(url).toBe('/vault/tasks?state=open');
        expect(headers?.authorization).toBe('Bearer owner.jwt.token');
        return { statusCode: 200, body: taskPayload };
      },
    });
    const result = await resolveWindowsShowData(
      request,
      { topic: 'tasks', scope: 'work', filter: 'overdue' },
      new AbortController().signal,
      { now: fixedNow },
    );

    expect(injectSpy).toHaveBeenCalledTimes(1);
    expect(result.command).toEqual({ operation: 'show-data', topic: 'tasks', scope: 'work', filter: 'overdue' });
    expect(result.answer).toContain('2 overdue Work Vault tasks');
    expect(result.answer).toContain('Submit Q1 report (due 2026-04-14)');
    expect(result.answer).toContain('Cross-zone yesterday deadline (due 2026-04-14)');
    // Matches Windows useLibrary.ts:200 & task-list.mjs:11,27: due today at 09:00 is "Today", and missing/invalid dueDate is "No date".
    expect(result.answer).not.toContain('Morning deadline');
    expect(result.answer).not.toContain('Afternoon deadline');
    expect(result.answer).not.toContain('Due today no time');
    expect(result.answer).not.toContain('Undated with stray dueAt');
    expect(result.answer).not.toContain('Invalid dueDate string');
    expect(result.answer).not.toContain('Personal overdue');
    expect(logCalls).toHaveLength(0);

    // Same cross-zone task (dueDate Apr 14, dueAt Apr 15 00:00Z) must NOT appear in "today" on Copenhagen Apr 15
    const todayResult = await resolveWindowsShowData(
      request,
      { topic: 'tasks', period: 'today', scope: 'work' },
      new AbortController().signal,
      { now: fixedNow },
    );
    expect(todayResult.answer).toContain('3 open Work Vault tasks due today (2026-04-15)');
    expect(todayResult.answer).toContain('Morning deadline (due 2026-04-15)');
    expect(todayResult.answer).toContain('Afternoon deadline (due 2026-04-15)');
    expect(todayResult.answer).toContain('Due today no time (due 2026-04-15)');
    expect(todayResult.answer).not.toContain('Cross-zone yesterday deadline');
    expect(todayResult.answer).not.toContain('Undated with stray dueAt');

    // Unfiltered tasks preview shows missing and invalid dueDate titles among first 5 rows with no invented "(due ...)"
    const allWorkResult = await resolveWindowsShowData(
      request,
      { topic: 'tasks', scope: 'work' },
      new AbortController().signal,
      { now: fixedNow },
    );
    expect(allWorkResult.answer).toContain('7 open Work Vault tasks: ');
    expect(allWorkResult.answer).toContain('Undated with stray dueAt; Invalid dueDate string; Morning deadline (due 2026-04-15)');
    expect(allWorkResult.answer).not.toContain('Undated with stray dueAt (due');
    expect(allWorkResult.answer).not.toContain('Invalid dueDate string (due');
    expect(allWorkResult.answer).not.toContain('not-a-date');

    // No 40-result vault_search fallback when /vault/tasks route is absent
    const vaultSearchSpy = vi.fn();
    const { request: noRouteReq } = makeRequest({
      tools: [makeTool('vault_search', vaultSearchSpy)],
    });
    await expectShowDataError(
      resolveWindowsShowData(noRouteReq, { topic: 'tasks', scope: 'work', filter: 'overdue' }, new AbortController().signal, { now: fixedNow }),
      'capability_unavailable',
    );
    expect(vaultSearchSpy).not.toHaveBeenCalled();

    // Truncated /vault/tasks response must fail closed instead of claiming absence or partial totals
    const { request: truncatedTasksReq } = makeRequest({
      routes: ['GET /vault/tasks'],
      inject: () => ({ statusCode: 200, body: { items: [], truncated: true } }),
    });
    await expectShowDataError(
      resolveWindowsShowData(truncatedTasksReq, { topic: 'tasks', scope: 'work', filter: 'overdue' }, new AbortController().signal, { now: fixedNow }),
      'upstream_unavailable',
    );

    // Tasks due tomorrow scoped to Work: uses saved dueDate (never invents matches from dueAt when dueDate is null)
    const tomorrowPayload = {
      items: [
        { text: 'Tomorrow morning sync', scope: 'work', done: false, dueDate: '2026-04-16', dueAt: '2026-04-16T08:00:00+02:00' },
        { text: 'Cross-zone tomorrow task', scope: 'work', done: false, dueDate: '2026-04-16', dueAt: '2026-04-17T00:30:00Z' },
        { text: 'No dueDate only dueAt', scope: 'work', done: false, dueDate: null, dueAt: '2026-04-16T08:00:00+02:00' },
        { text: 'Due today only', scope: 'work', done: false, dueDate: '2026-04-15', dueAt: null },
        { text: 'Personal tomorrow', scope: 'personal', done: false, dueDate: '2026-04-16', dueAt: null },
      ],
      truncated: false,
    };
    const { request: tomorrowReq } = makeRequest({
      routes: ['GET /vault/tasks'],
      inject: () => ({ statusCode: 200, body: tomorrowPayload }),
    });
    const tomorrowResult = await resolveWindowsShowData(
      tomorrowReq,
      { topic: 'tasks', period: 'tomorrow', scope: 'work' },
      new AbortController().signal,
      { now: fixedNow, snapshot: FULL_V2_SNAPSHOT },
    );
    expect(tomorrowResult.command).toEqual({
      operation: 'show-data',
      topic: 'tasks',
      period: 'tomorrow',
      scope: 'work',
    });
    expect(tomorrowResult.answer).toContain('2 open Work Vault tasks due tomorrow (2026-04-16)');
    expect(tomorrowResult.answer).toContain('Tomorrow morning sync (due 2026-04-16)');
    expect(tomorrowResult.answer).toContain('Cross-zone tomorrow task (due 2026-04-16)');
    expect(tomorrowResult.answer).not.toContain('No dueDate only dueAt');
    expect(tomorrowResult.answer).not.toContain('Due today only');
    expect(tomorrowResult.answer).not.toContain('Personal tomorrow');
  });

  it('resolves calendar free periods tomorrow with server availability, spring-forward 23h DST, and personal-only scope', async () => {
    // 2026-03-28 in Europe/Copenhagen: tomorrow 2026-03-29 is EU spring-forward DST day (23 hours: 2026-03-28T23:00Z .. 2026-03-29T22:00Z).
    const beforeDst = () => new Date('2026-03-28T12:00:00Z');
    const expectedStart = localDayStart('2026-03-29', 'Europe/Copenhagen').toISOString();
    const expectedEnd = localDayStart('2026-03-30', 'Europe/Copenhagen').toISOString();
    expect(expectedStart).toBe('2026-03-28T23:00:00.000Z');
    expect(expectedEnd).toBe('2026-03-29T22:00:00.000Z');

    const freeSlots = vi.fn(async (input: unknown) => {
      expect(input).toEqual({
        startDateTime: expectedStart,
        endDateTime: expectedEnd,
        durationMinutes: 15,
      });
      return {
        timeZone: 'Europe/Copenhagen',
        durationMinutes: 15,
        slots: [
          {
            start: '2026-03-29T07:00:00.000Z',
            end: '2026-03-29T10:00:00.000Z',
            startLocal: 'Sun 29 Mar 09:00',
            endLocal: 'Sun 29 Mar 12:00',
          },
          {
            start: '2026-03-29T13:00:00.000Z',
            end: '2026-03-29T22:00:00.000Z',
            startLocal: 'Sun 29 Mar 15:00',
            endLocal: 'Mon 30 Mar 00:00',
          },
        ],
        truncated: false,
      };
    });
    const { request, logCalls } = makeRequest({ tools: [makeTool('calendar_find_free_slots', freeSlots)] });
    const result = await resolveWindowsShowData(
      request,
      { topic: 'calendar', period: 'tomorrow', filter: 'free' },
      new AbortController().signal,
      { now: beforeDst, snapshot: FULL_V2_SNAPSHOT },
    );
    expect(result.command).toEqual({
      operation: 'show-data',
      topic: 'calendar',
      period: 'tomorrow',
      filter: 'free',
      availability: {
        timeZone: 'Europe/Copenhagen',
        start: '2026-03-28T23:00:00.000Z',
        end: '2026-03-29T22:00:00.000Z',
        minimumMinutes: 15,
        slots: [
          { start: '2026-03-29T07:00:00.000Z', end: '2026-03-29T10:00:00.000Z' },
          { start: '2026-03-29T13:00:00.000Z', end: '2026-03-29T22:00:00.000Z' },
        ],
      },
    });
    expect(isValidWindowsShowDataCommand(result.command)).toBe(true);
    expect(result.answer).toContain('Personal calendar free periods of at least 15 minutes (default)');
    expect(result.answer).toContain('tomorrow (2026-03-29)');
    expect(result.answer).toContain('09:00–12:00');
    expect(result.answer).toContain('15:00–24:00');
    expect(result.answer).toContain('Work calendar is not included');
    expect(logCalls).toHaveLength(0);
  });

  it('resolves fall-back 25h DST, full-day today, explicit durationMinutes, zero matches, and view-intent free availability', async () => {
    // 2026-10-25 in Europe/Copenhagen is EU fall-back DST day (25 hours: 2026-10-24T22:00Z .. 2026-10-25T23:00Z)
    const duringFallBack = () => new Date('2026-10-25T14:30:00Z');
    const freeSlots = vi.fn(async (input: unknown) => {
      // Even mid-day on "today", availability range MUST be the full owner-local day (25h on fall-back DST).
      expect(input).toEqual({
        startDateTime: '2026-10-24T22:00:00.000Z',
        endDateTime: '2026-10-25T23:00:00.000Z',
        durationMinutes: 45,
      });
      return {
        timeZone: 'Europe/Copenhagen',
        durationMinutes: 45,
        slots: [],
        truncated: false,
      };
    });
    const { request, logCalls } = makeRequest({ tools: [makeTool('calendar_find_free_slots', freeSlots)] });

    // Verified empty [] with explicit durationMinutes: 45
    const emptyRes = await resolveWindowsShowData(
      request,
      { topic: 'calendar', period: 'today', filter: 'free', durationMinutes: 45 },
      new AbortController().signal,
      { now: duringFallBack, snapshot: FULL_V2_SNAPSHOT },
    );
    expect(emptyRes.command).toEqual({
      operation: 'show-data',
      topic: 'calendar',
      period: 'today',
      filter: 'free',
      availability: {
        timeZone: 'Europe/Copenhagen',
        start: '2026-10-24T22:00:00.000Z',
        end: '2026-10-25T23:00:00.000Z',
        minimumMinutes: 45,
        slots: [],
      },
    });
    expect(emptyRes.answer).toContain('No free periods of at least 45 minutes in your personal calendar today (2026-10-25)');
    expect(emptyRes.answer).toContain('Work calendar is not included');

    // intent: 'view' on calendar free MUST still populate availability from server tool (never degrade)
    const viewRes = await resolveWindowsShowData(
      request,
      { topic: 'calendar', period: 'today', filter: 'free', durationMinutes: 45, intent: 'view' },
      new AbortController().signal,
      { now: duringFallBack, snapshot: FULL_V2_SNAPSHOT },
    );
    expect(freeSlots).toHaveBeenCalledTimes(2);
    expect(viewRes.command).toEqual(emptyRes.command);
    expect(logCalls).toHaveLength(0);
  });

  it('fails explicitly on truncated, partial, oversized, mismatched, or invalid calendar free-slot payloads', async () => {
    const start = '2026-04-15T22:00:00.000Z';
    const baseMs = Date.parse(start);
    const badPayloads: unknown[] = [
      { timeZone: 'Europe/Copenhagen', durationMinutes: 30, slots: [], truncated: true },
      { timeZone: 'Europe/Copenhagen', durationMinutes: 30, slots: [], truncated: false, partial: true },
      { timeZone: 'Europe/Copenhagen', durationMinutes: 30, slots: [], truncated: false, complete: false },
      { timeZone: 'Europe/Copenhagen', durationMinutes: 15, slots: [], truncated: false }, // duration mismatch
      { timeZone: 'America/New_York', durationMinutes: 30, slots: [], truncated: false }, // TZ mismatch with day bounds
      { timeZone: '+02:00', durationMinutes: 30, slots: [], truncated: false }, // non-IANA offset
      {
        timeZone: 'Europe/Copenhagen',
        durationMinutes: 30,
        slots: [{ start: '2026-04-16T07:00:00Z', end: '2026-04-16T08:00:00Z' }], // missing ms
        truncated: false,
      },
      {
        timeZone: 'Europe/Copenhagen',
        durationMinutes: 30,
        slots: [{ start: '2026-04-16T07:00:00.000Z', end: '2026-04-16T07:20:00.000Z' }], // shorter than 30m
        truncated: false,
      },
      {
        timeZone: 'Europe/Copenhagen',
        durationMinutes: 30,
        slots: [{ start: '2026-04-15T21:00:00.000Z', end: '2026-04-16T00:00:00.000Z' }], // outside range
        truncated: false,
      },
      {
        timeZone: 'Europe/Copenhagen',
        durationMinutes: 30,
        slots: [
          { start: '2026-04-16T07:00:00.000Z', end: '2026-04-16T09:00:00.000Z' },
          { start: '2026-04-16T08:30:00.000Z', end: '2026-04-16T10:00:00.000Z' },
        ], // overlapping
        truncated: false,
      },
      {
        timeZone: 'Europe/Copenhagen',
        durationMinutes: 30,
        slots: Array.from({ length: 101 }, (_, idx) => ({
          start: new Date(baseMs + idx * 60_000).toISOString(),
          end: new Date(baseMs + (idx + 30) * 60_000).toISOString(),
        })), // > 100 slots
        truncated: false,
      },
    ];

    for (const payload of badPayloads) {
      const { request, logCalls } = makeRequest({
        tools: [makeTool('calendar_find_free_slots', async () => payload)],
      });
      await expectShowDataError(
        resolveWindowsShowData(
          request,
          { topic: 'calendar', period: 'tomorrow', filter: 'free', durationMinutes: 30 },
          new AbortController().signal,
          { now: fixedNow, snapshot: FULL_V2_SNAPSHOT },
        ),
        'upstream_unavailable',
      );
      expect(logCalls).toHaveLength(0);
    }
  });

  it('resolves ordinary calendar views with real eventSummary fields, incomplete-coverage refusal, truncation guard, and plain view no-read', async () => {
    const timedDentistEvent = {
      id: 'evt-dentist-1',
      subject: 'Dentist',
      start: '2026-03-12T09:00:00.000Z',
      end: '2026-03-12T10:00:00.000Z',
      allDay: false,
      startLocal: '12 March 2026 at 10:00',
      endLocal: '12 March 2026 at 11:00',
    };
    const timedTripEvent = {
      id: 'evt-trip-2',
      subject: 'Trip',
      start: '2026-04-18T07:00:00.000Z',
      end: '2026-04-18T15:00:00.000Z',
      allDay: false,
      startLocal: '18 April 2026 at 09:00',
      endLocal: '18 April 2026 at 17:00',
    };
    const allDayHolidayEvent = {
      id: 'evt-holiday-3',
      subject: 'Spring Holiday',
      start: '2026-04-19',
      end: '2026-04-20',
      allDay: true,
    };

    const listEvents = vi.fn(async (input: unknown) => {
      expect(input).toEqual({ start: '2026-03-01', end: '2026-03-31', maxResults: 100 });
      return {
        timeZone: 'Europe/Copenhagen',
        events: [timedDentistEvent],
        truncated: false,
      };
    });
    const { request } = makeRequest({ tools: [makeTool('calendar_list_events', listEvents)] });

    // Plain view intent: returns show-data command without calling calendar_list_events
    const plainView = await resolveWindowsShowData(
      request,
      { topic: 'calendar', period: 'today', intent: 'view' },
      new AbortController().signal,
      { now: fixedNow, snapshot: FULL_V2_SNAPSHOT },
    );
    expect(plainView.command).toEqual({ operation: 'show-data', topic: 'calendar', period: 'today' });
    expect(plainView.answer).toContain('Opening');
    expect(listEvents).not.toHaveBeenCalled();

    const result = await resolveWindowsShowData(
      request,
      { topic: 'calendar', period: 'last_month', intent: 'data' },
      new AbortController().signal,
      { now: fixedNow, snapshot: FULL_V2_SNAPSHOT },
    );
    expect(listEvents).toHaveBeenCalledTimes(1);
    expect(result.command).toEqual({ operation: 'show-data', topic: 'calendar', period: 'last_month' });
    expect('availability' in result.command).toBe(false);
    expect(isValidWindowsShowDataCommand(result.command)).toBe(true);
    expect(result.answer).toContain('1 personal calendar event for last calendar month (2026-03-01 to 2026-03-31)');
    expect(result.answer).toContain('12 March 2026 at 10:00 Dentist');

    // Legitimate complete nonempty maxResults-limited list: preserves 'At least N' and '(list truncated)'
    const weekCal = vi.fn(async (input: unknown) => {
      expect(input).toEqual({ start: '2026-04-13', end: '2026-04-19', maxResults: 100 });
      return {
        timeZone: 'Europe/Copenhagen',
        events: [timedTripEvent, allDayHolidayEvent],
        truncated: true,
        partial: false,
      };
    });
    const { request: weekReq } = makeRequest({ tools: [makeTool('calendar_list_events', weekCal)] });
    const weekRes = await resolveWindowsShowData(
      weekReq,
      { topic: 'calendar', period: 'week', intent: 'data' },
      new AbortController().signal,
      { now: fixedNow, snapshot: FULL_V2_SNAPSHOT },
    );
    expect(weekRes.answer).toContain('At least 2 personal calendar events for this week (2026-04-13 to 2026-04-19)');
    expect(weekRes.answer).toContain('18 April 2026 at 09:00 Trip');
    expect(weekRes.answer).toContain('2026-04-19 Spring Holiday');
    expect(weekRes.answer).toContain('list truncated');

    // Complete empty day succeeds cleanly
    const emptyDayCal = vi.fn(async (input: unknown) => {
      expect(input).toEqual({ start: '2026-04-15', end: '2026-04-15', maxResults: 100 });
      return { timeZone: 'Europe/Copenhagen', events: [], truncated: false, partial: false, complete: true };
    });
    const { request: emptyDayReq } = makeRequest({ tools: [makeTool('calendar_list_events', emptyDayCal)] });
    const emptyDayRes = await resolveWindowsShowData(
      emptyDayReq,
      { topic: 'calendar', period: 'today', intent: 'data' },
      new AbortController().signal,
      { now: fixedNow, snapshot: FULL_V2_SNAPSHOT },
    );
    expect(emptyDayRes.command).toEqual({ operation: 'show-data', topic: 'calendar', period: 'today' });
    expect(emptyDayRes.answer).toBe('No personal calendar events scheduled for today (2026-04-15). Work calendar is not included.');

    // Incomplete provider coverage (partial:true or explicit complete:false) MUST fail closed before answer/dispatch
    // regardless of events.length or truncated, with no fallback/substitution lookup.
    const incompletePayloads: readonly Record<string, unknown>[] = [
      { timeZone: 'Europe/Copenhagen', events: [], truncated: false, partial: true },
      { timeZone: 'Europe/Copenhagen', events: [timedTripEvent], truncated: false, partial: true },
      { timeZone: 'Europe/Copenhagen', events: [timedTripEvent], truncated: true, partial: true },
      { timeZone: 'Europe/Copenhagen', events: [], truncated: true, partial: true },
      { timeZone: 'Europe/Copenhagen', events: [], truncated: false, complete: false },
      { timeZone: 'Europe/Copenhagen', events: [timedTripEvent, allDayHolidayEvent], truncated: false, complete: false },
      { timeZone: 'Europe/Copenhagen', events: [allDayHolidayEvent], truncated: true, complete: false },
    ];
    for (const payload of incompletePayloads) {
      const listSpy = vi.fn(async () => payload);
      const fallbackSpy = vi.fn(async () => ({ events: [] }));
      const { request: partialReq, logCalls } = makeRequest({
        tools: [
          makeTool('calendar_list_events', listSpy),
          makeTool('calendar_today_agenda', fallbackSpy),
          makeTool('calendar_next_event', fallbackSpy),
          makeTool('calendar_find_free_slots', fallbackSpy),
        ],
      });
      const err = await expectShowDataError(
        resolveWindowsShowData(
          partialReq,
          { topic: 'calendar', period: 'today', intent: 'data' },
          new AbortController().signal,
          { now: fixedNow, snapshot: FULL_V2_SNAPSHOT },
        ),
        'upstream_unavailable',
      );
      expect(err.message).toContain('incomplete');
      expect(listSpy).toHaveBeenCalledTimes(1);
      expect(fallbackSpy).not.toHaveBeenCalled();
      expect(logCalls).toHaveLength(0);
    }

    // Calendar month is actual calendar month (no spillover grid days), across year and DST boundaries
    const monthQueries: unknown[] = [];
    const boundaryCal = vi.fn(async (input: unknown) => {
      monthQueries.push(input);
      return { timeZone: 'Europe/Copenhagen', events: [], truncated: false };
    });
    const { request: boundaryCalReq } = makeRequest({ tools: [makeTool('calendar_list_events', boundaryCal)] });

    const janWeek = await resolveWindowsShowData(
      boundaryCalReq,
      { topic: 'calendar', period: 'week' },
      new AbortController().signal,
      { now: () => new Date('2026-01-01T10:00:00Z'), snapshot: FULL_V2_SNAPSHOT },
    );
    expect(janWeek.answer).toContain('this week (2025-12-29 to 2026-01-04)');

    const springDstWeek = await resolveWindowsShowData(
      boundaryCalReq,
      { topic: 'calendar', period: 'week' },
      new AbortController().signal,
      { now: () => new Date('2026-03-29T10:00:00Z'), snapshot: FULL_V2_SNAPSHOT },
    );
    expect(springDstWeek.answer).toContain('this week (2026-03-23 to 2026-03-29)');

    const fallDstMonth = await resolveWindowsShowData(
      boundaryCalReq,
      { topic: 'calendar', period: 'month' },
      new AbortController().signal,
      { now: () => new Date('2026-10-25T10:00:00Z'), snapshot: FULL_V2_SNAPSHOT },
    );
    expect(fallDstMonth.answer).toContain('this month (2026-10-01 to 2026-10-31)');

    const decMonth = await resolveWindowsShowData(
      boundaryCalReq,
      { topic: 'calendar', period: 'month' },
      new AbortController().signal,
      { now: () => new Date('2026-12-31T10:00:00Z'), snapshot: FULL_V2_SNAPSHOT },
    );
    expect(decMonth.answer).toContain('this month (2026-12-01 to 2026-12-31)');
    expect(monthQueries).toEqual([
      { start: '2025-12-29', end: '2026-01-04', maxResults: 100 },
      { start: '2026-03-23', end: '2026-03-29', maxResults: 100 },
      { start: '2026-10-01', end: '2026-10-31', maxResults: 100 },
      { start: '2026-12-01', end: '2026-12-31', maxResults: 100 },
    ]);

    // Truncated + empty calendar list must fail closed instead of claiming no events
    const { request: truncEmptyReq } = makeRequest({
      tools: [makeTool('calendar_list_events', async () => ({ timeZone: 'Europe/Copenhagen', events: [], truncated: true }))],
    });
    await expectShowDataError(
      resolveWindowsShowData(truncEmptyReq, { topic: 'calendar', period: 'today' }, new AbortController().signal, { now: fixedNow }),
      'upstream_unavailable',
    );

    // ToolFailure error message from calendar service is preserved on WindowsShowDataError
    const { request: failCalReq } = makeRequest({
      tools: [makeTool('calendar_find_free_slots', async () => {
        throw new ToolFailure('Personal calendar coverage was incomplete because one calendar failed to load.');
      })],
    });
    const preserved = await expectShowDataError(
      resolveWindowsShowData(failCalReq, { topic: 'calendar', period: 'tomorrow', filter: 'free' }, new AbortController().signal, { now: fixedNow }),
      'upstream_unavailable',
    );
    expect(preserved.message).toContain('Personal calendar coverage was incomplete');
  });

  it('resolves usage costs with UTC vs local ranges, null currency safety, unverified/unpriced disclosure, and Copenhagen month boundary', async () => {
    const getUsage = vi.fn(async (input: unknown) => {
      expect(input).toEqual({ period: 'current_month' });
      const unpricedToolCalls: UsageToolCallCount[] = [
        { tool: 'search_web', count: '3', costStatus: 'unverified' },
        { tool: 'image_generation', count: '2', costStatus: 'unverified' },
      ];
      return {
        period: 'current_month',
        from: '2026-04-01T00:00:00.000Z',
        to: '2026-04-15T10:00:00.000Z',
        total: { dkk: 142.5, usd: 20.75, estimatedEntries: 1, unverifiedEntries: 2, costStatus: 'unverified' },
        unpricedToolCalls,
        truncated: false,
      };
    });
    const usageBilling: UsageBilling = {
      azure: vi.fn(async (period, groupBy): Promise<AzureUsageResponse> => {
        expect(period).toBe('current_month');
        expect(groupBy).toBe('service');
        return {
          period: 'current_month',
          groupBy: 'service',
          timeZone: 'Europe/Copenhagen',
          today: '2026-04-15',
          bill: {
            status: 'ok',
            fetchedAt: '2026-04-15T10:00:00Z',
            stale: false,
            currency: 'DKK',
            from: '2026-04-01',
            to: '2026-04-15',
            days: 15,
            billedThrough: '2026-04-14',
            total: 310.25,
            scope: 'rg-jarvis', basis: 'ActualCost', partial: true, delayed: false, previousAvailable: true,
            breakdown: { status: 'unavailable', reason: 'none', checkedAt: '2026-04-15T10:00:00Z' },
            previous: { from: '2026-03-01', to: '2026-03-15', total: 290 },
            groups: [],
            groupCount: 0,
            series: [],
            daily: [],
          },
          subscription: { status: 'not_connected', reason: 'none', checkedAt: '2026-04-15T10:00:00Z' },
          budget: { status: 'not_connected', reason: 'none', checkedAt: '2026-04-15T10:00:00Z' },
        };
      }),
      github: vi.fn(async () => ({ status: 'not_connected' as const, reason: 'none', checkedAt: '' })),
      close: async () => undefined,
    };
    const { request } = makeRequest({
      tools: [makeTool('get_usage', getUsage)],
      usageBilling,
    });
    const result = await resolveWindowsShowData(
      request,
      { topic: 'usage', period: 'month' },
      new AbortController().signal,
      { now: fixedNow },
    );
    expect(result.command).toEqual({ operation: 'show-data', topic: 'usage', period: 'month' });
    expect(result.answer).toContain('month-to-date');
    expect(result.answer).toContain('142.50 DKK');
    expect(result.answer).toContain('20.75 USD');
    expect(result.answer).toContain('UTC 2026-04-01 to 2026-04-15');
    expect(result.answer).toContain('unverified pricing');
    expect(result.answer).toContain('1 estimated entry');
    expect(result.answer).toContain('2 unverified entries');
    expect(result.answer).toContain('5 unpriced tool calls (cost unverified)');
    expect(result.answer).toContain('310.25 DKK');
    expect(result.answer).toContain('Europe/Copenhagen 2026-04-01 to 2026-04-15');
    expect(result.answer).toContain('2026-04-14');
    expect(result.answer).toContain('Reported separately in UTC and Europe/Copenhagen (not combined).');
    expect(result.answer).not.toContain('Ranges differ');

    // last_month: get_usage returns exclusive UTC midnight (April 1 00:00Z); must display inclusive March 31 without spurious mismatch
    const lastMonthBilling: UsageBilling = {
      azure: vi.fn(async (period): Promise<AzureUsageResponse> => {
        expect(period).toBe('last_month');
        return {
          period: 'last_month',
          groupBy: 'service',
          timeZone: 'Europe/Copenhagen',
          today: '2026-04-15',
          bill: {
            status: 'ok',
            fetchedAt: '2026-04-15T10:00:00Z',
            stale: false,
            currency: 'DKK',
            from: '2026-03-01',
            to: '2026-03-31',
            days: 31,
            billedThrough: '2026-03-31',
            total: 290,
            scope: 'rg-jarvis', basis: 'ActualCost', partial: true, delayed: false, previousAvailable: true,
            breakdown: { status: 'unavailable', reason: 'none', checkedAt: '2026-04-15T10:00:00Z' },
            previous: { from: '2026-02-01', to: '2026-02-28', total: 260 },
            groups: [],
            groupCount: 0,
            series: [],
            daily: [],
          },
          subscription: { status: 'not_connected', reason: 'none', checkedAt: '2026-04-15T10:00:00Z' },
          budget: { status: 'not_connected', reason: 'none', checkedAt: '2026-04-15T10:00:00Z' },
        };
      }),
      github: vi.fn(async () => ({ status: 'not_connected' as const, reason: 'none', checkedAt: '' })),
      close: async () => undefined,
    };
    const { request: lastMonthReq } = makeRequest({
      tools: [makeTool('get_usage', async (input) => {
        expect(input).toEqual({ period: 'last_month' });
        return {
          period: 'last_month',
          from: '2026-03-01T00:00:00.000Z',
          to: '2026-04-01T00:00:00.000Z',
          total: { dkk: 120, usd: 17.5, estimatedEntries: 0, unverifiedEntries: 0, costStatus: 'measured' },
          unpricedToolCalls: [],
          truncated: false,
        };
      })],
      usageBilling: lastMonthBilling,
    });
    const lastMonthRes = await resolveWindowsShowData(
      lastMonthReq,
      { topic: 'usage', period: 'last_month' },
      new AbortController().signal,
      { now: fixedNow },
    );
    expect(lastMonthRes.answer).toContain('UTC 2026-03-01 to 2026-03-31');
    expect(lastMonthRes.answer).not.toContain('2026-04-01');
    expect(lastMonthRes.answer).toContain('Europe/Copenhagen 2026-03-01 to 2026-03-31');
    expect(lastMonthRes.answer).not.toContain('Ranges differ');
    expect(lastMonthRes.answer).toContain('Reported separately in UTC and Europe/Copenhagen (not combined).');

    // Copenhagen month boundary (2026-04-30T22:30:00Z is 2026-05-01 00:30 CEST) + null Azure currency (never assumes USD!)
    const boundaryNow = () => new Date('2026-04-30T22:30:00Z');
    const nullCurrencyBilling: UsageBilling = {
      azure: vi.fn(async (): Promise<AzureUsageResponse> => ({
        period: 'current_month',
        groupBy: 'service',
        timeZone: 'Europe/Copenhagen',
        today: '2026-05-01',
        bill: {
          status: 'ok',
          fetchedAt: '2026-04-30T22:30:00Z',
          stale: false,
          currency: null,
          from: '2026-05-01',
          to: '2026-05-01',
          days: 1,
          billedThrough: null,
          total: 0,
          scope: 'rg-jarvis', basis: 'ActualCost', partial: true, delayed: false, previousAvailable: true,
          breakdown: { status: 'unavailable', reason: 'none', checkedAt: '2026-04-15T10:00:00Z' },
          previous: { from: '2026-04-01', to: '2026-04-01', total: 0 },
          groups: [],
          groupCount: 0,
          series: [],
          daily: [],
        },
        subscription: { status: 'not_connected', reason: 'none', checkedAt: '2026-04-30T22:30:00Z' },
        budget: { status: 'not_connected', reason: 'none', checkedAt: '2026-04-30T22:30:00Z' },
      })),
      github: vi.fn(async () => ({ status: 'not_connected' as const, reason: 'none', checkedAt: '' })),
      close: async () => undefined,
    };
    const { request: boundaryReq } = makeRequest({
      tools: [makeTool('get_usage', async () => ({
        period: 'current_month',
        from: '2026-04-01T00:00:00.000Z',
        to: '2026-04-30T22:30:00.000Z',
        total: { dkk: 99, usd: 14, estimatedEntries: 0, unverifiedEntries: 0, costStatus: 'measured' },
        unpricedToolCalls: [],
        truncated: false,
      }))],
      usageBilling: nullCurrencyBilling,
    });
    const boundaryRes = await resolveWindowsShowData(
      boundaryReq,
      { topic: 'usage', period: 'month' },
      new AbortController().signal,
      { now: boundaryNow },
    );
    expect(boundaryRes.answer).toContain('UTC 2026-04-01 to 2026-04-30');
    expect(boundaryRes.answer).toContain('Europe/Copenhagen 2026-05-01 to 2026-05-01');
    expect(boundaryRes.answer).toContain('no billed cost recorded (currency unspecified)');
    expect(boundaryRes.answer).toContain('Ranges differ');
    expect(boundaryRes.answer).not.toContain('0.00 USD');

    // Unpriced tool call summarization edge cases: mixed invalid, all-zero, fractional, unsafe int, huge COUNT_BIG, multi-group
    const runUnpricedCase = async (unpricedToolCalls: unknown) => {
      const { request: caseReq } = makeRequest({
        tools: [makeTool('get_usage', async () => ({
          period: 'current_month',
          from: '2026-04-01T00:00:00.000Z',
          to: '2026-04-15T10:00:00.000Z',
          total: { dkk: 10, usd: 1.5, estimatedEntries: 0, unverifiedEntries: 0, costStatus: 'measured' },
          unpricedToolCalls,
          truncated: false,
        }))],
      });
      return resolveWindowsShowData(
        caseReq,
        { topic: 'usage', period: 'month' },
        new AbortController().signal,
        { now: fixedNow },
      );
    };

    const allZeroRes = await runUnpricedCase([
      { tool: 'search_web', count: '0', costStatus: 'unverified' },
      { tool: 'image_generation', count: 0, costStatus: 'unverified' },
    ]);
    expect(allZeroRes.answer).not.toContain('unpriced tool');

    const mixedInvalidRes = await runUnpricedCase([
      { tool: 'search_web', count: '3', costStatus: 'unverified' },
      { tool: 'image_generation', count: 'bad', costStatus: 'unverified' },
    ]);
    expect(mixedInvalidRes.answer).toContain('2 unpriced tool groups (cost unverified)');
    expect(mixedInvalidRes.answer).not.toContain('3 unpriced tool calls');

    const fractionalRes = await runUnpricedCase([
      { tool: 'search_web', count: 2.5, costStatus: 'unverified' },
    ]);
    expect(fractionalRes.answer).toContain('1 unpriced tool group (cost unverified)');
    expect(fractionalRes.answer).not.toContain('2.5');
    expect(fractionalRes.answer).not.toContain('unpriced tool call');

    const unsafeIntRes = await runUnpricedCase([
      { tool: 'search_web', count: Number.MAX_SAFE_INTEGER + 1, costStatus: 'unverified' },
    ]);
    expect(unsafeIntRes.answer).toContain('1 unpriced tool group (cost unverified)');

    const hugeBigIntRes = await runUnpricedCase([
      { tool: 'search_web', count: '9007199254740993', costStatus: 'unverified' },
      { tool: 'image_generation', count: '2', costStatus: 'unverified' },
    ]);
    expect(hugeBigIntRes.answer).toContain('9007199254740995 unpriced tool calls (cost unverified)');

    const multiZeroAndOneRes = await runUnpricedCase([
      { tool: 'search_web', count: '0', costStatus: 'unverified' },
      { tool: 'image_generation', count: '1', costStatus: 'unverified' },
    ]);
    expect(multiZeroAndOneRes.answer).toContain('1 unpriced tool call (cost unverified)');

    // Truncated get_usage must fail closed instead of returning understated totals
    const { request: truncUsageReq } = makeRequest({
      tools: [makeTool('get_usage', async () => ({
        period: 'current_month',
        from: '2026-04-01T00:00:00.000Z',
        to: '2026-04-15T10:00:00.000Z',
        total: { dkk: 50, usd: 7.25, estimatedEntries: 0, unverifiedEntries: 0, costStatus: 'measured' },
        truncated: true,
      }))],
    });
    await expectShowDataError(
      resolveWindowsShowData(truncUsageReq, { topic: 'usage', period: 'month' }, new AbortController().signal, { now: fixedNow }),
      'upstream_unavailable',
    );

    // Unavailable Azure bill with working model usage is disclosed explicitly, never fabricated as 0
    const unavailableBilling: UsageBilling = {
      azure: vi.fn(async () => ({
        period: 'last_month' as const,
        groupBy: 'service' as const,
        timeZone: 'Europe/Copenhagen',
        today: '2026-04-15',
        bill: { status: 'unavailable' as const, reason: 'down', checkedAt: '2026-04-15T10:00:00Z' },
        subscription: { status: 'not_connected' as const, reason: 'none', checkedAt: '2026-04-15T10:00:00Z' },
        budget: { status: 'not_connected' as const, reason: 'none', checkedAt: '2026-04-15T10:00:00Z' },
      })),
      github: vi.fn(async () => ({ status: 'not_connected' as const, reason: 'none', checkedAt: '' })),
      close: async () => undefined,
    };
    const { request: partialUsageReq } = makeRequest({
      tools: [makeTool('get_usage', async () => ({
        period: 'last_month',
        from: '2026-03-01T00:00:00.000Z',
        to: '2026-04-01T00:00:00.000Z',
        total: { dkk: 50, usd: 7.25, estimatedEntries: 0, unverifiedEntries: 0, costStatus: 'measured' },
        truncated: false,
      }))],
      usageBilling: unavailableBilling,
    });
    const partialUsage = await resolveWindowsShowData(
      partialUsageReq,
      { topic: 'usage', period: 'last_month' },
      new AbortController().signal,
      { now: fixedNow },
    );
    expect(partialUsage.answer).toContain('50.00 DKK');
    expect(partialUsage.answer).toContain('Azure bill (Europe/Copenhagen): currently unavailable');
  });
});

describe('windows-show-data note resolution (authoritative commit history, timezone, ambiguity)', () => {
  // 2026-04-15T10:00:00Z => today is 2026-04-15, yesterday is 2026-04-14 in Europe/Copenhagen (CEST +02:00)
  // Yesterday window in UTC: [2026-04-13T22:00:00Z, 2026-04-14T22:00:00Z)
  const fixedNow = () => new Date('2026-04-15T10:00:00Z');

  it('resolves the unique note edited yesterday via authoritative vaultNoteHistory (never /notes?sort=updated)', async () => {
    const editedNotesInRange = vi.fn(async (_req: FastifyRequest, startUtc: Date, endUtcExclusive: Date) => {
      expect(startUtc.toISOString()).toBe('2026-04-13T22:00:00.000Z');
      expect(endUtcExclusive.toISOString()).toBe('2026-04-14T22:00:00.000Z');
      return {
        complete: true as const,
        notes: [{ path: 'Work/Architecture Brief.md', title: 'Architecture Brief' }],
      };
    });
    const injectSpy = vi.fn();
    const { request, logCalls } = makeRequest({
      method: 'GET',
      routeUrl: '/voice',
      headers: {
        upgrade: 'websocket',
        'sec-websocket-protocol': `${VOICE_SUBPROTOCOL}, jarvis.auth.aaa.bbb.ccc`,
      },
      vaultNoteHistory: { editedNotesInRange },
      inject: injectSpy,
    });

    const result = await resolveWindowsShowData(
      request,
      { topic: 'note', period: 'yesterday' },
      new AbortController().signal,
      { now: fixedNow },
    );

    expect(editedNotesInRange).toHaveBeenCalledTimes(1);
    expect(injectSpy).not.toHaveBeenCalled();
    // Outgoing note command MUST contain ONLY operation, topic, notePath (no period!)
    expect(result.command).toEqual({
      operation: 'show-data',
      topic: 'note',
      notePath: 'Work/Architecture Brief.md',
    });
    expect(Object.keys(result.command).sort()).toEqual(['notePath', 'operation', 'topic']);
    expect(result.answer).toContain('Architecture Brief');
    expect(result.answer).toContain('2026-04-14');
    expect(logCalls).toHaveLength(0);
  });

  it('throws explicit ambiguous error without leaking paths/titles when multiple notes were edited yesterday', async () => {
    const { request, logCalls } = makeRequest({
      vaultNoteHistory: {
        editedNotesInRange: async () => ({
          complete: true,
          notes: [
            { path: 'Work/Secret Project Alpha.md', title: 'Secret Project Alpha' },
            { path: 'Personal/Private Diary.md', title: 'Private Diary' },
          ],
        }),
      },
    });

    const err = await expectShowDataError(
      resolveWindowsShowData(request, { topic: 'note', period: 'yesterday' }, new AbortController().signal, { now: fixedNow }),
      'ambiguous',
    );
    expect(err.candidateCount).toBe(2);
    expect(err.message).not.toContain('Secret Project Alpha');
    expect(err.message).not.toContain('Private Diary');
    expect(logCalls).toHaveLength(0);
  });

  it('maps empty history to not_found, incomplete history to upstream_unavailable, missing adapter to capability_unavailable, and auth error to unauthorized', async () => {
    const { request: noneReq } = makeRequest({
      vaultNoteHistory: { editedNotesInRange: async () => ({ complete: true, notes: [] }) },
    });
    await expectShowDataError(
      resolveWindowsShowData(noneReq, { topic: 'note', period: 'yesterday' }, new AbortController().signal, { now: fixedNow }),
      'not_found',
    );

    const { request: incompleteReq } = makeRequest({
      vaultNoteHistory: { editedNotesInRange: async () => ({ complete: false, reason: 'truncated' }) },
    });
    await expectShowDataError(
      resolveWindowsShowData(incompleteReq, { topic: 'note', period: 'yesterday' }, new AbortController().signal, { now: fixedNow }),
      'upstream_unavailable',
    );

    const { request: malformedReq } = makeRequest({
      vaultNoteHistory: {
        editedNotesInRange: async () => ({ complete: true, notes: null }) as unknown as Awaited<ReturnType<VaultNoteHistoryReader['editedNotesInRange']>>,
      },
    });
    await expectShowDataError(
      resolveWindowsShowData(malformedReq, { topic: 'note', period: 'yesterday' }, new AbortController().signal, { now: fixedNow }),
      'upstream_unavailable',
    );

    const { request: missingAdapterReq } = makeRequest({});
    await expectShowDataError(
      resolveWindowsShowData(missingAdapterReq, { topic: 'note', period: 'yesterday' }, new AbortController().signal, { now: fixedNow }),
      'capability_unavailable',
    );

    const { request: authErrReq } = makeRequest({
      vaultNoteHistory: { editedNotesInRange: async () => { throw new VaultHistoryAuthorizationError(); } },
    });
    await expectShowDataError(
      resolveWindowsShowData(authErrReq, { topic: 'note', period: 'yesterday' }, new AbortController().signal, { now: fixedNow }),
      'unauthorized',
    );
  });

  it('resolves unique note by noteTitle, ignores body-only search matches, and rejects ambiguous titles or unsafe paths', async () => {
    const { request } = makeRequest({
      inject: ({ url }) => {
        const parsedUrl = new URL(url, 'http://localhost');
        expect(parsedUrl.pathname).toBe('/notes');
        expect(parsedUrl.searchParams.get('query')).toBe('q2 plan');
        return {
          statusCode: 200,
          body: {
            notes: [
              // Body-only match returned by index search — title does not match "q2 plan"
              { path: 'General/Meeting Log.md', title: 'Meeting Log', folder: 'General', directory: 'General', updatedAt: '2026-04-14T10:00:00.000Z' },
              // Substring title match — exact title match must win unambiguously
              { path: 'Work/Q2 Plan Review.md', title: 'Q2 Plan Review', folder: 'Work', directory: 'Work', updatedAt: '2026-04-13T10:00:00.000Z' },
              { path: 'Work/Q2 Plan.md', title: 'Q2 Plan', folder: 'Work', directory: 'Work', updatedAt: '2026-04-12T10:00:00.000Z' },
            ],
            hasMore: false,
          },
        };
      },
    });
    const res = await resolveWindowsShowData(
      request,
      { topic: 'note', noteTitle: 'q2 plan' },
      new AbortController().signal,
      { now: fixedNow },
    );
    expect(res.command).toEqual({ operation: 'show-data', topic: 'note', notePath: 'Work/Q2 Plan.md' });

    // Ambiguous exact titles
    const { request: ambigReq } = makeRequest({
      inject: () => ({
        statusCode: 200,
        body: {
          notes: [
            { path: 'Work/Q2 Plan.md', title: 'Q2 Plan', folder: 'Work', directory: 'Work', updatedAt: '2026-04-14T10:00:00.000Z' },
            { path: 'Personal/Q2 Plan.md', title: 'Q2 Plan', folder: 'Personal', directory: 'Personal', updatedAt: '2026-04-13T10:00:00.000Z' },
          ],
          hasMore: false,
        },
      }),
    });
    const ambigErr = await expectShowDataError(
      resolveWindowsShowData(ambigReq, { topic: 'note', noteTitle: 'Q2 Plan' }, new AbortController().signal, { now: fixedNow }),
      'ambiguous',
    );
    expect(ambigErr.candidateCount).toBe(2);

    // Unsafe path returned from upstream (traversal or forbidden ?, #, %) must be rejected before emitting command
    for (const unsafePath of ['../secrets.md', 'Work/Q2?100%#1.md']) {
      const { request: unsafeReq } = makeRequest({
        inject: () => ({
          statusCode: 200,
          body: {
            notes: [
              { path: unsafePath, title: 'Secrets', folder: 'Work', directory: 'Work', updatedAt: '2026-04-14T10:00:00.000Z' },
            ],
            hasMore: false,
          },
        }),
      });
      await expectShowDataError(
        resolveWindowsShowData(unsafeReq, { topic: 'note', noteTitle: 'Secrets' }, new AbortController().signal, {
          now: fixedNow,
          snapshot: REAL_V2_WORKSPACE_SNAPSHOT,
        }),
        'upstream_unavailable',
      );
    }
  });

  it('preserves noteTitle vs authorized notePath distinction including ?, #, % and 200-char title limit', async () => {
    const specialTitle = 'Q2? #1 — 100% Plan';
    const { request: specialReq } = makeRequest({
      inject: ({ url }) => {
        const parsedUrl = new URL(url, 'http://localhost');
        expect(parsedUrl.pathname).toBe('/notes');
        expect(parsedUrl.searchParams.get('query')).toBe(specialTitle);
        return {
          statusCode: 200,
          body: {
            notes: [
              { path: 'Work/Q2 Plan.md', title: specialTitle, folder: 'Work', directory: 'Work', updatedAt: '2026-04-14T10:00:00.000Z' },
            ],
            hasMore: false,
          },
        };
      },
    });
    const specialRes = await resolveWindowsShowData(
      specialReq,
      { topic: 'note', noteTitle: specialTitle },
      new AbortController().signal,
      { now: fixedNow, snapshot: REAL_V2_WORKSPACE_SNAPSHOT },
    );
    expect(specialRes.command).toEqual({ operation: 'show-data', topic: 'note', notePath: 'Work/Q2 Plan.md' });
    expect(isValidWindowsShowDataCommand(specialRes.command)).toBe(true);

    // Exactly 200-char noteTitle succeeds while resolving to a valid <=180-char authorized notePath
    const maxTitle = 'A'.repeat(200);
    const { request: maxTitleReq } = makeRequest({
      inject: ({ url }) => {
        const parsedUrl = new URL(url, 'http://localhost');
        expect(parsedUrl.searchParams.get('query')).toBe(maxTitle);
        return {
          statusCode: 200,
          body: {
            notes: [
              { path: 'Work/Long Title Note.md', title: maxTitle, folder: 'Work', directory: 'Work', updatedAt: '2026-04-14T10:00:00.000Z' },
            ],
            hasMore: false,
          },
        };
      },
    });
    const maxRes = await resolveWindowsShowData(
      maxTitleReq,
      { topic: 'note', noteTitle: maxTitle },
      new AbortController().signal,
      { now: fixedNow, snapshot: REAL_V2_WORKSPACE_SNAPSHOT },
    );
    expect(maxRes.command).toEqual({ operation: 'show-data', topic: 'note', notePath: 'Work/Long Title Note.md' });

    // 201-char noteTitle, C1 control char, and lone surrogate are rejected
    expect(() => validateWindowsDataRequest({ topic: 'note', noteTitle: 'A'.repeat(201) })).toThrow(WindowsShowDataError);
    expect(() => validateWindowsDataRequest({ topic: 'note', noteTitle: 'Plan\u0085Line' })).toThrow(WindowsShowDataError);
    expect(() => validateWindowsDataRequest({ topic: 'note', noteTitle: 'Plan\uD800Bad' })).toThrow(WindowsShowDataError);
  });
});

describe('windows-show-data view intent and failure isolation (no fallback, no retries)', () => {
  const fixedNow = () => new Date('2026-04-15T10:00:00Z');

  it('distinguishes view-only requests from data requests while still verifying capability and resolving notePath', async () => {
    const stepsSpy = vi.fn(async () => ({ status: 'empty', items: [], coverage: { hasMore: false, next: null } }));
    const { request } = makeRequest({
      tools: [makeTool('health_query', stepsSpy)],
      vaultNoteHistory: {
        editedNotesInRange: async () => ({
          complete: true,
          notes: [{ path: 'Work/Yesterday.md', title: 'Yesterday' }],
        }),
      },
    });

    const viewOnly = await resolveWindowsShowData(
      request,
      { topic: 'steps', period: 'today', intent: 'view' } as WindowsDataRequest,
      new AbortController().signal,
      { now: fixedNow },
    );
    expect(viewOnly.command).toEqual({ operation: 'show-data', topic: 'steps', period: 'today' });
    expect(viewOnly.answer).toContain('Opening steps view');
    expect(stepsSpy).not.toHaveBeenCalled();

    // Note view-only STILL resolves authoritative server notePath via commit history
    const noteView = await resolveWindowsShowData(
      request,
      { topic: 'note', period: 'yesterday', intent: 'view' },
      new AbortController().signal,
      { now: fixedNow },
    );
    expect(noteView.command).toEqual({ operation: 'show-data', topic: 'note', notePath: 'Work/Yesterday.md' });
  });

  it('fails explicitly without retry or fallback when capability is missing or upstream fails', async () => {
    const { request: emptyServer } = makeRequest();
    await expectShowDataError(
      resolveWindowsShowData(emptyServer, { topic: 'steps', period: 'today' }, new AbortController().signal, { now: fixedNow }),
      'capability_unavailable',
    );
    await expectShowDataError(
      resolveWindowsShowData(emptyServer, { topic: 'calendar', period: 'tomorrow', filter: 'free' }, new AbortController().signal, { now: fixedNow }),
      'capability_unavailable',
    );
    await expectShowDataError(
      resolveWindowsShowData(emptyServer, { topic: 'usage', period: 'month' }, new AbortController().signal, { now: fixedNow }),
      'capability_unavailable',
    );

    const failingTool = vi.fn(async () => { throw new ToolFailure('Upstream failed'); });
    const { request: failReq } = makeRequest({ tools: [makeTool('health_query', failingTool)] });
    const err = await expectShowDataError(
      resolveWindowsShowData(failReq, { topic: 'sleep', period: 'week' }, new AbortController().signal, { now: fixedNow }),
      'upstream_unavailable',
    );
    expect(err.message).toContain('Upstream failed');
    expect(failingTool).toHaveBeenCalledTimes(1);
  });
});

describe('windows-show-data offline integration with real backend tools and vault history module', () => {
  const fixedNow = () => new Date('2026-04-15T10:00:00Z');

  it('integrates with real HealthQueryService + healthQueryTool for paginated sleep and steps', async () => {
    let stepIngestion = 'ing-1';
    const service = new HealthQueryService({
      health: () => ({
        history: async (kind: string, range: { after?: unknown }) => {
          if (kind === 'metrics') {
            return {
              items: [
                {
                  metric_date: '2026-04-15',
                  metric_name: 'step_count',
                  value: 9321,
                  unit: 'count',
                  min_value: null,
                  avg_value: null,
                  max_value: null,
                  sample_count: 10,
                  fields: null,
                  ingestion_id: stepIngestion,
                  updated_at: '2026-04-15T09:50:00Z',
                },
              ],
              next: null,
            };
          }
          if (!range.after) {
            return {
              items: [
                {
                  sleep_date: '2026-04-10',
                  asleep_hours: 6.5,
                  in_bed_hours: 7.2,
                  deep_hours: 1.1,
                  rem_hours: 1.5,
                  core_hours: 3.9,
                  awake_hours: 0.4,
                  sleep_start: '2026-04-09T23:00:00Z',
                  sleep_end: '2026-04-10T06:12:00Z',
                  sources: ['Watch'],
                  sourcesTruncated: false,
                  ingestion_id: 'ing-2',
                  updated_at: '2026-04-10T07:00:00Z',
                },
              ],
              next: { date: '2026-04-10', key: '2026-04-10' },
            };
          }
          return {
            items: [
              {
                sleep_date: '2026-04-15',
                asleep_hours: 7.75,
                in_bed_hours: 8.2,
                deep_hours: 1.4,
                rem_hours: 1.8,
                core_hours: 4.55,
                awake_hours: 0.3,
                sleep_start: '2026-04-14T22:45:00Z',
                sleep_end: '2026-04-15T06:57:00Z',
                sources: ['Watch'],
                sourcesTruncated: false,
                ingestion_id: 'ing-3',
                updated_at: '2026-04-15T07:10:00Z',
              },
            ],
            next: null,
          };
        },
        metricCatalog: async () => ({ items: [], next: null }),
        workoutDetail: async () => null,
        workoutMetrics: async () => ({ items: [], truncated: false }),
        heartRate: async () => ({ items: [], next: null }),
        sync: async () => ({ feeds: [], heartbeat: null, inbox: null }),
      }),
      nutrition: () => ({
        history: async () => ({ rows: [], nextCursor: null }),
        days: async () => ({ rows: [], nextCursor: null }),
        favorites: async () => ({ rows: [], nextId: null }),
        plans: async () => ({ rows: [], nextId: null }),
      }),
      briefs: () => ({
        history: async () => ({ rows: [], nextCursor: null }),
        detail: async () => null,
      }),
    } as unknown as ConstructorParameters<typeof HealthQueryService>[0], () => fixedNow().getTime());

    const { request } = makeRequest({
      tools: [healthQueryTool(service)],
    });

    const stepsRes = await resolveWindowsShowData(request, { topic: 'steps', period: 'today' }, new AbortController().signal, {
      now: fixedNow,
      snapshot: REAL_V2_WORKSPACE_SNAPSHOT,
    });
    expect(stepsRes.answer).toContain('9,321 steps');

    stepIngestion = 'ios-unmarked';
    const partialRes = await resolveWindowsShowData(request, { topic: 'steps', period: 'today' }, new AbortController().signal, {
      now: fixedNow,
      snapshot: REAL_V2_WORKSPACE_SNAPSHOT,
    });
    expect(partialRes.answer).toContain("Today's step total (2026-04-15) is unknown");
    expect(partialRes.answer).not.toContain('9,321');

    const sleepRes = await resolveWindowsShowData(request, { topic: 'sleep', period: 'week' }, new AbortController().signal, {
      now: fixedNow,
      snapshot: REAL_V2_WORKSPACE_SNAPSHOT,
    });
    expect(sleepRes.answer).toContain('2 retained Apple Health nights');
    expect(sleepRes.answer).toContain('2026-04-15 7 h 45 min');
  });

  it('integrates with real gymTools (sessions) using real startedAt payloads', async () => {
    const tools = gymTools({
      lifts: () => ({
        history: async () => ({ items: [], hasMore: false }),
        create: async () => { throw new Error('unused'); },
        update: async () => null,
        delete: async () => null,
      }),
      workouts: () => ({
        history: async () => ({
          items: [
            {
              id: 's1',
              startedAt: '2026-03-19T16:30:00.000Z',
              endedAt: '2026-03-19T17:25:00.000Z',
              durationMinutes: 55,
              muscleGroups: ['Chest', 'Triceps'],
              sessionType: 'strength',
              note: null,
              deletedAt: null,
              createdAt: '2026-03-19T17:25:00.000Z',
              updatedAt: '2026-03-19T17:25:00.000Z',
            },
            {
              id: 's2',
              startedAt: '2026-04-03T16:30:00.000Z',
              endedAt: '2026-04-03T17:20:00.000Z',
              durationMinutes: 50,
              muscleGroups: ['Chest'],
              sessionType: 'strength',
              note: null,
              deletedAt: null,
              createdAt: '2026-04-03T17:20:00.000Z',
              updatedAt: '2026-04-03T17:20:00.000Z',
            },
          ],
          hasMore: false,
        }),
        create: async () => { throw new Error('unused'); },
        update: async () => null,
        delete: async () => null,
      }),
    } as unknown as Parameters<typeof gymTools>[0]);
    const { request } = makeRequest({ tools });
    const res = await resolveWindowsShowData(
      request,
      { topic: 'training', period: 'last_month', muscle: 'Chest' },
      new AbortController().signal,
      { now: fixedNow, snapshot: REAL_V2_WORKSPACE_SNAPSHOT },
    );
    expect(res.command).toEqual({ operation: 'show-data', topic: 'training', period: 'last_month', muscle: 'Chest' });
    expect(res.answer).toContain('Chest trained on 1 day in last calendar month (2026-03)');
    expect(res.answer).toContain('2026-03-19');
  });

  it('integrates with real getUsageTool and surfaces UTC range, estimated pricing, and unpriced tool calls', async () => {
    const entries: UsageEntry[] = [
      {
        taskId: null,
        taskTitle: null,
        projectId: null,
        projectName: null,
        agent: 'jarvis',
        source: 'jarvis_model',
        metric: 'input_tokens',
        quantity: 1200,
        costUsd: 0.25,
        costDkk: 1.75,
        costStatus: 'estimated',
        role: 'chat',
        model: 'gpt-test',
        at: '2026-04-10T10:00:00.000Z',
        estimated: true,
      },
    ];
    const toolCalls: UsageToolCallCount[] = [
      { tool: 'search_web', count: '3', costStatus: 'unverified' },
      { tool: 'image_generation', count: '2', costStatus: 'unverified' },
    ];
    const usageStore: UsageStore = {
      list: async () => ({
        entries,
        totalEntries: '1',
        toolCalls,
      }),
    };
    const { request } = makeRequest({
      tools: [getUsageTool],
      usageStore,
    });
    const res = await resolveWindowsShowData(
      request,
      { topic: 'usage', period: 'month' },
      new AbortController().signal,
      { now: fixedNow, snapshot: REAL_V2_WORKSPACE_SNAPSHOT },
    );
    expect(res.command).toEqual({ operation: 'show-data', topic: 'usage', period: 'month' });
    expect(res.answer).toContain('1.75 DKK');
    expect(res.answer).toContain('0.25 USD');
    expect(res.answer).toContain('estimated pricing');
    expect(res.answer).toContain('5 unpriced tool calls (cost unverified)');
    expect(res.answer).toContain('UTC');

    // Real getUsageTool with last_month emits exclusive UTC midnight; resolver displays inclusive end day
    const lastMonthUsage = await resolveWindowsShowData(
      request,
      { topic: 'usage', period: 'last_month' },
      new AbortController().signal,
      { now: fixedNow, snapshot: REAL_V2_WORKSPACE_SNAPSHOT },
    );
    expect(lastMonthUsage.answer).toContain('5 unpriced tool calls (cost unverified)');
    expect(lastMonthUsage.answer).toMatch(/UTC \d{4}-\d{2}-01 to \d{4}-\d{2}-(?:28|29|30|31)/u);
  });

  it('integrates with real createVaultModule + createGitHubVaultClient for authoritative yesterday note history', async () => {
    const shaToday = 'a'.repeat(40);
    const shaYesterdayEdit = 'b'.repeat(40);
    const shaYesterdayCreate = 'c'.repeat(40);
    const shaYesterdayStructural = 'd'.repeat(40);
    const shaOlder = 'e'.repeat(40);

    const commitsBySha: Record<string, unknown> = {
      [shaToday]: {
        sha: shaToday,
        commit: { committer: { date: '2026-04-15T07:30:00Z' }, message: 'jarvis: rename note' },
        parents: [{ sha: shaYesterdayEdit }],
        files: [
          // The note edited yesterday was renamed today — should resolve to its CURRENT path!
          { filename: 'Work/Q2 Architecture v2.md', previous_filename: 'Work/Q2 Architecture.md', status: 'renamed', changes: 0 },
          // Another note edited yesterday was deleted today — should be excluded!
          { filename: 'Work/Removed Today.md', status: 'removed', changes: 5 },
        ],
      },
      [shaYesterdayEdit]: {
        sha: shaYesterdayEdit,
        commit: { committer: { date: '2026-04-14T14:00:00Z' }, message: 'update architecture notes' },
        parents: [{ sha: shaYesterdayCreate }],
        files: [
          { filename: 'Work/Q2 Architecture.md', status: 'modified', changes: 12, patch: 'private diff never logged' },
          { filename: 'Work/Removed Today.md', status: 'modified', changes: 3 },
          // Non-note / excluded path is ignored
          { filename: '.obsidian/workspace.json', status: 'modified', changes: 2 },
        ],
      },
      [shaYesterdayCreate]: {
        sha: shaYesterdayCreate,
        commit: { committer: { date: '2026-04-14T11:00:00Z' }, message: 'new note' },
        parents: [{ sha: shaYesterdayStructural }],
        files: [
          // Creation only, NOT an edit -> must be excluded
          { filename: 'Work/Brand New.md', status: 'added', changes: 20 },
        ],
      },
      [shaYesterdayStructural]: {
        sha: shaYesterdayStructural,
        commit: { committer: { date: '2026-04-14T09:00:00Z' }, message: 'jarvis: rename note' },
        parents: [{ sha: shaOlder }],
        files: [
          // Structural rename / link rewrite -> must be excluded
          { filename: 'Work/Link Target.md', status: 'modified', changes: 2 },
        ],
      },
    };

    const blobArch = '1'.repeat(40);
    const blobNew = '2'.repeat(40);
    const fetcher = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/git/trees/')) {
        return new Response(JSON.stringify({
          truncated: false,
          tree: [
            { path: 'Work/Q2 Architecture v2.md', sha: blobArch, type: 'blob', mode: '100644', size: 120 },
            { path: 'Work/Brand New.md', sha: blobNew, type: 'blob', mode: '100644', size: 80 },
          ],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/commits?')) {
        return new Response(JSON.stringify([
          { sha: shaToday, commit: { committer: { date: '2026-04-15T07:30:00Z' }, message: 'jarvis: rename note' }, parents: [{ sha: shaYesterdayEdit }] },
          { sha: shaYesterdayEdit, commit: { committer: { date: '2026-04-14T14:00:00Z' }, message: 'update architecture notes' }, parents: [{ sha: shaYesterdayCreate }] },
          { sha: shaYesterdayCreate, commit: { committer: { date: '2026-04-14T11:00:00Z' }, message: 'new note' }, parents: [{ sha: shaYesterdayStructural }] },
          { sha: shaYesterdayStructural, commit: { committer: { date: '2026-04-14T09:00:00Z' }, message: 'jarvis: rename note' }, parents: [{ sha: shaOlder }] },
        ]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      const match = /\/commits\/([0-9a-f]{40})$/u.exec(url);
      if (match && commitsBySha[match[1]!]) {
        return new Response(JSON.stringify(commitsBySha[match[1]!]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const client = createGitHubVaultClient({
      tokenIssuer: { issueForContentsWrite: async () => 'synthetic-token' },
      fetcher,
    });
    const indexStore = {
      files: async () => [
        { path: 'Work/Q2 Architecture v2.md', blobSha: blobArch, titleMissing: false, embeddingMissing: false },
        { path: 'Work/Brand New.md', blobSha: blobNew, titleMissing: false, embeddingMissing: false },
      ],
      deleteFiles: async () => undefined,
      graphFiles: async () => [
        { path: 'Work/Q2 Architecture v2.md', title: 'Q2 Architecture v2', folder: 'Work', directory: 'Work', updatedAt: new Date('2026-04-15T07:30:00Z') },
        { path: 'Work/Brand New.md', title: 'Brand New', folder: 'Work', directory: 'Work', updatedAt: new Date('2026-04-14T11:00:00Z') },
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
      const { request } = makeRequest({
        vaultNoteHistory: app.vaultNoteHistory ?? null,
      });
      const res = await resolveWindowsShowData(
        request,
        { topic: 'note', period: 'yesterday' },
        new AbortController().signal,
        { now: fixedNow, snapshot: REAL_V2_WORKSPACE_SNAPSHOT },
      );
      expect(res.command).toEqual({
        operation: 'show-data',
        topic: 'note',
        notePath: 'Work/Q2 Architecture v2.md',
      });
      expect(res.answer).toContain('Q2 Architecture v2');
      expect(res.answer).toContain('2026-04-14');
      expect(res.answer).toContain('Git commit timestamps');

      // Direct check on the internal completeness contract (distinct from public tool status)
      const directComplete = await app.vaultNoteHistory!.editedNotesInRange(
        request,
        new Date('2026-04-13T22:00:00Z'),
        new Date('2026-04-14T22:00:00Z'),
        new AbortController().signal,
      );
      expect(directComplete).toEqual({
        complete: true,
        notes: [{ path: 'Work/Q2 Architecture v2.md', title: 'Q2 Architecture v2' }],
      });
      const directIncomplete = await app.vaultNoteHistory!.editedNotesInRange(
        request,
        new Date('2026-04-14T22:00:00Z'),
        new Date('2026-04-13T22:00:00Z'),
        new AbortController().signal,
      );
      expect(directIncomplete).toEqual({
        complete: false,
        reason: 'invalid_time_range',
      });

      // Direct call with non-owner principal is rejected by the internal adapter itself
      const { request: nonOwnerReq } = makeRequest({
        principal: null,
        agentPrincipal: { kind: 'jarvis-agent' },
        vaultNoteHistory: app.vaultNoteHistory ?? null,
      });
      await expect(
        app.vaultNoteHistory!.editedNotesInRange(
          nonOwnerReq,
          new Date('2026-04-13T22:00:00Z'),
          new Date('2026-04-14T22:00:00Z'),
          new AbortController().signal,
        ),
      ).rejects.toBeInstanceOf(VaultHistoryAuthorizationError);
    } finally {
      await app.close();
    }
  });

  it('tracks yesterday note edits by verified ancestry across same-second ties, clock skew, nonlinear/gap history, and atomic path transitions', async () => {
    interface SyntheticCommit {
      sha: string;
      date: string;
      message: string;
      parents: string[];
      files: Array<{ filename: string; previous_filename?: string; status: string; changes?: number }>;
    }

    async function runHistory(params: {
      commits: SyntheticCommit[];
      indexedPaths: string[];
      commitListOverride?: Array<{ sha: string; date: string; message: string; parents: string[] }>;
    }) {
      const bySha = new Map(params.commits.map((c) => [c.sha, c]));
      const listEntries = (params.commitListOverride ?? params.commits).map((c) => ({
        sha: c.sha,
        commit: { committer: { date: c.date }, message: c.message },
        parents: c.parents.map((sha) => ({ sha })),
      }));
      const blobs = params.indexedPaths.map((path, idx) => ({
        path,
        sha: idx.toString(16).padStart(40, '0'),
      }));
      const fetcher = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('/git/trees/')) {
          return new Response(JSON.stringify({
            truncated: false,
            tree: blobs.map((b) => ({ path: b.path, sha: b.sha, type: 'blob', mode: '100644', size: 64 })),
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (url.includes('/commits?')) {
          return new Response(JSON.stringify(listEntries), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        const match = /\/commits\/([0-9a-f]{40})$/u.exec(url);
        const detail = match ? bySha.get(match[1]!) : undefined;
        if (detail) {
          return new Response(JSON.stringify({
            sha: detail.sha,
            commit: { committer: { date: detail.date }, message: detail.message },
            parents: detail.parents.map((sha) => ({ sha })),
            files: detail.files.map((f) => ({ changes: 1, ...f })),
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response('{}', { status: 404 });
      }) as typeof fetch;

      const client = createGitHubVaultClient({
        tokenIssuer: { issueForContentsWrite: async () => 'synthetic-token' },
        fetcher,
      });
      const indexStore = {
        files: async () => blobs.map((b) => ({ path: b.path, blobSha: b.sha, titleMissing: false, embeddingMissing: false })),
        deleteFiles: async () => undefined,
        graphFiles: async () => blobs.map((b) => ({
          path: b.path,
          title: b.path.slice(b.path.lastIndexOf('/') + 1, -3),
          folder: b.path.includes('/') ? b.path.slice(0, b.path.indexOf('/')) : '',
          directory: b.path.includes('/') ? b.path.slice(0, b.path.lastIndexOf('/')) : '',
          updatedAt: new Date('2026-04-15T08:00:00Z'),
        })),
      } as unknown as VaultIndexStore;

      const app = Fastify();
      app.decorate('ownerObjectId', OWNER_ID);
      const mod = createVaultModule({ client, indexStore, memoryStore: { getSourceMessage: async () => null } });
      await mod.synchronize(new AbortController().signal);
      await mod.registerRoutes(app, {});
      try {
        const { request } = makeRequest({ vaultNoteHistory: app.vaultNoteHistory ?? null });
        return await resolveWindowsShowData(
          request,
          { topic: 'note', period: 'yesterday' },
          new AbortController().signal,
          { now: fixedNow, snapshot: REAL_V2_WORKSPACE_SNAPSHOT },
        );
      } finally {
        await app.close();
      }
    }

    const s1 = '1'.repeat(40);
    const s2 = '2'.repeat(40);
    const s3 = '3'.repeat(40);
    const s4 = '4'.repeat(40);

    // 1. Same-second parent edit then child rename (order comes from ancestry, not timestamp sort)
    const sameSecondRename = await runHistory({
      indexedPaths: ['Work/Renamed.md'],
      commits: [
        {
          sha: s2,
          date: '2026-04-14T14:00:00Z',
          message: 'jarvis: rename note',
          parents: [s1],
          files: [{ filename: 'Work/Renamed.md', previous_filename: 'Work/Original.md', status: 'renamed' }],
        },
        {
          sha: s1,
          date: '2026-04-14T14:00:00Z',
          message: 'edit note',
          parents: [s4],
          files: [{ filename: 'Work/Original.md', status: 'modified' }],
        },
      ],
    });
    expect(sameSecondRename.command).toEqual({ operation: 'show-data', topic: 'note', notePath: 'Work/Renamed.md' });

    // 2. Same-second parent edit then child delete -> not_found (with honest Git commit-time note)
    const sameSecondDeleteErr = await expectShowDataError(
      runHistory({
        indexedPaths: ['Work/Other.md'],
        commits: [
          {
            sha: s2,
            date: '2026-04-14T14:00:00Z',
            message: 'delete note',
            parents: [s1],
            files: [{ filename: 'Work/Original.md', status: 'removed' }],
          },
          {
            sha: s1,
            date: '2026-04-14T14:00:00Z',
            message: 'edit note',
            parents: [s4],
            files: [{ filename: 'Work/Original.md', status: 'modified' }],
          },
        ],
      }),
      'not_found',
    );
    expect(sameSecondDeleteErr.message).toContain('Git commit timestamps');

    // 3. Chain skew across midnight (22:00Z is Copenhagen midnight):
    //    s1 (21:55Z, yesterday) edits A -> s2 (22:05Z, today) renames A->B & edits Today -> s3 (21:58Z, skewed back into yesterday) deletes B
    await expectShowDataError(
      runHistory({
        indexedPaths: ['Work/Today.md'],
        commits: [
          {
            sha: s3,
            date: '2026-04-14T21:58:00Z',
            message: 'delete moved note',
            parents: [s2],
            files: [{ filename: 'Work/B.md', status: 'removed' }],
          },
          {
            sha: s2,
            date: '2026-04-14T22:05:00Z',
            message: 'rename and edit today',
            parents: [s1],
            files: [
              { filename: 'Work/B.md', previous_filename: 'Work/A.md', status: 'renamed' },
              { filename: 'Work/Today.md', status: 'modified' },
            ],
          },
          {
            sha: s1,
            date: '2026-04-14T21:55:00Z',
            message: 'edit yesterday',
            parents: [s4],
            files: [{ filename: 'Work/A.md', status: 'modified' }],
          },
        ],
      }),
      'not_found',
    );

    // 4. Nonlinear merge commit or ancestry gap -> fails closed (upstream_unavailable)
    await expectShowDataError(
      runHistory({
        indexedPaths: ['Work/A.md'],
        commits: [
          {
            sha: s2,
            date: '2026-04-14T15:00:00Z',
            message: 'merge branch',
            parents: [s1, s3],
            files: [],
          },
          {
            sha: s1,
            date: '2026-04-14T14:00:00Z',
            message: 'edit',
            parents: [s4],
            files: [{ filename: 'Work/A.md', status: 'modified' }],
          },
        ],
      }),
      'upstream_unavailable',
    );
    await expectShowDataError(
      runHistory({
        indexedPaths: ['Work/A.md'],
        commits: [
          {
            sha: s3,
            date: '2026-04-15T08:00:00Z',
            message: 'tip with missing parent s2',
            parents: [s2],
            files: [],
          },
          {
            sha: s1,
            date: '2026-04-14T14:00:00Z',
            message: 'detached edit',
            parents: [s4],
            files: [{ filename: 'Work/A.md', status: 'modified' }],
          },
        ],
      }),
      'upstream_unavailable',
    );

    // 5. Atomic single-commit A->B & B->C: tracked A resolves to B (not C)
    const chainMove = await runHistory({
      indexedPaths: ['Work/B.md', 'Work/C.md'],
      commits: [
        {
          sha: s2,
          date: '2026-04-15T08:00:00Z',
          message: 'chain rename',
          parents: [s1],
          files: [
            { filename: 'Work/B.md', previous_filename: 'Work/A.md', status: 'renamed' },
            { filename: 'Work/C.md', previous_filename: 'Work/B.md', status: 'renamed' },
          ],
        },
        {
          sha: s1,
          date: '2026-04-14T14:00:00Z',
          message: 'edit A',
          parents: [s4],
          files: [{ filename: 'Work/A.md', status: 'modified' }],
        },
      ],
    });
    expect(chainMove.command).toEqual({ operation: 'show-data', topic: 'note', notePath: 'Work/B.md' });

    // 6. Atomic single-commit swap A<->B: tracked A resolves to B (not A)
    const swapMove = await runHistory({
      indexedPaths: ['Work/A.md', 'Work/B.md'],
      commits: [
        {
          sha: s2,
          date: '2026-04-15T08:00:00Z',
          message: 'swap notes',
          parents: [s1],
          files: [
            { filename: 'Work/B.md', previous_filename: 'Work/A.md', status: 'renamed' },
            { filename: 'Work/A.md', previous_filename: 'Work/B.md', status: 'renamed' },
          ],
        },
        {
          sha: s1,
          date: '2026-04-14T14:00:00Z',
          message: 'edit A',
          parents: [s4],
          files: [{ filename: 'Work/A.md', status: 'modified' }],
        },
      ],
    });
    expect(swapMove.command).toEqual({ operation: 'show-data', topic: 'note', notePath: 'Work/B.md' });

    // 7. Overwrite X->B drops previously edited B; remove then recreate A drops previously edited A
    await expectShowDataError(
      runHistory({
        indexedPaths: ['Work/B.md'],
        commits: [
          {
            sha: s2,
            date: '2026-04-15T08:00:00Z',
            message: 'overwrite B with X',
            parents: [s1],
            files: [{ filename: 'Work/B.md', previous_filename: 'Work/X.md', status: 'renamed' }],
          },
          {
            sha: s1,
            date: '2026-04-14T14:00:00Z',
            message: 'edit B',
            parents: [s4],
            files: [{ filename: 'Work/B.md', status: 'modified' }],
          },
        ],
      }),
      'not_found',
    );
    await expectShowDataError(
      runHistory({
        indexedPaths: ['Work/A.md'],
        commits: [
          {
            sha: s3,
            date: '2026-04-15T09:00:00Z',
            message: 'recreate A',
            parents: [s2],
            files: [{ filename: 'Work/A.md', status: 'added' }],
          },
          {
            sha: s2,
            date: '2026-04-15T08:00:00Z',
            message: 'remove A',
            parents: [s1],
            files: [{ filename: 'Work/A.md', status: 'removed' }],
          },
          {
            sha: s1,
            date: '2026-04-14T14:00:00Z',
            message: 'edit A',
            parents: [s4],
            files: [{ filename: 'Work/A.md', status: 'modified' }],
          },
        ],
      }),
      'not_found',
    );

    // 8. Long (>500 char) jarvis: rename note JSON with low-similarity removed+added (and without double-applying)
    const longFolder = `Work/${'nested/'.repeat(18)}`;
    const longOld = `${longFolder}Old.md`;
    const longNew = `${longFolder}New.md`;
    const longRenameMsg = `jarvis: rename note\n\n${JSON.stringify({ from: longOld, to: longNew, note: 'a'.repeat(300) })}`;
    expect(longRenameMsg.length).toBeGreaterThan(500);
    const longRename = await runHistory({
      indexedPaths: [longNew, 'Work/Backlink.md'],
      commits: [
        {
          sha: s2,
          date: '2026-04-15T08:00:00Z',
          message: longRenameMsg,
          parents: [s1],
          files: [
            { filename: longOld, status: 'removed' },
            { filename: longNew, status: 'added' },
            { filename: 'Work/Backlink.md', status: 'modified' },
          ],
        },
        {
          sha: s1,
          date: '2026-04-14T14:00:00Z',
          message: 'edit long path note',
          parents: [s4],
          files: [{ filename: longOld, status: 'modified' }],
        },
      ],
    });
    expect(longRename.command).toEqual({ operation: 'show-data', topic: 'note', notePath: longNew });

    // jarvis: rename note metadata + Git status:'renamed' in the same commit is idempotent (not double-applied)
    const idempotentRename = await runHistory({
      indexedPaths: ['Work/Final.md'],
      commits: [
        {
          sha: s2,
          date: '2026-04-15T08:00:00Z',
          message: `jarvis: rename note\n\n${JSON.stringify({ from: 'Work/Start.md', to: 'Work/Final.md' })}`,
          parents: [s1],
          files: [{ filename: 'Work/Final.md', previous_filename: 'Work/Start.md', status: 'renamed' }],
        },
        {
          sha: s1,
          date: '2026-04-14T14:00:00Z',
          message: 'edit start',
          parents: [s4],
          files: [{ filename: 'Work/Start.md', status: 'modified' }],
        },
      ],
    });
    expect(idempotentRename.command).toEqual({ operation: 'show-data', topic: 'note', notePath: 'Work/Final.md' });

    // In-window jarvis: move note is structural and does not count as a genuine content edit
    await expectShowDataError(
      runHistory({
        indexedPaths: ['Personal/MovedOnly.md'],
        commits: [
          {
            sha: s1,
            date: '2026-04-14T14:00:00Z',
            message: 'jarvis: move note',
            parents: [s4],
            files: [
              { filename: 'Work/MovedOnly.md', status: 'removed' },
              { filename: 'Personal/MovedOnly.md', status: 'added' },
              { filename: 'Personal/Backlink.md', status: 'modified' },
            ],
          },
        ],
      }),
      'not_found',
    );

    // Malformed rename metadata fails closed instead of silently reporting absence
    await expectShowDataError(
      runHistory({
        indexedPaths: ['Work/New.md'],
        commits: [
          {
            sha: s2,
            date: '2026-04-15T08:00:00Z',
            message: 'jarvis: rename note\n\n{"from":"Work/Old.md"',
            parents: [s1],
            files: [
              { filename: 'Work/Old.md', status: 'removed' },
              { filename: 'Work/New.md', status: 'added' },
            ],
          },
          {
            sha: s1,
            date: '2026-04-14T14:00:00Z',
            message: 'edit',
            parents: [s4],
            files: [{ filename: 'Work/Old.md', status: 'modified' }],
          },
        ],
      }),
      'upstream_unavailable',
    );

    // 9. jarvis: move note and jarvis: rename folder with low-similarity removed+added files
    const moveNoteRes = await runHistory({
      indexedPaths: ['Personal/Plan.md'],
      commits: [
        {
          sha: s2,
          date: '2026-04-15T08:00:00Z',
          message: 'jarvis: move note',
          parents: [s1],
          files: [
            { filename: 'Work/Plan.md', status: 'removed' },
            { filename: 'Personal/Plan.md', status: 'added' },
          ],
        },
        {
          sha: s1,
          date: '2026-04-14T14:00:00Z',
          message: 'edit plan',
          parents: [s4],
          files: [{ filename: 'Work/Plan.md', status: 'modified' }],
        },
      ],
    });
    expect(moveNoteRes.command).toEqual({ operation: 'show-data', topic: 'note', notePath: 'Personal/Plan.md' });

    const folderMoveRes = await runHistory({
      indexedPaths: ['Work/Q2/Plan.md', 'Work/Q2/Notes.md'],
      commits: [
        {
          sha: s2,
          date: '2026-04-15T08:00:00Z',
          message: 'jarvis: rename folder',
          parents: [s1],
          files: [
            { filename: 'Work/Q1/Plan.md', status: 'removed' },
            { filename: 'Work/Q1/Notes.md', status: 'removed' },
            { filename: 'Work/Q2/Plan.md', status: 'added' },
            { filename: 'Work/Q2/Notes.md', status: 'added' },
          ],
        },
        {
          sha: s1,
          date: '2026-04-14T14:00:00Z',
          message: 'edit plan',
          parents: [s4],
          files: [{ filename: 'Work/Q1/Plan.md', status: 'modified' }],
        },
      ],
    });
    expect(folderMoveRes.command).toEqual({ operation: 'show-data', topic: 'note', notePath: 'Work/Q2/Plan.md' });

    // 10. Unresolved low-similarity move (tracked removed + unrelated added .md) fails closed; never guesses or reports absence
    await expectShowDataError(
      runHistory({
        indexedPaths: ['Personal/Unrelated.md'],
        commits: [
          {
            sha: s2,
            date: '2026-04-15T08:00:00Z',
            message: 'reorganize manually',
            parents: [s1],
            files: [
              { filename: 'Work/Plan.md', status: 'removed' },
              { filename: 'Personal/Unrelated.md', status: 'added' },
            ],
          },
          {
            sha: s1,
            date: '2026-04-14T14:00:00Z',
            message: 'edit plan',
            parents: [s4],
            files: [{ filename: 'Work/Plan.md', status: 'modified' }],
          },
        ],
      }),
      'upstream_unavailable',
    );
  });
});
