import { describe, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';
import {
  isWorkspaceControlContext,
  isWorkspaceSnapshot,
  type WorkspaceControlContext,
  type WorkspaceSnapshot,
} from '@jarvis/contracts';
import { AuthenticationDenied } from '../auth/verify.js';
import { VOICE_SUBPROTOCOL } from '../websocket.js';
import { ToolFailure, type JarvisTool, type RegisteredTool, type ToolRegistry } from './tool-registry.js';
import type { UsageBilling } from './usage-billing.js';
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
        return { items: [{ sleep_date: '2026-04-14', asleep_hours: 7.5 }, { sleep_date: '2026-04-15', asleep_hours: 7.5 }], next: null };
      }
      return { items: [{ metric_date: '2026-04-15', metric_name: 'step_count', value: 5200 }], next: null };
    });
    const gymSpy = vi.fn(async () => ({
      items: [{ gymDay: '2026-04-10', muscleGroups: ['Chest'], durationMinutes: 50, deletedAt: null }],
      hasMore: false,
      limited: false,
    }));
    const calendarSpy = vi.fn(async () => ({
      events: [{ summary: 'Lunch', startLocal: '2026-04-15 12:30' }],
      truncated: false,
    }));
    const usageSpy = vi.fn(async () => ({
      total: { dkk: 12, usd: 1.75, estimatedEntries: 0 },
      truncated: false,
    }));
    const { request } = makeRequest({
      routes: ['GET /vault/tasks'],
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
        return {
          statusCode: 200,
          body: {
            notes: [{ path: 'Work/Daily Brief.md', title: 'Daily Brief', folder: 'Work', directory: 'Work', updatedAt: '2026-04-14T10:00:00.000Z' }],
            hasMore: false,
          },
        };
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
    expect(sleepRes.command).toEqual({ operation: 'show-data', topic: 'sleep', period: 'week' });

    const trainingRes = await resolveWindowsShowData(request, { topic: 'training', muscle: 'Chest' }, new AbortController().signal, {
      now: fixedNow,
      snapshot: REAL_V2_WORKSPACE_SNAPSHOT,
    });
    expect(trainingRes.command).toEqual({ operation: 'show-data', topic: 'training', period: 'month', muscle: 'Chest' });
    expect(trainingRes.answer).toContain('1 Chest training session');

    const tasksRes = await resolveWindowsShowData(request, { topic: 'tasks' }, new AbortController().signal, {
      now: fixedNow,
      snapshot: REAL_V2_CONTROL_CONTEXT,
    });
    expect(tasksRes.command).toEqual({ operation: 'show-data', topic: 'tasks' });
    expect(tasksRes.answer).toContain('1 open task');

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

    const noteRes = await resolveWindowsShowData(request, { topic: 'note', period: 'yesterday' }, new AbortController().signal, {
      now: fixedNow,
      snapshot: REAL_V2_WORKSPACE_SNAPSHOT,
    });
    expect(noteRes.command).toEqual({ operation: 'show-data', topic: 'note', notePath: 'Work/Daily Brief.md' });

    // intent: 'view' with default period against real WorkspaceSnapshot (does not call data tool, still enforces snapshot)
    const gymCallsBefore = gymSpy.mock.calls.length;
    const trainingView = await resolveWindowsShowData(
      request,
      { topic: 'training', muscle: 'Chest', intent: 'view' },
      new AbortController().signal,
      { now: fixedNow, snapshot: REAL_V2_WORKSPACE_SNAPSHOT },
    );
    expect(trainingView.command).toEqual({ operation: 'show-data', topic: 'training', period: 'month', muscle: 'Chest' });
    expect(trainingView.answer).toContain('Opening Chest training view');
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

  it('rejects unauthenticated, wrong-owner, service-principal, and background-wake requests before calling tools', async () => {
    const toolSpy = vi.fn(async () => ({ items: [], next: null }));
    const cases: MockFixtureOptions[] = [
      { principal: null, agentPrincipal: null },
      { principal: { objectId: '00000000-0000-4000-8000-000000000001' } },
      { extraRequest: { runnerPrincipal: { kind: 'runner' } } },
      { extraRequest: { pcBridgePrincipal: { kind: 'pc' } } },
      { extraRequest: { healthConnectorPrincipal: { kind: 'jarvis-daily-connector', objectId: OWNER_ID } } },
      { extraRequest: { piMcpAccess: true } },
      { principal: { objectId: OWNER_ID }, agentPrincipal: { kind: 'jarvis-agent' } },
      { principal: null, agentPrincipal: { kind: 'jarvis-agent' }, extraRequest: { jarvisPi: 'wake' } },
      { principal: null, agentPrincipal: { kind: 'unknown-agent' } },
    ];
    for (const fixture of cases) {
      const { request } = makeRequest({ ...fixture, tools: [makeTool('health_query', toolSpy)] });
      await expectShowDataError(
        resolveWindowsShowData(request, { topic: 'steps', period: 'today' }, new AbortController().signal, { now: fixedNow }),
        'unauthorized',
      );
    }
    expect(toolSpy).not.toHaveBeenCalled();
  });

  it('rejects agentPrincipal without owner credentials on note lookup and surfaces AuthenticationDenied from tools', async () => {
    const { request: agentReq } = makeRequest({
      principal: null,
      agentPrincipal: { kind: 'jarvis-agent' },
      headers: {},
      inject: () => ({ statusCode: 200, body: { notes: [], hasMore: false } }),
    });
    await expectShowDataError(
      resolveWindowsShowData(agentReq, { topic: 'note', period: 'yesterday' }, new AbortController().signal, { now: fixedNow }),
      'unauthorized',
    );

    const { request: deniedToolReq } = makeRequest({
      tools: [makeTool('health_query', async () => { throw new AuthenticationDenied(403); })],
    });
    await expectShowDataError(
      resolveWindowsShowData(deniedToolReq, { topic: 'steps', period: 'today' }, new AbortController().signal, { now: fixedNow }),
      'unauthorized',
    );
  });

  it('honors pre-aborted and mid-flight AbortSignal for both tool calls and note inject calls', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const toolSpy = vi.fn(async () => ({ items: [], next: null }));
    const { request: req1 } = makeRequest({ tools: [makeTool('health_query', toolSpy)] });
    await expectShowDataError(
      resolveWindowsShowData(req1, { topic: 'steps', period: 'today' }, preAborted.signal, { now: fixedNow }),
      'aborted',
    );
    expect(toolSpy).not.toHaveBeenCalled();

    // Mid-flight abort during hanging tool call
    const controller = new AbortController();
    const { request: req2 } = makeRequest({
      tools: [makeTool('health_query', () => new Promise(() => { /* never settles */ }))],
    });
    const pendingTool = resolveWindowsShowData(req2, { topic: 'steps', period: 'today' }, controller.signal, { now: fixedNow });
    controller.abort();
    await expectShowDataError(pendingTool, 'aborted');

    // Mid-flight abort during hanging /notes inject call
    const noteController = new AbortController();
    const { request: req3 } = makeRequest({
      inject: () => new Promise(() => { /* never settles */ }),
    });
    const pendingNote = resolveWindowsShowData(req3, { topic: 'note', period: 'yesterday' }, noteController.signal, { now: fixedNow });
    noteController.abort();
    await expectShowDataError(pendingNote, 'aborted');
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
        items: [{ metric_date: '2026-04-15', metric_name: 'step_count', value: 8420, unit: 'count' }],
        next: null,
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
      tools: [makeTool('health_query', async () => ({ items: [], next: null }))],
    });
    const empty = await resolveWindowsShowData(emptyReq, { topic: 'steps', period: 'today' }, new AbortController().signal, { now: fixedNow });
    expect(empty.answer).toContain('No steps recorded');
    expect(empty.answer).not.toContain('0 steps');
  });

  it('resolves sleep trend from health_query across paginated results', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce({
        items: [
          { sleep_date: '2026-04-09', asleep_hours: 6.5 },
          { sleep_date: '2026-04-10', asleep_hours: 6.75 },
        ],
        next: { date: '2026-04-10', key: '2026-04-10' },
      })
      .mockResolvedValueOnce({
        items: [
          { sleep_date: '2026-04-13', total_sleep_hours: 7.5 },
          { sleep_date: '2026-04-15', asleep_hours: 8.0 },
        ],
        next: null,
      });
    const { request } = makeRequest({ tools: [makeTool('health_query', execute)] });
    const result = await resolveWindowsShowData(request, { topic: 'sleep' }, new AbortController().signal, { now: fixedNow });

    expect(result.command).toEqual({ operation: 'show-data', topic: 'sleep', period: 'week' });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(result.answer).toContain('4 nights');
    expect(result.answer).toContain('trending up');
    expect(result.answer).toContain('2026-04-15 8 h');
  });

  it('resolves Chest training for last calendar month (including year rollover & leap year) and guards truncation', async () => {
    expect(previousCalendarMonth('2026-01-10')).toEqual({ monthKey: '2025-12', startDate: '2025-12-01', endDate: '2025-12-31' });
    expect(previousCalendarMonth('2024-03-05')).toEqual({ monthKey: '2024-02', startDate: '2024-02-01', endDate: '2024-02-29' });

    const execute = vi.fn(async (input: unknown) => {
      expect(input).toEqual({ operation: 'list', limit: 100, muscleGroup: 'Chest' });
      return {
        items: [
          { gymDay: '2026-04-02', muscleGroups: ['Chest', 'Triceps'], durationMinutes: 60, deletedAt: null },
          { gymDay: '2026-03-27', muscleGroups: ['Chest'], durationMinutes: 55, deletedAt: null },
          { gymDay: '2026-03-14', muscleGroups: ['Chest', 'Core'], durationMinutes: 50, deletedAt: null },
          { gymDay: '2026-03-05', muscleGroups: ['Chest'], durationMinutes: 45, deletedAt: '2026-03-06T00:00:00Z' },
          { gymDay: '2026-02-28', muscleGroups: ['Chest'], durationMinutes: 60, deletedAt: null },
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
    expect(result.answer).toContain('2 Chest training sessions in last month (2026-03)');
    expect(result.answer).toContain('2026-03-14, 2026-03-27');
    expect(result.answer).toContain('105 min');

    // Bounded history that didn't even reach last month must fail explicitly instead of claiming 0 sessions
    const { request: truncatedReq } = makeRequest({
      tools: [makeTool('gym_sessions', async () => ({
        items: [{ gymDay: '2026-04-10', muscleGroups: ['Chest'], durationMinutes: 40, deletedAt: null }],
        hasMore: true,
        limited: true,
      }))],
    });
    await expectShowDataError(
      resolveWindowsShowData(truncatedReq, { topic: 'training', period: 'last_month', muscle: 'Chest' }, new AbortController().signal, { now: fixedNow }),
      'upstream_unavailable',
    );
  });

  it('resolves overdue Work tasks respecting owner date/time boundaries and preferring owner /vault/tasks route', async () => {
    const taskPayload = {
      items: [
        { text: 'Submit Q1 report', scope: 'work', done: false, dueDate: '2026-04-14', dueAt: null },
        { text: 'Morning deadline', scope: 'work', done: false, dueDate: '2026-04-15', dueAt: '2026-04-15T11:00:00+02:00' },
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
    expect(result.answer).toContain('2 overdue Work tasks');
    expect(result.answer).toContain('Submit Q1 report');
    expect(result.answer).toContain('Morning deadline');
    expect(result.answer).not.toContain('Afternoon deadline');
    expect(result.answer).not.toContain('Due today no time');
    expect(result.answer).not.toContain('Personal overdue');
    expect(logCalls).toHaveLength(0);

    // Also works through vault_search tool when called via jarvis-agent (no /vault/tasks owner route)
    const vaultSearch = vi.fn(async (input: unknown) => {
      expect(input).toEqual({ kind: 'tasks', state: 'open', k: 40 });
      return { ...taskPayload, truncated: true };
    });
    const { request: agentReq } = makeRequest({
      principal: null,
      agentPrincipal: { kind: 'jarvis-agent' },
      tools: [makeTool('vault_search', vaultSearch)],
    });
    const agentResult = await resolveWindowsShowData(
      agentReq,
      { topic: 'tasks', scope: 'work', filter: 'overdue' },
      new AbortController().signal,
      { now: fixedNow },
    );
    expect(agentResult.answer).toContain('2 overdue Work tasks');
    expect(agentResult.answer).toContain('task list truncated');

    // Tasks due tomorrow scoped to Work (uses owner timezone for dueAt)
    const tomorrowPayload = {
      items: [
        { text: 'Tomorrow morning sync', scope: 'work', done: false, dueDate: null, dueAt: '2026-04-16T08:00:00+02:00' },
        { text: 'Late tonight UTC is tomorrow CEST', scope: 'work', done: false, dueDate: null, dueAt: '2026-04-15T22:30:00Z' },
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
    expect(tomorrowResult.answer).toContain('2 open Work tasks due tomorrow (2026-04-16)');
    expect(tomorrowResult.answer).toContain('Tomorrow morning sync');
    expect(tomorrowResult.answer).toContain('Late tonight UTC is tomorrow CEST');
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
    expect(result.answer).toContain('Personal calendar free periods of at least 15 minutes');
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

  it('resolves ordinary calendar last_month view without availability', async () => {
    const listEvents = vi.fn(async (input: unknown) => {
      expect(input).toEqual({ start: '2026-03-01', end: '2026-03-31', maxResults: 100 });
      return {
        events: [{ summary: 'Dentist', startLocal: '2026-03-12 10:00' }],
        truncated: false,
      };
    });
    const { request } = makeRequest({ tools: [makeTool('calendar_list_events', listEvents)] });
    const result = await resolveWindowsShowData(
      request,
      { topic: 'calendar', period: 'last_month' },
      new AbortController().signal,
      { now: fixedNow, snapshot: FULL_V2_SNAPSHOT },
    );
    expect(result.command).toEqual({ operation: 'show-data', topic: 'calendar', period: 'last_month' });
    expect('availability' in result.command).toBe(false);
    expect(isValidWindowsShowDataCommand(result.command)).toBe(true);
    expect(result.answer).toContain('1 personal calendar event for 2026-03-01 to 2026-03-31');
  });

  it('resolves usage costs from get_usage and usageBilling without fabricating unavailable values', async () => {
    const getUsage = vi.fn(async (input: unknown) => {
      expect(input).toEqual({ period: 'current_month' });
      return {
        total: { dkk: 142.5, usd: 20.75, estimatedEntries: 1 },
        truncated: false,
      };
    });
    const usageBilling: UsageBilling = {
      azure: vi.fn(async (period, groupBy) => {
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
            previous: { from: '2026-03-01', to: '2026-03-15', total: 290 },
            groups: [],
            groupCount: 0,
            series: [],
            daily: [],
          },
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
    expect(result.answer).toContain('142.50 DKK');
    expect(result.answer).toContain('20.75 USD');
    expect(result.answer).toContain('includes estimates');
    expect(result.answer).toContain('310.25 DKK');
    expect(result.answer).toContain('2026-04-14');

    // Unavailable Azure bill with working model usage is disclosed explicitly, never fabricated as 0
    const unavailableBilling: UsageBilling = {
      azure: vi.fn(async () => ({
        period: 'last_month' as const,
        groupBy: 'service' as const,
        timeZone: 'Europe/Copenhagen',
        today: '2026-04-15',
        bill: { status: 'unavailable' as const, reason: 'down', checkedAt: '2026-04-15T10:00:00Z' },
        budget: { status: 'not_connected' as const, reason: 'none', checkedAt: '2026-04-15T10:00:00Z' },
      })),
      github: vi.fn(async () => ({ status: 'not_connected' as const, reason: 'none', checkedAt: '' })),
      close: async () => undefined,
    };
    const { request: partialUsageReq } = makeRequest({
      tools: [makeTool('get_usage', async () => ({ total: { dkk: 50, usd: 7.25, estimatedEntries: 0 }, truncated: false }))],
      usageBilling: unavailableBilling,
    });
    const partialUsage = await resolveWindowsShowData(
      partialUsageReq,
      { topic: 'usage', period: 'last_month' },
      new AbortController().signal,
      { now: fixedNow },
    );
    expect(partialUsage.answer).toContain('50.00 DKK');
    expect(partialUsage.answer).toContain('Azure bill: currently unavailable');
  });
});

describe('windows-show-data note resolution (actual edit metadata, timezone, ambiguity)', () => {
  // 2026-04-15T10:00:00Z => today is 2026-04-15, yesterday is 2026-04-14 in Europe/Copenhagen (CEST +02:00)
  // Yesterday window in UTC: [2026-04-13T22:00:00Z, 2026-04-14T22:00:00Z)
  const fixedNow = () => new Date('2026-04-15T10:00:00Z');

  it('resolves the unique note edited yesterday using owner timezone boundaries (including Voice WebSocket token)', async () => {
    const pages = [
      {
        notes: [
          // 2026-04-14T22:15:00Z is 2026-04-15 00:15 CEST => TODAY, must NOT match yesterday!
          { path: 'Work/Midnight Today.md', title: 'Midnight Today', folder: 'Work', directory: 'Work', updatedAt: '2026-04-14T22:15:00.000Z' },
          // 2026-04-13T22:30:00Z is 2026-04-14 00:30 CEST => YESTERDAY, MUST match!
          { path: 'Work/Architecture Brief.md', title: 'Architecture Brief', folder: 'Work', directory: 'Work', updatedAt: '2026-04-13T22:30:00.000Z' },
        ],
        hasMore: true,
      },
      {
        notes: [
          // 2026-04-13T21:59:00Z is 2026-04-13 23:59 CEST => two days ago, stops pagination!
          { path: 'Personal/Earlier.md', title: 'Earlier', folder: 'Personal', directory: 'Personal', updatedAt: '2026-04-13T21:59:00.000Z' },
        ],
        hasMore: true,
      },
    ];
    let pageCalls = 0;
    const { request, logCalls } = makeRequest({
      method: 'GET',
      routeUrl: '/voice',
      headers: {
        upgrade: 'websocket',
        'sec-websocket-protocol': `${VOICE_SUBPROTOCOL}, jarvis.auth.aaa.bbb.ccc`,
      },
      inject: ({ url, headers }) => {
        expect(headers?.authorization).toBe('Bearer aaa.bbb.ccc');
        expect(url).toContain('/notes?sort=updated&limit=100');
        return { statusCode: 200, body: pages[pageCalls++]! };
      },
    });

    const result = await resolveWindowsShowData(
      request,
      { topic: 'note', period: 'yesterday' },
      new AbortController().signal,
      { now: fixedNow },
    );

    expect(pageCalls).toBe(2);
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
      inject: () => ({
        statusCode: 200,
        body: {
          notes: [
            { path: 'Work/Secret Project Alpha.md', title: 'Secret Project Alpha', folder: 'Work', directory: 'Work', updatedAt: '2026-04-14T14:00:00.000Z' },
            { path: 'Personal/Private Diary.md', title: 'Private Diary', folder: 'Personal', directory: 'Personal', updatedAt: '2026-04-14T08:00:00.000Z' },
          ],
          hasMore: false,
        },
      }),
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

  it('throws not_found when no note was edited yesterday, and upstream_unavailable when page bound is exceeded', async () => {
    const { request: noneReq } = makeRequest({
      inject: () => ({
        statusCode: 200,
        body: {
          notes: [
            { path: 'Work/Old.md', title: 'Old', folder: 'Work', directory: 'Work', updatedAt: '2026-04-10T10:00:00.000Z' },
          ],
          hasMore: false,
        },
      }),
    });
    await expectShowDataError(
      resolveWindowsShowData(noneReq, { topic: 'note', period: 'yesterday' }, new AbortController().signal, { now: fixedNow }),
      'not_found',
    );

    let pagesSeen = 0;
    const { request: boundedReq } = makeRequest({
      inject: () => {
        pagesSeen += 1;
        return {
          statusCode: 200,
          body: {
            notes: [{ path: `Work/Today-${pagesSeen}.md`, title: `Today ${pagesSeen}`, folder: 'Work', directory: 'Work', updatedAt: '2026-04-15T08:00:00.000Z' }],
            hasMore: true,
          },
        };
      },
    });
    await expectShowDataError(
      resolveWindowsShowData(boundedReq, { topic: 'note', period: 'yesterday' }, new AbortController().signal, { now: fixedNow }),
      'upstream_unavailable',
    );
    expect(pagesSeen).toBe(10);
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
    const stepsSpy = vi.fn(async () => ({ items: [], next: null }));
    const { request } = makeRequest({
      tools: [makeTool('health_query', stepsSpy)],
      inject: () => ({
        statusCode: 200,
        body: {
          notes: [{ path: 'Work/Yesterday.md', title: 'Yesterday', folder: 'Work', directory: 'Work', updatedAt: '2026-04-14T12:00:00.000Z' }],
          hasMore: false,
        },
      }),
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

    // Note view-only STILL resolves authoritative server notePath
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
    await expectShowDataError(
      resolveWindowsShowData(failReq, { topic: 'sleep', period: 'week' }, new AbortController().signal, { now: fixedNow }),
      'upstream_unavailable',
    );
    expect(failingTool).toHaveBeenCalledTimes(1);
  });
});
