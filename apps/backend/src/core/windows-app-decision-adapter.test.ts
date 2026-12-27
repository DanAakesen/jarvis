import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';
import {
  isWorkspaceCommand,
  isWorkspaceSnapshot,
  type WorkspaceCommand,
  type WorkspaceControlEntry,
  type WorkspaceControlShowDataCapability,
  type WorkspaceSnapshot,
} from '@jarvis/contracts';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createLogger } from '../logging.js';
import { createBrowserAgent, createBrowserAgentModule } from './browser-agent.js';
import type { ConversationAgent, ConversationAgentInput } from './chat-agent.js';
import { createConversationModule } from './conversation.js';
import type { ConversationStore } from './conversation-store.js';
import { coreModule } from './index.js';
import { createPiAuth } from '../auth/pi-credential.js';
import {
  createDecisionResolver,
  createSingleAttemptDecisionSender,
} from './decision-provider.js';
import { confirmToolCall, type ToolCallRecord, type ToolCallStore } from './tool-calls.js';
import { classifyResultStatus } from '../pi/action-outcome.js';
import {
  DEFAULT_WINDOWS_APP_DECISION_MAX_REQUEST_BYTES,
  WindowsAppDecisionTurnLedger,
  bridgeShowDataPlanToResolverRequest,
  executeWindowsAppDecisionOutcome,
  measureDecisionRequest,
  prepareWindowsAppDecisionRequest,
  runWindowsAppDecisionTurn,
  stripDuplicateV1ControlTargets,
  type WindowsAppBaseReflexTarget,
} from './windows-app-decision-adapter.js';
import {
  WINDOWS_DECISION_MAX_REQUEST_BYTES,
  WINDOWS_OWNER_TEXT_MAX_CHARS,
} from './windows-app-decision-contract.js';
import {
  DECISION_CHOICE_MAX_OPTIONS,
  WINDOWS_APP_DECISION_QUESTION_PREFIX,
  WINDOWS_APP_DECISION_STATE_KEY,
  WINDOWS_APP_OPAQUE_SELECTION_REF,
  WINDOWS_APP_V2_WHOLE_REQUEST_INSTRUCTIONS,
  type ReflexDecisionRequestShape,
  type WindowsAppShowDataPlanOutcome,
} from './windows-app-decision.js';
import {
  createJevReflexClassifier,
  createReflexTargets,
  createWorkspaceReflexTargets,
  executeReflexAction,
  findChatReflexReplay,
  maxDecisionChoices,
  runReflexTurn,
  startWindowsVoiceFastPath,
  windowsFastPathOutcome,
  type ReflexTarget,
  type WindowsV2ReflexContext,
} from './reflex.js';
import { listWindowsWebDestinations } from './web-destinations.js';
import { runModelToolCall } from './tool-origin.js';
import { ToolFailure, type RegisteredTool } from './tool-registry.js';
import { type VaultNoteHistoryReader } from '../vault/index.js';
import { WindowsShowDataError } from './windows-show-data.js';
import { windowsTurn, type WindowsTurnOrigin } from './windows-origin.js';
import { WorkspaceCommandBroker, workspaceCommandTool } from './workspace-commands.js';

const OWNER_ID = '00000000-0000-4000-8000-000000000001';
const CLIENT_ID = '11111111-1111-4111-8111-111111111111';
const OWNER_ZONE = 'Europe/Copenhagen';

/** The owner's calendar day for a stored health record; production resolves "today" in the owner zone, not UTC. */
function ownerDateKey(at: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: OWNER_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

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

const fullShowDataCapabilities: readonly WorkspaceControlShowDataCapability[] = [
  { topic: 'steps', periods: ['today', 'week', 'month'] },
  { topic: 'sleep', periods: ['week', 'month', 'last_month'] },
  { topic: 'training', periods: ['week', 'month', 'last_month'], muscle: true },
  { topic: 'tasks', periods: ['today', 'tomorrow'], scopes: ['all', 'personal', 'work'], filters: ['overdue'] },
  { topic: 'calendar', periods: ['today', 'tomorrow', 'week', 'month', 'last_month'], filters: ['free'] },
  { topic: 'usage', periods: ['week', 'month', 'last_month'] },
  { topic: 'note' },
];

function makeBaseDecisionRequest(
  text: string,
  options?: {
    readonly legacyControlChoices?: number;
    readonly voice?: boolean;
  },
): ReflexDecisionRequestShape {
  const targetCriteria: Record<string, string> = {
    main_agent: 'Use the main Jarvis agent.',
    open_tasks: 'Open the Tasks page with arguments {"operation":"navigate","page":"notes"}',
    open_calendar: 'Open the Calendar page with arguments {"operation":"navigate","page":"calendar"}',
  };
  const legacyCount = options?.legacyControlChoices ?? 0;
  for (let i = 1; i <= legacyCount; i += 1) {
    targetCriteria[`win_ctrl_${i}`] =
      `Select control ${i} "Control label ${i} — detailed workspace card item for realistic prompt sizing" with arguments {"operation":"control","revision":"rev-40","ref":"ctrl_${i}","action":"select"}`;
  }
  return {
    model: 'jev-latest',
    state: {
      text: text.trim(),
      situation:
        "Dan is speaking or typing directly to Jarvis in Jarvis's own chat or voice interface, so his requests are addressed to Jarvis unless he is clearly talking to someone else.",
      ...(options?.voice ? { already_executed: [] } : {}),
    },
    questions: {
      addressed: {
        type: 'noul',
        instructions: 'Is Dan directly addressing Jarvis with this turn?',
      },
      intent: {
        type: 'choice',
        instructions: 'Classify the requested intent.',
        criteria: {
          action: 'Dan asks Jarvis to perform an action.',
          question: 'Dan asks Jarvis for information or an answer.',
          other: 'No clear request is present.',
        },
      },
      target: {
        type: 'choice',
        instructions: 'Choose one exact route. Use main_agent unless one listed safe action completely matches the request.',
        criteria: targetCriteria,
      },
      needs_confirmation: {
        type: 'noul',
        instructions: 'Would the requested action have an external effect or require explicit confirmation?',
      },
      ...(options?.voice
        ? {
            complete_command: {
              type: 'noul',
              instructions: 'Does the latest stable transcript contain a new, complete command not already listed as executed?',
            },
          }
        : {}),
    },
  };
}

function makeRichV2Snapshot(options?: {
  readonly revision?: string;
  readonly surface?: string;
  readonly targetCount?: number;
  readonly recentCount?: number;
  readonly showData?: readonly WorkspaceControlShowDataCapability[];
  readonly includeDraftWindow?: boolean;
  readonly draftBody?: string;
  readonly draftSelection?: string;
  readonly toggleChecked?: boolean;
}): WorkspaceSnapshot {
  const revision = options?.revision ?? 'rev-1';
  const surface = options?.surface ?? 'home';
  const targetCount = options?.targetCount ?? 6;
  const recentCount = options?.recentCount ?? 2;
  const targets: WorkspaceControlEntry[] = [
    {
      ref: 'sw_dark',
      label: 'Dark mode',
      actions: ['enable', 'disable'],
      checked: options?.toggleChecked ?? false,
    },
    {
      ref: 'draft_body',
      label: 'Reply draft to Alex',
      actions: ['append', 'replace', 'save'],
    },
    {
      ref: 'widget_steps',
      label: 'Steps widget',
      actions: ['grow', 'shrink', 'move-before', 'move-after', 'save'],
    },
    {
      ref: 'widget_sleep',
      label: 'Sleep widget',
      actions: ['grow', 'shrink', 'move-before', 'move-after', 'save'],
    },
    {
      ref: 'nav_tasks',
      label: 'Go to Tasks page',
      actions: ['select'],
    },
    {
      ref: 'row_note_1',
      label: 'Weekly planning note',
      actions: ['open'],
    },
  ];
  for (let i = targets.length + 1; i <= targetCount; i += 1) {
    targets.push({
      ref: `ctrl_${i}`,
      label: `Workspace control ${i} — realistic home dashboard tile or list row label`,
      actions: i % 3 === 0 ? ['select', 'open'] : ['select'],
    });
  }
  const recent: WorkspaceControlEntry[] = [];
  for (let i = 1; i <= recentCount; i += 1) {
    recent.push({
      ref: `recent_${i}`,
      label: `Recent workspace item ${i} — opened earlier today`,
      actions: ['resume'],
    });
  }

  const snapshot: WorkspaceSnapshot = {
    contextPanelOpen: false,
    view: { page: 'home' },
    device: { kind: 'desktop' },
    windows: options?.includeDraftWindow
      ? [
          {
            viewId: 'win-mail-draft-1',
            title: 'Reply to Alex',
            state: 'open',
            front: true,
            selection: options.draftSelection ?? options.draftBody ?? 'See you at 14:00 tomorrow.',
          },
        ]
      : [],
    controlContext: {
      version: 2,
      revision,
      surface,
      targets: targets.slice(0, targetCount),
      recent,
      showData: [...(options?.showData ?? fullShowDataCapabilities)],
    },
  };
  expect(isWorkspaceSnapshot(snapshot)).toBe(true);
  return snapshot;
}

function makeV1Snapshot(): WorkspaceSnapshot {
  const snapshot: WorkspaceSnapshot = {
    contextPanelOpen: false,
    view: { page: 'home' },
    device: { kind: 'desktop' },
    windows: [],
    controlContext: {
      revision: 'rev-v1',
      surface: 'home',
      targets: [{ ref: 'nav_tasks', label: 'Go to Tasks page', actions: ['select'] }],
      recent: [],
    },
  };
  expect(isWorkspaceSnapshot(snapshot)).toBe(true);
  return snapshot;
}

interface TestHarness {
  readonly broker: WorkspaceCommandBroker;
  readonly origin: WindowsTurnOrigin;
  readonly sessionId: string;
  readonly sentCommands: WorkspaceCommand[];
  readonly toolCalls: Array<{ readonly name: string; readonly args: Record<string, unknown>; readonly request: FastifyRequest }>;
  readonly injectCalls: string[];
  readonly request: FastifyRequest;
  setNow(epochMs: number): void;
  setAutoAck(mode: 'apply' | 'decline' | 'error' | 'disconnect' | 'none'): void;
  disconnect(): void;
}

function createTestHarness(options?: {
  readonly snapshot?: WorkspaceSnapshot;
  readonly origin?: WindowsTurnOrigin;
  readonly initialNowMs?: number;
  readonly healthResult?: unknown;
  readonly healthError?: Error;
  readonly gymSessionsResult?: unknown;
  readonly freeSlotsResult?: unknown;
  readonly freeSlotsError?: Error;
  readonly onFreeSlotsCall?: () => Promise<void> | void;
  readonly notesSearchResult?: unknown;
  readonly tasksResult?: unknown;
  readonly usageResult?: unknown;
  readonly vaultNoteHistory?: VaultNoteHistoryReader;
}): TestHarness {
  let nowMs = options?.initialNowMs ?? Date.parse('2026-03-29T10:00:00.000Z');
  const broker = new WorkspaceCommandBroker(() => nowMs);
  const sentCommands: WorkspaceCommand[] = [];
  const toolCalls: Array<{ readonly name: string; readonly args: Record<string, unknown>; readonly request: FastifyRequest }> = [];
  const injectCalls: string[] = [];
  let ackMode: 'apply' | 'decline' | 'error' | 'disconnect' | 'none' = 'apply';
  let sessionId = '';

  const connected = broker.connect(
    OWNER_ID,
    (event, data) => {
      if (event !== 'workspace-command') return true;
      const frame = data as { command: WorkspaceCommand };
      // Verify EVERY dispatched command against the real shared @jarvis/contracts JS validator.
      expect(isWorkspaceCommand(frame.command)).toBe(true);
      sentCommands.push(frame.command);
      if (ackMode === 'apply') {
        queueMicrotask(() => {
          // Installed apps/windows workspace-feed.mjs sendReceipt omits x-jarvis-windows-client.
          broker.acknowledge(OWNER_ID, sessionId, frame.command.commandId, true);
        });
      } else if (ackMode === 'decline') {
        queueMicrotask(() => {
          // Real refusal receipt: applied:false, outcome:'refused', safe synthetic reason, no client header.
          broker.acknowledge(
            OWNER_ID,
            sessionId,
            frame.command.commandId,
            false,
            'Synthetic raw refusal detail: widget-742 locked',
            'refused',
          );
        });
      } else if (ackMode === 'error') {
        queueMicrotask(() => {
          // Real client-error receipt: applied:false, outcome:'error', synthetic sensitive error detail.
          broker.acknowledge(
            OWNER_ID,
            sessionId,
            frame.command.commandId,
            false,
            'Synthetic raw error secret: token-999',
            'error',
          );
        });
      } else if (ackMode === 'disconnect') {
        queueMicrotask(() => {
          connected.close();
        });
      }
      return true;
    },
    false,
    CLIENT_ID,
  );
  sessionId = connected.sessionId;
  const snapshot = options?.snapshot ?? makeRichV2Snapshot();
  expect(broker.updateSnapshot(OWNER_ID, sessionId, snapshot, CLIENT_ID)).toBe(true);

  const origin: WindowsTurnOrigin = options?.origin ?? {
    ownerId: OWNER_ID,
    clientId: CLIENT_ID,
    surface: 'desktop',
  };

  const tools = new Map<string, { execute: (args: Record<string, unknown>, req: FastifyRequest, sig: AbortSignal) => Promise<unknown> }>([
    [
      'health_query',
      {
        execute: async (args, req) => {
          toolCalls.push({ name: 'health_query', args, request: req });
          if (options?.healthError) throw options.healthError;
          return options?.healthResult ?? makeHealthQueryPayload([{ metric_date: '2026-03-29', value: 9420 }]);
        },
      },
    ],
    [
      'gym_sessions',
      {
        execute: async (args, req) => {
          toolCalls.push({ name: 'gym_sessions', args, request: req });
          return options?.gymSessionsResult ?? {
            items: [
              {
                id: '11111111-1111-4111-8111-111111111201',
                sessionType: 'chest_triceps_core',
                muscleGroups: ['Chest', 'Triceps', 'Core'],
                title: null,
                startedAt: '2026-03-26T10:00:00.000Z',
                durationMinutes: 55,
                note: null,
                deletedAt: null,
                updatedAt: '2026-03-26T11:00:00.000Z',
                revision: 1,
                vault: 'synced',
              },
              {
                id: '11111111-1111-4111-8111-111111111202',
                sessionType: 'chest_triceps_core',
                muscleGroups: ['Chest', 'Triceps', 'Core'],
                title: null,
                startedAt: '2026-03-22T10:00:00.000Z',
                durationMinutes: 50,
                note: null,
                deletedAt: null,
                updatedAt: '2026-03-22T11:00:00.000Z',
                revision: 1,
                vault: 'synced',
              },
            ],
            limited: false,
          };
        },
      },
    ],
    [
      'get_usage',
      {
        execute: async (args, req) => {
          toolCalls.push({ name: 'get_usage', args, request: req });
          return options?.usageResult ?? {
            period: 'month',
            from: '2026-04-01T00:00:00.000Z',
            to: '2026-04-19T12:00:00.000Z',
            totalCostUsd: 1.25,
            entries: [],
            unpricedToolCalls: [],
          };
        },
      },
    ],
    [
      'vault_search',
      {
        execute: async (args, req) => {
          toolCalls.push({ name: 'vault_search', args, request: req });
          return { items: [], truncated: false };
        },
      },
    ],
    [
      'calendar_find_free_slots',
      {
        execute: async (args, req) => {
          toolCalls.push({ name: 'calendar_find_free_slots', args, request: req });
          if (options?.onFreeSlotsCall) await options.onFreeSlotsCall();
          if (options?.freeSlotsError) throw options.freeSlotsError;
          return options?.freeSlotsResult ?? {
            timeZone: OWNER_ZONE,
            durationMinutes: typeof args.durationMinutes === 'number' ? args.durationMinutes : 15,
            slots: [
              {
                start: '2026-03-29T08:00:00.000Z',
                end: '2026-03-29T09:30:00.000Z',
                startLocal: '2026-03-29 10:00',
                endLocal: '2026-03-29 11:30',
              },
              {
                start: '2026-03-29T12:00:00.000Z',
                end: '2026-03-29T13:00:00.000Z',
                startLocal: '2026-03-29 14:00',
                endLocal: '2026-03-29 15:00',
              },
            ],
            truncated: false,
          };
        },
      },
    ],
  ]);

  const request = {
    id: `req-${randomUUID()}`,
    principal: { objectId: OWNER_ID },
    headers: { authorization: 'Bearer test-owner-token' },
    server: {
      ownerObjectId: OWNER_ID,
      workspaceCommands: broker,
      toolCallStore: { record: vi.fn().mockResolvedValue(undefined) },
      jarvisTools: {
        list: () => [],
        get: (name: string) => tools.get(name),
      },
      ...(options?.vaultNoteHistory ? { vaultNoteHistory: options.vaultNoteHistory } : {}),
      hasRoute: ({ url }: { method: string; url: string }) => url === '/notes' || url === '/vault/tasks',
      inject: async (opts: { method: string; url: string }) => {
        injectCalls.push(`${opts.method} ${opts.url}`);
        if (opts.url.startsWith('/vault/tasks')) {
          return {
            statusCode: 200,
            json: () => options?.tasksResult ?? { items: [], truncated: false },
          };
        }
        return {
          statusCode: 200,
          json: () =>
            options?.notesSearchResult ?? {
              hasMore: false,
              notes: [
                {
                  path: 'Personal/Project Alpha.md',
                  title: 'Project Alpha',
                  updatedAt: '2026-03-28T16:30:00.000Z',
                },
              ],
            },
        };
      },
    },
  } as unknown as FastifyRequest;

  return {
    broker,
    origin,
    sessionId,
    sentCommands,
    toolCalls,
    injectCalls,
    request,
    setNow: (epochMs: number) => {
      nowMs = epochMs;
    },
    setAutoAck: (mode: 'apply' | 'decline' | 'error' | 'disconnect' | 'none') => {
      ackMode = mode;
    },
    disconnect: () => {
      connected.close();
    },
  };
}

function noul(value: number) {
  return { type: 'noul' as const, noul: value };
}

function choice(selected: string, confidence = 0.96, probabilities?: Record<string, number>) {
  return {
    type: 'choice' as const,
    choice: selected,
    confidence,
    ...(probabilities ? { probabilities } : {}),
  };
}

/** Builds a complete native Decision response envelope (`{ answers }`) filling neutral defaults for asked questions. */
function makeNativeDecisionResponse(
  preparedRequest: ReflexDecisionRequestShape,
  overrides: Record<string, unknown>,
): { readonly answers: Record<string, unknown> } {
  const answers: Record<string, unknown> = {
    addressed: noul(0.99),
    intent: choice('action', 0.96),
    target: choice('main_agent', 0.95),
    needs_confirmation: noul(0.02),
  };
  for (const [key, q] of Object.entries(preparedRequest.questions)) {
    if (key in answers) continue;
    const question = q as { type: 'noul' | 'choice'; criteria?: Record<string, string> };
    if (question.type === 'noul') {
      answers[key] = noul(key === 'win_app_single_action' ? 0.98 : 0.02);
    } else if (question.criteria) {
      const fallback = 'none' in question.criteria
        ? 'none'
        : 'unspecified' in question.criteria
          ? 'unspecified'
          : Object.keys(question.criteria)[0]!;
      answers[key] = choice(fallback, 0.95);
    }
  }
  return { answers: { ...answers, ...overrides } };
}

describe('windows-app-decision-adapter', () => {
  describe('40-control native Decision request size measurement & bounding', () => {
    it('measures realistic 40-control + 10-recent screens and enforces bounded request sizes', () => {
      const snapshot40 = makeRichV2Snapshot({
        revision: 'rev-40',
        targetCount: 40,
        recentCount: 10,
        includeDraftWindow: true,
        draftBody: 'Hi Alex, let us meet tomorrow at 14:00 to review the deployment checklist.',
      });
      const text = 'Replace "14:00" with "15:30" in the reply draft to Alex';
      const harness = createTestHarness({ snapshot: snapshot40 });

      const baseWithoutLegacyControls = makeBaseDecisionRequest(text, { legacyControlChoices: 0 });
      const baseWith40LegacyControls = makeBaseDecisionRequest(text, { legacyControlChoices: 40 });

      const cleanPrep = windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(harness.request, baseWithoutLegacyControls, { text }),
      );
      const duplicateLegacyPrep = windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(harness.request, baseWith40LegacyControls, { text }),
      );

      expect(cleanPrep.status).toBe('eligible');
      expect(duplicateLegacyPrep.status).toBe('eligible');
      if (cleanPrep.status !== 'eligible' || duplicateLegacyPrep.status !== 'eligible') return;

      // Every choice question stays within the real Decision choice-option cap (DECISION_CHOICE_MAX_OPTIONS = 255).
      expect(cleanPrep.metrics.largestChoiceQuestionOptions).toBeLessThanOrEqual(DECISION_CHOICE_MAX_OPTIONS);
      expect(duplicateLegacyPrep.metrics.largestChoiceQuestionOptions).toBeLessThanOrEqual(DECISION_CHOICE_MAX_OPTIONS);
      // Both fit well under the shared 256 KiB bound, and omitting duplicate legacy v1 control targets saves substantial bytes.
      expect(cleanPrep.metrics.augmentedBytes).toBeLessThan(DEFAULT_WINDOWS_APP_DECISION_MAX_REQUEST_BYTES);
      expect(duplicateLegacyPrep.metrics.augmentedBytes).toBeLessThan(DEFAULT_WINDOWS_APP_DECISION_MAX_REQUEST_BYTES);
      expect(duplicateLegacyPrep.metrics.baseBytes).toBeGreaterThan(cleanPrep.metrics.baseBytes);
      expect(cleanPrep.metrics.augmentedBytes).toBeLessThan(duplicateLegacyPrep.metrics.augmentedBytes);

      // Verify exact byte helper agrees with serialized JSON UTF-8 length.
      const remeasured = measureDecisionRequest(cleanPrep.request, cleanPrep.metrics.baseBytes);
      expect(remeasured.augmentedBytes).toBe(Buffer.byteLength(JSON.stringify(cleanPrep.request), 'utf8'));

      // Tight ceiling downgrades full screen augmentation to a single minimal route classification so ordinary questions stay usable.
      const degradedTooLarge = windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(harness.request, baseWithoutLegacyControls, {
          text,
          maxRequestBytes: 4096,
        }),
      );
      expect(degradedTooLarge.status).toBe('degraded');
      if (degradedTooLarge.status === 'degraded') {
        expect(degradedTooLarge.degradedReason).toBe('decision_request_too_large');
        expect(degradedTooLarge.degradedError.code).toBe('failed');
        expect(degradedTooLarge.metrics.augmentedBytes).toBeLessThanOrEqual(4096);
        expect(Object.keys(degradedTooLarge.request.questions)).toContain('win_app_route');
      }

      // When even the minimal route classification exceeds the ceiling, fail closed BEFORE any Decision provider call.
      const tooLarge = windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(harness.request, baseWithoutLegacyControls, {
          text,
          maxRequestBytes: 128,
        }),
      );
      expect(tooLarge.status).toBe('error');
      if (tooLarge.status === 'error') {
        expect(tooLarge.error.code).toBe('failed');
        expect(tooLarge.error.reason).toBe('decision_request_too_large');
        expect(tooLarge.error.terminal).toBe(true);
        expect(tooLarge.error.retryable).toBe(false);
        expect(tooLarge.error.fallbackToPi).toBe(false);
        expect(tooLarge.error.dispatchState).toBe('not_sent');
      }
    });

    it('deduplicates real createWorkspaceReflexTargets v1 control choices on a maximized 40+10 screen while preserving non-control targets', () => {
      // Maximize every contract-legal bound on a 40-target + 10-recent v2 screen (80-char labels, full v1+v2 actions, 7 showData topics, draft window).
      const targets40: WorkspaceControlEntry[] = Array.from({ length: 40 }, (_, i) => ({
        ref: `target_${String(i + 1).padStart(2, '0')}`,
        label: `Maximal workspace target ${String(i + 1).padStart(2, '0')} — dense home dashboard tile control label padded to 80`.slice(0, 80),
        actions: i === 0
          ? ['enable', 'disable']
          : i === 1
            ? ['append', 'replace', 'save']
            : i < 8
              ? ['select', 'open', 'grow', 'shrink', 'move-before', 'move-after', 'save']
              : ['select', 'open', 'activate'],
        ...(i === 0 ? { checked: false } : {}),
      }));
      const recent10: WorkspaceControlEntry[] = Array.from({ length: 10 }, (_, i) => ({
        ref: `recent_${String(i + 1).padStart(2, '0')}`,
        label: `Maximal recent item ${String(i + 1).padStart(2, '0')} — earlier workspace panel restored from session history`.slice(0, 80),
        actions: ['resume'],
      }));
      const maxSnapshot: WorkspaceSnapshot = {
        contextPanelOpen: true,
        view: { page: 'home' },
        device: { kind: 'desktop' },
        windows: [
          {
            viewId: 'win-draft-max-1',
            title: 'Reply draft to Alex — Q2 release readiness',
            state: 'open',
            front: true,
            selection: 'See you at 14:00 tomorrow in room 4B.',
          },
          {
            viewId: 'win-notes-max-2',
            title: 'Weekly Architecture Notes',
            state: 'open',
            front: false,
          },
        ],
        controlContext: {
          version: 2,
          revision: 'rev-max-40-10',
          surface: 'home',
          targets: targets40,
          recent: recent10,
          showData: [...fullShowDataCapabilities],
        },
      };
      expect(isWorkspaceSnapshot(maxSnapshot)).toBe(true);

      const registeredWorkspaceTool: RegisteredTool = { ...workspaceCommandTool, moduleId: 'core' };
      const realWorkspaceTargets = createWorkspaceReflexTargets(registeredWorkspaceTool, maxSnapshot, {
        windows: true,
        health: true,
      });
      const pcOpenTool: RegisteredTool = {
        name: 'pc_open',
        description: 'Open an app on the PC',
        inputSchema: { type: 'object' },
        execute: async () => ({ ok: true }),
        moduleId: 'pc',
      };
      const allBaseTargets: ReflexTarget[] = [
        ...realWorkspaceTargets,
        {
          choice: 'pc_open_spotify',
          tool: pcOpenTool,
          description: 'Open Spotify on the PC',
          arguments: { app: 'Spotify' },
        },
      ];

      // Build the exact base Decision request criteria shape that createJevReflexClassifier constructs from targets.
      const buildBaseWithTargets = (text: string, targets: readonly ReflexTarget[], voice: boolean): ReflexDecisionRequestShape => {
        const base = makeBaseDecisionRequest(text, { voice });
        const criteria: Record<string, string> = { main_agent: 'Use the main Jarvis agent.' };
        for (const t of targets) {
          criteria[t.choice] = `${t.description} with arguments ${JSON.stringify(t.arguments)}`;
        }
        const baseTarget = base.questions.target as Record<string, unknown>;
        return {
          ...base,
          questions: {
            ...base.questions,
            target: {
              ...baseTarget,
              criteria,
            },
          },
        };
      };

      const text = 'Replace "14:00" with "15:30" in the reply draft to Alex and explain the conflict';
      const harness = createTestHarness({ snapshot: maxSnapshot });
      const rawBaseChat = buildBaseWithTargets(text, allBaseTargets, false);
      const rawBaseVoice = buildBaseWithTargets(text, allBaseTargets, true);

      // Direct unit check on stripDuplicateV1ControlTargets.
      const v2ControlContext = maxSnapshot.controlContext!;
      expect(v2ControlContext.version).toBe(2);
      if (v2ControlContext.version !== 2) return;
      const stripped = stripDuplicateV1ControlTargets(allBaseTargets, { ...v2ControlContext, version: 2 });
      expect(stripped.removedChoices.size).toBeGreaterThanOrEqual(80);
      expect(stripped.targets.some((t) => t.choice === 'pc_open_spotify')).toBe(true);
      expect(stripped.targets.some((t) => t.arguments.operation === 'navigate')).toBe(true);
      expect(stripped.targets.some((t) => t.arguments.operation === 'layout')).toBe(true);
      expect(stripped.targets.some((t) => t.arguments.operation === 'focus')).toBe(true);
      expect(stripped.targets.some((t) => t.tool.name === 'workspace_command' && t.arguments.operation === 'control')).toBe(false);

      // Compare actual single Decision request sizes: planner's augmentDecisionRequest ALSO deduplicates workspace_* `"operation":"control"` choices automatically.
      const autoDedupedPrep = windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(harness.request, rawBaseChat, { text }),
      );
      const dedupedChatPrep = windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(harness.request, rawBaseChat, { text, baseTargets: allBaseTargets }),
      );
      const dedupedVoicePrep = windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(harness.request, rawBaseVoice, { text, baseTargets: allBaseTargets }),
      );

      expect(autoDedupedPrep.status).toBe('eligible');
      expect(dedupedChatPrep.status).toBe('eligible');
      expect(dedupedVoicePrep.status).toBe('eligible');
      if (
        autoDedupedPrep.status !== 'eligible' ||
        dedupedChatPrep.status !== 'eligible' ||
        dedupedVoicePrep.status !== 'eligible'
      ) return;

      // Raw base request before v2 deduplication includes duplicate v1 control choices; after deduplication (both automatic and with baseTargets),
      // duplicate v1 controls are removed while every choice question stays within Jev's OpenAPI Choice.criteria maxProperties (255) — no arbitrary 64-choice cap.
      const rawTargetCriteria = (rawBaseChat.questions.target as { criteria: Record<string, string> }).criteria;
      const autoTargetCriteria = (autoDedupedPrep.request.questions.target as { criteria: Record<string, string> }).criteria;
      const finalTargetCriteria = (dedupedChatPrep.request.questions.target as { criteria: Record<string, string> }).criteria;
      const rawChoiceCount = Object.keys(rawTargetCriteria).length;
      expect(rawChoiceCount).toBeGreaterThan(64);
      expect(autoDedupedPrep.metrics.deduplicatedV1ControlTargets).toBeGreaterThanOrEqual(stripped.removedChoices.size);
      expect(Object.keys(autoTargetCriteria).length).toBeLessThan(rawChoiceCount);
      expect(autoDedupedPrep.metrics.largestChoiceQuestionOptions).toBeLessThanOrEqual(DECISION_CHOICE_MAX_OPTIONS);
      expect(dedupedChatPrep.metrics.deduplicatedV1ControlTargets).toBe(stripped.removedChoices.size);
      expect(Object.keys(finalTargetCriteria).length).toBeLessThan(rawChoiceCount);
      expect(dedupedChatPrep.metrics.largestChoiceQuestionOptions).toBeLessThanOrEqual(DECISION_CHOICE_MAX_OPTIONS);
      expect(dedupedVoicePrep.metrics.largestChoiceQuestionOptions).toBeLessThanOrEqual(DECISION_CHOICE_MAX_OPTIONS);
      expect(dedupedChatPrep.metrics.augmentedBytes).toBeLessThan(DEFAULT_WINDOWS_APP_DECISION_MAX_REQUEST_BYTES);
      expect(dedupedVoicePrep.metrics.augmentedBytes).toBeLessThan(DEFAULT_WINDOWS_APP_DECISION_MAX_REQUEST_BYTES);

      // Non-control targets (including #2553 legacy navigation) remain in the final Decision request; duplicate v1 control choices are gone.
      expect(finalTargetCriteria.main_agent).toBeDefined();
      expect(finalTargetCriteria.pc_open_spotify).toBeDefined();
      const navigateTargets = allBaseTargets.filter((t) => t.arguments.operation === 'navigate');
      expect(navigateTargets.length).toBeGreaterThan(0);
      for (const navTarget of navigateTargets) {
        expect(finalTargetCriteria[navTarget.choice]).toBeDefined();
        expect(dedupedChatPrep.deduplicatedBaseTargets?.some((t) => t.choice === navTarget.choice)).toBe(true);
      }
      for (const removedChoice of stripped.removedChoices) {
        expect(removedChoice in finalTargetCriteria).toBe(false);
        expect(removedChoice in autoTargetCriteria).toBe(false);
      }
      expect(dedupedChatPrep.deduplicatedBaseTargets?.length).toBe(stripped.targets.length);
    });
  });

  describe('single-call end-to-end v2 control commands', () => {
    it('dispatches toggle enable once via single Decision call and confirms applied receipt', async () => {
      const harness = createTestHarness();
      const text = 'Turn on Dark mode';
      const base = makeBaseDecisionRequest(text);

      const sender = vi.fn(async (req: ReflexDecisionRequestShape) =>
        makeNativeDecisionResponse(req, {
          win_app_route: choice('control', 0.98),
          win_app_control_action: choice('enable', 0.97),
          win_app_control_target: choice('t_0', 0.97),
        }),
      );

      const result = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(harness.request, base, sender, new AbortController().signal, {
          text,
          timeZone: OWNER_ZONE,
          commandTarget: 'desktop',
          createCommandId: () => 'cmd-toggle-1',
        }),
      );

      expect(result.decisionCalls).toBe(1);
      expect(sender).toHaveBeenCalledTimes(1);
      expect(result.outcome.kind).toBe('control_applied');
      if (result.outcome.kind === 'control_applied') {
        expect(result.outcome.receipt.applied).toBe(true);
        expect(result.outcome.receipt.sessionId).toBe(harness.sessionId);
        expect(result.outcome.receipt.commandId).toBe('cmd-toggle-1');
        expect(result.outcome.observedState).toEqual({ checked: false, alreadyInRequestedState: false });
      }
      expect(harness.sentCommands).toHaveLength(1);
      expect(harness.sentCommands[0]).toEqual({
        commandId: 'cmd-toggle-1',
        operation: 'control',
        target: 'desktop',
        revision: 'rev-1',
        ref: 'sw_dark',
        action: 'enable',
      });
    });

    it('stages draft replace from real snapshot selection without implicit save, refuses implicit save, and allows explicit save', async () => {
      const secretSelection = 'See you at 14:00 tomorrow.\r\nBring the confidential checklist.';
      const harness = createTestHarness({
        snapshot: makeRichV2Snapshot({
          includeDraftWindow: true,
          draftBody: secretSelection,
        }),
      });

      const replaceText = 'Replace the selected draft text with "See you at 15:30 tomorrow.\r\nChecklist updated."';
      let capturedProviderPayload = '';
      const replaceResult = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          makeBaseDecisionRequest(replaceText),
          async (req) => {
            capturedProviderPayload = JSON.stringify(req);
            return makeNativeDecisionResponse(req, {
              win_app_route: choice('control', 0.98),
              win_app_control_action: choice('replace', 0.97),
              win_app_control_target: choice('t_1', 0.97),
              win_app_match_source: choice('snapshot_selection', 0.97),
              win_app_text_span: choice('quote_0', 0.97),
              win_app_explicit_save: noul(0.05),
            });
          },
          new AbortController().signal,
          { text: replaceText, turnId: 'turn-replace-1', timeZone: OWNER_ZONE, createCommandId: () => 'cmd-replace-1' },
        ),
      );

      // Provider payload MUST NOT contain raw snapshot selection or server-only augmentation fields.
      expect(capturedProviderPayload).not.toContain('confidential checklist');
      expect(capturedProviderPayload).toContain(WINDOWS_APP_OPAQUE_SELECTION_REF);
      for (const forbiddenKey of [
        '"ownerText"',
        '"snapshotSelection"',
        '"targetBindings"',
        '"relativeTargetBindings"',
        '"ownerSpans"',
        '"attemptedCommandFingerprints"',
        '"originatingClientId"',
        '"controlContext"',
      ]) {
        expect(capturedProviderPayload).not.toContain(forbiddenKey);
      }

      expect(replaceResult.decisionCalls).toBe(1);
      expect(replaceResult.outcome.kind).toBe('control_applied');
      if (replaceResult.outcome.kind === 'control_applied') {
        expect(replaceResult.outcome.plan.selectionMatchRequired).toBe(true);
      }
      expect(harness.sentCommands).toHaveLength(1);
      expect(harness.sentCommands[0]).toMatchObject({
        commandId: 'cmd-replace-1',
        operation: 'control',
        ref: 'draft_body',
        action: 'replace',
        match: secretSelection,
        text: 'See you at 15:30 tomorrow.\r\nChecklist updated.',
      });

      // Implicit save without explicit save confidence >= 0.9 must be refused with zero dispatch and zero PI fallback.
      const implicitSaveText = 'Update the draft';
      const implicitSaveResult = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          makeBaseDecisionRequest(implicitSaveText),
          async (req) =>
            makeNativeDecisionResponse(req, {
              win_app_route: choice('control', 0.96),
              win_app_control_action: choice('save', 0.95),
              win_app_control_target: choice('t_1', 0.95),
              win_app_explicit_save: noul(0.4),
            }),
          new AbortController().signal,
          { text: implicitSaveText, turnId: 'turn-implicit-save-2', timeZone: OWNER_ZONE },
        ),
      );

      expect(implicitSaveResult.outcome.kind).toBe('error');
      if (implicitSaveResult.outcome.kind === 'error') {
        expect(implicitSaveResult.outcome.code).toBe('refused');
        expect(implicitSaveResult.outcome.reason).toBe('implicit_save_refused');
        expect(implicitSaveResult.outcome.terminal).toBe(true);
        expect(implicitSaveResult.outcome.retryable).toBe(false);
        expect(implicitSaveResult.outcome.fallbackToPi).toBe(false);
        expect(implicitSaveResult.outcome.dispatched).toBe(false);
      }
      expect(harness.sentCommands).toHaveLength(1);

      // Explicit owner save request dispatches once without extra confirmation.
      const explicitSaveText = 'Save the reply draft';
      const explicitSaveResult = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          makeBaseDecisionRequest(explicitSaveText),
          async (req) =>
            makeNativeDecisionResponse(req, {
              needs_confirmation: noul(0.02),
              win_app_requires_confirmation: noul(0.02),
              win_app_route: choice('control', 0.98),
              win_app_control_action: choice('save', 0.97),
              win_app_control_target: choice('t_1', 0.97),
              win_app_explicit_save: noul(0.97),
            }),
          new AbortController().signal,
          { text: explicitSaveText, turnId: 'turn-explicit-save-3', timeZone: OWNER_ZONE, createCommandId: () => 'cmd-save-1' },
        ),
      );

      expect(explicitSaveResult.outcome.kind).toBe('control_applied');
      expect(harness.sentCommands).toHaveLength(2);
      expect(harness.sentCommands[1]).toEqual({
        commandId: 'cmd-save-1',
        operation: 'control',
        revision: 'rev-1',
        ref: 'draft_body',
        action: 'save',
      });
    });

    it('preserves exact long raw drafts including CRLF and LF line endings once in state.text with exact offsets and zero selection/draft metadata leakage', async () => {
      const secretSelection = 'PRIVATE_RAW_SELECTION_SECRET_9821';
      const secretDraftBody = 'Initial note body PRIVATE_DRAFT_BODY_9821';
      const baseSnap = makeRichV2Snapshot({
        includeDraftWindow: true,
        draftBody: secretDraftBody,
      });
      const snapshotWithSelection: WorkspaceSnapshot = {
        ...baseSnap,
        windows: baseSnap.windows.map((w) =>
          w.viewId === 'draft-window-1' ? { ...w, selection: secretSelection } : w,
        ),
      };
      const harness = createTestHarness({
        snapshot: snapshotWithSelection,
      });
      const exactLongBody = [
        '  Line 1: Quarter-end deployment plan for Europe/Copenhagen release window.',
        'Line 2:\tVerify zero-downtime migration steps and rollback checklist across every service.',
        'Line 3: Confirm monitoring alerts, latency budgets, and post-release sign-off before handoff.',
        'Line 4: Final trailing line with exact spacing and CRLF/LF preservation.  ',
      ].join('\r\n') + '\nClosing paragraph preserved verbatim without any token clipping.';
      expect(exactLongBody.length).toBeGreaterThan(300);

      const text = `  Append to the reply draft:\r\n${exactLongBody}`;
      let providerStateText = '';
      let providerWindowAppState: Record<string, unknown> | undefined;
      let providerQuestionsJson = '';
      let providerRequestJson = '';
      const result = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          makeBaseDecisionRequest(text),
          async (req) => {
            providerStateText = String(req.state.text ?? '');
            providerWindowAppState = req.state[WINDOWS_APP_DECISION_STATE_KEY] as Record<string, unknown> | undefined;
            providerQuestionsJson = JSON.stringify(req.questions);
            providerRequestJson = JSON.stringify(req);
            return makeNativeDecisionResponse(req, {
              win_app_route: choice('control', 0.98),
              win_app_control_action: choice('append', 0.97),
              win_app_control_target: choice('t_1', 0.97),
              win_app_text_span: choice('block_0', 0.97),
            });
          },
          new AbortController().signal,
          { text, timeZone: OWNER_ZONE, createCommandId: () => 'cmd-append-raw-1' },
        ),
      );

      // Full raw owner text is preserved untrimmed ONCE in state.text and never duplicated in windows_app state or questions.
      expect(providerStateText).toBe(text);
      expect(providerStateText).toContain(exactLongBody);
      expect(providerWindowAppState).toBeDefined();
      expect('textPreview' in (providerWindowAppState ?? {})).toBe(false);
      expect(JSON.stringify(providerWindowAppState)).not.toContain(exactLongBody);
      expect(providerQuestionsJson).not.toContain(exactLongBody);

      // Exact raw offsets in owner_spans slice state.text verbatim to exactLongBody.
      const ownerSpansContainer = providerWindowAppState?.owner_spans as
        | { readonly spans?: ReadonlyArray<{ readonly id: string; readonly start: number; readonly end: number }> }
        | undefined;
      const ownerSpans = ownerSpansContainer?.spans ?? [];
      const block0 = ownerSpans.find((s) => s.id === 'block_0');
      expect(block0).toBeDefined();
      expect(providerStateText.slice(block0!.start, block0!.end)).toBe(exactLongBody);

      // Zero raw selection or draft metadata leakage into the provider Decision payload.
      expect(providerRequestJson).not.toContain(secretSelection);
      expect(providerRequestJson).not.toContain(secretDraftBody);
      expect(providerRequestJson).not.toContain('Initial note body');

      // Dispatched broker command receives exact raw draft including \r\n, \n, tabs, and leading/trailing spaces without truncation.
      expect(result.outcome.kind).toBe('control_applied');
      expect(harness.sentCommands).toHaveLength(1);
      expect(harness.sentCommands[0]).toEqual({
        commandId: 'cmd-append-raw-1',
        operation: 'control',
        revision: 'rev-1',
        ref: 'draft_body',
        action: 'append',
        text: exactLongBody,
      });
    });

    it('dispatches layout move-before with validated visible sibling', async () => {
      const harness = createTestHarness();
      const text = 'Move Steps widget before Sleep widget';
      const result = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          makeBaseDecisionRequest(text),
          async (req) =>
            makeNativeDecisionResponse(req, {
              win_app_route: choice('control', 0.98),
              win_app_control_action: choice('move-before', 0.97),
              win_app_control_target: choice('t_2', 0.97),
              win_app_relative_target: choice('t_3', 0.97),
            }),
          new AbortController().signal,
          { text, timeZone: OWNER_ZONE, createCommandId: () => 'cmd-move-1' },
        ),
      );

      expect(result.outcome.kind).toBe('control_applied');
      expect(harness.sentCommands).toHaveLength(1);
      expect(harness.sentCommands[0]).toEqual({
        commandId: 'cmd-move-1',
        operation: 'control',
        revision: 'rev-1',
        ref: 'widget_steps',
        action: 'move-before',
        relativeRef: 'widget_sleep',
      });
    });
  });

  describe('single-call end-to-end show-data bridge & resolver', () => {
    it('routes flat view (no tool read) and data (including combined show+answer) preserving separatePiAnalysisRequested', async () => {
      // 1) Pure view -> intent: 'view', skips health_query tool read
      const showHarness = createTestHarness();
      const showText = 'Show my steps today';
      const showRes = await windowsTurn.run(showHarness.origin, () =>
        runWindowsAppDecisionTurn(
          showHarness.request,
          makeBaseDecisionRequest(showText),
          async (req) =>
            makeNativeDecisionResponse(req, {
              intent: choice('action', 0.97),
              win_app_route: choice('show_data', 0.98),
              win_app_data_topic: choice('steps', 0.98),
              win_app_data_mode: choice('view', 0.97),
              win_app_data_period: choice('today', 0.97),
              win_app_pi_analysis: noul(0.05),
            }),
          new AbortController().signal,
          { text: showText, timeZone: OWNER_ZONE, createCommandId: () => 'cmd-show-1' },
        ),
      );

      expect(showRes.decisionCalls).toBe(1);
      expect(showRes.outcome.kind).toBe('show_data_applied');
      if (showRes.outcome.kind === 'show_data_applied') {
        expect(showRes.outcome.intent).toBe('view');
        expect(showRes.outcome.plan.intent).toBe('view');
        expect(showRes.outcome.plan.request).toEqual({ topic: 'steps', period: 'today', intent: 'view' });
        expect(showRes.outcome.mixedAnswerAndShow).toBe(false);
        expect(showRes.outcome.separatePiAnalysisRequested).toBe(false);
      }
      expect(showHarness.toolCalls).toHaveLength(0);
      expect(showHarness.sentCommands).toHaveLength(1);

      // 2) Mixed answer+show: data + base intent='question' + separatePiAnalysisRequested=true -> intent: 'data' (reads tool!)
      const mixedHarness = createTestHarness();
      const mixedText = 'Show my steps today and explain why I am behind my goal';
      const mixedRes = await windowsTurn.run(mixedHarness.origin, () =>
        runWindowsAppDecisionTurn(
          mixedHarness.request,
          makeBaseDecisionRequest(mixedText),
          async (req) =>
            makeNativeDecisionResponse(req, {
              intent: choice('question', 0.94),
              win_app_route: choice('show_data', 0.98),
              win_app_data_topic: choice('steps', 0.98),
              win_app_data_mode: choice('data', 0.96),
              win_app_data_period: choice('today', 0.97),
              win_app_pi_analysis: noul(0.92),
            }),
          new AbortController().signal,
          { text: mixedText, timeZone: OWNER_ZONE, createCommandId: () => 'cmd-mixed-1' },
        ),
      );

      expect(mixedRes.decisionCalls).toBe(1);
      expect(mixedRes.outcome.kind).toBe('show_data_applied');
      if (mixedRes.outcome.kind === 'show_data_applied') {
        expect(mixedRes.outcome.intent).toBe('data');
        expect(mixedRes.outcome.plan.intent).toBe('data');
        expect(mixedRes.outcome.mixedAnswerAndShow).toBe(true);
        expect(mixedRes.outcome.separatePiAnalysisRequested).toBe(true);
        expect(mixedRes.outcome.answer).toContain('9,420');
      }
      expect(mixedHarness.toolCalls).toHaveLength(1);
      expect(mixedHarness.toolCalls[0]?.name).toBe('health_query');
      expect(mixedHarness.sentCommands).toHaveLength(1);
    });

    it('resolves calendar free slots on EU spring-forward DST day (23h day) using digit-factored duration and flat WindowsDataRequest', async () => {
      // 2026-03-29 in Europe/Copenhagen: clocks spring forward 02:00 CET -> 03:00 CEST (23-hour day: 2026-03-28T23:00Z .. 2026-03-29T22:00Z).
      const harness = createTestHarness({
        initialNowMs: Date.parse('2026-03-29T07:00:00.000Z'),
      });
      const text = 'When am I free for 45 minutes today?';

      const result = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          makeBaseDecisionRequest(text),
          async (req) =>
            makeNativeDecisionResponse(req, {
              intent: choice('question', 0.96),
              win_app_route: choice('show_data', 0.98),
              win_app_data_topic: choice('calendar', 0.98),
              win_app_data_mode: choice('data', 0.97),
              win_app_data_period: choice('today', 0.97),
              win_app_data_filter: choice('free', 0.97),
              win_app_free_duration_state: choice('exact', 0.97),
              win_app_free_duration_hours: choice('h_0', 0.97),
              win_app_free_duration_min_tens: choice('t_4', 0.97),
              win_app_free_duration_min_ones: choice('o_5', 0.97),
            }),
          new AbortController().signal,
          {
            text,
            timeZone: OWNER_ZONE,
            commandTarget: 'desktop',
            createCommandId: () => 'cmd-free-dst-1',
          },
        ),
      );

      expect(result.decisionCalls).toBe(1);
      expect(result.outcome.kind).toBe('show_data_applied');
      expect(harness.toolCalls).toHaveLength(1);
      expect(harness.toolCalls[0]?.name).toBe('calendar_find_free_slots');
      expect(harness.sentCommands).toHaveLength(1);
      expect(harness.sentCommands[0]).toMatchObject({
        commandId: 'cmd-free-dst-1',
        operation: 'show-data',
        target: 'desktop',
        topic: 'calendar',
        period: 'today',
        filter: 'free',
        availability: {
          timeZone: OWNER_ZONE,
          start: '2026-03-28T23:00:00.000Z',
          end: '2026-03-29T22:00:00.000Z',
          minimumMinutes: 45,
          slots: [
            { start: '2026-03-29T08:00:00.000Z', end: '2026-03-29T09:30:00.000Z' },
            { start: '2026-03-29T12:00:00.000Z', end: '2026-03-29T13:00:00.000Z' },
          ],
        },
      });
    });

    it('resolves authoritative notePath server-side from unquoted title span (never model-supplied path)', async () => {
      const harness = createTestHarness();
      const text = 'Open my Project Alpha note';

      const result = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          makeBaseDecisionRequest(text),
          async (req) =>
            makeNativeDecisionResponse(req, {
              win_app_route: choice('show_data', 0.98),
              win_app_data_topic: choice('note', 0.98),
              win_app_data_mode: choice('view', 0.97),
              win_app_note_mode: choice('title_span', 0.97),
              win_app_note_title_start: choice('tok_2', 0.97),
              win_app_note_title_end: choice('tok_3', 0.97),
            }),
          new AbortController().signal,
          { text, timeZone: OWNER_ZONE, createCommandId: () => 'cmd-note-1' },
        ),
      );

      expect(result.outcome.kind).toBe('show_data_applied');
      expect(harness.injectCalls).toHaveLength(1);
      expect(harness.injectCalls[0]).toContain('/notes?query=');
      expect(harness.sentCommands).toHaveLength(1);
      expect(harness.sentCommands[0]).toEqual({
        commandId: 'cmd-note-1',
        operation: 'show-data',
        topic: 'note',
        notePath: 'Personal/Project Alpha.md',
      });
    });

    it('resolves yesterday note via server-side commit history lookup and training muscle via real muscle:true capability in both view and data modes', async () => {
      // 1) Yesterday note -> server resolves authoritative notePath from app.vaultNoteHistory (never /notes sync-time fallback)
      const noteHistorySpy = vi.fn(async () => ({
        complete: true as const,
        notes: [{ path: 'Personal/Daily/2026-03-28.md', title: '2026-03-28' }],
      }));
      const noteHarness = createTestHarness({
        initialNowMs: Date.parse('2026-03-29T10:00:00.000Z'),
        vaultNoteHistory: { editedNotesInRange: noteHistorySpy },
      });
      const yesterdayText = 'Open my note from yesterday';
      const noteRes = await windowsTurn.run(noteHarness.origin, () =>
        runWindowsAppDecisionTurn(
          noteHarness.request,
          makeBaseDecisionRequest(yesterdayText),
          async (req) =>
            makeNativeDecisionResponse(req, {
              win_app_route: choice('show_data', 0.98),
              win_app_data_topic: choice('note', 0.98),
              win_app_data_mode: choice('view', 0.97),
              win_app_note_mode: choice('yesterday', 0.97),
            }),
          new AbortController().signal,
          { text: yesterdayText, timeZone: OWNER_ZONE, createCommandId: () => 'cmd-note-yesterday-1' },
        ),
      );
      expect(noteRes.outcome.kind).toBe('show_data_applied');
      expect(noteHistorySpy).toHaveBeenCalledTimes(1);
      expect(noteHarness.injectCalls).toHaveLength(0);
      expect(noteHarness.sentCommands).toEqual([
        {
          commandId: 'cmd-note-yesterday-1',
          operation: 'show-data',
          topic: 'note',
          notePath: 'Personal/Daily/2026-03-28.md',
        },
      ]);

      // 1b) Incomplete and malformed history refuse before note selection with zero dispatch and no PI fallback/retry
      for (const [label, payload] of [
        ['incomplete', { complete: false as const, reason: 'commit_list_truncated' }],
        ['malformed', { complete: true, notes: null } as unknown as Awaited<ReturnType<VaultNoteHistoryReader['editedNotesInRange']>>],
      ] as const) {
        const badHistorySpy = vi.fn(async () => payload);
        const badHarness = createTestHarness({
          initialNowMs: Date.parse('2026-03-29T10:00:00.000Z'),
          vaultNoteHistory: { editedNotesInRange: badHistorySpy },
        });
        const badRes = await windowsTurn.run(badHarness.origin, () =>
          runWindowsAppDecisionTurn(
            badHarness.request,
            makeBaseDecisionRequest(yesterdayText),
            async (req) =>
              makeNativeDecisionResponse(req, {
                win_app_route: choice('show_data', 0.98),
                win_app_data_topic: choice('note', 0.98),
                win_app_data_mode: choice('view', 0.97),
                win_app_note_mode: choice('yesterday', 0.97),
              }),
            new AbortController().signal,
            { text: yesterdayText, timeZone: OWNER_ZONE, createCommandId: () => `cmd-note-bad-${label}` },
          ),
        );
        expect(badHistorySpy, label).toHaveBeenCalledTimes(1);
        expect(badHarness.injectCalls, label).toHaveLength(0);
        expect(badHarness.sentCommands, label).toHaveLength(0);
        expect(badRes.outcome, label).toMatchObject({
          kind: 'error',
          code: 'unavailable',
          terminal: true,
          retryable: false,
          fallbackToPi: false,
          dispatched: false,
          dispatchState: 'not_sent',
        });
      }

      // 2) Training with muscle: true in data mode -> calls gym_sessions and dispatches canonical show-data command
      const trainingDataHarness = createTestHarness();
      const trainingQueryText = 'How many chest sessions did I do this month?';
      const trainingDataRes = await windowsTurn.run(trainingDataHarness.origin, () =>
        runWindowsAppDecisionTurn(
          trainingDataHarness.request,
          makeBaseDecisionRequest(trainingQueryText),
          async (req) =>
            makeNativeDecisionResponse(req, {
              intent: choice('question', 0.97),
              win_app_route: choice('show_data', 0.98),
              win_app_data_topic: choice('training', 0.98),
              win_app_data_mode: choice('data', 0.97),
              win_app_data_period: choice('month', 0.97),
              win_app_training_muscle: choice('Chest', 0.97),
            }),
          new AbortController().signal,
          { text: trainingQueryText, timeZone: OWNER_ZONE, createCommandId: () => 'cmd-training-data-1' },
        ),
      );
      expect(trainingDataRes.outcome.kind).toBe('show_data_applied');
      if (trainingDataRes.outcome.kind === 'show_data_applied') {
        expect(trainingDataRes.outcome.intent).toBe('data');
        expect(trainingDataRes.outcome.answer).toContain('Chest trained on 2 days');
        expect(trainingDataRes.outcome.answer).toContain('2026-03-22, 2026-03-26');
      }
      expect(trainingDataHarness.toolCalls).toHaveLength(1);
      expect(trainingDataHarness.toolCalls[0]?.name).toBe('gym_sessions');
      expect(trainingDataHarness.sentCommands).toHaveLength(1);
      expect(trainingDataHarness.sentCommands).toEqual([
        {
          commandId: 'cmd-training-data-1',
          operation: 'show-data',
          topic: 'training',
          period: 'month',
          muscle: 'Chest',
        },
      ]);

      // 2b) Malformed upstream gym_sessions entry (legacy gymDay without ISO startedAt) fails closed with zero dispatch
      const malformedTrainingHarness = createTestHarness({
        gymSessionsResult: {
          items: [{
            id: '11111111-1111-4111-8111-111111111299',
            gymDay: '2026-03-26',
            muscleGroups: ['Chest'],
            durationMinutes: 55,
            deletedAt: null,
          }],
          limited: false,
        },
      });
      const malformedTrainingRes = await windowsTurn.run(malformedTrainingHarness.origin, () =>
        runWindowsAppDecisionTurn(
          malformedTrainingHarness.request,
          makeBaseDecisionRequest(trainingQueryText),
          async (req) =>
            makeNativeDecisionResponse(req, {
              intent: choice('question', 0.97),
              win_app_route: choice('show_data', 0.98),
              win_app_data_topic: choice('training', 0.98),
              win_app_data_mode: choice('data', 0.97),
              win_app_data_period: choice('month', 0.97),
              win_app_training_muscle: choice('Chest', 0.97),
            }),
          new AbortController().signal,
          { text: trainingQueryText, timeZone: OWNER_ZONE, createCommandId: () => 'cmd-training-malformed-1' },
        ),
      );
      expect(malformedTrainingRes.outcome).toMatchObject({
        kind: 'error',
        code: 'unavailable',
        reason: 'upstream_unavailable',
        dispatchState: 'not_sent',
        fallbackToPi: false,
      });
      if (malformedTrainingRes.outcome.kind === 'error') {
        expect(malformedTrainingRes.outcome.message).toMatch(/startedAt/i);
      }
      expect(malformedTrainingHarness.toolCalls).toHaveLength(1);
      expect(malformedTrainingHarness.sentCommands).toHaveLength(0);

      // 3) Training with muscle: true in pure view mode -> skips gym_sessions read and still dispatches valid show-data command
      const trainingViewHarness = createTestHarness();
      const trainingViewText = 'Show my chest training this month';
      const trainingViewRes = await windowsTurn.run(trainingViewHarness.origin, () =>
        runWindowsAppDecisionTurn(
          trainingViewHarness.request,
          makeBaseDecisionRequest(trainingViewText),
          async (req) =>
            makeNativeDecisionResponse(req, {
              intent: choice('action', 0.97),
              win_app_route: choice('show_data', 0.98),
              win_app_data_topic: choice('training', 0.98),
              win_app_data_mode: choice('view', 0.97),
              win_app_data_period: choice('month', 0.97),
              win_app_training_muscle: choice('Chest', 0.97),
            }),
          new AbortController().signal,
          { text: trainingViewText, timeZone: OWNER_ZONE, createCommandId: () => 'cmd-training-view-1' },
        ),
      );
      expect(trainingViewRes.outcome.kind).toBe('show_data_applied');
      if (trainingViewRes.outcome.kind === 'show_data_applied') {
        expect(trainingViewRes.outcome.intent).toBe('view');
      }
      expect(trainingViewHarness.toolCalls).toHaveLength(0);
      expect(trainingViewHarness.sentCommands).toEqual([
        {
          commandId: 'cmd-training-view-1',
          operation: 'show-data',
          topic: 'training',
          period: 'month',
          muscle: 'Chest',
        },
      ]);
    });
  });

  describe('flat WindowsDataRequest validation and modifier preservation', () => {
    it('accepts flat WindowsDataRequest (intent data/view without operation/target wrappers) and rejects wrappers, mismatched intents, unsupported modifiers, and forged fields', () => {
      const directView = bridgeShowDataPlanToResolverRequest({
        kind: 'show-data',
        intent: 'view',
        request: { topic: 'steps', period: 'today', intent: 'view' },
        revision: 'rev-1',
        surface: 'home',
        commandFingerprint: 'fp-direct-view',
        separatePiAnalysisRequested: false,
      });
      expect(directView).toEqual({
        resolverInput: { topic: 'steps', period: 'today', intent: 'view' },
        intent: 'view',
        mixedAnswerAndShow: false,
      });

      const directData = bridgeShowDataPlanToResolverRequest({
        kind: 'show-data',
        intent: 'data',
        request: { topic: 'training', period: 'month', muscle: 'Chest', intent: 'data' },
        revision: 'rev-1',
        surface: 'home',
        commandFingerprint: 'fp-direct-data',
        separatePiAnalysisRequested: false,
      });
      expect(directData).toEqual({
        resolverInput: { topic: 'training', period: 'month', muscle: 'Chest', intent: 'data' },
        intent: 'data',
        mixedAnswerAndShow: true,
      });

      // Planner intent:'view' is preserved verbatim even when baseIntent is 'question' or separatePiAnalysisRequested is true.
      const directViewPreserved = bridgeShowDataPlanToResolverRequest({
        kind: 'show-data',
        intent: 'view',
        request: { topic: 'note', period: 'yesterday', intent: 'view' },
        revision: 'rev-1',
        surface: 'home',
        commandFingerprint: 'fp-direct-view',
        separatePiAnalysisRequested: true,
      });
      expect(directViewPreserved).toEqual({
        resolverInput: { topic: 'note', period: 'yesterday', intent: 'view' },
        intent: 'view',
        mixedAnswerAndShow: false,
      });

      // Flat WindowsDataRequest MUST NOT carry operation or target wrappers.
      expect(() =>
        bridgeShowDataPlanToResolverRequest({
          kind: 'show-data',
          intent: 'view',
          request: { operation: 'show-data', topic: 'steps', period: 'today', intent: 'view' } as never,
          revision: 'rev-1',
          surface: 'home',
          commandFingerprint: 'fp-mixed-wrapper',
          separatePiAnalysisRequested: false,
        }),
      ).toThrow(WindowsShowDataError);

      expect(() =>
        bridgeShowDataPlanToResolverRequest({
          kind: 'show-data',
          intent: 'view',
          request: { target: 'desktop', topic: 'steps', period: 'today', intent: 'view' } as never,
          revision: 'rev-1',
          surface: 'home',
          commandFingerprint: 'fp-mixed-target',
          separatePiAnalysisRequested: false,
        }),
      ).toThrow(WindowsShowDataError);

      // Mismatched outcome intent vs request intent or invalid intent must fail closed.
      expect(() =>
        bridgeShowDataPlanToResolverRequest({
          kind: 'show-data',
          intent: 'data',
          request: { topic: 'steps', period: 'today', intent: 'view' },
          revision: 'rev-1',
          surface: 'home',
          commandFingerprint: 'fp-mismatch-intent',
          separatePiAnalysisRequested: false,
        }),
      ).toThrow(WindowsShowDataError);

      expect(() =>
        bridgeShowDataPlanToResolverRequest({
          kind: 'show-data',
          intent: 'view',
          request: { topic: 'steps', period: 'today', intent: 'query' } as never,
          revision: 'rev-1',
          surface: 'home',
          commandFingerprint: 'fp-bad-intent',
          separatePiAnalysisRequested: false,
        }),
      ).toThrow(WindowsShowDataError);

      // Unsupported extra modifier must fail closed, never be silently dropped.
      expect(() =>
        bridgeShowDataPlanToResolverRequest({
          kind: 'show-data',
          intent: 'view',
          request: { topic: 'steps', period: 'today', intent: 'view', groupBy: 'hour' } as unknown as WindowsAppShowDataPlanOutcome['request'],
          revision: 'rev-1',
          surface: 'home',
          commandFingerprint: 'fp-extra-mod',
          separatePiAnalysisRequested: false,
        }),
      ).toThrow(WindowsShowDataError);

      // Model-supplied notePath, availability, or timeZone must be rejected.
      expect(() =>
        bridgeShowDataPlanToResolverRequest({
          kind: 'show-data',
          intent: 'view',
          request: { topic: 'note', intent: 'view', notePath: 'Personal/Secret.md' } as unknown as WindowsAppShowDataPlanOutcome['request'],
          revision: 'rev-1',
          surface: 'home',
          commandFingerprint: 'fp-note-path',
          separatePiAnalysisRequested: false,
        }),
      ).toThrow(WindowsShowDataError);

      expect(() =>
        bridgeShowDataPlanToResolverRequest({
          kind: 'show-data',
          intent: 'data',
          request: {
            topic: 'calendar',
            period: 'today',
            filter: 'free',
            intent: 'data',
            availability: { timeZone: OWNER_ZONE, start: '2026-03-29T00:00:00.000Z', end: '2026-03-29T23:00:00.000Z', slots: [] },
          } as unknown as WindowsAppShowDataPlanOutcome['request'],
          revision: 'rev-1',
          surface: 'home',
          commandFingerprint: 'fp-availability',
          separatePiAnalysisRequested: false,
        }),
      ).toThrow(WindowsShowDataError);

      expect(() =>
        bridgeShowDataPlanToResolverRequest({
          kind: 'show-data',
          intent: 'data',
          request: {
            topic: 'calendar',
            period: 'today',
            filter: 'free',
            intent: 'data',
            timeZone: 'UTC',
          } as unknown as WindowsAppShowDataPlanOutcome['request'],
          revision: 'rev-1',
          surface: 'home',
          commandFingerprint: 'fp-timezone',
          separatePiAnalysisRequested: false,
        }),
      ).toThrow(WindowsShowDataError);
    });
  });

  describe('v1 isolation, staleness, terminal error cases, and once-only dispatch', () => {
    it('leaves v1 Windows clients completely unaugmented with zero data access and zero dispatch', async () => {
      const harness = createTestHarness({ snapshot: makeV1Snapshot() });
      const text = 'Show my steps today';
      const base = makeBaseDecisionRequest(text);
      const sender = vi.fn(async (req: ReflexDecisionRequestShape) => {
        expect(WINDOWS_APP_DECISION_STATE_KEY in req.state).toBe(false);
        expect(Object.keys(req.questions).some((k) => k.startsWith(WINDOWS_APP_DECISION_QUESTION_PREFIX))).toBe(false);
        return { answers: { addressed: noul(0.99), intent: choice('action', 0.96), target: choice('main_agent', 0.95), needs_confirmation: noul(0.02) } };
      });

      const result = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(harness.request, base, sender, new AbortController().signal, {
          text,
          timeZone: OWNER_ZONE,
        }),
      );

      expect(result.prepared.status).toBe('ineligible');
      if (result.prepared.status === 'ineligible') {
        expect(result.prepared.reason).toBe('v1_client');
      }
      expect(result.decisionCalls).toBe(1);
      expect(result.outcome).toEqual({
        kind: 'noncommand',
        reason: 'v1_client',
        dispatched: false,
        fallbackToPi: true,
      });
      expect(harness.toolCalls).toHaveLength(0);
      expect(harness.sentCommands).toHaveLength(0);
    });

    it('returns terminal stale error with zero data access and zero dispatch when screen revision changes or session reconnects', async () => {
      const harness = createTestHarness();
      const text = 'Show my steps today';
      const prepared = windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(harness.request, makeBaseDecisionRequest(text), { text }),
      );
      expect(prepared.status).toBe('eligible');
      if (prepared.status !== 'eligible') return;

      // Screen advances to rev-2 before execution.
      expect(
        harness.broker.updateSnapshot(OWNER_ID, harness.sessionId, makeRichV2Snapshot({ revision: 'rev-2' }), CLIENT_ID),
      ).toBe(true);

      const response = makeNativeDecisionResponse(prepared.request, {
        win_app_route: choice('show_data', 0.98),
        win_app_data_topic: choice('steps', 0.98),
        win_app_data_mode: choice('data', 0.97),
        win_app_data_period: choice('today', 0.97),
      });

      const outcome = await windowsTurn.run(harness.origin, () =>
        executeWindowsAppDecisionOutcome(harness.request, prepared, response, new AbortController().signal, {
          timeZone: OWNER_ZONE,
        }),
      );

      expect(outcome.kind).toBe('error');
      if (outcome.kind === 'error') {
        expect(outcome.code).toBe('stale');
        expect(outcome.terminal).toBe(true);
        expect(outcome.retryable).toBe(false);
        expect(outcome.fallbackToPi).toBe(false);
        expect(outcome.dispatched).toBe(false);
      }
      expect(harness.toolCalls).toHaveLength(0);
      expect(harness.sentCommands).toHaveLength(0);
    });

    it('blocks dispatch with terminal stale error if screen changes during async free-slot lookup', async () => {
      const midFlight: { broker?: WorkspaceCommandBroker; sessionId: string } = { sessionId: '' };
      const harness = createTestHarness({
        initialNowMs: Date.parse('2026-03-29T07:00:00.000Z'),
        onFreeSlotsCall: () => {
          midFlight.broker?.updateSnapshot(
            OWNER_ID,
            midFlight.sessionId,
            makeRichV2Snapshot({ revision: 'rev-after-async' }),
            CLIENT_ID,
          );
        },
      });
      midFlight.broker = harness.broker;
      midFlight.sessionId = harness.sessionId;

      const text = 'When am I free today?';
      const result = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          makeBaseDecisionRequest(text),
          async (req) =>
            makeNativeDecisionResponse(req, {
              win_app_route: choice('show_data', 0.98),
              win_app_data_topic: choice('calendar', 0.98),
              win_app_data_mode: choice('data', 0.97),
              win_app_data_period: choice('today', 0.97),
              win_app_data_filter: choice('free', 0.97),
              win_app_free_duration_state: choice('unspecified', 0.97),
            }),
          new AbortController().signal,
          { text, timeZone: OWNER_ZONE },
        ),
      );

      expect(harness.toolCalls).toHaveLength(1);
      expect(harness.sentCommands).toHaveLength(0);
      expect(result.outcome.kind).toBe('error');
      if (result.outcome.kind === 'error') {
        expect(result.outcome.code).toBe('stale');
        expect(result.outcome.terminal).toBe(true);
        expect(result.outcome.retryable).toBe(false);
        expect(result.outcome.fallbackToPi).toBe(false);
        expect(result.outcome.dispatched).toBe(false);
      }
    });

    it('returns terminal unsupported, ambiguous, and confirmation-required errors with zero PI retries', async () => {
      const harness = createTestHarness();

      // Unsupported: tasks overdue + today conflict
      const unsupportedText = 'Show my overdue tasks for today';
      const unsupportedRes = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          makeBaseDecisionRequest(unsupportedText),
          async (req) =>
            makeNativeDecisionResponse(req, {
              win_app_route: choice('show_data', 0.97),
              win_app_data_topic: choice('tasks', 0.97),
              win_app_data_mode: choice('view', 0.96),
              win_app_data_period: choice('today', 0.96),
              win_app_data_filter: choice('overdue', 0.96),
            }),
          new AbortController().signal,
          { text: unsupportedText, timeZone: OWNER_ZONE },
        ),
      );
      expect(unsupportedRes.outcome.kind).toBe('error');
      if (unsupportedRes.outcome.kind === 'error') {
        expect(unsupportedRes.outcome.code).toBe('unsupported');
        expect(unsupportedRes.outcome.terminal).toBe(true);
        expect(unsupportedRes.outcome.retryable).toBe(false);
        expect(unsupportedRes.outcome.fallbackToPi).toBe(false);
      }

      // Uncertain route with narrow choice margin (.55/.25/.20) stops as ambiguous_choice_margin with NO PI fallback.
      const uncertainRouteText = 'Maybe tweak that dark setting or something';
      const uncertainRouteRes = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          makeBaseDecisionRequest(uncertainRouteText),
          async (req) =>
            makeNativeDecisionResponse(req, {
              win_app_route: choice('noncommand', 0.55, { noncommand: 0.55, control: 0.25, show_data: 0.20 }),
            }),
          new AbortController().signal,
          { text: uncertainRouteText, timeZone: OWNER_ZONE },
        ),
      );
      expect(uncertainRouteRes.outcome.kind).toBe('error');
      if (uncertainRouteRes.outcome.kind === 'error') {
        expect(uncertainRouteRes.outcome.code).toBe('ambiguous');
        expect(uncertainRouteRes.outcome.reason).toBe('ambiguous_choice_margin');
        expect(uncertainRouteRes.outcome.terminal).toBe(true);
        expect(uncertainRouteRes.outcome.retryable).toBe(false);
        expect(uncertainRouteRes.outcome.fallbackToPi).toBe(false);
        expect(uncertainRouteRes.outcome.dispatched).toBe(false);
      }

      // Separate real low_route_confidence cases (wide margin, low competing command mass, but below route confidence floor).
      const lowNoncommandConfidenceRes = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          makeBaseDecisionRequest('Something vague about dark mode maybe'),
          async (req) =>
            makeNativeDecisionResponse(req, {
              win_app_route: choice('noncommand', 0.68, {
                noncommand: 0.68,
                control: 0.08,
                show_data: 0.08,
                unsupported_app_command: 0.08,
                ambiguous_app_command: 0.08,
              }),
            }),
          new AbortController().signal,
          { text: 'Something vague about dark mode maybe', timeZone: OWNER_ZONE },
        ),
      );
      expect(lowNoncommandConfidenceRes.outcome.kind).toBe('error');
      if (lowNoncommandConfidenceRes.outcome.kind === 'error') {
        expect(lowNoncommandConfidenceRes.outcome.code).toBe('ambiguous');
        expect(lowNoncommandConfidenceRes.outcome.reason).toBe('low_route_confidence');
        expect(lowNoncommandConfidenceRes.outcome.terminal).toBe(true);
        expect(lowNoncommandConfidenceRes.outcome.retryable).toBe(false);
        expect(lowNoncommandConfidenceRes.outcome.fallbackToPi).toBe(false);
        expect(lowNoncommandConfidenceRes.outcome.dispatched).toBe(false);
      }

      const lowControlConfidenceRes = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          makeBaseDecisionRequest('Toggle dark mode maybe'),
          async (req) =>
            makeNativeDecisionResponse(req, {
              win_app_route: choice('control', 0.78, { control: 0.78, noncommand: 0.12, show_data: 0.10 }),
            }),
          new AbortController().signal,
          { text: 'Toggle dark mode maybe', timeZone: OWNER_ZONE },
        ),
      );
      expect(lowControlConfidenceRes.outcome.kind).toBe('error');
      if (lowControlConfidenceRes.outcome.kind === 'error') {
        expect(lowControlConfidenceRes.outcome.code).toBe('ambiguous');
        expect(lowControlConfidenceRes.outcome.reason).toBe('low_route_confidence');
        expect(lowControlConfidenceRes.outcome.terminal).toBe(true);
        expect(lowControlConfidenceRes.outcome.retryable).toBe(false);
        expect(lowControlConfidenceRes.outcome.fallbackToPi).toBe(false);
        expect(lowControlConfidenceRes.outcome.dispatched).toBe(false);
      }

      // Clear ordinary noncommand (above noncommandConfidence=0.75 with strong margin and low competing probability) passes through cleanly.
      const clearNonCommandText = 'What is the weather in Copenhagen tomorrow?';
      const clearNonCommandRes = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          makeBaseDecisionRequest(clearNonCommandText),
          async (req) =>
            makeNativeDecisionResponse(req, {
              win_app_route: choice('noncommand', 0.78, { noncommand: 0.78, control: 0.11, show_data: 0.11 }),
            }),
          new AbortController().signal,
          { text: clearNonCommandText, timeZone: OWNER_ZONE },
        ),
      );
      expect(clearNonCommandRes.outcome.kind).toBe('noncommand');

      // Ambiguous: narrow margin between two control targets
      const ambiguousText = 'Open it';
      const ambiguousRes = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          makeBaseDecisionRequest(ambiguousText),
          async (req) =>
            makeNativeDecisionResponse(req, {
              win_app_route: choice('control', 0.96),
              win_app_control_action: choice('select', 0.96),
              win_app_control_target: choice('t_4', 0.85, { t_4: 0.51, t_5: 0.44 }),
            }),
          new AbortController().signal,
          { text: ambiguousText, timeZone: OWNER_ZONE },
        ),
      );
      expect(ambiguousRes.outcome.kind).toBe('error');
      if (ambiguousRes.outcome.kind === 'error') {
        expect(ambiguousRes.outcome.code).toBe('ambiguous');
        expect(ambiguousRes.outcome.terminal).toBe(true);
        expect(ambiguousRes.outcome.fallbackToPi).toBe(false);
      }

      // Confirmation required (honors base needs_confirmation alone even if win_app_requires_confirmation is low)
      const confirmText = 'Delete the draft and send it';
      const confirmRes = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          makeBaseDecisionRequest(confirmText),
          async (req) =>
            makeNativeDecisionResponse(req, {
              needs_confirmation: noul(0.95),
              win_app_requires_confirmation: noul(0.02),
              win_app_route: choice('control', 0.96),
              win_app_control_action: choice('save', 0.96),
              win_app_control_target: choice('t_1', 0.96),
              win_app_explicit_save: noul(0.96),
            }),
          new AbortController().signal,
          { text: confirmText, timeZone: OWNER_ZONE },
        ),
      );
      expect(confirmRes.outcome.kind).toBe('error');
      if (confirmRes.outcome.kind === 'error') {
        expect(confirmRes.outcome.code).toBe('refused');
        expect(confirmRes.outcome.reason).toBe('confirmation_required');
        expect(confirmRes.outcome.terminal).toBe(true);
        expect(confirmRes.outcome.fallbackToPi).toBe(false);
      }

      expect(harness.toolCalls).toHaveLength(0);
      expect(harness.sentCommands).toHaveLength(0);
    });

    it('refuses stale live selection on same-revision replace, hidden targets, and mismatched active turn origins with zero dispatch', async () => {
      // 1. Live selection changes while revision remains rev-1 -> terminal stale (stale_selection), zero dispatch.
      const selectionHarness = createTestHarness({
        snapshot: makeRichV2Snapshot({
          revision: 'rev-1',
          includeDraftWindow: true,
          draftBody: 'See you at 14:00 tomorrow.',
        }),
      });
      const replaceText = 'Replace the selected text with "See you at 15:30 tomorrow." in Reply draft to Alex';
      const preparedReplace = windowsTurn.run(selectionHarness.origin, () =>
        prepareWindowsAppDecisionRequest(selectionHarness.request, makeBaseDecisionRequest(replaceText), {
          text: replaceText,
        }),
      );
      expect(preparedReplace.status).toBe('eligible');
      if (preparedReplace.status !== 'eligible') return;

      // Update live snapshot on the SAME revision with a changed window selection before dispatch.
      expect(
        selectionHarness.broker.updateSnapshot(
          OWNER_ID,
          selectionHarness.sessionId,
          makeRichV2Snapshot({
            revision: 'rev-1',
            includeDraftWindow: true,
            draftBody: 'A different highlighted paragraph.',
          }),
          CLIENT_ID,
        ),
      ).toBe(true);

      const replaceResp = makeNativeDecisionResponse(preparedReplace.request, {
        win_app_route: choice('control', 0.98),
        win_app_control_action: choice('replace', 0.97),
        win_app_control_target: choice('t_1', 0.97),
        win_app_match_source: choice('snapshot_selection', 0.97),
        win_app_text_span: choice('quote_0', 0.97),
        win_app_explicit_save: noul(0.05),
      });
      const staleSelOutcome = await windowsTurn.run(selectionHarness.origin, () =>
        executeWindowsAppDecisionOutcome(
          selectionHarness.request,
          preparedReplace,
          replaceResp,
          new AbortController().signal,
          { timeZone: OWNER_ZONE },
        ),
      );
      expect(staleSelOutcome.kind).toBe('error');
      if (staleSelOutcome.kind === 'error') {
        expect(staleSelOutcome.code).toBe('stale');
        expect(['stale_selection', 'snapshot_selection_changed']).toContain(staleSelOutcome.reason);
        expect(staleSelOutcome.terminal).toBe(true);
        expect(staleSelOutcome.dispatched).toBe(false);
        expect(staleSelOutcome.fallbackToPi).toBe(false);
      }
      expect(selectionHarness.sentCommands).toHaveLength(0);

      // 1b. Selection-bound replace with mismatched originating Windows clientId -> refused before dispatch.
      const wrongClientOrigin: WindowsTurnOrigin = {
        ownerId: OWNER_ID,
        clientId: '22222222-2222-4222-8222-222222222222',
        surface: 'desktop',
      };
      const wrongClientSelOutcome = await windowsTurn.run(wrongClientOrigin, () =>
        executeWindowsAppDecisionOutcome(
          selectionHarness.request,
          preparedReplace,
          replaceResp,
          new AbortController().signal,
          { timeZone: OWNER_ZONE },
        ),
      );
      expect(wrongClientSelOutcome.kind).toBe('error');
      if (wrongClientSelOutcome.kind === 'error') {
        expect(wrongClientSelOutcome.code).toBe('refused');
        expect(wrongClientSelOutcome.reason).toBe('originating_client_mismatch');
        expect(wrongClientSelOutcome.terminal).toBe(true);
        expect(wrongClientSelOutcome.dispatched).toBe(false);
        expect(wrongClientSelOutcome.fallbackToPi).toBe(false);
      }
      expect(selectionHarness.sentCommands).toHaveLength(0);

      // 2. Hidden target removed on the same revision right before dispatch -> terminal error, zero dispatch.
      const hiddenHarness = createTestHarness();
      const toggleText = 'Turn on Dark mode';
      const preparedHidden = windowsTurn.run(hiddenHarness.origin, () =>
        prepareWindowsAppDecisionRequest(hiddenHarness.request, makeBaseDecisionRequest(toggleText), {
          text: toggleText,
        }),
      );
      expect(preparedHidden.status).toBe('eligible');
      if (preparedHidden.status !== 'eligible') return;

      const hiddenSnapshot: WorkspaceSnapshot = {
        ...makeRichV2Snapshot({ revision: 'rev-1' }),
        controlContext: {
          version: 2,
          revision: 'rev-1',
          surface: 'home',
          targets: [{ ref: 'nav_tasks', label: 'Go to Tasks page', actions: ['select'] }],
          recent: [],
          showData: [...fullShowDataCapabilities],
        },
      };
      expect(hiddenHarness.broker.updateSnapshot(OWNER_ID, hiddenHarness.sessionId, hiddenSnapshot, CLIENT_ID)).toBe(true);

      const hiddenOutcome = await windowsTurn.run(hiddenHarness.origin, () =>
        executeWindowsAppDecisionOutcome(
          hiddenHarness.request,
          preparedHidden,
          makeNativeDecisionResponse(preparedHidden.request, {
            win_app_route: choice('control', 0.98),
            win_app_control_action: choice('enable', 0.97),
            win_app_control_target: choice('t_0', 0.97),
          }),
          new AbortController().signal,
          { timeZone: OWNER_ZONE },
        ),
      );
      expect(hiddenOutcome.kind).toBe('error');
      if (hiddenOutcome.kind === 'error') {
        expect(hiddenOutcome.terminal).toBe(true);
        expect(hiddenOutcome.dispatched).toBe(false);
        expect(hiddenOutcome.fallbackToPi).toBe(false);
      }
      expect(hiddenHarness.sentCommands).toHaveLength(0);

      // 3. Mismatched active Windows turn surface right before execution -> refused, zero dispatch.
      const originHarness = createTestHarness();
      const preparedOrigin = windowsTurn.run(originHarness.origin, () =>
        prepareWindowsAppDecisionRequest(originHarness.request, makeBaseDecisionRequest(toggleText), {
          text: toggleText,
        }),
      );
      expect(preparedOrigin.status).toBe('eligible');
      if (preparedOrigin.status !== 'eligible') return;

      const wrongSurfaceOrigin: WindowsTurnOrigin = {
        ownerId: OWNER_ID,
        clientId: CLIENT_ID,
        surface: 'widget',
      };
      const originOutcome = await windowsTurn.run(wrongSurfaceOrigin, () =>
        executeWindowsAppDecisionOutcome(
          originHarness.request,
          preparedOrigin,
          makeNativeDecisionResponse(preparedOrigin.request, {
            win_app_route: choice('control', 0.98),
            win_app_control_action: choice('enable', 0.97),
            win_app_control_target: choice('t_0', 0.97),
          }),
          new AbortController().signal,
          { timeZone: OWNER_ZONE },
        ),
      );
      expect(originOutcome.kind).toBe('error');
      if (originOutcome.kind === 'error') {
        expect(originOutcome.code).toBe('stale');
        expect(originOutcome.reason).toBe('origin_disconnected');
        expect(originOutcome.terminal).toBe(true);
        expect(originOutcome.dispatched).toBe(false);
        expect(originOutcome.fallbackToPi).toBe(false);
      }

      // 4. Missing active Windows turn right before execution -> refused (originating_client_mismatch), zero dispatch.
      const missingOriginOutcome = await executeWindowsAppDecisionOutcome(
        originHarness.request,
        preparedOrigin,
        makeNativeDecisionResponse(preparedOrigin.request, {
          win_app_route: choice('control', 0.98),
          win_app_control_action: choice('enable', 0.97),
          win_app_control_target: choice('t_0', 0.97),
        }),
        new AbortController().signal,
        { timeZone: OWNER_ZONE },
      );
      expect(missingOriginOutcome.kind).toBe('error');
      if (missingOriginOutcome.kind === 'error') {
        expect(missingOriginOutcome.code).toBe('refused');
        expect(missingOriginOutcome.reason).toBe('originating_client_mismatch');
        expect(missingOriginOutcome.terminal).toBe(true);
        expect(missingOriginOutcome.dispatched).toBe(false);
        expect(missingOriginOutcome.fallbackToPi).toBe(false);
      }
      expect(originHarness.sentCommands).toHaveLength(0);
    });

    it('enforces once-only dispatch per command fingerprint and never retries after refusal', async () => {
      const harness = createTestHarness();
      harness.setAutoAck('decline');
      const text = 'Turn on Dark mode';
      const prepared = windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(harness.request, makeBaseDecisionRequest(text), { text }),
      );
      expect(prepared.status).toBe('eligible');
      if (prepared.status !== 'eligible') return;

      const response = makeNativeDecisionResponse(prepared.request, {
        win_app_route: choice('control', 0.98),
        win_app_control_action: choice('enable', 0.97),
        win_app_control_target: choice('t_0', 0.97),
      });
      const attempted = new Set<string>();

      const first = await windowsTurn.run(harness.origin, () =>
        executeWindowsAppDecisionOutcome(harness.request, prepared, response, new AbortController().signal, {
          timeZone: OWNER_ZONE,
          attemptedCommandFingerprints: attempted,
          createCommandId: () => 'cmd-once-1',
        }),
      );
      expect(first.kind).toBe('error');
      if (first.kind === 'error') {
        expect(first.terminal).toBe(true);
        expect(first.retryable).toBe(false);
        expect(first.fallbackToPi).toBe(false);
      }
      expect(harness.sentCommands).toHaveLength(1);

      // Re-attempting with the same fingerprint tracker must refuse immediately with ZERO second dispatch.
      const second = await windowsTurn.run(harness.origin, () =>
        executeWindowsAppDecisionOutcome(harness.request, prepared, response, new AbortController().signal, {
          timeZone: OWNER_ZONE,
          attemptedCommandFingerprints: attempted,
          createCommandId: () => 'cmd-once-2',
        }),
      );
      expect(second.kind).toBe('error');
      if (second.kind === 'error') {
        expect(second.code).toBe('refused');
        expect(second.reason).toBe('duplicate_attempt');
        expect(second.dispatched).toBe(false);
        expect(second.fallbackToPi).toBe(false);
      }
      expect(harness.sentCommands).toHaveLength(1);
    });

    it('propagates authenticated Chat and Voice owner principals to data calls and refuses agent identity at execute time', async () => {
      // 1. Chat owner request propagates exact principal into health_query.
      const chatHarness = createTestHarness();
      const chatPrincipal = { objectId: OWNER_ID, tenantId: 't-chat', upn: 'owner@example.com' };
      const chatRequest = Object.assign(Object.create(chatHarness.request) as FastifyRequest, {
        method: 'POST',
        routeOptions: { url: '/conversation/sessions/:sessionId/turns' },
        headers: { authorization: 'Bearer chat.owner.jwt' },
        principal: chatPrincipal,
      });
      const stepsText = 'How many steps today?';
      const chatRes = await windowsTurn.run(chatHarness.origin, () =>
        runWindowsAppDecisionTurn(
          chatRequest,
          makeBaseDecisionRequest(stepsText),
          async (req) =>
            makeNativeDecisionResponse(req, {
              intent: choice('question', 0.98),
              win_app_route: choice('show_data', 0.98),
              win_app_data_topic: choice('steps', 0.98),
              win_app_data_mode: choice('data', 0.98),
              win_app_data_period: choice('today', 0.97),
            }),
          new AbortController().signal,
          { text: stepsText, channel: 'chat', timeZone: OWNER_ZONE, createCommandId: () => 'cmd-chat-1' },
        ),
      );
      expect(chatRes.outcome.kind).toBe('show_data_applied');
      expect(chatHarness.toolCalls).toHaveLength(1);
      expect(chatHarness.toolCalls[0]?.request).toBe(chatRequest);
      expect(chatHarness.toolCalls[0]?.request.principal).toBe(chatPrincipal);

      // 2. Voice owner request (prototype-wrapped like startWindowsVoiceFastPath) propagates exact principal into calendar_find_free_slots.
      const voiceHarness = createTestHarness();
      const voicePrincipal = { objectId: OWNER_ID, tenantId: 't-voice', upn: 'owner@example.com' };
      const voiceBase = Object.assign(Object.create(voiceHarness.request) as FastifyRequest, {
        method: 'GET',
        routeOptions: { url: '/voice' },
        headers: {
          upgrade: 'websocket',
          'sec-websocket-protocol': 'jarvis.voice.v2, jarvis.auth.aaa.bbb.ccc',
        },
        principal: voicePrincipal,
      });
      const voiceWrapped = Object.assign(Object.create(voiceBase) as FastifyRequest, {
        requireSharedScreenContext: true,
      });
      const freeText = 'When am I free today?';
      const voiceRes = await windowsTurn.run(voiceHarness.origin, () =>
        runWindowsAppDecisionTurn(
          voiceWrapped,
          makeBaseDecisionRequest(freeText, { voice: true }),
          async (req) =>
            makeNativeDecisionResponse(req, {
              complete_command: noul(0.98),
              intent: choice('question', 0.98),
              win_app_route: choice('show_data', 0.98),
              win_app_data_topic: choice('calendar', 0.98),
              win_app_data_mode: choice('data', 0.98),
              win_app_data_period: choice('today', 0.97),
              win_app_data_filter: choice('free', 0.97),
            }),
          new AbortController().signal,
          {
            text: freeText,
            channel: 'voice',
            voiceMode: 'final',
            turnId: 'voice-turn-principal-1',
            timeZone: OWNER_ZONE,
            createCommandId: () => 'cmd-voice-1',
          },
        ),
      );
      expect(voiceRes.outcome.kind).toBe('show_data_applied');
      expect(voiceHarness.toolCalls).toHaveLength(1);
      expect(voiceHarness.toolCalls[0]?.request).toBe(voiceWrapped);
      expect(voiceHarness.toolCalls[0]?.request.principal).toBe(voicePrincipal);
      // Unspecified personal free-slot length enforces 15-minute minimum with explicit label.
      expect(voiceHarness.toolCalls[0]?.args).toMatchObject({ durationMinutes: 15 });
      if (voiceRes.outcome.kind === 'show_data_applied') {
        expect(voiceRes.outcome.answer).toContain('at least 15 minutes');
        expect(voiceRes.outcome.answer.toLowerCase()).toContain('personal calendar');
        expect(voiceRes.outcome.answer).toContain('Work calendar is not included.');
      }
      expect(voiceHarness.sentCommands[0]).toMatchObject({
        topic: 'calendar',
        period: 'today',
        filter: 'free',
        availability: { minimumMinutes: 15 },
      });

      // 3. Agent identity at execute time is refused with zero dispatch and zero data calls.
      const agentExecHarness = createTestHarness();
      const toggleText = 'Turn on Dark mode';
      const prepared = windowsTurn.run(agentExecHarness.origin, () =>
        prepareWindowsAppDecisionRequest(agentExecHarness.request, makeBaseDecisionRequest(toggleText), { text: toggleText }),
      );
      expect(prepared.status).toBe('eligible');
      if (prepared.status !== 'eligible') return;
      const agentReq = Object.assign(Object.create(agentExecHarness.request) as FastifyRequest, {
        principal: undefined,
        agentPrincipal: { kind: 'jarvis-agent', objectId: OWNER_ID },
      });
      const agentOutcome = await windowsTurn.run(agentExecHarness.origin, () =>
        executeWindowsAppDecisionOutcome(
          agentReq,
          prepared,
          makeNativeDecisionResponse(prepared.request, {
            win_app_route: choice('control', 0.98),
            win_app_control_action: choice('enable', 0.97),
            win_app_control_target: choice('t_0', 0.97),
          }),
          new AbortController().signal,
          { timeZone: OWNER_ZONE },
        ),
      );
      expect(agentOutcome.kind).toBe('error');
      if (agentOutcome.kind === 'error') {
        expect(agentOutcome.code).toBe('refused');
        expect(agentOutcome.reason).toBe('unauthorized');
        expect(agentOutcome.dispatched).toBe(false);
        expect(agentOutcome.fallbackToPi).toBe(false);
      }
      expect(agentExecHarness.sentCommands).toHaveLength(0);
    });

    it('returns terminal error with zero action or substitute on partial data, unavailable upstream, no matching supported view, and unsupported data defaults while preserving generic view on period omission', async () => {
      // 1. Partial personal free-slot data -> terminal unavailable error, zero dispatch, zero substitute.
      const partialHarness = createTestHarness({
        freeSlotsResult: {
          timeZone: OWNER_ZONE,
          partial: true,
          slots: [{ start: '2026-03-29T08:00:00.000Z', end: '2026-03-29T09:00:00.000Z' }],
        },
      });
      const freeText = 'When am I free today?';
      const partialRes = await windowsTurn.run(partialHarness.origin, () =>
        runWindowsAppDecisionTurn(
          partialHarness.request,
          makeBaseDecisionRequest(freeText),
          async (req) =>
            makeNativeDecisionResponse(req, {
              intent: choice('question', 0.98),
              win_app_route: choice('show_data', 0.98),
              win_app_data_topic: choice('calendar', 0.98),
              win_app_data_mode: choice('data', 0.98),
              win_app_data_period: choice('today', 0.97),
              win_app_data_filter: choice('free', 0.97),
            }),
          new AbortController().signal,
          { text: freeText, timeZone: OWNER_ZONE },
        ),
      );
      expect(partialRes.outcome.kind).toBe('error');
      if (partialRes.outcome.kind === 'error') {
        expect(partialRes.outcome.code).toBe('unavailable');
        expect(partialRes.outcome.terminal).toBe(true);
        expect(partialRes.outcome.dispatched).toBe(false);
        expect(partialRes.outcome.fallbackToPi).toBe(false);
      }
      expect(partialHarness.sentCommands).toHaveLength(0);

      // 2. Upstream data service unavailable -> terminal unavailable error, zero dispatch, zero substitute.
      const unavailableHarness = createTestHarness({
        healthError: new ToolFailure('Health database unreachable.'),
      });
      const stepsText = 'How many steps today?';
      const unavailableRes = await windowsTurn.run(unavailableHarness.origin, () =>
        runWindowsAppDecisionTurn(
          unavailableHarness.request,
          makeBaseDecisionRequest(stepsText),
          async (req) =>
            makeNativeDecisionResponse(req, {
              intent: choice('question', 0.98),
              win_app_route: choice('show_data', 0.98),
              win_app_data_topic: choice('steps', 0.98),
              win_app_data_mode: choice('data', 0.98),
              win_app_data_period: choice('today', 0.97),
            }),
          new AbortController().signal,
          { text: stepsText, timeZone: OWNER_ZONE },
        ),
      );
      expect(unavailableRes.outcome.kind).toBe('error');
      if (unavailableRes.outcome.kind === 'error') {
        expect(unavailableRes.outcome.code).toBe('unavailable');
        expect(unavailableRes.outcome.terminal).toBe(true);
        expect(unavailableRes.outcome.dispatched).toBe(false);
        expect(unavailableRes.outcome.fallbackToPi).toBe(false);
      }
      expect(unavailableHarness.sentCommands).toHaveLength(0);

      // 3. No matching supported view (snapshot hides calendar free filter) -> terminal error, zero tool calls, zero dispatch or substitute.
      const noViewHarness = createTestHarness({
        snapshot: makeRichV2Snapshot({
          showData: [{ topic: 'calendar', periods: ['today', 'tomorrow'] }],
        }),
      });
      const noViewRes = await windowsTurn.run(noViewHarness.origin, () =>
        runWindowsAppDecisionTurn(
          noViewHarness.request,
          makeBaseDecisionRequest(freeText),
          async (req) =>
            makeNativeDecisionResponse(req, {
              intent: choice('question', 0.98),
              win_app_route: choice('show_data', 0.98),
              win_app_data_topic: choice('calendar', 0.98),
              win_app_data_mode: choice('data', 0.98),
              win_app_data_period: choice('today', 0.97),
              win_app_data_filter: choice('free', 0.97),
            }),
          new AbortController().signal,
          { text: freeText, timeZone: OWNER_ZONE },
        ),
      );
      expect(noViewRes.outcome.kind).toBe('error');
      if (noViewRes.outcome.kind === 'error') {
        expect(noViewRes.outcome.terminal).toBe(true);
        expect(noViewRes.outcome.dispatched).toBe(false);
        expect(noViewRes.outcome.fallbackToPi).toBe(false);
      }
      expect(noViewHarness.toolCalls).toHaveLength(0);
      expect(noViewHarness.sentCommands).toHaveLength(0);

      // 4. Period omission: bridge preserves omitted period on generic view, while unsupported data default fails closed with zero silent substitution.
      const genericStepsBridge = bridgeShowDataPlanToResolverRequest({
        kind: 'show-data',
        intent: 'view',
        request: { topic: 'steps', intent: 'view' },
        revision: 'rev-1',
        surface: 'home',
        commandFingerprint: 'fp-generic-steps',
        separatePiAnalysisRequested: false,
      });
      expect(genericStepsBridge.resolverInput).toEqual({ topic: 'steps', intent: 'view' });
      expect('period' in genericStepsBridge.resolverInput).toBe(false);

      const genericTasksHarness = createTestHarness({
        snapshot: makeRichV2Snapshot({
          showData: [{ topic: 'tasks', periods: ['tomorrow'] }],
        }),
      });
      const genericTasksText = 'Show my tasks';
      const genericTasksRes = await windowsTurn.run(genericTasksHarness.origin, () =>
        runWindowsAppDecisionTurn(
          genericTasksHarness.request,
          makeBaseDecisionRequest(genericTasksText),
          async (req) =>
            makeNativeDecisionResponse(req, {
              intent: choice('action', 0.97),
              win_app_route: choice('show_data', 0.98),
              win_app_data_topic: choice('tasks', 0.98),
              win_app_data_mode: choice('view', 0.97),
            }),
          new AbortController().signal,
          { text: genericTasksText, timeZone: OWNER_ZONE, createCommandId: () => 'cmd-generic-tasks' },
        ),
      );
      expect(genericTasksRes.outcome.kind).toBe('show_data_applied');
      expect(genericTasksHarness.sentCommands).toEqual([
        { commandId: 'cmd-generic-tasks', operation: 'show-data', topic: 'tasks' },
      ]);
      expect('period' in genericTasksHarness.sentCommands[0]!).toBe(false);

      // 4b. Real combined Decision -> resolver -> broker for defaulted topics (steps default 'today', sleep default 'month')
      //     against restricted snapshots:
      //     - Omitted-period view succeeds when the topic's default period is the sole advertised period and preserves omitted period on the actual wire (zero health reads).
      for (const [label, showData, topic, promptText] of [
        ['steps-today-only-view', [{ topic: 'steps', periods: ['today'] }], 'steps', 'Show my steps'],
        ['sleep-month-only-view', [{ topic: 'sleep', periods: ['month'] }], 'sleep', 'Show my sleep'],
      ] as const) {
        const h = createTestHarness({
          snapshot: makeRichV2Snapshot({ showData: [...showData] }),
        });
        const res = await windowsTurn.run(h.origin, () =>
          runWindowsAppDecisionTurn(
            h.request,
            makeBaseDecisionRequest(promptText),
            async (req) =>
              makeNativeDecisionResponse(req, {
                intent: choice('action', 0.97),
                win_app_route: choice('show_data', 0.98),
                win_app_data_topic: choice(topic, 0.98),
                win_app_data_mode: choice('view', 0.98),
                win_app_data_period: choice('none', 0.97),
              }),
            new AbortController().signal,
            { text: promptText, timeZone: OWNER_ZONE, createCommandId: () => `cmd-${label}` },
          ),
        );
        expect(res.outcome.kind, label).toBe('show_data_applied');
        expect(h.toolCalls, label).toHaveLength(0);
        expect(h.sentCommands, label).toEqual([
          { commandId: `cmd-${label}`, operation: 'show-data', topic },
        ]);
        expect('period' in h.sentCommands[0]!, label).toBe(false);
      }

      //     - Sleep data request with omitted period SUCCEEDS on month-only capability (default 'month' advertised), reading health once and dispatching period: 'month'.
      const sleepMonthDataHarness = createTestHarness({
        initialNowMs: Date.parse('2026-04-19T08:00:00.000Z'),
        snapshot: makeRichV2Snapshot({ showData: [{ topic: 'sleep', periods: ['month'] }] }),
        healthResult: makeHealthQueryPayload([
          { sleep_date: '2026-04-18', asleep_hours: 7.5 },
          { sleep_date: '2026-04-19', asleep_hours: 8.0 },
        ]),
      });
      const sleepDefaultQuery = 'How has my sleep been?';
      const sleepMonthDataRes = await windowsTurn.run(sleepMonthDataHarness.origin, () =>
        runWindowsAppDecisionTurn(
          sleepMonthDataHarness.request,
          makeBaseDecisionRequest(sleepDefaultQuery),
          async (req) =>
            makeNativeDecisionResponse(req, {
              intent: choice('question', 0.98),
              win_app_route: choice('show_data', 0.98),
              win_app_data_topic: choice('sleep', 0.98),
              win_app_data_mode: choice('data', 0.98),
              win_app_data_period: choice('none', 0.97),
            }),
          new AbortController().signal,
          { text: sleepDefaultQuery, timeZone: OWNER_ZONE, createCommandId: () => 'cmd-sleep-month-data' },
        ),
      );
      expect(sleepMonthDataRes.outcome.kind).toBe('show_data_applied');
      expect(sleepMonthDataHarness.toolCalls).toHaveLength(1);
      expect(sleepMonthDataHarness.toolCalls[0]?.name).toBe('health_query');
      expect(sleepMonthDataHarness.toolCalls[0]?.args).toEqual({
        source: 'daily.health.sleep',
        startDate: '2026-03-21',
        endDate: '2026-04-19',
        limit: 100,
      });
      if (sleepMonthDataRes.outcome.kind === 'show_data_applied') {
        expect(sleepMonthDataRes.outcome.answer).toContain('2 retained Apple Health nights');
        expect(sleepMonthDataRes.outcome.answer).toContain('average 7 h 45 min');
        expect(sleepMonthDataRes.outcome.answer).not.toContain('No retained Apple Health sleep records');
      }
      expect(sleepMonthDataHarness.sentCommands).toEqual([
        { commandId: 'cmd-sleep-month-data', operation: 'show-data', topic: 'sleep', period: 'month' },
      ]);

      //     - Data requests with omitted period whose default is NOT advertised (steps on month-only/omitted; sleep on week-only/omitted)
      //       fail closed BEFORE any read with ZERO silent substitution, ZERO retries, and ZERO dispatch.
      for (const [label, showData, topic, promptText] of [
        ['steps-month-only-data', [{ topic: 'steps', periods: ['month'] }], 'steps', 'How are my steps looking?'],
        ['steps-omitted-periods-data', [{ topic: 'steps' }], 'steps', 'How are my steps looking?'],
        ['sleep-week-only-data', [{ topic: 'sleep', periods: ['week'] }], 'sleep', 'How has my sleep been?'],
        ['sleep-omitted-periods-data', [{ topic: 'sleep' }], 'sleep', 'How has my sleep been?'],
      ] as const) {
        const h = createTestHarness({
          snapshot: makeRichV2Snapshot({ showData: [...showData] }),
        });
        const res = await windowsTurn.run(h.origin, () =>
          runWindowsAppDecisionTurn(
            h.request,
            makeBaseDecisionRequest(promptText),
            async (req) =>
              makeNativeDecisionResponse(req, {
                intent: choice('question', 0.98),
                win_app_route: choice('show_data', 0.98),
                win_app_data_topic: choice(topic, 0.98),
                win_app_data_mode: choice('data', 0.98),
                win_app_data_period: choice('none', 0.97),
              }),
            new AbortController().signal,
            { text: promptText, timeZone: OWNER_ZONE },
          ),
        );
        expect(res.outcome.kind, label).toBe('error');
        if (res.outcome.kind === 'error') {
          expect(res.outcome.code, label).toBe('unsupported');
          expect(res.outcome.reason, label).toBe('period_not_advertised');
          expect(res.outcome.terminal, label).toBe(true);
          expect(res.outcome.dispatched, label).toBe(false);
          expect(res.outcome.fallbackToPi, label).toBe(false);
        }
        expect(h.toolCalls, label).toHaveLength(0);
        expect(h.sentCommands, label).toHaveLength(0);
      }

      //     - Pure generic `intent: 'view'` with omitted period succeeds end-to-end (Decision -> planner -> adapter -> resolver -> broker)
      //       even when the topic's data default period is not advertised, performing ZERO reads and preserving omitted `period` on the wire.
      for (const [label, showData, topic, promptText] of [
        ['steps-month-only-view', [{ topic: 'steps', periods: ['month'] }], 'steps', 'Show my steps'],
        ['steps-omitted-periods-view', [{ topic: 'steps' }], 'steps', 'Show my steps'],
        ['sleep-week-only-view', [{ topic: 'sleep', periods: ['week'] }], 'sleep', 'Show my sleep'],
        ['sleep-omitted-periods-view', [{ topic: 'sleep' }], 'sleep', 'Show my sleep'],
      ] as const) {
        const h = createTestHarness({
          snapshot: makeRichV2Snapshot({ showData: [...showData] }),
        });
        const res = await windowsTurn.run(h.origin, () =>
          runWindowsAppDecisionTurn(
            h.request,
            makeBaseDecisionRequest(promptText),
            async (req) =>
              makeNativeDecisionResponse(req, {
                intent: choice('action', 0.97),
                win_app_route: choice('show_data', 0.98),
                win_app_data_topic: choice(topic, 0.98),
                win_app_data_mode: choice('view', 0.98),
                win_app_data_period: choice('none', 0.97),
              }),
            new AbortController().signal,
            { text: promptText, timeZone: OWNER_ZONE, createCommandId: () => `cmd-${label}` },
          ),
        );
        expect(res.outcome.kind, label).toBe('show_data_applied');
        expect(h.toolCalls, label).toHaveLength(0);
        expect(h.sentCommands, label).toEqual([
          { commandId: `cmd-${label}`, operation: 'show-data', topic },
        ]);
        expect('period' in (h.sentCommands[0] ?? {}), label).toBe(false);
      }

      //     - Explicit unsupported periods (both `view` and `data`) refuse BEFORE any data lookup with ZERO fallback or dispatch.
      for (const [label, showData, topic, mode, period, promptText] of [
        ['steps-explicit-today-on-month-only-view', [{ topic: 'steps', periods: ['month'] }], 'steps', 'view', 'today', 'Show my steps today'],
        ['steps-explicit-today-on-month-only-data', [{ topic: 'steps', periods: ['month'] }], 'steps', 'data', 'today', 'How many steps today?'],
        ['sleep-explicit-week-on-month-only-view', [{ topic: 'sleep', periods: ['month'] }], 'sleep', 'view', 'week', 'Show my sleep this week'],
        ['sleep-explicit-week-on-month-only-data', [{ topic: 'sleep', periods: ['month'] }], 'sleep', 'data', 'week', 'How was my sleep this week?'],
      ] as const) {
        const h = createTestHarness({
          snapshot: makeRichV2Snapshot({ showData: [...showData] }),
        });
        const res = await windowsTurn.run(h.origin, () =>
          runWindowsAppDecisionTurn(
            h.request,
            makeBaseDecisionRequest(promptText),
            async (req) =>
              makeNativeDecisionResponse(req, {
                intent: choice(mode === 'view' ? 'action' : 'question', 0.98),
                win_app_route: choice('show_data', 0.98),
                win_app_data_topic: choice(topic, 0.98),
                win_app_data_mode: choice(mode, 0.98),
                win_app_data_period: choice(period, 0.97),
              }),
            new AbortController().signal,
            { text: promptText, timeZone: OWNER_ZONE },
          ),
        );
        expect(res.outcome.kind, label).toBe('error');
        if (res.outcome.kind === 'error') {
          expect(res.outcome.code, label).toBe('unsupported');
          expect(res.outcome.reason, label).toBe('period_not_advertised');
          expect(res.outcome.terminal, label).toBe(true);
          expect(res.outcome.dispatched, label).toBe(false);
          expect(res.outcome.fallbackToPi, label).toBe(false);
        }
        expect(h.toolCalls, label).toHaveLength(0);
        expect(h.sentCommands, label).toHaveLength(0);
      }

      // 5. Missing or mismatched calendar_find_free_slots timeZone refuses cleanly with zero dispatch, zero retries, and zero substitute.
      for (const [label, freeSlotsResult] of [
        [
          'missing-timeZone',
          {
            durationMinutes: 15,
            slots: [{ start: '2026-03-29T08:00:00.000Z', end: '2026-03-29T09:00:00.000Z' }],
            truncated: false,
          },
        ],
        [
          'wrong-timeZone',
          {
            timeZone: 'America/New_York',
            durationMinutes: 15,
            slots: [{ start: '2026-03-29T08:00:00.000Z', end: '2026-03-29T09:00:00.000Z' }],
            truncated: false,
          },
        ],
      ] as const) {
        const tzHarness = createTestHarness({ freeSlotsResult });
        const tzRes = await windowsTurn.run(tzHarness.origin, () =>
          runWindowsAppDecisionTurn(
            tzHarness.request,
            makeBaseDecisionRequest(freeText),
            async (req) =>
              makeNativeDecisionResponse(req, {
                intent: choice('question', 0.98),
                win_app_route: choice('show_data', 0.98),
                win_app_data_topic: choice('calendar', 0.98),
                win_app_data_mode: choice('data', 0.98),
                win_app_data_period: choice('today', 0.97),
                win_app_data_filter: choice('free', 0.97),
              }),
            new AbortController().signal,
            { text: freeText, timeZone: OWNER_ZONE },
          ),
        );
        expect(tzRes.outcome.kind, label).toBe('error');
        if (tzRes.outcome.kind === 'error') {
          expect(tzRes.outcome.code, label).toBe('unavailable');
          expect(tzRes.outcome.terminal, label).toBe(true);
          expect(tzRes.outcome.dispatched, label).toBe(false);
          expect(tzRes.outcome.fallbackToPi, label).toBe(false);
        }
        expect(tzHarness.toolCalls, label).toHaveLength(1);
        expect(tzHarness.sentCommands, label).toHaveLength(0);
      }
    });
  });

  describe('independent review remediation (Findings 1–6)', () => {
    it('Finding 1: rejects cross-user, no-origin, agent/wake, smoke, tool-call, and post-async principal/client switches', async () => {
      const text = 'Turn on Dark mode';

      // 1. No active Windows turn origin -> ineligible at prepare time, zero augmentation.
      const noOriginHarness = createTestHarness();
      const noOriginPrep = prepareWindowsAppDecisionRequest(noOriginHarness.request, makeBaseDecisionRequest(text), { text });
      expect(noOriginPrep.status).toBe('ineligible');
      if (noOriginPrep.status === 'ineligible') expect(noOriginPrep.reason).toBe('missing_origin');

      // 2. Cross-user principal (ownerId mismatch) -> ineligible at prepare time; rejected at execute time.
      const crossUserHarness = createTestHarness();
      const otherUserReq = Object.assign(Object.create(crossUserHarness.request) as FastifyRequest, {
        principal: { objectId: '99999999-9999-4999-8999-999999999999', tenantId: 'other' },
      });
      const crossUserPrep = windowsTurn.run(crossUserHarness.origin, () =>
        prepareWindowsAppDecisionRequest(otherUserReq, makeBaseDecisionRequest(text), { text }),
      );
      expect(crossUserPrep.status).toBe('ineligible');
      if (crossUserPrep.status === 'ineligible') expect(crossUserPrep.reason).toBe('unauthorized');

      // 3. Agent/wake (jarvisPi), smoke headers/route, and runModelToolCall (isJarvisToolCall) are rejected at prepare time.
      const blockedReqs: FastifyRequest[] = [
        Object.assign(Object.create(crossUserHarness.request) as FastifyRequest, { jarvisPi: { kind: 'wake' } }),
        Object.assign(Object.create(crossUserHarness.request) as FastifyRequest, { headers: { 'x-jarvis-smoke': 'true' } }),
        Object.assign(Object.create(crossUserHarness.request) as FastifyRequest, { routeOptions: { url: '/smoke/chat' } }),
      ];
      for (const req of blockedReqs) {
        const res = windowsTurn.run(crossUserHarness.origin, () =>
          prepareWindowsAppDecisionRequest(req, makeBaseDecisionRequest(text), { text }),
        );
        expect(res.status).toBe('ineligible');
        if (res.status === 'ineligible') expect(res.reason).toBe('unauthorized');
      }
      const modelToolPrep = await windowsTurn.run(crossUserHarness.origin, () =>
        runModelToolCall(crossUserHarness.request, async () =>
          prepareWindowsAppDecisionRequest(crossUserHarness.request, makeBaseDecisionRequest(text), { text }),
        ),
      );
      expect(modelToolPrep.status).toBe('ineligible');
      if (modelToolPrep.status === 'ineligible') expect(modelToolPrep.reason).toBe('unauthorized');

      // 4. Execute-time live activeOrigin.clientId check catches a different client (never self-comparing prepared.binding.clientId).
      const switchHarness = createTestHarness();
      const prepared = windowsTurn.run(switchHarness.origin, () =>
        prepareWindowsAppDecisionRequest(switchHarness.request, makeBaseDecisionRequest(text), { text }),
      );
      expect(prepared.status).toBe('eligible');
      if (prepared.status !== 'eligible') return;
      const otherClientOrigin: WindowsTurnOrigin = {
        ownerId: OWNER_ID,
        clientId: '22222222-2222-4222-8222-222222222222',
        surface: 'desktop',
      };
      const switchOutcome = await windowsTurn.run(otherClientOrigin, () =>
        executeWindowsAppDecisionOutcome(
          switchHarness.request,
          prepared,
          makeNativeDecisionResponse(prepared.request, {
            win_app_route: choice('control', 0.98),
            win_app_control_action: choice('enable', 0.97),
            win_app_control_target: choice('t_0', 0.97),
          }),
          new AbortController().signal,
          { timeZone: OWNER_ZONE },
        ),
      );
      expect(switchOutcome.kind).toBe('error');
      if (switchOutcome.kind === 'error') {
        expect(switchOutcome.code).toBe('refused');
        expect(switchOutcome.reason).toBe('originating_client_mismatch');
        expect(switchOutcome.dispatchState).toBe('not_sent');
      }
      expect(switchHarness.sentCommands).toHaveLength(0);

      // 5. Post-async principal switch during provider call fails closed before any dispatch.
      const asyncSwitchHarness = createTestHarness();
      const mutableReq = Object.assign(Object.create(asyncSwitchHarness.request) as FastifyRequest, {
        principal: { objectId: OWNER_ID, tenantId: 't-1' },
      });
      const asyncSwitchRes = await windowsTurn.run(asyncSwitchHarness.origin, () =>
        runWindowsAppDecisionTurn(
          mutableReq,
          makeBaseDecisionRequest(text),
          async (req) => {
            (mutableReq as unknown as { principal: unknown }).principal = {
              objectId: '99999999-9999-4999-8999-999999999999',
              tenantId: 'other',
            };
            return makeNativeDecisionResponse(req, {
              win_app_route: choice('control', 0.98),
              win_app_control_action: choice('enable', 0.97),
              win_app_control_target: choice('t_0', 0.97),
            });
          },
          new AbortController().signal,
          { text, timeZone: OWNER_ZONE },
        ),
      );
      expect(asyncSwitchRes.outcome.kind).toBe('error');
      if (asyncSwitchRes.outcome.kind === 'error') {
        expect(asyncSwitchRes.outcome.reason).toBe('unauthorized');
        expect(asyncSwitchRes.outcome.dispatchState).toBe('not_sent');
      }
      expect(asyncSwitchHarness.sentCommands).toHaveLength(0);
    });

    it('Finding 2: enforces turn ledger across rev-1 -> rev-2, coalesces concurrent identical calls, allows intentional new turns, and enforces Voice partial/final rules', async () => {
      const ledger = new WindowsAppDecisionTurnLedger();
      const appendText = 'Add "Follow up Friday" to the draft';

      // 1. Append once on rev-1 with turnId='turn-1', then advance snapshot to rev-2 and retry same turnId='turn-1' -> suppressed (zero second provider/dispatch).
      const harness = createTestHarness({
        snapshot: makeRichV2Snapshot({ revision: 'rev-1', includeDraftWindow: true }),
      });
      const senderSpy = vi.fn(async (req: ReflexDecisionRequestShape) =>
        makeNativeDecisionResponse(req, {
          win_app_route: choice('control', 0.98),
          win_app_control_action: choice('append', 0.98),
          win_app_control_target: choice('t_1', 0.98),
          win_app_text_span: choice('quote_0', 0.98),
          win_app_explicit_save: noul(0.02),
        }),
      );
      const firstAppend = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(harness.request, makeBaseDecisionRequest(appendText), senderSpy, new AbortController().signal, {
          text: appendText,
          turnId: 'turn-1',
          turnLedger: ledger,
          timeZone: OWNER_ZONE,
          createCommandId: () => 'cmd-append-1',
        }),
      );
      expect(firstAppend.decisionCalls).toBe(1);
      expect(firstAppend.outcome.kind).toBe('control_applied');
      expect(harness.sentCommands).toHaveLength(1);

      expect(
        harness.broker.updateSnapshot(OWNER_ID, harness.sessionId, makeRichV2Snapshot({ revision: 'rev-2', includeDraftWindow: true }), CLIENT_ID),
      ).toBe(true);
      const replayOnRev2 = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(harness.request, makeBaseDecisionRequest(appendText), senderSpy, new AbortController().signal, {
          text: appendText,
          turnId: 'turn-1',
          turnLedger: ledger,
          timeZone: OWNER_ZONE,
          createCommandId: () => 'cmd-append-2',
        }),
      );
      expect(replayOnRev2.decisionCalls).toBe(0);
      expect(replayOnRev2.outcome.kind).toBe('error');
      if (replayOnRev2.outcome.kind === 'error') {
        expect(replayOnRev2.outcome.reason).toBe('duplicate_attempt');
        expect(replayOnRev2.outcome.dispatchState).toBe('not_sent');
      }
      expect(senderSpy).toHaveBeenCalledTimes(1);
      expect(harness.sentCommands).toHaveLength(1);

      // 2. Intentional identical new turn (turnId='turn-2') succeeds normally.
      const intentionalNewTurn = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(harness.request, makeBaseDecisionRequest(appendText), senderSpy, new AbortController().signal, {
          text: appendText,
          turnId: 'turn-2',
          turnLedger: ledger,
          timeZone: OWNER_ZONE,
          createCommandId: () => 'cmd-append-3',
        }),
      );
      expect(intentionalNewTurn.decisionCalls).toBe(1);
      expect(intentionalNewTurn.outcome.kind).toBe('control_applied');
      expect(harness.sentCommands).toHaveLength(2);

      // 3. Concurrent identical calls coalesce before provider (only 1 provider call, 1 dispatch).
      let releaseProvider!: () => void;
      const providerGate = new Promise<void>((resolve) => { releaseProvider = resolve; });
      const coalescedSender = vi.fn(async (req: ReflexDecisionRequestShape) => {
        await providerGate;
        return makeNativeDecisionResponse(req, {
          win_app_route: choice('control', 0.98),
          win_app_control_action: choice('append', 0.98),
          win_app_control_target: choice('t_1', 0.98),
          win_app_text_span: choice('quote_0', 0.98),
          win_app_explicit_save: noul(0.02),
        });
      });
      const p1 = windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(harness.request, makeBaseDecisionRequest(appendText), coalescedSender, new AbortController().signal, {
          text: appendText,
          turnId: 'turn-concurrent',
          turnLedger: ledger,
          timeZone: OWNER_ZONE,
          createCommandId: () => 'cmd-conc-1',
        }),
      );
      const p2 = windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(harness.request, makeBaseDecisionRequest(appendText), coalescedSender, new AbortController().signal, {
          text: appendText,
          turnId: 'turn-concurrent',
          turnLedger: ledger,
          timeZone: OWNER_ZONE,
          createCommandId: () => 'cmd-conc-2',
        }),
      );
      releaseProvider();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(coalescedSender).toHaveBeenCalledTimes(1);
      expect(r1.decisionCalls + r2.decisionCalls).toBe(1);
      expect(r1.coalesced || r2.coalesced).toBe(true);
      expect(r1.outcome.kind).toBe('control_applied');
      expect(r2.outcome.kind).toBe('control_applied');
      expect(harness.sentCommands).toHaveLength(3);

      // 4. Voice channel requires explicit voiceMode ('partial' | 'final').
      const missingVoiceMode = windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(harness.request, makeBaseDecisionRequest(appendText, { voice: true }), {
          text: appendText,
          channel: 'voice',
        }),
      );
      expect(missingVoiceMode.status).toBe('error');
      if (missingVoiceMode.status === 'error') {
        expect(missingVoiceMode.error.reason).toBe('missing_voice_mode');
      }

      // 5. Voice partial defers speculative append/save WITHOUT poisoning subsequent Voice final on the same turnId.
      const voicePartial = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          makeBaseDecisionRequest(appendText, { voice: true }),
          async (req) =>
            makeNativeDecisionResponse(req, {
              complete_command: noul(0.96),
              win_app_route: choice('control', 0.98),
              win_app_control_action: choice('append', 0.98),
              win_app_control_target: choice('t_1', 0.98),
              win_app_text_span: choice('quote_0', 0.98),
            }),
          new AbortController().signal,
          {
            text: appendText,
            channel: 'voice',
            voiceMode: 'partial',
            turnId: 'voice-turn-1',
            turnLedger: ledger,
            timeZone: OWNER_ZONE,
          },
        ),
      );
      expect(voicePartial.outcome.kind).toBe('deferred_partial');
      expect(harness.sentCommands).toHaveLength(3);

      const voiceFinal = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          makeBaseDecisionRequest(appendText, { voice: true }),
          async (req) =>
            makeNativeDecisionResponse(req, {
              complete_command: noul(0.98),
              win_app_route: choice('control', 0.98),
              win_app_control_action: choice('append', 0.98),
              win_app_control_target: choice('t_1', 0.98),
              win_app_text_span: choice('quote_0', 0.98),
              win_app_explicit_save: noul(0.02),
            }),
          new AbortController().signal,
          {
            text: appendText,
            channel: 'voice',
            voiceMode: 'final',
            turnId: 'voice-turn-1',
            turnLedger: ledger,
            timeZone: OWNER_ZONE,
            createCommandId: () => 'cmd-voice-final-1',
          },
        ),
      );
      expect(voiceFinal.outcome.kind).toBe('control_applied');
      expect(harness.sentCommands).toHaveLength(4);

      // 6a. Voice partial with low complete_command defers without dispatch or PI fallback.
      const basePartialIncomplete = makeBaseDecisionRequest(appendText, { voice: true });
      const partialIncompleteRes = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          basePartialIncomplete,
          async (req) =>
            makeNativeDecisionResponse(req, {
              win_app_route: choice('control', 0.98),
              win_app_control_action: choice('append', 0.98),
              win_app_control_target: choice('t_1', 0.98),
              win_app_text_span: choice('quote_0', 0.98),
              complete_command: noul(0.4),
            }),
          new AbortController().signal,
          {
            text: appendText,
            channel: 'voice',
            voiceMode: 'partial',
            turnId: 'voice-af10-partial-incomplete',
            turnLedger: ledger,
            timeZone: OWNER_ZONE,
          },
        ),
      );
      expect(partialIncompleteRes.outcome).toEqual({
        kind: 'deferred_partial',
        reason: 'incomplete_voice_command',
        dispatched: false,
        dispatchState: 'not_sent',
        fallbackToPi: false,
      });

      // 6b. Voice final with low complete_command does not dispatch (noncommand per af1044f43).
      const baseFinalIncomplete = makeBaseDecisionRequest(appendText, { voice: true });
      const finalIncompleteRes = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          baseFinalIncomplete,
          async (req) =>
            makeNativeDecisionResponse(req, {
              win_app_route: choice('control', 0.98),
              win_app_control_action: choice('append', 0.98),
              win_app_control_target: choice('t_1', 0.98),
              win_app_text_span: choice('quote_0', 0.98),
              complete_command: noul(0.4),
            }),
          new AbortController().signal,
          {
            text: appendText,
            channel: 'voice',
            voiceMode: 'final',
            turnId: 'voice-af10-final-incomplete',
            turnLedger: ledger,
            timeZone: OWNER_ZONE,
          },
        ),
      );
      expect(finalIncompleteRes.outcome).toEqual({
        kind: 'noncommand',
        reason: 'incomplete_voice_command',
        dispatched: false,
        fallbackToPi: true,
      });

      // 6c. Voice final stops on contradicted action, uncertain whole_request (ambiguous), and clear negative whole_request (partial_request).
      for (const [label, extraAnswers, expectedCode, expectedReason] of [
        ['contradicted', { complete_command: noul(0.98), contradicted_action: choice('prior_act', 0.94) }, 'refused', 'contradicted_by_final_transcript'],
        ['whole_request_uncertain', { complete_command: noul(0.98), whole_request: noul(0.35) }, 'ambiguous', 'whole_request_uncertain'],
        ['whole_request_negative', { complete_command: noul(0.98), whole_request: noul(0.05) }, 'unsupported', 'partial_request'],
      ] as const) {
        const rawVoice = makeBaseDecisionRequest(appendText, { voice: true });
        const voiceQuestions: Record<string, unknown> = { ...rawVoice.questions };
        if (label === 'contradicted') {
          voiceQuestions.contradicted_action = {
            type: 'choice',
            question: 'Contradicted?',
            criteria: { none: 'No contradiction', prior_act: 'Contradicted prior action' },
          };
        }
        if (label.startsWith('whole_request')) {
          voiceQuestions.whole_request = { type: 'noul', question: 'Whole request satisfied?' };
        }
        const baseVoice: ReflexDecisionRequestShape = { ...rawVoice, questions: voiceQuestions };
        const res = await windowsTurn.run(harness.origin, () =>
          runWindowsAppDecisionTurn(
            harness.request,
            baseVoice,
            async (req) =>
              makeNativeDecisionResponse(req, {
                win_app_route: choice('control', 0.98),
                win_app_control_action: choice('append', 0.98),
                win_app_control_target: choice('t_1', 0.98),
                win_app_text_span: choice('quote_0', 0.98),
                ...extraAnswers,
              }),
            new AbortController().signal,
            {
              text: appendText,
              channel: 'voice',
              voiceMode: 'final',
              turnId: `voice-af10-${label}`,
              turnLedger: ledger,
              timeZone: OWNER_ZONE,
            },
          ),
        );
        expect(res.outcome.kind).toBe('error');
        if (res.outcome.kind === 'error') {
          expect(res.outcome.code).toBe(expectedCode);
          expect(res.outcome.reason).toBe(expectedReason);
          expect(res.outcome.dispatchState).toBe('not_sent');
          expect(res.outcome.fallbackToPi).toBe(false);
        }
      }
      expect(harness.sentCommands).toHaveLength(4);
    });

    it('Finding 3: reports structured dispatchState across not_sent / sent_refused / uncertain, verifies control and show-data receipts, and rejects invalid commandTarget', async () => {
      const toggleText = 'Turn on Dark mode';

      // 1. Invalid commandTarget -> refused before provider/dispatch.
      const badTargetHarness = createTestHarness();
      const badTargetRes = await windowsTurn.run(badTargetHarness.origin, () =>
        runWindowsAppDecisionTurn(
          badTargetHarness.request,
          makeBaseDecisionRequest(toggleText),
          async (req) => makeNativeDecisionResponse(req, {}),
          new AbortController().signal,
          { text: toggleText, commandTarget: 'bogus_target' as unknown as 'desktop', timeZone: OWNER_ZONE },
        ),
      );
      expect(badTargetRes.decisionCalls).toBe(0);
      expect(badTargetRes.outcome.kind).toBe('error');
      if (badTargetRes.outcome.kind === 'error') {
        expect(badTargetRes.outcome.reason).toBe('invalid_control_target');
        expect(badTargetRes.outcome.dispatchState).toBe('not_sent');
      }

      // 2. Client declines applied:false after delivery -> sent_refused (dispatched: true).
      const refusedHarness = createTestHarness();
      refusedHarness.setAutoAck('decline');
      const refusedRes = await windowsTurn.run(refusedHarness.origin, () =>
        runWindowsAppDecisionTurn(
          refusedHarness.request,
          makeBaseDecisionRequest(toggleText),
          async (req) =>
            makeNativeDecisionResponse(req, {
              win_app_route: choice('control', 0.98),
              win_app_control_action: choice('enable', 0.97),
              win_app_control_target: choice('t_0', 0.97),
            }),
          new AbortController().signal,
          { text: toggleText, timeZone: OWNER_ZONE, createCommandId: () => 'cmd-refused-1' },
        ),
      );
      expect(refusedRes.outcome.kind).toBe('error');
      if (refusedRes.outcome.kind === 'error') {
        expect(refusedRes.outcome.code).toBe('refused');
        expect(refusedRes.outcome.dispatchState).toBe('sent_refused');
        expect(refusedRes.outcome.dispatched).toBe(true);
      }

      // 3. Delayed/no ack followed by post-send abort -> uncertain (dispatched: true, fallbackToPi: false).
      const uncertainHarness = createTestHarness();
      uncertainHarness.setAutoAck('none');
      const postSendAbort = new AbortController();
      const pendingUncertain = windowsTurn.run(uncertainHarness.origin, () =>
        runWindowsAppDecisionTurn(
          uncertainHarness.request,
          makeBaseDecisionRequest(toggleText),
          async (req) =>
            makeNativeDecisionResponse(req, {
              win_app_route: choice('control', 0.98),
              win_app_control_action: choice('enable', 0.97),
              win_app_control_target: choice('t_0', 0.97),
            }),
          postSendAbort.signal,
          { text: toggleText, timeZone: OWNER_ZONE, createCommandId: () => 'cmd-uncertain-1' },
        ),
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(uncertainHarness.sentCommands).toHaveLength(1);
      postSendAbort.abort();
      const uncertainRes = await pendingUncertain;
      expect(uncertainRes.outcome.kind).toBe('error');
      if (uncertainRes.outcome.kind === 'error') {
        expect(uncertainRes.outcome.dispatchState).toBe('uncertain');
        expect(uncertainRes.outcome.dispatched).toBe(true);
        expect(uncertainRes.outcome.fallbackToPi).toBe(false);
      }

      // 4. Forged/mismatched control receipt -> error (receipt_mismatch), never control_applied.
      const forgedCtrlHarness = createTestHarness();
      vi.spyOn(forgedCtrlHarness.broker, 'dispatchWindowsControlV2').mockResolvedValueOnce({
        applied: true,
        commandId: 'cmd-wrong-ctrl',
        ownerId: OWNER_ID,
        operation: 'control',
        revision: 'rev-1',
        action: 'enable',
        ref: 'toggle_dark',
        sessionId: forgedCtrlHarness.sessionId,
        clientId: CLIENT_ID,
        commandDigest: '0'.repeat(64),
      });
      const forgedCtrlRes = await windowsTurn.run(forgedCtrlHarness.origin, () =>
        runWindowsAppDecisionTurn(
          forgedCtrlHarness.request,
          makeBaseDecisionRequest(toggleText),
          async (req) =>
            makeNativeDecisionResponse(req, {
              win_app_route: choice('control', 0.98),
              win_app_control_action: choice('enable', 0.97),
              win_app_control_target: choice('t_0', 0.97),
            }),
          new AbortController().signal,
          { text: toggleText, timeZone: OWNER_ZONE, createCommandId: () => 'cmd-expected-ctrl' },
        ),
      );
      expect(forgedCtrlRes.outcome.kind).toBe('error');
      if (forgedCtrlRes.outcome.kind === 'error') {
        expect(forgedCtrlRes.outcome.reason).toBe('unconfirmed_receipt');
        expect(forgedCtrlRes.outcome.dispatchState).toBe('uncertain');
      }

      // 5. Forged/mismatched show-data receipt -> error, withholds answer.
      const forgedDataHarness = createTestHarness();
      vi.spyOn(forgedDataHarness.broker, 'dispatchWindowsShowDataV2').mockResolvedValueOnce({
        applied: true,
        commandId: 'cmd-wrong-data',
        ownerId: OWNER_ID,
        operation: 'show-data',
        topic: 'steps',
        period: 'today',
        sessionId: forgedDataHarness.sessionId,
        clientId: CLIENT_ID,
        commandDigest: '0'.repeat(64),
      });
      const stepsText = 'How many steps today?';
      const forgedDataRes = await windowsTurn.run(forgedDataHarness.origin, () =>
        runWindowsAppDecisionTurn(
          forgedDataHarness.request,
          makeBaseDecisionRequest(stepsText),
          async (req) =>
            makeNativeDecisionResponse(req, {
              intent: choice('question', 0.98),
              win_app_route: choice('show_data', 0.98),
              win_app_data_topic: choice('steps', 0.98),
              win_app_data_mode: choice('data', 0.98),
              win_app_data_period: choice('today', 0.97),
            }),
          new AbortController().signal,
          { text: stepsText, timeZone: OWNER_ZONE, createCommandId: () => 'cmd-expected-data' },
        ),
      );
      expect(forgedDataRes.outcome.kind).toBe('error');
      expect('answer' in forgedDataRes.outcome).toBe(false);
    });

    it('Finding 4: keeps ordinary unrelated questions usable during stale/disconnected Windows state while stopping app commands explicitly', async () => {
      const startMs = Date.parse('2026-03-29T09:00:00.000Z');
      const staleHarness = createTestHarness({ initialNowMs: startMs });
      // Advance clock past DEFAULT_WINDOWS_CONTROL_V2_MAX_SNAPSHOT_AGE_MS (30 min) -> stale binding.
      staleHarness.setNow(startMs + 35 * 60_000);

      // 1. Ordinary unrelated question with high-confidence noncommand -> fallbackToPi: true in ONE fast request.
      const chatText = 'What is the capital of Denmark?';
      const chatRes = await windowsTurn.run(staleHarness.origin, () =>
        runWindowsAppDecisionTurn(
          staleHarness.request,
          makeBaseDecisionRequest(chatText),
          async (req) => {
            expect(Object.keys(req.questions)).toContain('win_app_route');
            return {
              answers: {
                addressed: noul(0.99),
                intent: choice('question', 0.98),
                target: choice('main_agent', 0.98),
                needs_confirmation: noul(0.01),
                win_app_route: choice('noncommand', 0.97, { noncommand: 0.97, control: 0.02, show_data: 0.01 }),
              },
            };
          },
          new AbortController().signal,
          { text: chatText, timeZone: OWNER_ZONE },
        ),
      );
      expect(chatRes.prepared.status).toBe('degraded');
      expect(chatRes.decisionCalls).toBe(1);
      expect(chatRes.outcome).toEqual({
        kind: 'noncommand',
        reason: 'ordinary_conversation_while_degraded',
        dispatched: false,
        fallbackToPi: true,
      });

      // 2. App command on stale Windows state -> explicit terminal stale error, ZERO PI fallback, ZERO second call.
      const appText = 'Turn on Dark mode';
      const appRes = await windowsTurn.run(staleHarness.origin, () =>
        runWindowsAppDecisionTurn(
          staleHarness.request,
          makeBaseDecisionRequest(appText),
          async () => ({
            answers: {
              addressed: noul(0.99),
              intent: choice('action', 0.96),
              target: choice('main_agent', 0.95),
              needs_confirmation: noul(0.01),
              win_app_route: choice('control', 0.95),
            },
          }),
          new AbortController().signal,
          { text: appText, timeZone: OWNER_ZONE },
        ),
      );
      expect(appRes.decisionCalls).toBe(1);
      expect(appRes.outcome.kind).toBe('error');
      if (appRes.outcome.kind === 'error') {
        expect(appRes.outcome.code).toBe('stale');
        expect(appRes.outcome.fallbackToPi).toBe(false);
        expect(appRes.outcome.dispatchState).toBe('not_sent');
      }

      // 3. Disconnected Windows client with uncertain route -> explicit terminal unavailable error, ZERO PI fallback.
      const discHarness = createTestHarness();
      discHarness.disconnect();
      const discRes = await windowsTurn.run(discHarness.origin, () =>
        runWindowsAppDecisionTurn(
          discHarness.request,
          makeBaseDecisionRequest(appText),
          async () => ({
            answers: {
              addressed: noul(0.99),
              intent: choice('action', 0.8),
              target: choice('main_agent', 0.8),
              needs_confirmation: noul(0.01),
              win_app_route: choice('noncommand', 0.55, { noncommand: 0.55, control: 0.3, show_data: 0.15 }),
            },
          }),
          new AbortController().signal,
          { text: appText, timeZone: OWNER_ZONE },
        ),
      );
      expect(discRes.prepared.status).toBe('degraded');
      expect(discRes.decisionCalls).toBe(1);
      expect(discRes.outcome.kind).toBe('error');
      if (discRes.outcome.kind === 'error') {
        expect(discRes.outcome.code).toBe('stale');
        expect(discRes.outcome.reason).toBe('origin_disconnected');
        expect(discRes.outcome.fallbackToPi).toBe(false);
        expect(discRes.outcome.dispatchState).toBe('not_sent');
      }
      expect(discHarness.sentCommands).toHaveLength(0);
    });

    it('Finding 5: returns typed outcomes for pre-provider abort, JevFailure, malformed reply, multi-attempt sender, and low-confidence base intent', async () => {
      const harness = createTestHarness();
      const text = 'Show my steps today';

      // 1. Pre-aborted signal before provider -> decisionCalls: 0, typed error.
      const preAbort = new AbortController();
      preAbort.abort();
      const untouchedSender = vi.fn(async (req: ReflexDecisionRequestShape) => makeNativeDecisionResponse(req, {}));
      const abortRes = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(harness.request, makeBaseDecisionRequest(text), untouchedSender, preAbort.signal, {
          text,
          timeZone: OWNER_ZONE,
        }),
      );
      expect(untouchedSender).not.toHaveBeenCalled();
      expect(abortRes.decisionCalls).toBe(0);
      expect(abortRes.outcome.kind).toBe('error');
      if (abortRes.outcome.kind === 'error') {
        expect(abortRes.outcome.reason).toBe('cancelled');
        expect(abortRes.outcome.dispatchState).toBe('not_sent');
      }

      // 2. Provider returns typed JevFailure(rate_limited) -> typed unavailable error with single attempt.
      const rateLimitRes = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          makeBaseDecisionRequest(text),
          async (_req, _sig, ctx) => {
            expect(ctx?.maxAttempts).toBe(1);
            return { failure: 'rate_limited', status: 429, message: '429 rate limited' };
          },
          new AbortController().signal,
          { text, timeZone: OWNER_ZONE, turnId: 'turn-f5-rate-limit' },
        ),
      );
      expect(rateLimitRes.decisionCalls).toBe(1);
      expect(rateLimitRes.outcome.kind).toBe('error');
      if (rateLimitRes.outcome.kind === 'error') {
        expect(rateLimitRes.outcome.code).toBe('unavailable');
        expect(rateLimitRes.outcome.reason).toBe('decision_rate_limited');
        expect(rateLimitRes.outcome.fallbackToPi).toBe(false);
      }

      // 3. Sender reporting providerAttempts > 1 is refused before any execution.
      const multiAttemptRes = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          makeBaseDecisionRequest(text),
          async (req) => ({
            response: makeNativeDecisionResponse(req, {
              win_app_route: choice('show_data', 0.98),
              win_app_data_topic: choice('steps', 0.98),
              win_app_data_mode: choice('view', 0.98),
              win_app_data_period: choice('today', 0.97),
            }),
            providerAttempts: 2,
          }),
          new AbortController().signal,
          { text, timeZone: OWNER_ZONE, turnId: 'turn-f5-multi-attempt' },
        ),
      );
      expect(multiAttemptRes.decisionCalls).toBe(2);
      expect(multiAttemptRes.outcome.kind).toBe('error');
      if (multiAttemptRes.outcome.kind === 'error') {
        expect(multiAttemptRes.outcome.reason).toBe('multiple_decision_attempts');
        expect(multiAttemptRes.outcome.dispatchState).toBe('not_sent');
      }

      // 4. Malformed provider reply ({ answers: null }) -> typed decision_invalid_answer error.
      const malformedRes = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          makeBaseDecisionRequest(text),
          async () => ({ answers: null as unknown as Record<string, unknown> }),
          new AbortController().signal,
          { text, timeZone: OWNER_ZONE, turnId: 'turn-f5-malformed' },
        ),
      );
      expect(malformedRes.outcome.kind).toBe('error');
      if (malformedRes.outcome.kind === 'error') {
        expect(malformedRes.outcome.reason).toBe('decision_invalid_answer');
        expect(malformedRes.outcome.fallbackToPi).toBe(false);
      }

      // 5. Low-confidence base intent='question' MUST NOT upgrade view into a data read (stays view-only, zero tool calls).
      const lowIntentHarness = createTestHarness();
      const lowIntentRes = await windowsTurn.run(lowIntentHarness.origin, () =>
        runWindowsAppDecisionTurn(
          lowIntentHarness.request,
          makeBaseDecisionRequest(text),
          async (req) =>
            makeNativeDecisionResponse(req, {
              intent: choice('question', 0.55, { question: 0.55, action: 0.45 }),
              win_app_route: choice('show_data', 0.98),
              win_app_data_topic: choice('steps', 0.98),
              win_app_data_mode: choice('view', 0.97),
              win_app_data_period: choice('today', 0.97),
              win_app_pi_analysis: noul(0.05),
            }),
          new AbortController().signal,
          { text, timeZone: OWNER_ZONE, createCommandId: () => 'cmd-low-intent-view' },
        ),
      );
      expect(lowIntentRes.outcome.kind).toBe('show_data_applied');
      if (lowIntentRes.outcome.kind === 'show_data_applied') {
        expect(lowIntentRes.outcome.intent).toBe('view');
        expect(lowIntentRes.outcome.mixedAnswerAndShow).toBe(false);
      }
      expect(lowIntentHarness.toolCalls).toHaveLength(0);
      expect(lowIntentHarness.sentCommands).toHaveLength(1);
    });

    it('Finding 6: verifies real budget and DECISION_CHOICE_MAX_OPTIONS cap with long prompts and real #2553 reflex shapes while keeping selection and augmentation internals out of payload', () => {
      const longDraft = `Draft body: ${'lorem ipsum '.repeat(120)}`;
      const secretSelection = 'PRIVATE_SELECTED_PARAGRAPH_4412';
      const longPrompt = `Replace the selected paragraph with "${'Updated release note sentence. '.repeat(120)}"`;
      const snapshot = makeRichV2Snapshot({
        revision: 'rev-long',
        targetCount: 40,
        recentCount: 10,
        includeDraftWindow: true,
        draftBody: longDraft,
        draftSelection: secretSelection,
      });
      const harness = createTestHarness({ snapshot });

      // Build real #2553 createWorkspaceReflexTargets shape alongside the v2 snapshot.
      const dummyWorkspaceTool = {
        name: 'workspace_command',
        description: 'Workspace command tool',
        inputSchema: { type: 'object' },
        handler: async () => ({}),
      } as unknown as RegisteredTool;
      const realReflexTargets = createWorkspaceReflexTargets(dummyWorkspaceTool, snapshot, { windows: true });
      const baseTargetCriteria: Record<string, string> = {
        main_agent: 'Use the main Jarvis agent.',
        ...Object.fromEntries(realReflexTargets.map((t) => [t.choice, t.description ?? t.choice])),
      };
      const baseReq: ReflexDecisionRequestShape = {
        model: 'jev-test',
        state: {
          text: longPrompt,
          workspace_revision: snapshot.controlContext!.revision,
        },
        questions: {
          addressed: { type: 'noul', question: 'Addressed?' },
          intent: { type: 'choice', question: 'Intent?', criteria: { action: 'Action', question: 'Question' } },
          target: { type: 'choice', question: 'Target?', criteria: baseTargetCriteria },
          needs_confirmation: { type: 'noul', question: 'Confirmation?' },
        },
      };

      const prepared = windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(harness.request, baseReq, { text: longPrompt }),
      );
      expect(prepared.status).toBe('eligible');
      if (prepared.status !== 'eligible') return;

      expect(prepared.metrics.largestChoiceQuestionOptions).toBeLessThanOrEqual(DECISION_CHOICE_MAX_OPTIONS);
      expect(prepared.metrics.augmentedBytes).toBeLessThan(DEFAULT_WINDOWS_APP_DECISION_MAX_REQUEST_BYTES);
      // Duplicate #2553 v1 control targets (`workspace_0..N`) are stripped across flat `target` and
      // `target_controls*` partitions without leaving an orphan `group_controls`, while preserving
      // `main_agent` and every non-control navigation/window/layout choice.
      const realControlChoices = new Set(
        realReflexTargets
          .filter((t) => t.arguments.operation === 'control' || t.arguments.operation === 'show-data')
          .map((t) => t.choice),
      );
      const realNonControlChoices = realReflexTargets
        .filter((t) => t.arguments.operation !== 'control' && t.arguments.operation !== 'show-data')
        .map((t) => t.choice);
      expect(realControlChoices.size).toBeGreaterThan(0);
      expect(realNonControlChoices.length).toBeGreaterThan(0);
      const preparedTargetCriteria = (prepared.request.questions.target as { criteria: Record<string, string> }).criteria;
      expect(Object.keys(preparedTargetCriteria)).toContain('main_agent');
      expect(Object.hasOwn(preparedTargetCriteria, 'group_controls')).toBe(false);
      for (const controlChoice of realControlChoices) {
        expect(Object.hasOwn(preparedTargetCriteria, controlChoice)).toBe(false);
      }
      for (const nonControlChoice of realNonControlChoices) {
        expect(Object.hasOwn(preparedTargetCriteria, nonControlChoice)).toBe(true);
      }
      for (const [qName, qDef] of Object.entries(prepared.request.questions)) {
        if (qName !== 'target' && !qName.startsWith('target_controls')) continue;
        const criteria = (qDef as { criteria?: Record<string, string> }).criteria ?? {};
        for (const [choiceKey, desc] of Object.entries(criteria)) {
          expect(realControlChoices.has(choiceKey)).toBe(false);
          expect(choiceKey.startsWith('workspace_control_')).toBe(false);
          if (choiceKey.startsWith('workspace_')) {
            expect(desc).not.toMatch(/screen controls? on the active Windows page|the screen control "|the recent item "|"operation":"(?:control|show-data)"/i);
          }
        }
      }
      expect(
        Object.keys(prepared.request.questions).some((qName) => qName.startsWith('target_controls')),
      ).toBe(false);

      // Serialized provider payload must NEVER contain raw selection text, raw draft body, or server-only augmentation internals.
      const wireJson = JSON.stringify(prepared.request);
      expect(wireJson).not.toContain(secretSelection);
      expect(wireJson).not.toContain('lorem ipsum');
      expect(wireJson).toContain(WINDOWS_APP_OPAQUE_SELECTION_REF);
      for (const internalKey of [
        '"ownerText"',
        '"snapshotSelection"',
        '"targetBindings"',
        '"relativeTargetBindings"',
        '"ownerSpans"',
        '"originatingClientId"',
      ]) {
        expect(wireJson).not.toContain(internalKey);
      }
    });

    it('handles df73dd0ae negotiated-v2 vs legacy-v1 projection, v2-refusal ack, and visible select/open rows vs recent/resume boundaries', async () => {
      // 1. Legacy v1 projected snapshot (df73dd0ae prepareSnapshot(..., false): no version/showData/checked, only open/select/resume)
      //    returns status:'ineligible', reason:'v1_client' (not degraded) with zero v2 augmentation and zero v2 dispatch.
      const projectedLegacyV1: WorkspaceSnapshot = {
        windows: [],
        contextPanelOpen: false,
        device: { kind: 'desktop' },
        controlContext: {
          revision: 'rev-legacy-1',
          surface: 'notes',
          targets: [
            { ref: 'rail_notes', label: 'Go to Notes page', actions: ['select'] },
            { ref: 'note_row_1', label: 'Daily note (selected)', actions: ['open'] },
          ],
          recent: [
            { ref: 'rec_1', label: 'Trip plan', actions: ['resume'] },
          ],
        },
      };
      expect(isWorkspaceSnapshot(projectedLegacyV1)).toBe(true);
      const legacyHarness = createTestHarness({ snapshot: projectedLegacyV1 });
      const legacyPrepared = windowsTurn.run(legacyHarness.origin, () =>
        prepareWindowsAppDecisionRequest(legacyHarness.request, makeBaseDecisionRequest('Open Daily note'), {
          text: 'Open Daily note',
        }),
      );
      expect(legacyPrepared.status).toBe('ineligible');
      if (legacyPrepared.status === 'ineligible') {
        expect(legacyPrepared.reason).toBe('v1_client');
      }
      expect(legacyHarness.sentCommands).toHaveLength(0);

      // 2. Negotiated v2 empty-targets snapshot (df73dd0ae prepareSnapshot({ targets: [], recent: [] }, true)) is eligible for show-data.
      const emptyV2Snapshot: WorkspaceSnapshot = {
        windows: [],
        contextPanelOpen: false,
        device: { kind: 'desktop' },
        controlContext: {
          version: 2,
          revision: 'rev-empty-v2',
          surface: 'home',
          targets: [],
          recent: [],
          showData: [{ topic: 'steps', periods: ['today'] }],
        },
      };
      const emptyHarness = createTestHarness({ snapshot: emptyV2Snapshot });
      const emptyRes = await windowsTurn.run(emptyHarness.origin, () =>
        runWindowsAppDecisionTurn(
          emptyHarness.request,
          makeBaseDecisionRequest('Show my steps today'),
          async (req) =>
            makeNativeDecisionResponse(req, {
              win_app_route: choice('show_data', 0.98),
              win_app_data_topic: choice('steps', 0.98),
              win_app_data_mode: choice('view', 0.97),
              win_app_data_period: choice('today', 0.97),
            }),
          new AbortController().signal,
          { text: 'Show my steps today', timeZone: OWNER_ZONE, createCommandId: () => 'cmd-empty-v2-sd' },
        ),
      );
      expect(emptyRes.outcome.kind).toBe('show_data_applied');
      expect(emptyHarness.sentCommands).toHaveLength(1);

      // 3. Negotiated v2 snapshot with visible select/open rows (including (selected) marker), recent resume, and v2 controls:
      //    visible open dispatches cleanly, recent resume dispatches cleanly, v2-only refusal ack withholds answer, and v2 actions never target recent.
      const mixedV2Snapshot: WorkspaceSnapshot = {
        windows: [],
        contextPanelOpen: false,
        device: { kind: 'desktop' },
        controlContext: {
          version: 2,
          revision: 'rev-mixed-v2',
          surface: 'notes',
          targets: [
            { ref: 'rail_tasks', label: 'Go to Tasks page', actions: ['select'] },
            { ref: 'note_row_1', label: 'Daily note (selected)', actions: ['open', 'append', 'grow'] },
            { ref: 'note_row_2', label: 'Quarterly roadmap', actions: ['open'] },
            { ref: 'toggle_quiet', label: 'Quiet hours', actions: ['enable', 'disable'], checked: false },
          ],
          recent: [
            { ref: 'rec_chat', label: 'Budget review', actions: ['resume', 'grow'] },
          ],
          showData: [{ topic: 'steps', periods: ['today'] }],
        },
      };

      // 3a. Visible open row dispatches cleanly and preserves (selected) marker in Decision state.
      const openHarness = createTestHarness({ snapshot: mixedV2Snapshot });
      const openPrepared = windowsTurn.run(openHarness.origin, () =>
        prepareWindowsAppDecisionRequest(openHarness.request, makeBaseDecisionRequest('Open the note below the selected one'), {
          text: 'Open the note below the selected one',
        }),
      );
      expect(openPrepared.status).toBe('eligible');
      if (openPrepared.status !== 'eligible') return;
      expect(JSON.stringify(openPrepared.request.state)).toContain('(selected)');
      const openOutcome = await windowsTurn.run(openHarness.origin, () =>
        executeWindowsAppDecisionOutcome(
          openHarness.request,
          openPrepared,
          makeNativeDecisionResponse(openPrepared.request, {
            win_app_route: choice('control', 0.98),
            win_app_control_action: choice('open', 0.98),
            win_app_control_target: choice('t_2', 0.97),
          }),
          new AbortController().signal,
          { timeZone: OWNER_ZONE, createCommandId: () => 'cmd-vis-open' },
        ),
      );
      expect(openOutcome.kind).toBe('control_applied');
      expect(openHarness.sentCommands).toEqual([
        expect.objectContaining({ commandId: 'cmd-vis-open', operation: 'control', ref: 'note_row_2', action: 'open' }),
      ]);

      // 3b. Recent resume executes on Decision fast path, while extended action advertised on recent
      //     is stripped from provider state and a forged choice hits refused/mutation_requires_visible_target.
      const recentHarness = createTestHarness({ snapshot: mixedV2Snapshot });
      const recentPrepared = windowsTurn.run(recentHarness.origin, () =>
        prepareWindowsAppDecisionRequest(recentHarness.request, makeBaseDecisionRequest('Resume Budget review'), {
          text: 'Resume Budget review',
        }),
      );
      expect(recentPrepared.status).toBe('eligible');
      if (recentPrepared.status !== 'eligible') return;

      // Extended action 'grow' is selectable in the Decision request (offered by visible target note_row_1),
      // yet stripped from the provider's recent state entry so only non-extended 'resume' is exposed there.
      const controlActionQuestion = recentPrepared.request.questions.win_app_control_action as
        | { readonly type?: unknown; readonly criteria?: Record<string, string> }
        | undefined;
      expect(controlActionQuestion?.type).toBe('choice');
      if (controlActionQuestion?.type === 'choice') {
        expect(controlActionQuestion.criteria).toHaveProperty('grow');
      }
      const providerRecent = (
        recentPrepared.request.state.windows_app as { recent?: Array<{ id: string; actions: string[] }> }
      ).recent;
      expect(providerRecent).toEqual([
        expect.objectContaining({ id: 'r_0', actions: ['resume'] }),
      ]);
      expect(providerRecent?.[0]?.actions).not.toContain('grow');

      const resumeOutcome = await windowsTurn.run(recentHarness.origin, () =>
        executeWindowsAppDecisionOutcome(
          recentHarness.request,
          recentPrepared,
          makeNativeDecisionResponse(recentPrepared.request, {
            win_app_route: choice('control', 0.98),
            win_app_control_action: choice('resume', 0.97),
            win_app_control_target: choice('r_0', 0.97),
          }),
          new AbortController().signal,
          { timeZone: OWNER_ZONE, createCommandId: () => 'cmd-rec-resume' },
        ),
      );
      expect(resumeOutcome.kind).toBe('control_applied');
      expect(recentHarness.sentCommands).toEqual([
        expect.objectContaining({ commandId: 'cmd-rec-resume', operation: 'control', ref: 'rec_chat', action: 'resume' }),
      ]);

      // Forged extended action ('grow', advertised on recent in the raw snapshot and selectable in the request)
      // must specifically trip the visibility guard (refused / mutation_requires_visible_target) with zero extra dispatch and no PI.
      const badRecentOutcome = await windowsTurn.run(recentHarness.origin, () =>
        executeWindowsAppDecisionOutcome(
          recentHarness.request,
          recentPrepared,
          makeNativeDecisionResponse(recentPrepared.request, {
            win_app_route: choice('control', 0.98),
            win_app_control_action: choice('grow', 0.97),
            win_app_control_target: choice('r_0', 0.97),
          }),
          new AbortController().signal,
          { timeZone: OWNER_ZONE, createCommandId: () => 'cmd-rec-grow-blocked' },
        ),
      );
      expect(badRecentOutcome.kind).toBe('error');
      if (badRecentOutcome.kind === 'error') {
        expect(badRecentOutcome.code).toBe('refused');
        expect(badRecentOutcome.reason).toBe('mutation_requires_visible_target');
        expect(badRecentOutcome.dispatched).toBe(false);
        expect(badRecentOutcome.fallbackToPi).toBe(false);
      }
      expect(recentHarness.sentCommands).toHaveLength(1);

      // 3c. Real headerless client refusal ack (applied:false, outcome:'refused', safe synthetic reason, no client header)
      //     yields terminal sent_refused with safe owner-facing messaging (no raw client text), no retry, and zero fallbackToPi.
      const refusalHarness = createTestHarness({ snapshot: mixedV2Snapshot });
      refusalHarness.setAutoAck('decline');
      let refusalDecisionCalls = 0;
      const refusalRes = await windowsTurn.run(refusalHarness.origin, () =>
        runWindowsAppDecisionTurn(
          refusalHarness.request,
          makeBaseDecisionRequest('Turn on Quiet hours'),
          async (req) => {
            refusalDecisionCalls += 1;
            return makeNativeDecisionResponse(req, {
              win_app_route: choice('control', 0.98),
              win_app_control_action: choice('enable', 0.98),
              win_app_control_target: choice('t_3', 0.98),
            });
          },
          new AbortController().signal,
          { text: 'Turn on Quiet hours', timeZone: OWNER_ZONE, createCommandId: () => 'cmd-df73-refused' },
        ),
      );
      expect(refusalDecisionCalls).toBe(1);
      expect(refusalHarness.sentCommands).toHaveLength(1);
      expect(refusalRes.outcome.kind).toBe('error');
      if (refusalRes.outcome.kind === 'error') {
        expect(refusalRes.outcome.code).toBe('refused');
        expect(refusalRes.outcome.reason).toBe('client_refused');
        expect(refusalRes.outcome.dispatchState).toBe('sent_refused');
        expect(refusalRes.outcome.dispatched).toBe(true);
        expect(refusalRes.outcome.retryable).toBe(false);
        expect(refusalRes.outcome.fallbackToPi).toBe(false);
        expect(refusalRes.outcome.message).not.toContain('widget-742');
        expect(refusalRes.outcome.message).not.toContain('Synthetic raw refusal detail');
      }

      // Separate check: a supplied but mismatched x-jarvis-windows-client header is rejected as stale without settling,
      // then the legitimate headerless refusal receipt settles cleanly with safe messaging and zero retry.
      const mismatchHarness = createTestHarness({ snapshot: mixedV2Snapshot });
      mismatchHarness.setAutoAck('none');
      let mismatchDecisionCalls = 0;
      const mismatchPending = windowsTurn.run(mismatchHarness.origin, () =>
        runWindowsAppDecisionTurn(
          mismatchHarness.request,
          makeBaseDecisionRequest('Turn on Quiet hours'),
          async (req) => {
            mismatchDecisionCalls += 1;
            return makeNativeDecisionResponse(req, {
              win_app_route: choice('control', 0.98),
              win_app_control_action: choice('enable', 0.98),
              win_app_control_target: choice('t_3', 0.98),
            });
          },
          new AbortController().signal,
          { text: 'Turn on Quiet hours', timeZone: OWNER_ZONE, createCommandId: () => 'cmd-df73-mismatch-then-refused' },
        ),
      );
      await vi.waitFor(() => {
        expect(mismatchHarness.sentCommands).toHaveLength(1);
      });
      const wrongClientId = '00000000-0000-4000-8000-000000000099';
      expect(
        mismatchHarness.broker.acknowledge(
          OWNER_ID,
          mismatchHarness.sessionId,
          'cmd-df73-mismatch-then-refused',
          true,
          undefined,
          undefined,
          undefined,
          undefined,
          wrongClientId,
        ),
      ).toEqual({ status: 'stale' });
      expect(
        mismatchHarness.broker.acknowledge(
          OWNER_ID,
          mismatchHarness.sessionId,
          'cmd-df73-mismatch-then-refused',
          false,
          'Synthetic raw refusal detail: headerless path',
          'refused',
        ),
      ).toEqual({ status: 'accepted' });
      const mismatchRes = await mismatchPending;
      expect(mismatchDecisionCalls).toBe(1);
      expect(mismatchHarness.sentCommands).toHaveLength(1);
      expect(mismatchRes.outcome.kind).toBe('error');
      if (mismatchRes.outcome.kind === 'error') {
        expect(mismatchRes.outcome.code).toBe('refused');
        expect(mismatchRes.outcome.reason).toBe('client_refused');
        expect(mismatchRes.outcome.dispatchState).toBe('sent_refused');
        expect(mismatchRes.outcome.dispatched).toBe(true);
        expect(mismatchRes.outcome.fallbackToPi).toBe(false);
        expect(mismatchRes.outcome.message).not.toContain('Synthetic raw refusal detail');
      }
    });
  });

  describe('real Chat and Voice pipeline integration (#2563 + #2553 + df73dd0ae)', () => {
    const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
    const apps: Array<ReturnType<typeof buildApp>> = [];
    let sessionSeq = 900;
    let messageSeq = 300_000;

    afterEach(async () => {
      await Promise.all(apps.splice(0).map((app) => app.close()));
    });

    interface IntegratedOptions {
      readonly clientVersion?: 1 | 2;
      readonly snapshot?: WorkspaceSnapshot;
      readonly onDecision: (req: ReflexDecisionRequestShape, attempt: number) => Response | Promise<Response>;
      readonly workspaceAck?: (command: WorkspaceCommand) => { applied: boolean; reason?: string; outcome?: 'refused' | 'error' };
      readonly stepsToday?: number;
      readonly callControlWindows?: boolean;
    }

    function createIntegratedWindowsPipeline(options: IntegratedOptions) {
      const owner = config.auth.ownerObjectId;
      const piAuth = createPiAuth(config.auth.tenantId, 'W'.repeat(43));
      const piBearer = `Bearer ${piAuth.dispatch.token}`;
      const decisionRequests: ReflexDecisionRequestShape[] = [];
      const workspaceCommandsSent: WorkspaceCommand[] = [];
      const browserOpens: Array<Record<string, unknown>> = [];
      const auditRows: Array<Record<string, unknown>> = [];
      const logs: Array<Record<string, unknown>> = [];
      const piInputs: ConversationAgentInput[] = [];
      const controlResults: Array<Record<string, unknown>> = [];
      const messages: Array<{ id: string; sessionId: string; role: string; text: string; replyToTurnId?: string }> = [];
      let decisionCalls = 0;
      let invokeControlForNextTurn = options.callControlWindows ?? true;

      const store = {
        getSession: async (id: string) => ({ id, channel: 'chat', language: 'en', startedAt: new Date(), endedAt: null }),
        addMessage: async (input: { sessionId: string; role: 'dan' | 'jarvis'; text: string; model: string | null; replyToTurnId?: string }) => {
          const message = {
            id: String(++messageSeq),
            sessionId: input.sessionId,
            role: input.role,
            text: input.text,
            model: input.model,
            at: new Date(),
            ...(input.replyToTurnId ? { replyToTurnId: input.replyToTurnId } : {}),
          };
          messages.push(message);
          return message;
        },
        getHistory: async () => ({ messages }),
        getDanMessagesAfter: async () => [],
        readRecentUserMessages: async () => [],
      } as unknown as ConversationStore;

      const appBox: { current?: ReturnType<typeof buildApp> } = {};
      const piAgent: ConversationAgent = {
        async *stream(input) {
          piInputs.push(input);
          if (invokeControlForNextTurn) {
            const toolRes = await appBox.current!.inject({
              method: 'POST',
              url: '/tools/control_windows',
              headers: {
                authorization: piBearer,
                'x-jarvis-pi': 'turn',
                'x-jarvis-message-id': input.messageId,
                'content-type': 'application/json',
              },
              payload: { request: input.text },
            });
            const body = toolRes.json() as Record<string, unknown>;
            controlResults.push(body);
            const resultObj = (body.result && typeof body.result === 'object' ? body.result : {}) as Record<string, unknown>;
            const msg = typeof resultObj.message === 'string'
              ? resultObj.message
              : typeof body.error === 'string'
                ? body.error
                : 'PI analysis reply.';
            yield msg;
            return;
          }
          yield 'PI analysis reply.';
        },
      };

      const fetcher = (async (_url: unknown, init?: RequestInit) => {
        decisionCalls += 1;
        const parsed = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
        decisionRequests.push(parsed);
        return options.onDecision(parsed, decisionCalls);
      }) as typeof fetch;

      const reflexClassifier = createJevReflexClassifier(
        async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
        fetcher,
      );

      const healthQueryTool: RegisteredTool = {
        name: 'health_query',
        moduleId: 'health',
        description: 'Health query stub',
        inputSchema: { type: 'object', properties: {} },
        execute: async () =>
          makeHealthQueryPayload([{ metric_date: ownerDateKey(), value: options.stepsToday ?? 8420 }]),
      };

      const browserAgent = createBrowserAgent(
        { decide: vi.fn(async () => ({ operation: 'done' as const, confidence: 1 })) },
        { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' as const }) },
      );

      const logger = createLogger({ ...config, logLevel: 'info' } as typeof config, undefined, new Writable({
        write(chunk: Buffer, _encoding, done) {
          for (const line of chunk.toString().split('\n').filter(Boolean)) {
            logs.push(JSON.parse(line) as Record<string, unknown>);
          }
          done();
        },
      }));

      const app = buildApp(config, logger, {
        modules: [
          coreModule,
          createConversationModule(),
          createBrowserAgentModule(browserAgent),
          { id: 'health', tools: [healthQueryTool], registerRoutes: async () => {} },
        ],
        auth: async () => ({ objectId: owner, tenantId: config.auth.tenantId, displayName: 'Owner' }),
        piAuth,
        conversationStore: store,
        piAgent,
        reflexClassifier,
        ownerTimeZone: OWNER_ZONE,
        toolCallStore: { record: async (row: Record<string, unknown>) => { auditRows.push(row); } } as unknown as ToolCallStore,
      });
      appBox.current = app;
      apps.push(app);

      const broker = app.workspaceCommands;
      const lease = randomUUID();
      const tabId = `web-${randomUUID()}`;
      const isV2 = (options.clientVersion ?? 2) === 2;
      const connection = broker.connect(
        owner,
        (event, data) => {
          if (event === 'workspace-command' && 'command' in data) {
            const command = data.command;
            workspaceCommandsSent.push(command);
            const verdict = options.workspaceAck
              ? options.workspaceAck(command)
              : { applied: true as const };
            setImmediate(() => {
              broker.acknowledge(
                owner,
                connection.sessionId,
                command.commandId,
                verdict.applied,
                verdict.applied ? undefined : verdict.reason,
                verdict.applied ? undefined : verdict.outcome,
                undefined,
                undefined,
                lease,
              );
            });
          }
          return true;
        },
        false,
        lease,
      );

      const defaultV2Snapshot: WorkspaceSnapshot = {
        device: { kind: 'desktop' },
        windows: [{ viewId: 'view-notes', title: 'Notes', state: 'open', front: true }],
        contextPanelOpen: false,
        controlContext: {
          version: 2,
          surface: 'notes',
          revision: 'rev-10',
          targets: [
            {
              ref: 'nav_cal',
              label: 'Calendar',
              actions: ['select'],
            },
            {
              ref: 'note_draft',
              label: 'Meeting Notes',
              actions: ['append', 'replace', 'save'],
            },
            {
              ref: 'task_row_1',
              label: 'Ship v2 integration',
              actions: ['open', 'select'],
            },
          ],
          recent: [
            {
              ref: 'rec_1',
              label: 'Previous Sprint Note',
              actions: ['resume'],
            },
          ],
          showData: [...fullShowDataCapabilities],
        },
      };

      const defaultV1Snapshot: WorkspaceSnapshot = {
        device: { kind: 'desktop' },
        windows: [{ viewId: 'view-notes', title: 'Notes', state: 'open', front: true }],
        contextPanelOpen: false,
        controlContext: {
          surface: 'notes',
          revision: 'rev-v1',
          targets: [
            { ref: 'nav_cal', label: 'Calendar', actions: ['select'] },
            { ref: 'task_row_1', label: 'Ship v2 integration', actions: ['open', 'select'] },
          ],
          recent: [{ ref: 'rec_1', label: 'Previous Sprint Note', actions: ['resume'] }],
        },
      };

      expect(
        broker.updateSnapshot(
          owner,
          connection.sessionId,
          options.snapshot ?? (isV2 ? defaultV2Snapshot : defaultV1Snapshot),
          lease,
        ),
      ).toBe(true);

      broker.windowsBrowser.connect(owner, connection.sessionId, (frame) => {
        if (frame.kind === 'cancel') return true;
        if (frame.kind === 'open') browserOpens.push(frame as unknown as Record<string, unknown>);
        setImmediate(() => {
          broker.windowsBrowser.receipt(
            owner,
            connection.sessionId,
            frame.id,
            frame.tabId,
            true,
            frame.kind === 'open'
              ? { tabId: frame.tabId }
              : {
                  tabId: frame.tabId,
                  snapshotId: randomUUID(),
                  title: 'YouTube',
                  url: 'https://www.youtube.com/',
                  text: 'YouTube Home',
                  elements: [{ index: 0, role: 'link', name: 'Home', value: '' }],
                },
          );
        });
        return true;
      });

      const sessionId = String(++sessionSeq);
      const headers = { authorization: 'Bearer a.b.c', 'content-type': 'application/json' };

      const chatTurn = async (text: string, opts?: { invokeControl?: boolean }) => {
        invokeControlForNextTurn = opts?.invokeControl ?? (options.callControlWindows ?? true);
        const res = await app.inject({
          method: 'POST',
          url: `/conversation/sessions/${sessionId}/turns`,
          headers,
          payload: {
            text,
            windowsOrigin: { sessionId: connection.sessionId, surface: 'desktop' },
          },
        });
        const events = res.body.split('\n\n').filter(Boolean).map((frame) => ({
          name: /^event: (.*)$/mu.exec(frame)![1]!,
          data: JSON.parse(/^data: (.*)$/mu.exec(frame)![1]!) as Record<string, unknown>,
        }));
        const replyText = events
          .filter((event) => event.name === 'delta' && typeof event.data.text === 'string')
          .map((event) => String(event.data.text))
          .join('');
        return { statusCode: res.statusCode, events, replyText };
      };

      const voiceOrigin: WindowsTurnOrigin = {
        ownerId: owner,
        clientId: lease,
        surface: 'browser',
        tabId,
      };

      const makeVoiceRequest = (): FastifyRequest => ({
        principal: { objectId: owner, tenantId: config.auth.tenantId, displayName: 'Owner' },
        routeOptions: { url: '/voice/relay' },
        compileValidationSchema: () => () => true,
        log: app.log,
        server: app,
      } as unknown as FastifyRequest);

      return {
        app,
        owner,
        connection,
        headers,
        reflexClassifier,
        decisionRequests,
        getDecisionCalls: () => decisionCalls,
        workspaceCommandsSent,
        browserOpens,
        auditRows,
        logs,
        piInputs,
        controlResults,
        chatTurn,
        voiceOrigin,
        makeVoiceRequest,
      };
    }

    it('Chat entrypoint: runs ONE Decision request for v2 control via explicit PI control_windows (deduplicating v1 controls) and preserves privacy & timing', async () => {
      const secretLine = 'SECRET-NOTE-LINE-99';
      const pipe = createIntegratedWindowsPipeline({
        onDecision: (req) =>
          new Response(
            JSON.stringify(
              makeNativeDecisionResponse(req, {
                intent: choice('action', 0.98),
                target: choice('main_agent', 0.95),
                whole_request: noul(0.98),
                win_app_route: choice('control', 0.99),
                win_app_control_action: choice('append', 0.99),
                win_app_control_target: choice('t_1', 0.99),
                win_app_text_span: choice('quote_0', 0.99),
                win_app_explicit_save: noul(0.02),
              }),
            ),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      });

      const res = await pipe.chatTurn(`Append "${secretLine}" to my note`);

      expect(res.statusCode).toBe(200);
      expect(pipe.getDecisionCalls()).toBe(1);
      expect(pipe.piInputs).toHaveLength(1);
      expect(pipe.workspaceCommandsSent).toHaveLength(1);
      expect(pipe.workspaceCommandsSent[0]).toMatchObject({
        operation: 'control',
        revision: 'rev-10',
        ref: 'note_draft',
        action: 'append',
        text: secretLine,
      });

      // Verify single Decision request carried v2 questions and stripped duplicate v1 control choices.
      const sentReq = pipe.decisionRequests[0]!;
      expect(Object.keys(sentReq.questions)).toEqual(expect.arrayContaining(['target', 'win_app_route']));
      const targetCriteria = (sentReq.questions.target as { criteria: Record<string, string> }).criteria;
      const v1ControlChoices = Object.values(targetCriteria).filter((desc) => desc.includes('"operation":"control"'));
      expect(v1ControlChoices).toHaveLength(0);

      // Privacy: reply, audit rows, and structured logs must NEVER leak the secret draft text.
      expect(res.replyText).toContain('Added text to');
      expect(res.replyText).not.toContain(secretLine);
      expect(JSON.stringify(pipe.auditRows)).not.toContain(secretLine);
      expect(pipe.auditRows).toContainEqual(expect.objectContaining({
        tool: 'workspace_command',
        arguments: expect.objectContaining({ redacted: true, operation: 'control', action: 'append', ref: 'note_draft' }),
        outcome: 'ok',
      }));
      expect(JSON.stringify(pipe.logs)).not.toContain(secretLine);

      // Timing logs preserved on reflex.decision and chat.latency.
      expect(pipe.logs.some((entry) => entry.msg === 'reflex.decision' && entry.terminalStatus === 'completed')).toBe(true);
      expect(pipe.logs.some((entry) => entry.msg === 'chat.latency' && entry.phase === 'turn_complete')).toBe(true);
    });

    it('Chat entrypoint: handles standalone show-data and separatePiAnalysisRequested via explicit PI control_windows with factual tool receipt', async () => {
      // 1. Standalone factual data question via control_windows -> 1 Decision, 1 show-data dispatch, factual receipt returned to PI.
      const standalone = createIntegratedWindowsPipeline({
        stepsToday: 8420,
        onDecision: (req) =>
          new Response(
            JSON.stringify(
              makeNativeDecisionResponse(req, {
                intent: choice('question', 0.98),
                target: choice('main_agent', 0.97),
                whole_request: noul(0.98),
                win_app_route: choice('show_data', 0.99),
                win_app_data_topic: choice('steps', 0.99),
                win_app_data_mode: choice('data', 0.99),
                win_app_data_period: choice('today', 0.98),
                win_app_pi_analysis: noul(0.05),
              }),
            ),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      });

      const standaloneRes = await standalone.chatTurn('How many steps did I walk today?');
      expect(standaloneRes.statusCode).toBe(200);
      expect(standalone.getDecisionCalls()).toBe(1);
      expect(standalone.workspaceCommandsSent).toHaveLength(1);
      expect(standalone.workspaceCommandsSent[0]).toMatchObject({
        operation: 'show-data',
        topic: 'steps',
        period: 'today',
      });
      expect(standalone.piInputs).toHaveLength(1);
      expect(standaloneRes.replyText).toContain('8,420');

      // 2. Mixed request with explicit separate PI analysis (aligned whole_request=0.96, win_app_pi_analysis=0.95):
      // executes show-data ONCE and returns the factual receipt directly in the control_windows tool result for PI to narrate.
      const mixed = createIntegratedWindowsPipeline({
        stepsToday: 6150,
        onDecision: (req) =>
          new Response(
            JSON.stringify(
              makeNativeDecisionResponse(req, {
                intent: choice('question', 0.96),
                target: choice('main_agent', 0.96),
                whole_request: noul(0.96),
                win_app_route: choice('show_data', 0.98),
                win_app_data_topic: choice('steps', 0.98),
                win_app_data_mode: choice('data', 0.98),
                win_app_data_period: choice('today', 0.98),
                win_app_pi_analysis: noul(0.95),
              }),
            ),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      });

      const mixedRes = await mixed.chatTurn('Show my steps today and explain why I am behind my goal');
      expect(mixedRes.statusCode).toBe(200);
      expect(mixed.getDecisionCalls()).toBe(1);
      expect(mixed.workspaceCommandsSent).toHaveLength(1);
      expect(mixed.workspaceCommandsSent[0]).toMatchObject({
        operation: 'show-data',
        topic: 'steps',
        period: 'today',
      });
      expect(mixed.piInputs).toHaveLength(1);
      expect(mixed.controlResults).toContainEqual(expect.objectContaining({
        tool: 'control_windows',
        outcome: 'ok',
        result: expect.objectContaining({
          ok: true,
          dispatched: true,
          note: expect.stringContaining('Windows v2 show-data (steps) applied'),
        }),
      }));
      expect(JSON.stringify(mixed.controlResults[0])).toContain('6,150');
    });

    it('Chat entrypoint: routes normal conversation directly to PI (0 Decision calls), preserves #2553 web open via control_windows, and keeps #2553 PI visible-only boundary', async () => {
      // 1. Normal conversation -> 0 Decision calls, 0 workspace/browser dispatches, 1 PI call.
      const chatPipe = createIntegratedWindowsPipeline({
        callControlWindows: false,
        onDecision: () => {
          throw new Error('Decision must not run on ordinary Chat');
        },
      });
      const convoRes = await chatPipe.chatTurn('What is the capital of Denmark?', { invokeControl: false });
      expect(convoRes.statusCode).toBe(200);
      expect(chatPipe.getDecisionCalls()).toBe(0);
      expect(chatPipe.workspaceCommandsSent).toHaveLength(0);
      expect(chatPipe.browserOpens).toHaveLength(0);
      expect(chatPipe.piInputs).toHaveLength(1);

      // 2. #2553 internal browser open on negotiated v2 client via control_windows -> v2 returns noncommand, base target open_web_youtube runs from the SAME single Decision call.
      const webPipe = createIntegratedWindowsPipeline({
        onDecision: (req) =>
          new Response(
            JSON.stringify(
              makeNativeDecisionResponse(req, {
                intent: choice('action', 0.99),
                target: choice('open_web_youtube', 0.99),
                whole_request: noul(0.99),
                win_app_route: choice('noncommand', 0.98),
              }),
            ),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      });
      const webRes = await webPipe.chatTurn('Open YouTube');
      expect(webRes.statusCode).toBe(200);
      expect(webPipe.getDecisionCalls()).toBe(1);
      expect(webPipe.browserOpens).toHaveLength(1);
      expect(webPipe.piInputs).toHaveLength(1);
      expect(webRes.replyText).toBe('Opened YouTube.');

      // 3. #2553 PI workspace_command boundary: allows visible open/select, refuses recent/resume, rejects forged v2 show-data/append.
      const piToolReq = {
        ...webPipe.makeVoiceRequest(),
        headers: { 'x-jarvis-pi': 'turn' },
        agentPrincipal: { id: 'pi-agent', kind: 'agent' },
      } as unknown as FastifyRequest;
      await expect(
        windowsTurn.run(webPipe.voiceOrigin, () =>
          workspaceCommandTool.execute(
            { commandId: randomUUID(), operation: 'control', revision: 'rev-10', ref: 'task_row_1', action: 'open' },
            piToolReq,
            new AbortController().signal,
          ),
        ),
      ).resolves.toMatchObject({ applied: true });

      await expect(
        windowsTurn.run(webPipe.voiceOrigin, () =>
          workspaceCommandTool.execute(
            { commandId: randomUUID(), operation: 'control', revision: 'rev-10', ref: 'rec_1', action: 'resume' },
            piToolReq,
            new AbortController().signal,
          ),
        ),
      ).rejects.toThrow(/visible/iu);

      await expect(
        windowsTurn.run(webPipe.voiceOrigin, () =>
          workspaceCommandTool.execute(
            { commandId: randomUUID(), operation: 'show-data', topic: 'steps', period: 'today' },
            piToolReq,
            new AbortController().signal,
          ),
        ),
      ).rejects.toThrow();
    });

    it('Chat entrypoint: returns terminal statuses from control_windows for v2 app failures with zero retries and blocks further Windows actions on 429', async () => {
      // 1. Unsupported v2 command -> 1 Decision, 0 dispatches, terminal refused tool result.
      const unsupportedPipe = createIntegratedWindowsPipeline({
        onDecision: (req) =>
          new Response(
            JSON.stringify(
              makeNativeDecisionResponse(req, {
                intent: choice('action', 0.97),
                target: choice('main_agent', 0.96),
                whole_request: noul(0.98),
                win_app_route: choice('unsupported_app_command', 0.97),
              }),
            ),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      });
      const unsupRes = await unsupportedPipe.chatTurn('Delete my entire Windows workspace');
      expect(unsupRes.statusCode).toBe(200);
      expect(unsupportedPipe.getDecisionCalls()).toBe(1);
      expect(unsupportedPipe.workspaceCommandsSent).toHaveLength(0);
      expect(unsupportedPipe.controlResults[0]).toMatchObject({
        tool: 'control_windows',
        outcome: 'ok',
        result: expect.objectContaining({ ok: false, status: 'unsupported', dispatched: false }),
      });
      expect(unsupRes.replyText.toLowerCase()).toContain('not supported');

      // 2. Client refusal on negotiated df73dd0ae v2 -> 1 Decision, 1 dispatch, 0 retries, terminal refused status.
      const refusedPipe = createIntegratedWindowsPipeline({
        workspaceAck: () => ({ applied: false, outcome: 'refused', reason: 'Draft revision changed' }),
        onDecision: (req) =>
          new Response(
            JSON.stringify(
              makeNativeDecisionResponse(req, {
                intent: choice('action', 0.98),
                target: choice('main_agent', 0.96),
                whole_request: noul(0.99),
                win_app_route: choice('control', 0.99),
                win_app_control_action: choice('save', 0.99),
                win_app_control_target: choice('t_1', 0.99),
                win_app_explicit_save: noul(0.99),
              }),
            ),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      });
      const refusedRes = await refusedPipe.chatTurn('Save the note');
      expect(refusedRes.statusCode).toBe(200);
      expect(refusedPipe.getDecisionCalls()).toBe(1);
      expect(refusedPipe.workspaceCommandsSent).toHaveLength(1);
      expect(refusedPipe.controlResults[0]).toMatchObject({
        tool: 'control_windows',
        outcome: 'ok',
        result: expect.objectContaining({ ok: false, status: 'refused' }),
      });
      expect(refusedRes.replyText.length).toBeGreaterThan(0);

      // 3. Decision HTTP 429 on eligible v2 turn -> single attempt ONLY (zero silent 429 retry), 0 dispatches, safe-conversation refused result.
      const rateLimitedPipe = createIntegratedWindowsPipeline({
        onDecision: () => new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } }),
      });
      const rateLimitedRes = await rateLimitedPipe.chatTurn('Save the note');
      expect(rateLimitedRes.statusCode).toBe(200);
      expect(rateLimitedPipe.getDecisionCalls()).toBe(1);
      expect(rateLimitedPipe.workspaceCommandsSent).toHaveLength(0);
      expect(rateLimitedPipe.controlResults[0]).toMatchObject({
        tool: 'control_windows',
        outcome: 'ok',
        result: expect.objectContaining({ ok: false, status: 'refused', dispatched: false, reason: expect.any(String) }),
      });
    });

    it('Voice entrypoint (startWindowsVoiceFastPath): enforces single dispatch across partial -> final, replay dedup, concurrent coalescing, and new turnId', async () => {
      const pipe = createIntegratedWindowsPipeline({
        onDecision: (req) =>
          new Response(
            JSON.stringify(
              makeNativeDecisionResponse(req, {
                intent: choice('action', 0.98),
                target: choice('main_agent', 0.96),
                whole_request: noul(0.98),
                complete_command: noul(0.97),
                win_app_route: choice('control', 0.99),
                win_app_control_action: choice('save', 0.99),
                win_app_control_target: choice('t_1', 0.99),
                win_app_explicit_save: noul(0.99),
              }),
            ),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      });

      const voiceReq = pipe.makeVoiceRequest();
      const signal = new AbortController().signal;

      // 1. Voice partial for a mutation ('save') -> defers cleanly with 0 dispatches (Decision receives complete_command).
      const partialOutcome = await startWindowsVoiceFastPath(
        voiceReq,
        pipe.reflexClassifier,
        'Save my meeting notes',
        'voice-msg-1',
        pipe.voiceOrigin,
        signal,
        { mode: 'partial', turnId: 'voice-group-1', turnLedger: pipe.app.windowsAppTurnLedger },
      );
      expect(partialOutcome).toEqual({});
      expect(pipe.getDecisionCalls()).toBe(1);
      expect(Object.hasOwn(pipe.decisionRequests[0]!.questions, 'complete_command')).toBe(true);
      expect(pipe.workspaceCommandsSent).toHaveLength(0);

      // 2. Voice final on the SAME turnId -> dispatches ONCE.
      const finalOutcome = await startWindowsVoiceFastPath(
        voiceReq,
        pipe.reflexClassifier,
        'Save my meeting notes',
        'voice-msg-1',
        pipe.voiceOrigin,
        signal,
        { mode: 'final', turnId: 'voice-group-1', turnLedger: pipe.app.windowsAppTurnLedger },
      );
      expect(finalOutcome.terminalStatus).toBe('completed');
      expect(finalOutcome.reply).toContain('Saved');
      expect(pipe.workspaceCommandsSent).toHaveLength(1);

      // 3. Identical sequential replay on the SAME turnId with verified owner + origin replays the
      //    verified applied receipt (0 extra Decision calls, 0 extra dispatches).
      const decisionCallsBeforeReplay = pipe.getDecisionCalls();
      const replayOutcome = await startWindowsVoiceFastPath(
        voiceReq,
        pipe.reflexClassifier,
        'Save my meeting notes',
        'voice-msg-1b',
        pipe.voiceOrigin,
        signal,
        { mode: 'final', turnId: 'voice-group-1', turnLedger: pipe.app.windowsAppTurnLedger },
      );
      expect(replayOutcome.terminalStatus).toBe('completed');
      expect(replayOutcome.reply).toContain('Saved');
      expect(pipe.getDecisionCalls()).toBe(decisionCallsBeforeReplay);
      expect(pipe.workspaceCommandsSent).toHaveLength(1);

      // 4. Concurrent identical calls on a fresh turnId -> coalesced to ONE Decision call and ONE broker dispatch.
      const callsBeforeCoalesce = pipe.getDecisionCalls();
      const [firstConcurrent, secondConcurrent] = await Promise.all([
        startWindowsVoiceFastPath(
          voiceReq,
          pipe.reflexClassifier,
          'Save my meeting notes',
          'voice-msg-2a',
          pipe.voiceOrigin,
          signal,
          { mode: 'final', turnId: 'voice-group-2', turnLedger: pipe.app.windowsAppTurnLedger },
        ),
        startWindowsVoiceFastPath(
          voiceReq,
          pipe.reflexClassifier,
          'Save my meeting notes',
          'voice-msg-2b',
          pipe.voiceOrigin,
          signal,
          { mode: 'final', turnId: 'voice-group-2', turnLedger: pipe.app.windowsAppTurnLedger },
        ),
      ]);
      expect(pipe.getDecisionCalls() - callsBeforeCoalesce).toBe(1);
      expect(pipe.workspaceCommandsSent).toHaveLength(2);
      expect(firstConcurrent.terminalStatus).toBe('completed');
      expect(secondConcurrent.terminalStatus).toBe('completed');
    });

    it('gives PI a spoken v2 request Decision never answered, once, only for final words and with nothing sent', async () => {
      for (const unanswered of [
        () => new Promise<Response>(() => {}),
        () => Promise.reject<Response>(new TypeError('fetch failed')),
      ]) {
        const pipe = createIntegratedWindowsPipeline({ onDecision: unanswered });
        const speak = (mode: 'partial' | 'final', signal = new AbortController().signal) =>
          startWindowsVoiceFastPath(pipe.makeVoiceRequest(), pipe.reflexClassifier,
            'Hey, open Chrome and search for Mac mini M4', `voice-${mode}`, pipe.voiceOrigin, signal,
            { mode, turnId: `voice-group-${mode}`, turnLedger: pipe.app.windowsAppTurnLedger });

        expect(await speak('partial')).not.toHaveProperty('piHandOff');
        expect(await speak('final', AbortSignal.abort())).not.toHaveProperty('piHandOff');
        const decisions = pipe.getDecisionCalls();
        expect(await speak('final')).toEqual({ piHandOff: true });
        expect(pipe.getDecisionCalls() - decisions).toBe(1);
        expect(pipe.workspaceCommandsSent).toHaveLength(0);
      }
    });

    it('preserves legacy v1 clients separately without v2 augmentation across Chat and Voice', async () => {
      const legacyPipe = createIntegratedWindowsPipeline({
        clientVersion: 1,
        onDecision: (req) => {
          const criteria = (req.questions.target as { criteria: Record<string, string> }).criteria;
          const selectCalendarChoice = Object.entries(criteria).find(([, desc]) =>
            desc.includes('"operation":"control"') && desc.includes('"ref":"nav_cal"'),
          )?.[0];
          expect(selectCalendarChoice).toBeDefined();
          return new Response(
            JSON.stringify({
              answers: {
                addressed: noul(0.99),
                intent: choice('action', 0.99),
                target: choice(selectCalendarChoice!, 0.99),
                whole_request: noul(0.99),
                needs_confirmation: noul(0.01),
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      });

      const legacyRes = await legacyPipe.chatTurn('Switch to Calendar');
      expect(legacyRes.statusCode).toBe(200);
      expect(legacyPipe.getDecisionCalls()).toBe(1);
      expect(legacyPipe.piInputs).toHaveLength(1);
      expect(legacyPipe.workspaceCommandsSent).toHaveLength(1);
      expect(legacyPipe.workspaceCommandsSent[0]).toMatchObject({
        operation: 'control',
        revision: 'rev-v1',
        ref: 'nav_cal',
        action: 'select',
      });
      // No win_app_* questions or forced complete_command were added to the legacy v1 request.
      expect(Object.keys(legacyPipe.decisionRequests[0]!.questions).some((key) =>
        key.startsWith(WINDOWS_APP_DECISION_QUESTION_PREFIX),
      )).toBe(false);
      expect(legacyRes.replyText).toBe('Selected Calendar.');
    });

    it('catches WindowsAppDecisionBudgetError cleanly without silent truncation, second call, or PI fallback and rejects activeWindowViewId mismatch on selection replace', async () => {
      // 1. Owner text exceeding 20,000 chars -> caught WindowsAppDecisionBudgetError returns terminal error with 0 Decision calls and 0 dispatches.
      const overBoundText = 'A'.repeat(20_005);
      const harness = createTestHarness();
      const untouchedSender = vi.fn(async (req: ReflexDecisionRequestShape) => makeNativeDecisionResponse(req, {}));
      const overTextRes = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          makeBaseDecisionRequest(overBoundText),
          untouchedSender,
          new AbortController().signal,
          { text: overBoundText, timeZone: OWNER_ZONE },
        ),
      );
      expect(overTextRes.prepared.status).toBe('error');
      expect(overTextRes.decisionCalls).toBe(0);
      expect(untouchedSender).not.toHaveBeenCalled();
      expect(harness.sentCommands).toHaveLength(0);
      expect(overTextRes.outcome.kind).toBe('error');
      if (overTextRes.outcome.kind === 'error') {
        expect(overTextRes.outcome.code).toBe('unsupported');
        expect(overTextRes.outcome.reason).toBe('input_exceeds_decision_bound');
        expect(overTextRes.outcome.terminal).toBe(true);
        expect(overTextRes.outcome.fallbackToPi).toBe(false);
        expect(overTextRes.outcome.dispatchState).toBe('not_sent');
      }

      // 1b. Short options.text but baseRequest.state.text exceeding 20,000 chars -> augmentDecisionRequest throws WindowsAppDecisionBudgetError('owner_text_exceeds_bound'), mapped to unsupported/input_exceeds_decision_bound with 0 Decision calls.
      const overStateBase = makeBaseDecisionRequest(overBoundText);
      const overStatePrep = await windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(harness.request, overStateBase, {
          text: 'Turn on Dark mode',
        }),
      );
      expect(overStatePrep.status).toBe('error');
      if (overStatePrep.status === 'error') {
        expect(overStatePrep.error.code).toBe('unsupported');
        expect(overStatePrep.error.reason).toBe('input_exceeds_decision_bound');
        expect(overStatePrep.error.terminal).toBe(true);
        expect(overStatePrep.error.fallbackToPi).toBe(false);
      }

      // 2. Choice option limit (> 255) and > 256 KiB serialized request throw WindowsAppDecisionBudgetError -> terminal status:'error', zero truncation, zero Decision calls.
      const tooManyCriteria: Record<string, string> = { main_agent: 'Main agent' };
      for (let i = 0; i < 260; i += 1) {
        tooManyCriteria[`extra_target_${i}`] = `Extra non-workspace target ${i}`;
      }
      const overChoiceBase = makeBaseDecisionRequest('Turn on Dark mode');
      (overChoiceBase.questions.target as { criteria: Record<string, string> }).criteria = tooManyCriteria;
      const choiceBudgetPrep = windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(harness.request, overChoiceBase, { text: 'Turn on Dark mode' }),
      );
      expect(choiceBudgetPrep.status).toBe('error');
      if (choiceBudgetPrep.status === 'error') {
        expect(choiceBudgetPrep.error.reason).toBe('decision_choice_limit_exceeded');
        expect(choiceBudgetPrep.error.terminal).toBe(true);
        expect(choiceBudgetPrep.error.fallbackToPi).toBe(false);
      }

      const rawOverByteBase = makeBaseDecisionRequest('Turn on Dark mode');
      const overByteBase: ReflexDecisionRequestShape = {
        ...rawOverByteBase,
        state: { ...rawOverByteBase.state, huge_context: 'X'.repeat(270 * 1024) },
      };
      const byteBudgetPrep = windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(harness.request, overByteBase, {
          text: 'Turn on Dark mode',
          maxRequestBytes: 300 * 1024,
        }),
      );
      expect(byteBudgetPrep.status).toBe('error');
      if (byteBudgetPrep.status === 'error') {
        expect(byteBudgetPrep.error.reason).toBe('decision_request_too_large');
        expect(byteBudgetPrep.error.terminal).toBe(true);
        expect(byteBudgetPrep.error.fallbackToPi).toBe(false);
      }

      // 3. Selection replace refuses when activeWindowViewId shifts between prepare and execute even if selection text is identical.
      const selHarness = createTestHarness({
        snapshot: makeRichV2Snapshot({
          includeDraftWindow: true,
          draftBody: 'old phrase',
        }),
      });
      const replaceText = 'Replace the selected text with "new phrase"';
      const preparedSel = windowsTurn.run(selHarness.origin, () =>
        prepareWindowsAppDecisionRequest(selHarness.request, makeBaseDecisionRequest(replaceText), {
          text: replaceText,
        }),
      );
      expect(preparedSel.status).toBe('eligible');
      if (preparedSel.status !== 'eligible') throw new Error('expected eligible');

      // Shift active window viewId to a different draft window carrying the same selection string on the same revision.
      const shiftedSnapshot = makeRichV2Snapshot({
        includeDraftWindow: true,
        draftBody: 'old phrase',
      });
      const shiftedWindows = shiftedSnapshot.windows.map((win) =>
        win.front ? { ...win, viewId: 'draft-window-2' } : win,
      );
      selHarness.broker.updateSnapshot(
        OWNER_ID,
        selHarness.sessionId,
        { ...shiftedSnapshot, windows: shiftedWindows },
        CLIENT_ID,
      );

      const selOutcome = await windowsTurn.run(selHarness.origin, () =>
        executeWindowsAppDecisionOutcome(
          selHarness.request,
          preparedSel,
          makeNativeDecisionResponse(preparedSel.request, {
            win_app_route: choice('control', 0.99),
            win_app_control_action: choice('replace', 0.99),
            win_app_control_target: choice('t_1', 0.99),
            win_app_match_source: choice('snapshot_selection', 0.99),
            win_app_text_span: choice('quote_0', 0.99),
            win_app_explicit_save: noul(0.05),
          }),
          new AbortController().signal,
          { timeZone: OWNER_ZONE },
        ),
      );
      expect(selOutcome.kind).toBe('error');
      if (selOutcome.kind === 'error') {
        expect(selOutcome.code).toBe('stale');
        expect(selOutcome.reason).toBe('stale_selection');
        expect(selOutcome.fallbackToPi).toBe(false);
        expect(selOutcome.dispatchState).toBe('not_sent');
      }
      expect(selHarness.sentCommands).toHaveLength(0);
    });

    it('aligns Sleep default period (30 rolling days) vs explicit week across planner, resolver, and broker with omitted wire period and stale/unadvertised rejection', async () => {
      const fixedNowMs = Date.parse('2026-04-19T10:00:00.000Z');
      const monthOnlySnap = makeRichV2Snapshot({
        showData: [{ topic: 'sleep', periods: ['month'] }],
      });
      const weekOnlySnap = makeRichV2Snapshot({
        showData: [{ topic: 'sleep', periods: ['week'] }],
      });

      // 1. Omitted Sleep view on month-only capability succeeds, preserves omitted period on wire, and makes zero health_query calls.
      const viewHarness = createTestHarness({ snapshot: monthOnlySnap, initialNowMs: fixedNowMs });
      const viewRes = await windowsTurn.run(viewHarness.origin, () =>
        runWindowsAppDecisionTurn(
          viewHarness.request,
          makeBaseDecisionRequest('Show my sleep'),
          async (req) =>
            makeNativeDecisionResponse(req, {
              win_app_route: choice('show_data', 0.99),
              win_app_data_topic: choice('sleep', 0.99),
              win_app_data_mode: choice('view', 0.99),
              win_app_data_period: choice('none', 0.99),
            }),
          new AbortController().signal,
          { text: 'Show my sleep', timeZone: OWNER_ZONE, createCommandId: () => 'cmd-sleep-view-omitted' },
        ),
      );
      expect(viewRes.outcome.kind).toBe('show_data_applied');
      expect(viewHarness.toolCalls).toHaveLength(0);
      expect(viewHarness.sentCommands).toHaveLength(1);
      expect(viewHarness.sentCommands[0]).toEqual({
        commandId: 'cmd-sleep-view-omitted',
        operation: 'show-data',
        topic: 'sleep',
      });
      expect('period' in viewHarness.sentCommands[0]!).toBe(false);

      // 2. Omitted Sleep data on month-only capability queries 30 rolling days (2026-03-21 to 2026-04-19).
      const data30Harness = createTestHarness({
        snapshot: monthOnlySnap,
        initialNowMs: fixedNowMs,
        healthResult: makeHealthQueryPayload([{ sleep_date: '2026-04-18', asleep_hours: 7.5 }]),
      });
      const data30Res = await windowsTurn.run(data30Harness.origin, () =>
        runWindowsAppDecisionTurn(
          data30Harness.request,
          makeBaseDecisionRequest('How did I sleep?'),
          async (req) =>
            makeNativeDecisionResponse(req, {
              intent: choice('question', 0.98),
              win_app_route: choice('show_data', 0.99),
              win_app_data_topic: choice('sleep', 0.99),
              win_app_data_mode: choice('data', 0.99),
              win_app_data_period: choice('none', 0.99),
            }),
          new AbortController().signal,
          { text: 'How did I sleep?', timeZone: OWNER_ZONE, createCommandId: () => 'cmd-sleep-data-30d' },
        ),
      );
      expect(data30Res.outcome.kind).toBe('show_data_applied');
      expect(data30Harness.toolCalls).toHaveLength(1);
      expect(data30Harness.toolCalls[0]!.name).toBe('health_query');
      expect(data30Harness.toolCalls[0]!.args).toMatchObject({
        source: 'daily.health.sleep',
        startDate: '2026-03-21',
        endDate: '2026-04-19',
      });
      expect(data30Harness.sentCommands[0]).toEqual({
        commandId: 'cmd-sleep-data-30d',
        operation: 'show-data',
        topic: 'sleep',
        period: 'month',
      });

      // 3. Explicit Sleep week on week-only capability queries 7 rolling days (2026-04-13 to 2026-04-19) and preserves period:'week' on wire.
      const data7Harness = createTestHarness({
        snapshot: weekOnlySnap,
        initialNowMs: fixedNowMs,
        healthResult: makeHealthQueryPayload([{ sleep_date: '2026-04-18', asleep_hours: 7.5 }]),
      });
      const data7Res = await windowsTurn.run(data7Harness.origin, () =>
        runWindowsAppDecisionTurn(
          data7Harness.request,
          makeBaseDecisionRequest('How did I sleep this week?'),
          async (req) =>
            makeNativeDecisionResponse(req, {
              intent: choice('question', 0.98),
              win_app_route: choice('show_data', 0.99),
              win_app_data_topic: choice('sleep', 0.99),
              win_app_data_mode: choice('data', 0.99),
              win_app_data_period: choice('week', 0.99),
            }),
          new AbortController().signal,
          { text: 'How did I sleep this week?', timeZone: OWNER_ZONE, createCommandId: () => 'cmd-sleep-data-7d' },
        ),
      );
      expect(data7Res.outcome.kind).toBe('show_data_applied');
      expect(data7Harness.toolCalls).toHaveLength(1);
      expect(data7Harness.toolCalls[0]!.args).toMatchObject({
        source: 'daily.health.sleep',
        startDate: '2026-04-13',
        endDate: '2026-04-19',
      });
      expect(data7Harness.sentCommands[0]).toEqual({
        commandId: 'cmd-sleep-data-7d',
        operation: 'show-data',
        topic: 'sleep',
        period: 'week',
      });

      // 4a. Generic Sleep view with omitted period on week-only succeeds with omitted wire period and zero reads (client owns its default view).
      const viewWeekOnlyHarness = createTestHarness({ snapshot: weekOnlySnap, initialNowMs: fixedNowMs });
      const viewWeekOnlyRes = await windowsTurn.run(viewWeekOnlyHarness.origin, () =>
        runWindowsAppDecisionTurn(
          viewWeekOnlyHarness.request,
          makeBaseDecisionRequest('Show my sleep'),
          async (req) =>
            makeNativeDecisionResponse(req, {
              win_app_route: choice('show_data', 0.99),
              win_app_data_topic: choice('sleep', 0.99),
              win_app_data_mode: choice('view', 0.99),
              win_app_data_period: choice('none', 0.99),
            }),
          new AbortController().signal,
          { text: 'Show my sleep', timeZone: OWNER_ZONE, createCommandId: () => 'cmd-sleep-view-week-only' },
        ),
      );
      expect(viewWeekOnlyRes.outcome.kind).toBe('show_data_applied');
      expect(viewWeekOnlyHarness.toolCalls).toHaveLength(0);
      expect(viewWeekOnlyHarness.sentCommands).toEqual([
        { commandId: 'cmd-sleep-view-week-only', operation: 'show-data', topic: 'sleep' },
      ]);
      expect('period' in viewWeekOnlyHarness.sentCommands[0]!).toBe(false);

      // 4b. Unadvertised effective data default (omitted Sleep data on week-only) and explicit 'week' on month-only are refused with zero lookup/dispatch.
      for (const [snap, text, modeChoice, periodChoice] of [
        [weekOnlySnap, 'How did I sleep?', 'data', 'none'],
        [monthOnlySnap, 'Show my sleep this week', 'view', 'week'],
      ] as const) {
        const unadvHarness = createTestHarness({ snapshot: snap, initialNowMs: fixedNowMs });
        const unadvRes = await windowsTurn.run(unadvHarness.origin, () =>
          runWindowsAppDecisionTurn(
            unadvHarness.request,
            makeBaseDecisionRequest(text),
            async (req) =>
              makeNativeDecisionResponse(req, {
                win_app_route: choice('show_data', 0.99),
                win_app_data_topic: choice('sleep', 0.99),
                win_app_data_mode: choice(modeChoice, 0.99),
                win_app_data_period: choice(periodChoice, 0.99),
              }),
            new AbortController().signal,
            { text, timeZone: OWNER_ZONE },
          ),
        );
        expect(unadvRes.outcome.kind).toBe('error');
        if (unadvRes.outcome.kind === 'error') {
          expect(unadvRes.outcome.code).toBe('unsupported');
          expect(unadvRes.outcome.fallbackToPi).toBe(false);
          expect(unadvRes.outcome.dispatchState).toBe('not_sent');
        }
        expect(unadvHarness.toolCalls).toHaveLength(0);
        expect(unadvHarness.sentCommands).toHaveLength(0);
      }

      // 5. Stale effective period: snapshot shifts from month-only to week-only between prepare and execute -> rejected as stale with zero lookup/dispatch.
      const staleHarness = createTestHarness({ snapshot: monthOnlySnap, initialNowMs: fixedNowMs });
      const stalePrepared = windowsTurn.run(staleHarness.origin, () =>
        prepareWindowsAppDecisionRequest(staleHarness.request, makeBaseDecisionRequest('Show my sleep'), {
          text: 'Show my sleep',
        }),
      );
      expect(stalePrepared.status).toBe('eligible');
      if (stalePrepared.status !== 'eligible') throw new Error('expected eligible');
      staleHarness.broker.updateSnapshot(OWNER_ID, staleHarness.sessionId, weekOnlySnap, CLIENT_ID);
      const staleRes = await windowsTurn.run(staleHarness.origin, () =>
        executeWindowsAppDecisionOutcome(
          staleHarness.request,
          stalePrepared,
          makeNativeDecisionResponse(stalePrepared.request, {
            win_app_route: choice('show_data', 0.99),
            win_app_data_topic: choice('sleep', 0.99),
            win_app_data_mode: choice('view', 0.99),
            win_app_data_period: choice('none', 0.99),
          }),
          new AbortController().signal,
          { timeZone: OWNER_ZONE },
        ),
      );
      expect(staleRes.kind).toBe('error');
      if (staleRes.kind === 'error') {
        expect(staleRes.code).toBe('stale');
        expect(staleRes.fallbackToPi).toBe(false);
        expect(staleRes.dispatchState).toBe('not_sent');
      }
      expect(staleHarness.toolCalls).toHaveLength(0);
      expect(staleHarness.sentCommands).toHaveLength(0);
    });

    it('uses canonical refused/failed/unverified status, failure + outcomeUnknown, and redacted toolCallStore audits on runReflexTurn outcomes (2c283a520 + d73753107)', async () => {
      const makeSnapshot = (revision: string, periods: readonly ('week' | 'month')[]): WorkspaceSnapshot => ({
        windows: [],
        contextPanelOpen: false,
        device: { kind: 'desktop' },
        controlContext: {
          version: 2,
          revision,
          surface: 'home',
          targets: [
            { ref: 'dark_mode', label: 'Dark mode', actions: ['enable', 'disable'], checked: false },
          ],
          recent: [],
          showData: [{ topic: 'sleep', periods: [...periods] }],
        },
      });

      const cases: Array<{
        readonly label: string;
        readonly text: string;
        readonly initialPeriods: readonly ('week' | 'month')[];
        readonly shiftPeriods?: readonly ('week' | 'month')[];
        readonly ackMode?: 'apply' | 'decline' | 'error' | 'disconnect';
        readonly rejectAuditStore?: boolean;
        readonly invalidDecisionResponse?: boolean;
        readonly decision: (req: ReflexDecisionRequestShape) => Record<string, unknown>;
        readonly expectedTool: 'windows_command' | 'workspace_command';
        readonly expectedOutcome: 'refused' | 'error';
        readonly expectedStatus: 'refused' | 'failed' | 'unverified';
        readonly expectedTerminalStatus: 'ambiguous' | 'unsupported' | 'stale' | 'refused' | 'failed' | 'unverified';
        readonly expectedDispatched: boolean;
        readonly expectedAuditCount: number;
        readonly expectedOutcomeUnknown?: true;
      }> = [
        {
          label: 'ambiguous low-confidence control',
          text: 'Turn on Dark mode',
          initialPeriods: ['month'],
          decision: (req) => makeNativeDecisionResponse(req, {
            whole_request: noul(0.98),
            win_app_route: choice('control', 0.98),
            win_app_control_action: choice('enable', 0.55),
            win_app_control_target: choice('t_0', 0.98),
          }),
          expectedTool: 'windows_command',
          expectedOutcome: 'refused',
          expectedStatus: 'refused',
          expectedTerminalStatus: 'ambiguous',
          expectedDispatched: false,
          expectedAuditCount: 0,
        },
        {
          label: 'unsupported show-data period',
          text: 'Show my sleep this week',
          initialPeriods: ['month'],
          decision: (req) => makeNativeDecisionResponse(req, {
            whole_request: noul(0.98),
            win_app_route: choice('show_data', 0.99),
            win_app_data_topic: choice('sleep', 0.99),
            win_app_data_mode: choice('view', 0.99),
            win_app_data_period: choice('week', 0.99),
          }),
          expectedTool: 'windows_command',
          expectedOutcome: 'refused',
          expectedStatus: 'refused',
          expectedTerminalStatus: 'unsupported',
          expectedDispatched: false,
          expectedAuditCount: 0,
        },
        {
          label: 'stale snapshot drift',
          text: 'Show my sleep',
          initialPeriods: ['month'],
          shiftPeriods: ['week'],
          decision: (req) => makeNativeDecisionResponse(req, {
            whole_request: noul(0.98),
            win_app_route: choice('show_data', 0.99),
            win_app_data_topic: choice('sleep', 0.99),
            win_app_data_mode: choice('view', 0.99),
            win_app_data_period: choice('none', 0.99),
          }),
          expectedTool: 'windows_command',
          expectedOutcome: 'refused',
          expectedStatus: 'refused',
          expectedTerminalStatus: 'stale',
          expectedDispatched: false,
          expectedAuditCount: 0,
        },
        {
          label: 'refused client decline after dispatch',
          text: 'Turn on Dark mode',
          initialPeriods: ['month'],
          ackMode: 'decline',
          decision: (req) => makeNativeDecisionResponse(req, {
            whole_request: noul(0.98),
            win_app_route: choice('control', 0.98),
            win_app_control_action: choice('enable', 0.98),
            win_app_control_target: choice('t_0', 0.98),
          }),
          expectedTool: 'workspace_command',
          expectedOutcome: 'refused',
          expectedStatus: 'refused',
          expectedTerminalStatus: 'refused',
          expectedDispatched: true,
          expectedAuditCount: 1,
        },
        {
          label: 'failed before dispatch (recognised control command with invalid action answer)',
          text: 'Turn on Dark mode',
          initialPeriods: ['month'],
          decision: (req) => ({
            answers: {
              ...makeNativeDecisionResponse(req, {
                whole_request: noul(0.98),
                win_app_route: choice('control', 0.98),
                win_app_control_target: choice('t_0', 0.98),
              }).answers,
              win_app_control_action: 'not-a-choice-object',
            },
          }),
          expectedTool: 'windows_command',
          expectedOutcome: 'error',
          expectedStatus: 'failed',
          expectedTerminalStatus: 'failed',
          expectedDispatched: false,
          expectedAuditCount: 0,
        },
        {
          label: 'failed client error after dispatch',
          text: 'Turn on Dark mode',
          initialPeriods: ['month'],
          ackMode: 'error',
          decision: (req) => makeNativeDecisionResponse(req, {
            whole_request: noul(0.98),
            win_app_route: choice('control', 0.98),
            win_app_control_action: choice('enable', 0.98),
            win_app_control_target: choice('t_0', 0.98),
          }),
          expectedTool: 'workspace_command',
          expectedOutcome: 'error',
          expectedStatus: 'failed',
          expectedTerminalStatus: 'failed',
          expectedDispatched: true,
          expectedAuditCount: 1,
        },
        {
          label: 'unverified disconnect before ack after dispatch',
          text: 'Turn on Dark mode',
          initialPeriods: ['month'],
          ackMode: 'disconnect',
          decision: (req) => makeNativeDecisionResponse(req, {
            whole_request: noul(0.98),
            win_app_route: choice('control', 0.98),
            win_app_control_action: choice('enable', 0.98),
            win_app_control_target: choice('t_0', 0.98),
          }),
          expectedTool: 'workspace_command',
          expectedOutcome: 'error',
          expectedStatus: 'unverified',
          expectedTerminalStatus: 'unverified',
          expectedDispatched: true,
          expectedAuditCount: 1,
          expectedOutcomeUnknown: true,
        },
        {
          label: 'unverified audit store write failure after dispatch',
          text: 'Turn on Dark mode',
          initialPeriods: ['month'],
          ackMode: 'apply',
          rejectAuditStore: true,
          decision: (req) => makeNativeDecisionResponse(req, {
            whole_request: noul(0.98),
            win_app_route: choice('control', 0.98),
            win_app_control_action: choice('enable', 0.98),
            win_app_control_target: choice('t_0', 0.98),
          }),
          expectedTool: 'workspace_command',
          expectedOutcome: 'error',
          expectedStatus: 'unverified',
          expectedTerminalStatus: 'unverified',
          expectedDispatched: true,
          expectedAuditCount: 1,
          expectedOutcomeUnknown: true,
        },
      ];

      for (const [index, entry] of cases.entries()) {
        const harness = createTestHarness({ snapshot: makeSnapshot(`rev-can-${index}`, entry.initialPeriods) });
        if (entry.ackMode) harness.setAutoAck(entry.ackMode);

        // Realistic capturing ToolCallStore compatible with #2553 7e2297c0e guards (records every call; rejects if configured).
        const auditRecords: ToolCallRecord[] = [];
        const toolCallStore: ToolCallStore = {
          record: vi.fn(async (call: ToolCallRecord) => {
            auditRecords.push(call);
            if (entry.rejectAuditStore) {
              throw new Error('Synthetic audit DB error: secret-dsn-password');
            }
          }),
        };
        const activityEvents: unknown[] = [];
        const logCalls: unknown[] = [];
        const recordLog = (...args: unknown[]) => {
          logCalls.push(args);
        };

        const request = Object.assign(Object.create(harness.request), {
          log: { info: vi.fn(recordLog), warn: vi.fn(recordLog), error: vi.fn(recordLog) },
          routeOptions: { url: '/chat' },
          server: Object.assign(Object.create(harness.request.server), {
            toolCallStore,
            jarvisActivityHub: { publish: vi.fn((ev: unknown) => { activityEvents.push(ev); }) },
            systemHealthDiagnostics: { record: vi.fn() },
          }),
        }) as FastifyRequest;

        const classifier = createJevReflexClassifier(
          async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
          async (_url, init) => {
            const req = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
            if (entry.invalidDecisionResponse) {
              return new Response('not-valid-json{{{', {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            if (entry.shiftPeriods) {
              harness.broker.updateSnapshot(
                OWNER_ID,
                harness.sessionId,
                makeSnapshot(`rev-can-${index}-shifted`, entry.shiftPeriods),
                CLIENT_ID,
              );
            }
            return new Response(JSON.stringify(entry.decision(req)), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        );

        const messageId = `9901${index}`;
        const action = await windowsTurn.run(harness.origin, () =>
          runReflexTurn(
            request,
            classifier,
            entry.text,
            messageId,
            new AbortController().signal,
            { source: 'chat', budgetMs: 2_000 },
          ),
        );
        expect(action, entry.label).not.toBeNull();
        expect(action, entry.label).toMatchObject({
          tool: entry.expectedTool,
          outcome: entry.expectedOutcome,
          terminalStatus: entry.expectedTerminalStatus,
          arguments: expect.objectContaining({ redacted: true }),
          result: expect.objectContaining({
            redacted: true,
            status: entry.expectedStatus,
          }),
          reply: expect.any(String),
        });

        const result = action!.result as {
          status: string;
          reason?: string;
          refused?: string;
          failure?: string;
          outcomeUnknown?: boolean;
          dispatched?: boolean;
          retryable?: boolean;
          fallbackToPi?: boolean;
        };
        if (!entry.rejectAuditStore) {
          expect(result.dispatched, entry.label).toBe(entry.expectedDispatched);
          expect(result.retryable, entry.label).toBe(false);
          expect(result.fallbackToPi, entry.label).toBe(false);
        }

        const confirmation = confirmToolCall(entry.expectedTool, action!.outcome, action!.result);
        if (entry.expectedStatus === 'refused') {
          expect(classifyResultStatus(result.status), entry.label).toBe('not_done');
          expect(result.refused, entry.label).toBe(action!.reply);
          expect(result.outcomeUnknown, entry.label).toBeUndefined();
          expect(confirmation, entry.label).toBe(`Not done. ${action!.reply}`);
          expect(confirmToolCall(entry.expectedTool, 'ok', action!.result), entry.label).toBe(`Not done. ${result.reason}`);
        } else if (entry.expectedStatus === 'failed') {
          expect(classifyResultStatus(result.status), entry.label).toBe('not_done');
          expect(result.failure, entry.label).toBe(action!.reply);
          expect(result.outcomeUnknown, entry.label).toBeUndefined();
          expect(confirmation, entry.label).toBe(`Not done. ${action!.reply}`);
          expect(confirmation, entry.label).not.toContain('no reason came back');
        } else {
          // Unverified / uncertain dispatch: truthful uncertainty without false completion or false "Not done."
          expect(classifyResultStatus(result.status), entry.label).toBe('unverified');
          expect(result.failure, entry.label).toBe(action!.reply);
          expect(result.outcomeUnknown, entry.label).toBe(true);
          expect(confirmation, entry.label).toBe(action!.reply);
          expect(confirmation, entry.label).not.toMatch(/^(?:Done|Not done)\b/iu);
          expect(confirmToolCall(entry.expectedTool, 'ok', action!.result), entry.label).not.toMatch(/^(?:Done|Not done)\b/iu);
        }

        // Terminal fast-path outcome: zero PI retry or fallback.
        expect(windowsFastPathOutcome(action), entry.label).toEqual({
          reply: action!.reply,
          terminalStatus: entry.expectedTerminalStatus,
          answerNote: expect.stringMatching(/^\[Dan's previous message in this conversation was answered by the fast decision path without you/u),
        });
        expect(harness.sentCommands, entry.label).toHaveLength(entry.expectedDispatched ? 1 : 0);

        // Audit store assertions: zero dispatch audit on unsent; redacted audit on sent refusal/failure/uncertainty.
        expect(auditRecords, entry.label).toHaveLength(entry.expectedAuditCount);
        if (entry.expectedAuditCount === 1) {
          const audit = auditRecords[0]!;
          expect(audit.messageId, entry.label).toBe(messageId);
          expect(audit.tool, entry.label).toBe('workspace_command');
          expect(audit.arguments, entry.label).toEqual(expect.objectContaining({ redacted: true }));
          expect(audit.result, entry.label).toEqual(expect.objectContaining({ redacted: true }));
          if (!entry.rejectAuditStore) {
            expect(audit.outcome, entry.label).toBe(entry.expectedOutcome);
            expect((audit.result as { status?: string }).status, entry.label).toBe(entry.expectedStatus);
            if (entry.expectedOutcomeUnknown) {
              expect((audit.result as { outcomeUnknown?: boolean }).outcomeUnknown, entry.label).toBe(true);
            } else {
              expect((audit.result as { outcomeUnknown?: boolean }).outcomeUnknown, entry.label).toBeUndefined();
            }
          }
        }

        // Privacy: raw client refusal/error/DB strings must never leak into action, audits, activity, or logs.
        const serializedAll = JSON.stringify({ action, auditRecords, activityEvents, logCalls });
        expect(serializedAll, entry.label).not.toContain('widget-742');
        expect(serializedAll, entry.label).not.toContain('token-999');
        expect(serializedAll, entry.label).not.toContain('secret-dsn-password');
        expect(serializedAll, entry.label).not.toContain('Synthetic raw');
      }

      // Separate missing-store protection remains enforced before dispatch (zero commands sent, no PI retry).
      const missingStoreHarness = createTestHarness({ snapshot: makeSnapshot('rev-can-no-store', ['month']) });
      const missingStoreRequest = Object.assign(Object.create(missingStoreHarness.request), {
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        routeOptions: { url: '/chat' },
        server: Object.assign(Object.create(missingStoreHarness.request.server), {
          toolCallStore: undefined,
          jarvisActivityHub: { publish: vi.fn() },
          systemHealthDiagnostics: { record: vi.fn() },
        }),
      }) as FastifyRequest;
      const missingStoreClassifier = createJevReflexClassifier(
        async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
        async (_url, init) => {
          const req = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
          return new Response(
            JSON.stringify(
              makeNativeDecisionResponse(req, {
                whole_request: noul(0.98),
                win_app_route: choice('control', 0.98),
                win_app_control_action: choice('enable', 0.98),
                win_app_control_target: choice('t_0', 0.98),
              }),
            ),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      );
      const missingAction = await windowsTurn.run(missingStoreHarness.origin, () =>
        runReflexTurn(
          missingStoreRequest,
          missingStoreClassifier,
          'Turn on Dark mode',
          '990199',
          new AbortController().signal,
          { source: 'chat', budgetMs: 2_000 },
        ),
      );
      expect(missingAction).toMatchObject({
        tool: 'windows_command',
        outcome: 'error',
        terminalStatus: 'failed',
        result: expect.objectContaining({
          redacted: true,
          status: 'failed',
          reason: 'audit_unavailable',
          failure: missingAction?.reply,
          dispatched: false,
          fallbackToPi: false,
          retryable: false,
        }),
      });
      expect(confirmToolCall('windows_command', missingAction!.outcome, missingAction!.result)).toBe(`Not done. ${missingAction!.reply}`);
      expect(missingStoreHarness.sentCommands).toHaveLength(0);
    });

    it('routes Tasks dueDate-strict overdue/today/tomorrow and Usage unpricedToolCalls + period boundaries end to end (4c8aa5b2d + f23af79c9)', async () => {
      const fixedNowMs = Date.parse('2026-04-19T10:00:00.000Z'); // 2026-04-19 12:00 Europe/Copenhagen

      // 1. Tasks: strict saved YYYY-MM-DD dueDate classification across overdue / today / tomorrow (ignoring dueAt shift & missing dueDate).
      const tasksPayload = {
        items: [
          { text: 'Overdue tax', scope: 'personal', done: false, dueDate: '2026-04-18', dueAt: '2026-04-20T10:00:00.000Z' },
          { text: 'Today sync', scope: 'work', done: false, dueDate: '2026-04-19', dueAt: '2026-04-18T22:30:00.000Z' },
          { text: 'Tomorrow dentist', scope: 'personal', done: false, dueDate: '2026-04-20', dueAt: '2026-04-19T22:30:00.000Z' },
          { text: 'No saved dueDate', scope: 'personal', done: false, dueAt: '2026-04-18T08:00:00.000Z' },
        ],
        truncated: false,
      };

      const taskCases: Array<{
        readonly label: string;
        readonly text: string;
        readonly overrides: Record<string, unknown>;
        readonly mustInclude: string;
        readonly mustExclude: readonly string[];
      }> = [
        {
          label: 'overdue tasks',
          text: 'What tasks are overdue?',
          overrides: {
            win_app_route: choice('show_data', 0.99),
            win_app_data_topic: choice('tasks', 0.99),
            win_app_data_mode: choice('data', 0.99),
            win_app_data_filter: choice('overdue', 0.99),
          },
          mustInclude: 'Overdue tax (due 2026-04-18)',
          mustExclude: ['Today sync', 'Tomorrow dentist', 'No saved dueDate'],
        },
        {
          label: 'today tasks',
          text: 'What tasks are due today?',
          overrides: {
            win_app_route: choice('show_data', 0.99),
            win_app_data_topic: choice('tasks', 0.99),
            win_app_data_mode: choice('data', 0.99),
            win_app_data_period: choice('today', 0.99),
          },
          mustInclude: 'Today sync (due 2026-04-19)',
          mustExclude: ['Overdue tax', 'Tomorrow dentist', 'No saved dueDate'],
        },
        {
          label: 'tomorrow tasks',
          text: 'What tasks are due tomorrow?',
          overrides: {
            win_app_route: choice('show_data', 0.99),
            win_app_data_topic: choice('tasks', 0.99),
            win_app_data_mode: choice('data', 0.99),
            win_app_data_period: choice('tomorrow', 0.99),
          },
          mustInclude: 'Tomorrow dentist (due 2026-04-20)',
          mustExclude: ['Overdue tax', 'Today sync', 'No saved dueDate'],
        },
      ];

      for (const tc of taskCases) {
        const harness = createTestHarness({ initialNowMs: fixedNowMs, tasksResult: tasksPayload });
        const res = await windowsTurn.run(harness.origin, () =>
          runWindowsAppDecisionTurn(
            harness.request,
            makeBaseDecisionRequest(tc.text),
            async (req) => makeNativeDecisionResponse(req, tc.overrides),
            new AbortController().signal,
            { text: tc.text, timeZone: OWNER_ZONE, now: () => new Date(fixedNowMs) },
          ),
        );
        expect(res.outcome.kind, tc.label).toBe('show_data_applied');
        if (res.outcome.kind === 'show_data_applied') {
          expect(res.outcome.answer, tc.label).toContain(tc.mustInclude);
          for (const excluded of tc.mustExclude) {
            expect(res.outcome.answer, tc.label).not.toContain(excluded);
          }
        }
        expect(harness.sentCommands, tc.label).toHaveLength(1);
      }

      // 2. Usage: exact BigInt sum, zero-total omission, malformed fallback, and other_period fail-closed.
      const usageCases: Array<{
        readonly label: string;
        readonly unpricedToolCalls: readonly unknown[];
        readonly expectContain?: string;
        readonly expectNotContain?: string;
      }> = [
        {
          label: 'exact unpriced sum',
          unpricedToolCalls: [
            { tool: 'search_web', count: 2 },
            { tool: 'image_generation', count: '1' },
          ],
          expectContain: '3 unpriced tool calls (cost unverified)',
        },
        {
          label: 'zero total omitted',
          unpricedToolCalls: [{ tool: 'search_web', count: 0 }],
          expectNotContain: 'unpriced',
        },
        {
          label: 'malformed count falls back to group count without partial sum',
          unpricedToolCalls: [
            { tool: 'search_web', count: 5 },
            { tool: 'image_generation', count: 1.5 },
          ],
          expectContain: '2 unpriced tool groups (cost unverified)',
          expectNotContain: '5 unpriced',
        },
      ];

      for (const uc of usageCases) {
        const harness = createTestHarness({
          initialNowMs: fixedNowMs,
          usageResult: {
            period: 'current_month',
            from: '2026-04-01T00:00:00.000Z',
            to: '2026-04-19T10:00:00.000Z',
            total: { dkk: 17.5, usd: 2.5, estimatedEntries: 0, unverifiedEntries: 0, costStatus: 'measured' },
            unpricedToolCalls: uc.unpricedToolCalls,
            truncated: false,
          },
        });
        const res = await windowsTurn.run(harness.origin, () =>
          runWindowsAppDecisionTurn(
            harness.request,
            makeBaseDecisionRequest('How much has AI usage cost this month?'),
            async (req) => makeNativeDecisionResponse(req, {
              win_app_route: choice('show_data', 0.99),
              win_app_data_topic: choice('usage', 0.99),
              win_app_data_mode: choice('data', 0.99),
              win_app_data_period: choice('month', 0.99),
            }),
            new AbortController().signal,
            { text: 'How much has AI usage cost this month?', timeZone: OWNER_ZONE, now: () => new Date(fixedNowMs) },
          ),
        );
        expect(res.outcome.kind, uc.label).toBe('show_data_applied');
        if (res.outcome.kind === 'show_data_applied') {
          if (uc.expectContain) expect(res.outcome.answer, uc.label).toContain(uc.expectContain);
          if (uc.expectNotContain) expect(res.outcome.answer, uc.label).not.toContain(uc.expectNotContain);
        }
        expect(harness.sentCommands, uc.label).toHaveLength(1);
      }

      // 3. Usage rolling "last 30 days" -> planner other_period fails closed as unsupported with zero lookup/dispatch.
      const otherPeriodHarness = createTestHarness({ initialNowMs: fixedNowMs });
      const otherPeriodRes = await windowsTurn.run(otherPeriodHarness.origin, () =>
        runWindowsAppDecisionTurn(
          otherPeriodHarness.request,
          makeBaseDecisionRequest('Show my usage for the last 30 days'),
          async (req) => makeNativeDecisionResponse(req, {
            win_app_route: choice('show_data', 0.99),
            win_app_data_topic: choice('usage', 0.99),
            win_app_data_mode: choice('data', 0.99),
            win_app_data_period: choice('other_period', 0.99),
          }),
          new AbortController().signal,
          { text: 'Show my usage for the last 30 days', timeZone: OWNER_ZONE, now: () => new Date(fixedNowMs) },
        ),
      );
      expect(otherPeriodRes.outcome.kind).toBe('error');
      if (otherPeriodRes.outcome.kind === 'error') {
        expect(otherPeriodRes.outcome.code).toBe('unsupported');
        expect(otherPeriodRes.outcome.dispatchState).toBe('not_sent');
      }
      expect(otherPeriodHarness.toolCalls).toHaveLength(0);
      expect(otherPeriodHarness.sentCommands).toHaveLength(0);
    });
  });

  describe('independent review regressions (d80a105ce..f26e5b1c5)', () => {
    it('Item 1: honors typed selectionMatchRequired and selectionWindowViewId independently of raw answers and fails closed pre-dispatch on disappearance, change, window switch, or multi-front ambiguity', async () => {
      const secretSelection = 'TOP_SECRET_DRAFT_SELECTION_9182';
      const draftSnapshot: WorkspaceSnapshot = {
        ...makeRichV2Snapshot({ revision: 'rev-sel', targetCount: 4, recentCount: 1, includeDraftWindow: false }),
        windows: [
          { viewId: 'win-draft-primary', title: 'Reply draft', state: 'open', front: true, selection: secretSelection },
          { viewId: 'win-notes-secondary', title: 'Notes', state: 'open', front: false },
        ],
      };

      const mutationCases: Array<{ readonly label: string; readonly nextWindows: WorkspaceSnapshot['windows'] }> = [
        {
          label: 'selection disappeared on same revision',
          nextWindows: [
            { viewId: 'win-draft-primary', title: 'Reply draft', state: 'open', front: true },
            { viewId: 'win-notes-secondary', title: 'Notes', state: 'open', front: false },
          ],
        },
        {
          label: 'selection changed on same revision',
          nextWindows: [
            { viewId: 'win-draft-primary', title: 'Reply draft', state: 'open', front: true, selection: 'CHANGED_TEXT' },
            { viewId: 'win-notes-secondary', title: 'Notes', state: 'open', front: false },
          ],
        },
        {
          label: 'selection moved to different window on same revision',
          nextWindows: [
            { viewId: 'win-draft-primary', title: 'Reply draft', state: 'open', front: false },
            { viewId: 'win-notes-secondary', title: 'Notes', state: 'open', front: true, selection: secretSelection },
          ],
        },
        {
          label: 'multiple front windows on same revision',
          nextWindows: [
            { viewId: 'win-draft-primary', title: 'Reply draft', state: 'open', front: true, selection: secretSelection },
            { viewId: 'win-notes-secondary', title: 'Notes', state: 'open', front: true, selection: 'other' },
          ],
        },
        {
          label: 'focus loss on same revision with unchanged text and viewId',
          nextWindows: [
            { viewId: 'win-draft-primary', title: 'Reply draft', state: 'open', front: false, selection: secretSelection },
            { viewId: 'win-notes-secondary', title: 'Notes', state: 'open', front: false },
          ],
        },
        {
          label: 'front window minimised on same revision',
          nextWindows: [
            { viewId: 'win-draft-primary', title: 'Reply draft', state: 'minimised', front: true, selection: secretSelection },
            { viewId: 'win-notes-secondary', title: 'Notes', state: 'open', front: false },
          ],
        },
      ];

      for (const tc of mutationCases) {
        const harness = createTestHarness({ snapshot: draftSnapshot });
        const replaceText = 'Replace that with "16:00"';
        const prep = windowsTurn.run(harness.origin, () =>
          prepareWindowsAppDecisionRequest(harness.request, makeBaseDecisionRequest(replaceText), {
            text: replaceText,
          }),
        );
        expect(prep.status, tc.label).toBe('eligible');
        if (prep.status !== 'eligible') return;
        expect(prep.binding.snapshotSelection).toEqual({
          text: secretSelection,
          viewId: 'win-draft-primary',
        });

        const decisionResponse = makeNativeDecisionResponse(prep.request, {
          whole_request: noul(0.99),
          needs_confirmation: noul(0.01),
          win_app_route: choice('control', 0.99),
          win_app_control_action: choice('replace', 0.99),
          win_app_control_target: choice('t_1', 0.99),
          win_app_text_span: choice('quote_0', 0.99),
          win_app_match_source: choice('snapshot_selection', 0.99),
          win_app_explicit_save: noul(0.05),
        });

        // A. Mutate live snapshot on the SAME revision before execution.
        harness.broker.updateSnapshot(OWNER_ID, harness.sessionId, { ...draftSnapshot, windows: tc.nextWindows }, CLIENT_ID);
        const execOutcome = await windowsTurn.run(harness.origin, () =>
          executeWindowsAppDecisionOutcome(harness.request, prep, decisionResponse, new AbortController().signal, {
            timeZone: OWNER_ZONE,
          }),
        );
        expect(execOutcome.kind, tc.label).toBe('error');
        if (execOutcome.kind === 'error') {
          expect(execOutcome.code, tc.label).toBe('stale');
          expect(execOutcome.reason, tc.label).toMatch(/^(snapshot_selection_changed|stale_selection)$/);
          expect(execOutcome.dispatchState, tc.label).toBe('not_sent');
          expect(execOutcome.message, tc.label).not.toContain(secretSelection);
          expect(JSON.stringify(execOutcome), tc.label).not.toContain(secretSelection);
        }
        expect(harness.sentCommands, tc.label).toHaveLength(0);

        // B. Mutate live snapshot IMMEDIATELY pre-dispatch (right before broker.dispatchWindowsControlV2):
        // proves adapter forwards typed selectionMatchRequired + selectionWindowViewId into broker expectedSelection/expectedSelectionViewId
        // and broker fails closed with zero dispatch and zero selection leak.
        const raceHarness = createTestHarness({ snapshot: draftSnapshot });
        const racePrep = windowsTurn.run(raceHarness.origin, () =>
          prepareWindowsAppDecisionRequest(raceHarness.request, makeBaseDecisionRequest(replaceText), {
            text: replaceText,
          }),
        );
        expect(racePrep.status, `${tc.label} (pre-dispatch race)`).toBe('eligible');
        if (racePrep.status !== 'eligible') return;
        const origDispatch = raceHarness.broker.dispatchWindowsControlV2.bind(raceHarness.broker);
        vi.spyOn(raceHarness.broker, 'dispatchWindowsControlV2').mockImplementation(async (binding, command, sig, opts) => {
          expect(command.action, tc.label).toBe('replace');
          if (command.action === 'replace') {
            expect(command.expectedSelection, tc.label).toBe(secretSelection);
            expect(command.expectedSelectionViewId, tc.label).toBe('win-draft-primary');
          }
          raceHarness.broker.updateSnapshot(OWNER_ID, raceHarness.sessionId, { ...draftSnapshot, windows: tc.nextWindows }, CLIENT_ID);
          return origDispatch(binding, command, sig, opts);
        });
        const raceOutcome = await windowsTurn.run(raceHarness.origin, () =>
          executeWindowsAppDecisionOutcome(raceHarness.request, racePrep, decisionResponse, new AbortController().signal, {
            timeZone: OWNER_ZONE,
          }),
        );
        expect(raceOutcome.kind, `${tc.label} (pre-dispatch race)`).toBe('error');
        if (raceOutcome.kind === 'error') {
          expect(raceOutcome.code, `${tc.label} (pre-dispatch race)`).toBe('stale');
          expect(raceOutcome.reason, `${tc.label} (pre-dispatch race)`).toBe('stale_selection');
          expect(raceOutcome.dispatchState, `${tc.label} (pre-dispatch race)`).toBe('not_sent');
          expect(JSON.stringify(raceOutcome), `${tc.label} (pre-dispatch race)`).not.toContain(secretSelection);
        }
        expect(raceHarness.sentCommands, `${tc.label} (pre-dispatch race)`).toHaveLength(0);
      }

      // Combined planner + adapter + broker check on a single-window snapshot (the exact shape that
      // previously triggered the background-window fallback in both planner and broker):
      const singleWindowFrontSnapshot: WorkspaceSnapshot = {
        ...draftSnapshot,
        windows: [
          { viewId: 'win-draft-primary', title: 'Reply draft', state: 'open', front: true, selection: secretSelection },
        ],
      };
      const singleWindowBackgroundSnapshot: WorkspaceSnapshot = {
        ...draftSnapshot,
        windows: [
          { viewId: 'win-draft-primary', title: 'Reply draft', state: 'open', front: false, selection: secretSelection },
        ],
      };

      // C1. Single-window focus loss without revision, selection text, or viewId change -> zero send, zero leak
      //     (both planner+adapter revalidation and immediate pre-dispatch broker race).
      const singleLossText = 'Replace that with "16:00"';
      for (const stage of ['pre-execute', 'pre-dispatch'] as const) {
        const lossHarness = createTestHarness({ snapshot: singleWindowFrontSnapshot });
        const lossPrep = windowsTurn.run(lossHarness.origin, () =>
          prepareWindowsAppDecisionRequest(lossHarness.request, makeBaseDecisionRequest(singleLossText), {
            text: singleLossText,
          }),
        );
        expect(lossPrep.status, `single-window ${stage}`).toBe('eligible');
        if (lossPrep.status !== 'eligible') return;
        expect(JSON.stringify(lossPrep.request), `single-window ${stage} outbound`).not.toContain(secretSelection);
        const lossResp = makeNativeDecisionResponse(lossPrep.request, {
          whole_request: noul(0.99),
          needs_confirmation: noul(0.01),
          win_app_route: choice('control', 0.99),
          win_app_control_action: choice('replace', 0.99),
          win_app_control_target: choice('t_1', 0.99),
          win_app_text_span: choice('quote_0', 0.99),
          win_app_match_source: choice('snapshot_selection', 0.99),
          win_app_explicit_save: noul(0.05),
        });
        if (stage === 'pre-execute') {
          lossHarness.broker.updateSnapshot(OWNER_ID, lossHarness.sessionId, singleWindowBackgroundSnapshot, CLIENT_ID);
        } else {
          const origDispatch = lossHarness.broker.dispatchWindowsControlV2.bind(lossHarness.broker);
          vi.spyOn(lossHarness.broker, 'dispatchWindowsControlV2').mockImplementation(async (binding, command, sig, opts) => {
            lossHarness.broker.updateSnapshot(OWNER_ID, lossHarness.sessionId, singleWindowBackgroundSnapshot, CLIENT_ID);
            return origDispatch(binding, command, sig, opts);
          });
        }
        const lossOutcome = await windowsTurn.run(lossHarness.origin, () =>
          executeWindowsAppDecisionOutcome(lossHarness.request, lossPrep, lossResp, new AbortController().signal, {
            timeZone: OWNER_ZONE,
          }),
        );
        expect(lossOutcome.kind, `single-window ${stage}`).toBe('error');
        if (lossOutcome.kind === 'error') {
          expect(lossOutcome.code, `single-window ${stage}`).toBe('stale');
          expect(lossOutcome.dispatchState, `single-window ${stage}`).toBe('not_sent');
          expect(JSON.stringify(lossOutcome), `single-window ${stage}`).not.toContain(secretSelection);
        }
        expect(lossHarness.sentCommands, `single-window ${stage}`).toHaveLength(0);
      }

      // C2. Background-only single window at bind/prepare time -> no snapshot_selection offered or bound, forged answer refused with zero send.
      const bgHarness = createTestHarness({ snapshot: singleWindowBackgroundSnapshot });
      const bgPrep = windowsTurn.run(bgHarness.origin, () =>
        prepareWindowsAppDecisionRequest(bgHarness.request, makeBaseDecisionRequest(singleLossText), {
          text: singleLossText,
        }),
      );
      expect(bgPrep.status).toBe('eligible');
      if (bgPrep.status !== 'eligible') return;
      expect(bgPrep.binding.snapshotSelection).toBeUndefined();
      expect(bgPrep.augmentation.snapshotSelection).toBeUndefined();
      expect(bgPrep.augmentation.selectionWindowViewId).toBeUndefined();
      expect(JSON.stringify(bgPrep.request)).not.toContain(secretSelection);
      const matchSourceQuestion = bgPrep.request.questions['win_app_match_source'] as
        | { readonly criteria?: Record<string, string> }
        | undefined;
      expect(matchSourceQuestion?.criteria?.['snapshot_selection']).toBeUndefined();
      const forgedBgResp = makeNativeDecisionResponse(bgPrep.request, {
        whole_request: noul(0.99),
        needs_confirmation: noul(0.01),
        win_app_route: choice('control', 0.99),
        win_app_control_action: choice('replace', 0.99),
        win_app_control_target: choice('t_1', 0.99),
        win_app_text_span: choice('quote_0', 0.99),
        win_app_match_source: choice('snapshot_selection', 0.99),
        win_app_explicit_save: noul(0.05),
      });
      const bgOutcome = await windowsTurn.run(bgHarness.origin, () =>
        executeWindowsAppDecisionOutcome(bgHarness.request, bgPrep, forgedBgResp, new AbortController().signal, {
          timeZone: OWNER_ZONE,
        }),
      );
      expect(bgOutcome.kind).toBe('error');
      if (bgOutcome.kind === 'error') {
        expect(bgOutcome.dispatchState).toBe('not_sent');
        expect(JSON.stringify(bgOutcome)).not.toContain(secretSelection);
      }
      expect(bgHarness.sentCommands).toHaveLength(0);

      // C3. Genuine single-front window success on the same combined path -> dispatches exact replace once with zero outbound raw leak.
      const okHarness = createTestHarness({ snapshot: singleWindowFrontSnapshot });
      const okPrep = windowsTurn.run(okHarness.origin, () =>
        prepareWindowsAppDecisionRequest(okHarness.request, makeBaseDecisionRequest(singleLossText), {
          text: singleLossText,
        }),
      );
      expect(okPrep.status).toBe('eligible');
      if (okPrep.status !== 'eligible') return;
      expect(JSON.stringify(okPrep.request)).not.toContain(secretSelection);
      const okResp = makeNativeDecisionResponse(okPrep.request, {
        whole_request: noul(0.99),
        needs_confirmation: noul(0.01),
        win_app_route: choice('control', 0.99),
        win_app_control_action: choice('replace', 0.99),
        win_app_control_target: choice('t_1', 0.99),
        win_app_text_span: choice('quote_0', 0.99),
        win_app_match_source: choice('snapshot_selection', 0.99),
        win_app_explicit_save: noul(0.05),
      });
      const okOutcome = await windowsTurn.run(okHarness.origin, () =>
        executeWindowsAppDecisionOutcome(okHarness.request, okPrep, okResp, new AbortController().signal, {
          timeZone: OWNER_ZONE,
          createCommandId: () => 'cmd-single-front-ok',
        }),
      );
      expect(okOutcome.kind).toBe('control_applied');
      if (okOutcome.kind === 'control_applied') {
        expect(okOutcome.plan.selectionMatchRequired).toBe(true);
        expect(okOutcome.plan.selectionWindowViewId).toBe('win-draft-primary');
      }
      expect(okHarness.sentCommands).toEqual([
        {
          commandId: 'cmd-single-front-ok',
          operation: 'control',
          revision: 'rev-sel',
          ref: 'draft_body',
          action: 'replace',
          match: secretSelection,
          text: '16:00',
        },
      ]);

      // C4. Unrelated control action remains unaffected when no window is front:true (even with a background selection present).
      const unrelatedHarness = createTestHarness({ snapshot: singleWindowBackgroundSnapshot });
      const unrelatedText = 'Turn on dark mode';
      const unrelatedPrep = windowsTurn.run(unrelatedHarness.origin, () =>
        prepareWindowsAppDecisionRequest(unrelatedHarness.request, makeBaseDecisionRequest(unrelatedText), {
          text: unrelatedText,
        }),
      );
      expect(unrelatedPrep.status).toBe('eligible');
      if (unrelatedPrep.status !== 'eligible') return;
      expect(JSON.stringify(unrelatedPrep.request)).not.toContain(secretSelection);
      const unrelatedResp = makeNativeDecisionResponse(unrelatedPrep.request, {
        whole_request: noul(0.99),
        needs_confirmation: noul(0.01),
        win_app_route: choice('control', 0.99),
        win_app_control_action: choice('enable', 0.99),
        win_app_control_target: choice('t_0', 0.99),
        win_app_explicit_save: noul(0.05),
      });
      const unrelatedOutcome = await windowsTurn.run(unrelatedHarness.origin, () =>
        executeWindowsAppDecisionOutcome(unrelatedHarness.request, unrelatedPrep, unrelatedResp, new AbortController().signal, {
          timeZone: OWNER_ZONE,
          createCommandId: () => 'cmd-unrelated-no-front-ok',
        }),
      );
      expect(unrelatedOutcome.kind).toBe('control_applied');
      expect(JSON.stringify(unrelatedOutcome)).not.toContain(secretSelection);
      expect(unrelatedHarness.sentCommands).toEqual([
        {
          commandId: 'cmd-unrelated-no-front-ok',
          operation: 'control',
          revision: 'rev-sel',
          ref: 'sw_dark',
          action: 'enable',
        },
      ]);
    });

    it('Item 2: aligns omitted request.intent with resolver default data, rejects contradictions and legacy bridges, and supports mixed query + show', async () => {
      const makeShowDataPlan = (
        intent: WindowsAppShowDataPlanOutcome['intent'],
        request: WindowsAppShowDataPlanOutcome['request'],
      ): WindowsAppShowDataPlanOutcome => ({
        kind: 'show-data',
        intent,
        request,
        revision: 'rev-item-2',
        surface: 'home',
        commandFingerprint: 'a'.repeat(64),
        separatePiAnalysisRequested: false,
      });

      // Omitted request.intent aligns with resolver default 'data' (never downgrades to 'view').
      const omittedIntent = bridgeShowDataPlanToResolverRequest(
        makeShowDataPlan('data', { topic: 'steps', period: 'today' } as WindowsAppShowDataPlanOutcome['request']),
      );
      expect(omittedIntent).toEqual({
        intent: 'data',
        mixedAnswerAndShow: true,
        resolverInput: { topic: 'steps', period: 'today', intent: 'data' },
      });

      const expectInvalidBridge = (plan: WindowsAppShowDataPlanOutcome, label: string): void => {
        let caught: unknown;
        try {
          bridgeShowDataPlanToResolverRequest(plan);
        } catch (error) {
          caught = error;
        }
        expect(caught, label).toBeInstanceOf(WindowsShowDataError);
        expect((caught as WindowsShowDataError).code, label).toBe('invalid_request');
      };

      // Contradiction: plan.intent='view' with omitted request.intent (which defaults to 'data') MUST be rejected.
      expectInvalidBridge(
        makeShowDataPlan('view', { topic: 'steps', period: 'today' } as WindowsAppShowDataPlanOutcome['request']),
        'view vs omitted request.intent',
      );

      // Explicit contradictions in either direction MUST be rejected.
      expectInvalidBridge(
        makeShowDataPlan('view', { topic: 'steps', period: 'today', intent: 'data' }),
        'view vs data',
      );
      expectInvalidBridge(
        makeShowDataPlan('data', { topic: 'steps', period: 'today', intent: 'view' }),
        'data vs view',
      );

      // Legacy mode / operation / target fields MUST be rejected (no legacy bridges).
      expectInvalidBridge({
        ...makeShowDataPlan('data', { topic: 'steps', period: 'today', intent: 'data' }),
        mode: 'data',
      } as unknown as WindowsAppShowDataPlanOutcome, 'legacy mode');
      expectInvalidBridge(
        makeShowDataPlan('data', {
          operation: 'show-data',
          topic: 'steps',
          period: 'today',
          intent: 'data',
        } as unknown as WindowsAppShowDataPlanOutcome['request']),
        'legacy operation',
      );

      // Mixed query + show end-to-end: win_app_data_mode='data' fetches live data, dispatches show-data, and returns grounded answer.
      const fixedNowMs = Date.parse('2026-04-19T10:00:00.000Z');
      const mixedHarness = createTestHarness({
        initialNowMs: fixedNowMs,
        healthResult: makeHealthQueryPayload([{ metric_date: '2026-04-19', value: 7420 }]),
      });
      const mixedText = 'Show my steps today and tell me how many I walked';
      const mixedRes = await windowsTurn.run(mixedHarness.origin, () =>
        runWindowsAppDecisionTurn(
          mixedHarness.request,
          makeBaseDecisionRequest(mixedText),
          async (req) => makeNativeDecisionResponse(req, {
            win_app_route: choice('show_data', 0.99),
            win_app_data_topic: choice('steps', 0.99),
            win_app_data_mode: choice('data', 0.99),
            win_app_data_period: choice('today', 0.99),
          }),
          new AbortController().signal,
          { text: mixedText, timeZone: OWNER_ZONE, now: () => new Date(fixedNowMs) },
        ),
      );
      expect(mixedRes.outcome.kind).toBe('show_data_applied');
      if (mixedRes.outcome.kind === 'show_data_applied') {
        expect(mixedRes.outcome.intent).toBe('data');
        expect(mixedRes.outcome.answer).toContain('7,420');
      }
      expect(mixedHarness.toolCalls).toHaveLength(1);
      expect(mixedHarness.sentCommands).toHaveLength(1);
    });

    it('Item 4: measures real combined #2553 Chat and Voice Decision requests across 5 and 32 max windows with 40 controls, 10 recent, tools, URLs, and large multibyte raw text without arbitrary caps or choice drops', async () => {
      const buildRealCombinedScreen = (windowCount: number): WorkspaceSnapshot => {
        const targets: WorkspaceControlEntry[] = Array.from({ length: 40 }, (_, i) => ({
          ref: `ctrl_${String(i + 1).padStart(2, '0')}`,
          label: `Workspace control ${String(i + 1).padStart(2, '0')} — realistic dashboard tile action label`.slice(0, 80),
          actions: i === 0
            ? ['enable', 'disable']
            : i === 1
              ? ['append', 'replace', 'save']
              : i < 8
                ? ['select', 'open', 'grow', 'shrink', 'move-before', 'move-after', 'save']
                : ['select', 'open', 'activate'],
          ...(i === 0 ? { checked: false } : {}),
        }));
        const recent: WorkspaceControlEntry[] = Array.from({ length: 10 }, (_, i) => ({
          ref: `rec_${String(i + 1).padStart(2, '0')}`,
          label: `Recent workspace item ${String(i + 1).padStart(2, '0')} — restored session draft`.slice(0, 80),
          actions: ['resume'],
        }));
        const windows: WorkspaceSnapshot['windows'] = Array.from({ length: windowCount }, (_, i) => ({
          viewId: `win-${String(i + 1).padStart(2, '0')}`,
          title: `Workspace Window ${i + 1} — Q2 Operations`,
          state: i % 5 === 4 ? 'minimised' : 'open',
          front: i === 0,
          ...(i === 0 ? { selection: 'Review deployment checklist at 14:00' } : {}),
        }));
        const snap: WorkspaceSnapshot = {
          contextPanelOpen: true,
          view: { page: 'home' },
          device: { kind: 'desktop' },
          windows,
          controlContext: {
            version: 2,
            revision: `rev-full-${windowCount}w`,
            surface: 'home',
            targets,
            recent,
            showData: [...fullShowDataCapabilities],
          },
        };
        expect(isWorkspaceSnapshot(snap)).toBe(true);
        return snap;
      };

      const promptWithUrls =
        '  \nReplace "14:00" with "15:30" in the reply draft, or check https://docs.example.com/q2, dr.dk, and D R dot D K\n  ';
      // Prior ~16K mixed multibyte regression (Danish, CJK, 4-byte emoji, explicit URLs, bare/spoken domains,
      // quoted spans, leading/trailing whitespace) preserved verbatim without shrinking to any heuristic estimate.
      const multibyteChunk = 'Opfølgning 日本語メモ 🚀📊 — ÆØÅ résumé 한국어テスト ';
      const largeMultibyte16kPrompt =
        `  \nReplace "14:00" with "15:30" in the reply draft and check https://docs.example.com/q2, dr.dk, and D R dot D K\n` +
        `${multibyteChunk.repeat(376)}\n  `;
      expect(largeMultibyte16kPrompt.length).toBeGreaterThanOrEqual(15_900);
      expect(largeMultibyte16kPrompt.length).toBeLessThanOrEqual(WINDOWS_OWNER_TEXT_MAX_CHARS);
      expect(Buffer.byteLength(largeMultibyte16kPrompt, 'utf8')).toBeGreaterThan(largeMultibyte16kPrompt.length * 1.8);

      // True 20,000 UTF-16 code-unit boundary inputs:
      // - Pure CJK: 20,000 BMP CJK code units -> 60,000 UTF-8 bytes (3 bytes/char).
      // - Pure emoji: 10,000 astral 4-byte UTF-8 emojis (2 UTF-16 code units each) -> 20,000 UTF-16 code units, 40,000 UTF-8 bytes.
      const pureCjk20kPrompt = '日本語漢字仮名文'.repeat(2_500);
      expect(pureCjk20kPrompt.length).toBe(WINDOWS_OWNER_TEXT_MAX_CHARS);
      expect(Buffer.byteLength(pureCjk20kPrompt, 'utf8')).toBe(60_000);

      const pureEmoji20kPrompt = '🚀📊🎯🧠🔥'.repeat(2_000);
      expect(pureEmoji20kPrompt.length).toBe(WINDOWS_OWNER_TEXT_MAX_CHARS);
      expect(Buffer.byteLength(pureEmoji20kPrompt, 'utf8')).toBe(40_000);

      const webDestinations = listWindowsWebDestinations(promptWithUrls);
      expect(webDestinations.length).toBeGreaterThanOrEqual(4); // 2 trusted sites + explicit URL + bare/spoken domain

      // Confirm reflex.ts uses the #2553 7e2297c0e provider choice ceiling (255, not 450 or 512).
      expect(maxDecisionChoices).toBe(DECISION_CHOICE_MAX_OPTIONS);
      expect(maxDecisionChoices).toBe(255);

      const realisticTools: readonly RegisteredTool[] = [
        { ...workspaceCommandTool, moduleId: 'core' },
        {
          name: 'browser_do',
          moduleId: 'browser',
          description: 'Control the shared internal browser tab or open an allowed website',
          inputSchema: { type: 'object', properties: { goal: { type: 'string' }, url: { type: 'string' } } },
          reflexSafe: true,
          execute: async () => ({ ok: true }),
        },
        {
          name: 'pc_media',
          moduleId: 'pc',
          description: 'Control media playback and volume on the Windows PC',
          inputSchema: { type: 'object', properties: { action: { type: 'string' } } },
          reflexSafe: true,
          execute: async () => ({ ok: true }),
        },
        {
          name: 'pause_task',
          moduleId: 'tasks',
          description: 'Pause an active running task',
          inputSchema: { type: 'object', required: ['taskId'], properties: { taskId: { type: 'string' } } },
          reflexSafe: true,
          execute: async () => ({ ok: true }),
        },
      ];

      // Non-gating diagnostic heuristic ONLY — never treated as a tokenizer upper bound or provider capacity proof.
      // (BPE/byte-fallback tokenizers can charge >1.5 tokens per CJK/emoji code point; real provider capacity is
      // proven by explicit rejection handling below, not by shrinking fixtures to satisfy a formula.)
      const computeDiagnosticHeuristic = (text: string): {
        readonly charsDiv4Diagnostic: number;
        readonly nonAsciiCodePoints: number;
      } => {
        let nonAsciiCodePoints = 0;
        for (const ch of text) {
          if (ch.codePointAt(0)! > 0x7f) nonAsciiCodePoints += 1;
        }
        return {
          charsDiv4Diagnostic: Math.ceil(text.length / 4),
          nonAsciiCodePoints,
        };
      };

      const computeRequestDiagnostics = (body: ReflexDecisionRequestShape): {
        readonly stateChars: number;
        readonly totalRequestChars: number;
        readonly largestSingleQuestionPromptChars: number;
        readonly totalDiagnostic: { readonly charsDiv4Diagnostic: number; readonly nonAsciiCodePoints: number };
        readonly largestQuestionDiagnostic: { readonly charsDiv4Diagnostic: number; readonly nonAsciiCodePoints: number };
      } => {
        const stateJson = JSON.stringify(body.state);
        const totalJson = JSON.stringify(body);
        let largestQuestionJson = '';
        for (const q of Object.values(body.questions)) {
          const qJson = JSON.stringify(q);
          if (qJson.length > largestQuestionJson.length) largestQuestionJson = qJson;
        }
        const combinedSingleQ = stateJson + largestQuestionJson;
        return {
          stateChars: stateJson.length,
          totalRequestChars: totalJson.length,
          largestSingleQuestionPromptChars: combinedSingleQ.length,
          totalDiagnostic: computeDiagnosticHeuristic(totalJson),
          largestQuestionDiagnostic: computeDiagnosticHeuristic(combinedSingleQ),
        };
      };

      const verifyRawTextAndOffsets = (
        body: ReflexDecisionRequestShape,
        expectedRawText: string,
        expectQuotedReplacePrefix: boolean,
      ): void => {
        // Zero earlier .trim() or truncation before augmentation: exact raw UTF-16 text arrives intact.
        expect((body.state as { text?: string }).text).toBe(expectedRawText);
        const windowsAppState = (body.state as Record<string, unknown>)[WINDOWS_APP_DECISION_STATE_KEY] as {
          readonly owner_spans?: {
            readonly spans?: readonly { readonly id: string; readonly start: number; readonly end: number }[];
            readonly tokens?: readonly { readonly id: string; readonly text?: string; readonly start: number; readonly end: number }[];
          };
        };
        expect(windowsAppState?.owner_spans).toBeDefined();
        const spans = windowsAppState.owner_spans?.spans ?? [];
        const tokens = windowsAppState.owner_spans?.tokens ?? [];
        if (expectQuotedReplacePrefix) {
          const quotes = spans.filter((s) => s.id.startsWith('quote_'));
          expect(quotes.length).toBeGreaterThanOrEqual(2);
          // Every recorded span offset slices raw state.text directly without off-by-N shift from an earlier trim.
          expect(expectedRawText.slice(quotes[0]!.start, quotes[0]!.end)).toBe('14:00');
          expect(expectedRawText.slice(quotes[1]!.start, quotes[1]!.end)).toBe('15:30');
          expect(tokens.length).toBeGreaterThan(0);
          expect(expectedRawText.slice(tokens[0]!.start, tokens[0]!.end)).toBe('Replace');
        }
        for (const group of [spans, tokens]) {
          for (const span of group) {
            expect(span.start).toBeGreaterThanOrEqual(0);
            expect(span.end).toBeGreaterThanOrEqual(span.start);
            expect(span.end).toBeLessThanOrEqual(expectedRawText.length);
          }
        }
      };

      // Full 8-entry synthetic streaming-final history (fills already_executed.slice(-8) and adds 8 contradicted_action choices + none).
      const eightExecutedActions = Array.from({ length: 8 }, (_, idx) => ({
        id: `exec-${idx + 1}`,
        summary: `Executed voice action ${idx + 1}: opened panel ${idx + 1} (日本語 🚀)`,
      }));
      const eightExecutedSummaries = eightExecutedActions.map((item) => item.summary);

      const recordMetrics = async (
        windowCount: number,
        mode: 'chat' | 'voice_partial' | 'voice_final' | 'voice_streaming_final',
        rawPrompt: string,
        opts: { readonly expectQuotedReplacePrefix: boolean; readonly expectWebDestinations: boolean },
      ): Promise<{
        readonly utf8Bytes: number;
        readonly ownerTextChars: number;
        readonly ownerTextUtf8Bytes: number;
        readonly totalRequestChars: number;
        readonly largestSingleQuestionPromptChars: number;
        readonly diagnosticOnly: {
          readonly total: { readonly charsDiv4Diagnostic: number; readonly nonAsciiCodePoints: number };
          readonly largestQuestion: { readonly charsDiv4Diagnostic: number; readonly nonAsciiCodePoints: number };
        };
        readonly questionCount: number;
        readonly largestCriteria: number;
        readonly targetCriteria: number;
        readonly totalChoices: number;
        readonly callCount: number;
      }> => {
        const snapshot = buildRealCombinedScreen(windowCount);
        const harness = createTestHarness({ snapshot });
        const sharedTabId = `web-${randomUUID()}`;
        const toolMap = new Map(realisticTools.map((tool) => [tool.name, tool]));
        const fullRequest = Object.assign(Object.create(harness.request), {
          log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          routeOptions: { url: mode === 'chat' ? '/chat' : '/voice' },
          sharedScreenContext: { windowsTab: { id: sharedTabId, url: 'https://docs.example.com/q2' } },
          server: Object.assign(Object.create(harness.request.server), {
            jarvisTools: {
              list: () => realisticTools,
              get: (name: string) => toolMap.get(name),
            },
            taskStore: {
              list: async () => [{ id: 'task-alpha' }, { id: 'task-beta' }],
            },
            jarvisActivityHub: { publish: vi.fn() },
            systemHealthDiagnostics: { record: vi.fn() },
          }),
        }) as FastifyRequest;

        let capturedBody: ReflexDecisionRequestShape | undefined;
        let callCount = 0;
        const classifier = createJevReflexClassifier(
          async () => ({ provider: 'jev', endpoint: 'https://api.typesafe.ai/v1/systemone', model: 'jev-test', token: 'tok' }),
          async (_url, init) => {
            callCount += 1;
            capturedBody = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
            return new Response(
              JSON.stringify(makeNativeDecisionResponse(capturedBody, {
                target: choice('main_agent', 0.96),
                win_app_route: choice('control', 0.98),
                win_app_control_action: choice('activate', 0.97),
                win_app_control_target: choice('t_8', 0.97),
              })),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
        );

        const voiceOrigin: WindowsTurnOrigin = {
          ...harness.origin,
          surface: 'browser',
          tabId: sharedTabId,
        };

        if (mode === 'chat') {
          await windowsTurn.run(harness.origin, () =>
            runReflexTurn(
              fullRequest,
              classifier,
              rawPrompt.trim(),
              `msg-sizing-${windowCount}`,
              new AbortController().signal,
              { source: 'chat', budgetMs: 5_000, rawText: rawPrompt, turnId: `turn-chat-${windowCount}` },
            ),
          );
        } else if (mode === 'voice_partial' || mode === 'voice_final') {
          // Real non-streaming Voice path via startWindowsVoiceFastPath (matches voice/relay.ts).
          await startWindowsVoiceFastPath(
            fullRequest,
            classifier,
            rawPrompt,
            `msg-voice-${mode}-${windowCount}`,
            voiceOrigin,
            new AbortController().signal,
            { mode: mode === 'voice_partial' ? 'partial' : 'final', turnId: `turn-${mode}-${windowCount}` },
          );
        } else {
          // Synthetic streaming voice-final shape (direct classifier.classify with 8 prior executed actions -> adds
          // complete_command, 8-entry already_executed, and 9-option contradicted_action question).
          const targets = createReflexTargets(
            realisticTools,
            ['task-alpha', 'task-beta'],
            rawPrompt,
            snapshot,
            undefined,
            { windows: true, health: true, sharedTab: true, webDestinations: listWindowsWebDestinations(rawPrompt), turnEnding: true },
          );
          const streamV2Context: WindowsV2ReflexContext = {
            request: fullRequest,
            channel: 'voice',
            voiceMode: 'final',
            turnId: `turn-stream-${windowCount}`,
            origin: voiceOrigin,
            rawText: rawPrompt,
          };
          await windowsTurn.run(voiceOrigin, () =>
            classifier.classify(rawPrompt, targets, new AbortController().signal, {
              windows: { surface: voiceOrigin.surface, sharedTab: true },
              executed: eightExecutedSummaries,
              executedActions: eightExecutedActions,
              final: true,
              windowsV2: streamV2Context,
            }),
          );
        }

        expect(callCount).toBe(1);
        expect(capturedBody).toBeDefined();
        const body = capturedBody!;
        verifyRawTextAndOffsets(body, rawPrompt, opts.expectQuotedReplacePrefix);

        // Verify captured channel, surface, sharedTab, real voice partial/final vs synthetic streaming-final questions.
        const capturedState = body.state as Record<string, unknown>;
        const capturedWinApp = capturedState[WINDOWS_APP_DECISION_STATE_KEY] as {
          readonly channel?: unknown;
          readonly surface?: unknown;
        };
        expect(capturedWinApp?.channel, `${mode}-${windowCount}w:channel`).toBe(mode === 'chat' ? 'chat' : 'voice');
        expect(capturedWinApp?.surface, `${mode}-${windowCount}w:app-surface`).toBe('home');
        expect(capturedState.windows_surface, `${mode}-${windowCount}w:windows_surface`).toBe(
          mode === 'chat' ? 'desktop' : 'browser',
        );
        expect(capturedState.windows_tab_shared, `${mode}-${windowCount}w:sharedTab`).toBe(true);
        if (mode === 'voice_partial') {
          expect(Object.hasOwn(body.questions, 'complete_command'), `${mode}-${windowCount}w:complete_command`).toBe(true);
          expect(Object.hasOwn(body.questions, 'contradicted_action'), `${mode}-${windowCount}w:no-contradict`).toBe(false);
        } else if (mode === 'voice_streaming_final') {
          expect(Object.hasOwn(body.questions, 'complete_command'), `${mode}-${windowCount}w:complete_command`).toBe(true);
          expect(capturedState.already_executed, `${mode}-${windowCount}w:already_executed`).toEqual(eightExecutedSummaries);
          const contradictedQuestion = body.questions.contradicted_action as {
            readonly type?: unknown;
            readonly criteria?: Record<string, string>;
          } | undefined;
          expect(contradictedQuestion?.type, `${mode}-${windowCount}w:contradict-type`).toBe('choice');
          expect(contradictedQuestion?.criteria?.none, `${mode}-${windowCount}w:contradict-none`).toBeDefined();
          expect(Object.keys(contradictedQuestion?.criteria ?? {})).toHaveLength(9);
          for (const action of eightExecutedActions) {
            expect(contradictedQuestion?.criteria?.[action.id], `${mode}-${windowCount}w:contradict-${action.id}`).toBe(
              action.summary,
            );
          }
        } else {
          expect(Object.hasOwn(body.questions, 'complete_command'), `${mode}-${windowCount}w:no-complete`).toBe(false);
          expect(Object.hasOwn(body.questions, 'contradicted_action'), `${mode}-${windowCount}w:no-contradict`).toBe(false);
        }

        // Zero dropping of non-control choices: shared tab (within browser_do's 4,000-char goal schema bound) + explicit/trusted
        // web destinations stay intact in EVERY mode including real `voice_partial` for eligible short prompts, and navigation,
        // window controls, PC media, and pause_task stay intact in every mode (with zero v1 control duplication).
        const targetQuestionDef = body.questions.target as { readonly criteria: Record<string, string> };
        const targetCriteriaMap = targetQuestionDef.criteria;
        if (rawPrompt.length <= 4_000) {
          expect(targetCriteriaMap.browser_shared_page, `${mode}-${windowCount}w:shared-page`).toBeDefined();
        }
        if (opts.expectWebDestinations) {
          expect(
            Object.keys(targetCriteriaMap).filter((k) => k.startsWith('open_web_')).length,
            `${mode}-${windowCount}w:open-web`,
          ).toBeGreaterThanOrEqual(4);
        }
        expect(Object.values(targetCriteriaMap).some((desc) => desc.includes('"operation":"navigate"'))).toBe(true);
        expect(Object.values(targetCriteriaMap).some((desc) => desc.includes('"action":"play_pause"'))).toBe(true);
        expect(Object.values(targetCriteriaMap).some((desc) => desc.includes('"taskId":"task-alpha"'))).toBe(true);
        expect(Object.values(targetCriteriaMap).some((desc) => desc.includes('"operation":"control"'))).toBe(false);

        // Every choice question in the serialized payload respects the hard <= 255 provider schema ceiling.
        for (const [qKey, qDef] of Object.entries(body.questions)) {
          const rec = qDef as { readonly type?: unknown; readonly criteria?: Record<string, unknown> };
          if (rec.type === 'choice' && rec.criteria) {
            expect(Object.keys(rec.criteria).length, `${mode}-${windowCount}w:${qKey}`).toBeLessThanOrEqual(
              DECISION_CHOICE_MAX_OPTIONS,
            );
          }
        }

        const measured = measureDecisionRequest(body, 0);
        const diagnostics = computeRequestDiagnostics(body);
        const targetCriteria = Object.keys(targetCriteriaMap).length;
        return {
          utf8Bytes: measured.augmentedBytes,
          ownerTextChars: rawPrompt.length,
          ownerTextUtf8Bytes: Buffer.byteLength(rawPrompt, 'utf8'),
          totalRequestChars: diagnostics.totalRequestChars,
          largestSingleQuestionPromptChars: diagnostics.largestSingleQuestionPromptChars,
          diagnosticOnly: {
            total: diagnostics.totalDiagnostic,
            largestQuestion: diagnostics.largestQuestionDiagnostic,
          },
          questionCount: measured.questionCount,
          largestCriteria: measured.largestChoiceQuestionOptions,
          targetCriteria,
          totalChoices: measured.totalChoiceOptions,
          callCount,
        };
      };

      const shortOpts = { expectQuotedReplacePrefix: true, expectWebDestinations: true };
      const boundaryPureOpts = { expectQuotedReplacePrefix: false, expectWebDestinations: false };

      const chat5 = await recordMetrics(5, 'chat', promptWithUrls, shortOpts);
      const voicePartial5 = await recordMetrics(5, 'voice_partial', promptWithUrls, shortOpts);
      const voiceFinal5 = await recordMetrics(5, 'voice_final', promptWithUrls, shortOpts);
      const chat32 = await recordMetrics(32, 'chat', promptWithUrls, shortOpts);
      const voicePartial32 = await recordMetrics(32, 'voice_partial', promptWithUrls, shortOpts);
      const voiceFinal32 = await recordMetrics(32, 'voice_final', promptWithUrls, shortOpts);
      const voiceStreamFinal32 = await recordMetrics(32, 'voice_streaming_final', promptWithUrls, shortOpts);
      const chat32Multibyte16k = await recordMetrics(32, 'chat', largeMultibyte16kPrompt, shortOpts);
      const voiceFinal32Multibyte16k = await recordMetrics(32, 'voice_final', largeMultibyte16kPrompt, shortOpts);
      const voiceStreamFinal32Multibyte16k = await recordMetrics(
        32,
        'voice_streaming_final',
        largeMultibyte16kPrompt,
        shortOpts,
      );
      const chat32PureCjk20k = await recordMetrics(32, 'chat', pureCjk20kPrompt, boundaryPureOpts);
      const voicePartial32PureCjk20k = await recordMetrics(32, 'voice_partial', pureCjk20kPrompt, boundaryPureOpts);
      const voiceFinal32PureCjk20k = await recordMetrics(32, 'voice_final', pureCjk20kPrompt, boundaryPureOpts);
      const voiceStreamFinal32PureCjk20k = await recordMetrics(
        32,
        'voice_streaming_final',
        pureCjk20kPrompt,
        boundaryPureOpts,
      );
      const chat32PureEmoji20k = await recordMetrics(32, 'chat', pureEmoji20kPrompt, boundaryPureOpts);
      const voicePartial32PureEmoji20k = await recordMetrics(32, 'voice_partial', pureEmoji20kPrompt, boundaryPureOpts);
      const voiceFinal32PureEmoji20k = await recordMetrics(32, 'voice_final', pureEmoji20kPrompt, boundaryPureOpts);
      const voiceStreamFinal32PureEmoji20k = await recordMetrics(
        32,
        'voice_streaming_final',
        pureEmoji20kPrompt,
        boundaryPureOpts,
      );

      for (const [label, m] of [
        ['chat-5w', chat5],
        ['voice-partial-5w', voicePartial5],
        ['voice-final-5w', voiceFinal5],
        ['chat-32w', chat32],
        ['voice-partial-32w', voicePartial32],
        ['voice-final-32w', voiceFinal32],
        ['voice-stream-final-32w-8exec', voiceStreamFinal32],
        ['chat-32w-multibyte-16k', chat32Multibyte16k],
        ['voice-final-32w-multibyte-16k', voiceFinal32Multibyte16k],
        ['voice-stream-final-32w-multibyte-16k-8exec', voiceStreamFinal32Multibyte16k],
        ['chat-32w-pure-cjk-20k', chat32PureCjk20k],
        ['voice-partial-32w-pure-cjk-20k', voicePartial32PureCjk20k],
        ['voice-final-32w-pure-cjk-20k', voiceFinal32PureCjk20k],
        ['voice-stream-final-32w-pure-cjk-20k-8exec', voiceStreamFinal32PureCjk20k],
        ['chat-32w-pure-emoji-20k', chat32PureEmoji20k],
        ['voice-partial-32w-pure-emoji-20k', voicePartial32PureEmoji20k],
        ['voice-final-32w-pure-emoji-20k', voiceFinal32PureEmoji20k],
        ['voice-stream-final-32w-pure-emoji-20k-8exec', voiceStreamFinal32PureEmoji20k],
      ] as const) {
        // Assert strictly measurable wire properties (UTF-8 bytes, choice counts, question counts); never gate on token guesses.
        expect(m.callCount, label).toBe(1);
        expect(m.utf8Bytes, label).toBeLessThanOrEqual(WINDOWS_DECISION_MAX_REQUEST_BYTES);
        expect(m.largestCriteria, label).toBeLessThanOrEqual(DECISION_CHOICE_MAX_OPTIONS);
        expect(m.targetCriteria, label).toBeLessThanOrEqual(DECISION_CHOICE_MAX_OPTIONS);
        expect(m.questionCount, label).toBeGreaterThan(32);
        expect(m.diagnosticOnly.total.charsDiv4Diagnostic, label).toBeGreaterThan(0);
      }

      // Verify exact measurable UTF-16 & UTF-8 growth on 16K regression and true 20,000 UTF-16 pure CJK / emoji boundaries.
      expect(chat32Multibyte16k.ownerTextUtf8Bytes).toBeGreaterThan(chat32Multibyte16k.ownerTextChars * 1.8);
      expect(chat32Multibyte16k.utf8Bytes).toBeGreaterThan(chat32.utf8Bytes + 30_000);
      expect(voiceFinal32Multibyte16k.utf8Bytes).toBeGreaterThan(voiceFinal32.utf8Bytes + 30_000);
      expect(voiceStreamFinal32Multibyte16k.utf8Bytes).toBeGreaterThan(voiceFinal32Multibyte16k.utf8Bytes);

      for (const m of [chat32PureCjk20k, voicePartial32PureCjk20k, voiceFinal32PureCjk20k, voiceStreamFinal32PureCjk20k]) {
        expect(m.ownerTextChars).toBe(WINDOWS_OWNER_TEXT_MAX_CHARS);
        expect(m.ownerTextUtf8Bytes).toBe(60_000);
        expect(m.utf8Bytes).toBeGreaterThan(60_000);
        expect(m.utf8Bytes).toBeLessThanOrEqual(WINDOWS_DECISION_MAX_REQUEST_BYTES);
      }
      for (const m of [
        chat32PureEmoji20k,
        voicePartial32PureEmoji20k,
        voiceFinal32PureEmoji20k,
        voiceStreamFinal32PureEmoji20k,
      ]) {
        expect(m.ownerTextChars).toBe(WINDOWS_OWNER_TEXT_MAX_CHARS);
        expect(m.ownerTextUtf8Bytes).toBe(40_000);
        expect(m.utf8Bytes).toBeGreaterThan(40_000);
        expect(m.utf8Bytes).toBeLessThanOrEqual(WINDOWS_DECISION_MAX_REQUEST_BYTES);
      }

      // 32 windows genuinely exceeds 64 choices even after v2 control dedup, proving no arbitrary 64-choice cap or choice dropping.
      // Real #2553 non-streaming voice-final omits complete_command (same question count as chat); real voice-partial adds complete_command;
      // synthetic streaming voice-final with 8 executed actions adds both complete_command and 9-choice contradicted_action.
      expect(chat32.targetCriteria).toBeGreaterThan(64);
      expect(chat32.targetCriteria).toBeLessThanOrEqual(DECISION_CHOICE_MAX_OPTIONS);
      expect(voiceFinal32.questionCount).toBe(chat32.questionCount);
      expect(voicePartial32.questionCount).toBeGreaterThan(chat32.questionCount);
      expect(voiceStreamFinal32.questionCount).toBeGreaterThan(voicePartial32.questionCount);

      // A. HTTP 200 missing target is ambiguity (not transport failure): single attempt, refused/ambiguous, zero PI, zero commands.
      const failSnapshot = buildRealCombinedScreen(5);
      const failHarness = createTestHarness({ snapshot: failSnapshot });
      let piInvocations = 0;
      let decisionCalls = 0;
      const failClassifier = createJevReflexClassifier(
        async () => ({ provider: 'jev', endpoint: 'https://api.typesafe.ai/v1/systemone', model: 'jev-test', token: 'tok' }),
        async (_url, init) => {
          decisionCalls += 1;
          const body = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
          return new Response(
            JSON.stringify(makeNativeDecisionResponse(body, {
              target: choice('windows_command_missing', 0.99),
              whole_request: noul(0.99),
              win_app_route: choice('control', 0.99),
              win_app_control_action: choice('enable', 0.99),
              win_app_control_target: choice('none', 0.99),
            })),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      );
      const makeReflexReq = (h: ReturnType<typeof createTestHarness>): FastifyRequest =>
        Object.assign(Object.create(h.request), {
          log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          routeOptions: { url: '/chat' },
          server: Object.assign(Object.create(h.request.server), {
            jarvisActivityHub: { publish: vi.fn() },
            systemHealthDiagnostics: { record: vi.fn() },
          }),
        }) as FastifyRequest;
      const failRequest = makeReflexReq(failHarness);
      const failAction = await windowsTurn.run(failHarness.origin, () =>
        runReflexTurn(
          failRequest,
          failClassifier,
          'Turn on nonexistent widget',
          'msg-fail-1',
          new AbortController().signal,
          { source: 'chat', budgetMs: 5_000, turnEnding: true, turnId: 'turn-fail-1' },
        ),
      );
      if (!failAction) piInvocations += 1;
      expect(decisionCalls).toBe(1);
      expect(piInvocations).toBe(0);
      expect(failAction).not.toBeNull();
      expect(failAction?.outcome).toBe('refused');
      expect(failAction?.terminalStatus).toBe('ambiguous');
      expect(failHarness.sentCommands).toHaveLength(0);

      // B. Real transport failures, provider context/token rejections on true 20,000 UTF-16 CJK/emoji turns,
      //    and malformed provider responses on eligible v2 turns: strictly 1 provider attempt, 0 retries,
      //    0 PI invocations, 0 dispatched commands, explicit terminal error outcome.
      const providerErrorCases: ReadonlyArray<{
        readonly label: string;
        readonly prompt: string;
        readonly channel: 'chat' | 'voice_final';
        readonly respond: () => Promise<Response>;
      }> = [
        {
          label: 'transport network rejection',
          prompt: 'Turn on Workspace control 01',
          channel: 'chat',
          respond: async () => {
            throw new Error('ECONNRESET upstream socket closed');
          },
        },
        {
          label: 'transport HTTP 503',
          prompt: 'Turn on Workspace control 01',
          channel: 'chat',
          respond: async () => new Response('upstream unavailable', { status: 503 }),
        },
        {
          label: 'provider HTTP 400 context-length rejection on 20k pure CJK chat',
          prompt: pureCjk20kPrompt,
          channel: 'chat',
          respond: async () =>
            new Response(JSON.stringify({ error: { code: 'context_length_exceeded', message: 'token limit exceeded' } }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            }),
        },
        {
          label: 'provider HTTP 413 payload-too-large rejection on 20k pure emoji voice final',
          prompt: pureEmoji20kPrompt,
          channel: 'voice_final',
          respond: async () => new Response('payload too large', { status: 413 }),
        },
        {
          label: 'provider HTTP 422 token-limit rejection on 20k pure CJK voice final',
          prompt: pureCjk20kPrompt,
          channel: 'voice_final',
          respond: async () =>
            new Response(JSON.stringify({ error: 'prompt exceeds model context window' }), {
              status: 422,
              headers: { 'content-type': 'application/json' },
            }),
        },
        {
          label: 'malformed non-JSON body',
          prompt: 'Turn on Workspace control 01',
          channel: 'chat',
          respond: async () => new Response('not-json{', { status: 200, headers: { 'content-type': 'application/json' } }),
        },
        {
          label: 'malformed JSON answers shape',
          prompt: 'Turn on Workspace control 01',
          channel: 'chat',
          respond: async () =>
            new Response(JSON.stringify({ answers: 'not-an-object' }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
        },
      ];
      for (const tc of providerErrorCases) {
        const errHarness = createTestHarness({ snapshot: failSnapshot });
        let attempts = 0;
        let piCalls = 0;
        let sentText: string | undefined;
        const errClassifier = createJevReflexClassifier(
          async () => ({ provider: 'jev', endpoint: 'https://api.typesafe.ai/v1/systemone', model: 'jev-test', token: 'tok' }),
          async (_url, init) => {
            attempts += 1;
            const sentBody = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
            sentText = (sentBody.state as { text?: string }).text;
            return tc.respond();
          },
        );
        if (tc.channel === 'chat') {
          const errAction = await windowsTurn.run(errHarness.origin, () =>
            runReflexTurn(
              makeReflexReq(errHarness),
              errClassifier,
              tc.prompt,
              `msg-err-${tc.label}`,
              new AbortController().signal,
              { source: 'chat', budgetMs: 5_000, rawText: tc.prompt, turnEnding: true, turnId: `turn-err-${tc.label}` },
            ),
          );
          if (!errAction || errAction.safeConversationOnly) piCalls += 1;
          expect(errAction, tc.label).not.toBeNull();
          expect(errAction?.outcome, tc.label).toBe('refused');
          expect(errAction?.safeConversationOnly, tc.label).toBe(true);
          expect(errAction?.reply, tc.label).toBeUndefined();
        } else {
          const voiceOutcome = await startWindowsVoiceFastPath(
            makeReflexReq(errHarness),
            errClassifier,
            tc.prompt,
            `msg-err-${tc.label}`,
            errHarness.origin,
            new AbortController().signal,
            { mode: 'final', turnId: `turn-err-${tc.label}` },
          );
          if (!voiceOutcome.reply) piCalls += 1;
          expect(voiceOutcome.reply, tc.label).toBeUndefined();
          expect(voiceOutcome.safeConversationOnly, tc.label).toBe(true);
        }
        expect(attempts, tc.label).toBe(1);
        expect(sentText, tc.label).toBe(tc.prompt);
        expect(piCalls, tc.label).toBe(1);
        expect(errHarness.sentCommands, tc.label).toHaveLength(0);
      }
    });

    it('Item 4b: stays <= 255 choices per Choice on full 32-window + 40-visible + 10-recent busy screens across Chat and Voice and deduplicates cleanly across factored multi-question base requests without dropping targets', async () => {
      const busyTargets: WorkspaceControlEntry[] = Array.from({ length: 40 }, (_, i) => ({
        ref: `vis_${String(i + 1).padStart(2, '0')}`,
        label: `Visible Control ${String(i + 1).padStart(2, '0')}`,
        actions: i === 0
          ? ['open', 'select', 'resume', 'enable', 'disable']
          : i === 1
            ? ['open', 'select', 'resume', 'append', 'replace', 'save']
            : i < 8
              ? ['open', 'select', 'resume', 'grow', 'shrink', 'move-before', 'move-after', 'save']
              : ['open', 'select', 'resume', 'activate'],
        ...(i === 0 ? { checked: false } : {}),
      }));
      const busyRecent: WorkspaceControlEntry[] = Array.from({ length: 10 }, (_, i) => ({
        ref: `rec_${String(i + 1).padStart(2, '0')}`,
        label: `Recent Item ${String(i + 1).padStart(2, '0')}`,
        actions: ['open', 'select', 'resume'],
      }));
      const busyWindows: WorkspaceSnapshot['windows'] = Array.from({ length: 32 }, (_, i) => ({
        viewId: `win-${String(i + 1).padStart(2, '0')}`,
        title: `Busy Window ${i + 1}`,
        state: i % 3 === 0 ? 'minimised' : 'open',
        front: i === 0,
        ...(i === 0 ? { selection: 'Draft review item' } : {}),
      }));
      const busySnapshot: WorkspaceSnapshot = {
        contextPanelOpen: true,
        view: { page: 'notes' },
        device: { kind: 'desktop' },
        windows: busyWindows,
        controlContext: {
          version: 2,
          revision: 'rev-busy-32-40-10',
          surface: 'notes',
          targets: busyTargets,
          recent: busyRecent,
          showData: [...fullShowDataCapabilities],
        },
      };
      expect(isWorkspaceSnapshot(busySnapshot)).toBe(true);

      const busyPrompt = 'Open dr.dk or D R dot D K, or enable Visible Control 01';
      const busyWebDestinations = listWindowsWebDestinations(busyPrompt);
      const busyTools: readonly RegisteredTool[] = [
        { ...workspaceCommandTool, moduleId: 'core' },
        {
          name: 'browser_do',
          moduleId: 'browser',
          description: 'Control shared browser tab or open website',
          inputSchema: { type: 'object', properties: { goal: { type: 'string' }, url: { type: 'string' } } },
          reflexSafe: true,
          execute: async () => ({ ok: true }),
        },
      ];

      // Raw v1 base target list on this exact busy screen exceeds 300 choices before v2 deduplication.
      const rawBaseTargets = createReflexTargets(
        busyTools,
        [],
        busyPrompt,
        busySnapshot,
        undefined,
        { windows: true, sharedTab: true, webDestinations: busyWebDestinations, turnEnding: true },
      );
      const expectedNonControlBaseChoices = rawBaseTargets
        .filter((t) => !(t.tool.name === 'workspace_command' && t.arguments.operation === 'control'))
        .map((t) => t.choice);
      const v1ControlBaseTargets = rawBaseTargets.filter(
        (t) => t.tool.name === 'workspace_command' && t.arguments.operation === 'control',
      );
      expect(rawBaseTargets.length).toBeGreaterThan(300);
      expect(v1ControlBaseTargets).toHaveLength(150);

      // 1. Actual merged Chat and Voice requests through createJevReflexClassifier: single Decision call,
      //    every Choice <= 255, all 150 duplicate v1 controls deduplicated, zero non-control targets dropped.
      for (const mode of ['chat', 'voice_final'] as const) {
        const harness = createTestHarness({ snapshot: busySnapshot });
        let capturedBody: ReflexDecisionRequestShape | undefined;
        let decisionCalls = 0;
        const classifier = createJevReflexClassifier(
          async () => ({ provider: 'jev', endpoint: 'https://api.typesafe.ai/v1/systemone', model: 'jev-test', token: 'tok' }),
          async (_url, init) => {
            decisionCalls += 1;
            capturedBody = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
            return new Response(
              JSON.stringify(makeNativeDecisionResponse(capturedBody, {
                win_app_route: choice('control', 0.99),
                win_app_control_action: choice('enable', 0.99),
                win_app_control_target: choice('t_0', 0.99),
              })),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
        );
        const v2Context: WindowsV2ReflexContext = {
          request: harness.request,
          channel: mode === 'chat' ? 'chat' : 'voice',
          ...(mode === 'voice_final' ? { voiceMode: 'final' as const } : {}),
          turnId: `busy-${mode}`,
          origin: harness.origin,
          rawText: busyPrompt,
        };
        const classification = await windowsTurn.run(harness.origin, () =>
          classifier.classify(busyPrompt, rawBaseTargets, new AbortController().signal, {
            ...(mode === 'voice_final' ? { final: true } : {}),
            windows: { surface: harness.origin.surface, sharedTab: true },
            windowsV2: v2Context,
          }),
        );
        expect(decisionCalls, mode).toBe(1);
        expect(capturedBody, mode).toBeDefined();
        const busyState = capturedBody!.state as Record<string, unknown>;
        const busyWinApp = busyState[WINDOWS_APP_DECISION_STATE_KEY] as {
          readonly channel?: unknown;
          readonly surface?: unknown;
        };
        expect(busyWinApp?.channel, `${mode}:channel`).toBe(mode === 'chat' ? 'chat' : 'voice');
        expect(busyWinApp?.surface, `${mode}:surface`).toBe('notes');
        expect(busyState.windows_surface, `${mode}:windows_surface`).toBe('desktop');
        expect(busyState.windows_tab_shared, `${mode}:sharedTab`).toBe(true);
        const windowsV2Meta = classification && 'windowsV2' in classification ? classification.windowsV2 : undefined;
        expect(windowsV2Meta?.prepared.status, mode).toBe('eligible');
        const metrics = windowsV2Meta?.metrics;
        expect(metrics?.deduplicatedV1ControlTargets, mode).toBe(150);
        expect(metrics?.augmentedBytes, mode).toBeLessThan(DEFAULT_WINDOWS_APP_DECISION_MAX_REQUEST_BYTES);

        const perQuestionCounts: Record<string, number> = {};
        for (const [qKey, qVal] of Object.entries(capturedBody!.questions)) {
          if (typeof qVal === 'object' && qVal !== null && (qVal as { type?: unknown }).type === 'choice') {
            const count = Object.keys((qVal as { criteria: Record<string, string> }).criteria).length;
            perQuestionCounts[qKey] = count;
            expect(count, `${mode}:${qKey}`).toBeLessThanOrEqual(DECISION_CHOICE_MAX_OPTIONS);
          }
        }
        const mergedTargetCriteria = (capturedBody!.questions.target as { criteria: Record<string, string> }).criteria;
        for (const nonControlChoice of expectedNonControlBaseChoices) {
          expect(Object.hasOwn(mergedTargetCriteria, nonControlChoice), `${mode}:kept:${nonControlChoice}`).toBe(true);
        }
        for (const dupControl of v1ControlBaseTargets) {
          expect(Object.hasOwn(mergedTargetCriteria, dupControl.choice), `${mode}:dedup:${dupControl.choice}`).toBe(false);
        }
        // All 40 visible + 10 recent controls remain represented without loss in win_app_control_target
        // (+ none, ambiguous, unlisted = 53).
        expect(perQuestionCounts.win_app_control_target, mode).toBe(53);
        const controlTargetCriteria = (capturedBody!.questions.win_app_control_target as { criteria: Record<string, string> }).criteria;
        expect(Object.hasOwn(controlTargetCriteria, 'none'), `${mode}:none`).toBe(true);
        expect(Object.hasOwn(controlTargetCriteria, 'ambiguous'), `${mode}:ambiguous`).toBe(true);
        expect(Object.hasOwn(controlTargetCriteria, 'unlisted'), `${mode}:unlisted`).toBe(true);
      }

      // 2. Forthcoming #2553 factored multi-question base selection (each base Choice <= 255):
      //    deduplicates v1 control entries across factored questions, omits emptied control question,
      //    preserves every non-control target, scopes terminal choices, and stays <= 255 per Choice.
      const windowCriteria: Record<string, string> = { none: 'No window action.' };
      const controlCriteria: Record<string, string> = {};
      const otherCriteria: Record<string, string> = {
        none: 'No app action.',
        windows_command_missing: 'Missing window or browser destination.',
        windows_command_ambiguous: 'Ambiguous window or browser command.',
        windows_command_unsupported: 'Unsupported window or browser command.',
      };
      for (const t of rawBaseTargets) {
        if (t.tool.name === 'workspace_command' && t.arguments.operation === 'control') {
          controlCriteria[t.choice] = t.description ?? t.choice;
        } else if (t.tool.name === 'workspace_command' && typeof t.arguments.viewId === 'string') {
          windowCriteria[t.choice] = t.description ?? t.choice;
        } else {
          otherCriteria[t.choice] = t.description ?? t.choice;
        }
      }
      expect(Object.keys(windowCriteria).length).toBeLessThanOrEqual(DECISION_CHOICE_MAX_OPTIONS);
      expect(Object.keys(controlCriteria).length).toBe(150);
      expect(Object.keys(otherCriteria).length).toBeLessThanOrEqual(DECISION_CHOICE_MAX_OPTIONS);

      const factoredBaseRequest: ReflexDecisionRequestShape = {
        model: 'jev-test',
        state: { text: busyPrompt, surface: 'desktop' },
        questions: {
          addressed: { type: 'noul', instructions: 'Is the message addressed to Jarvis?' },
          intent: { type: 'choice', criteria: { action: 'Action', question: 'Question', other: 'Other' } },
          target: {
            type: 'choice',
            instructions: 'Choose one exact route category for Dan\'s request. For a Jarvis Windows app or internal browser command, choose the matching Windows category (group_windows, group_controls, or group_app), or if it cannot match cleanly choose windows_command_missing, windows_command_ambiguous, or windows_command_unsupported instead of main_agent.',
            criteria: {
              main_agent: 'Other',
              group_windows: 'Window management',
              group_controls: 'Screen controls',
              group_app: 'Navigation, panel, browser, or tools',
            },
          },
          target_windows: {
            type: 'choice',
            instructions: 'Pick a window management action.',
            criteria: windowCriteria,
          },
          target_controls: {
            type: 'choice',
            instructions: 'Pick a v1 screen control action.',
            criteria: { none: 'None', ...controlCriteria },
          },
          target_app: {
            type: 'choice',
            instructions: 'Pick navigation, panel, browser, tool, or terminal status.',
            criteria: otherCriteria,
          },
          whole_request: { type: 'noul', instructions: 'Is this a single standalone command?' },
          needs_confirmation: { type: 'noul', instructions: 'Does this need confirmation?' },
        },
      };

      const factoredHarness = createTestHarness({ snapshot: busySnapshot });
      const preparedFactored = windowsTurn.run(factoredHarness.origin, () =>
        prepareWindowsAppDecisionRequest(factoredHarness.request, factoredBaseRequest, {
          text: busyPrompt,
          channel: 'chat',
          turnId: 'busy-factored-1',
          origin: factoredHarness.origin,
          baseTargets: rawBaseTargets,
        }),
      );
      expect(preparedFactored.status).toBe('eligible');
      if (preparedFactored.status !== 'eligible') return;
      expect(preparedFactored.metrics.deduplicatedV1ControlTargets).toBe(150);
      expect(preparedFactored.metrics.largestChoiceQuestionOptions).toBeLessThanOrEqual(DECISION_CHOICE_MAX_OPTIONS);
      expect(preparedFactored.metrics.augmentedBytes).toBeLessThan(DEFAULT_WINDOWS_APP_DECISION_MAX_REQUEST_BYTES);
      // Emptied v1-only `#2553` `target_controls` is omitted cleanly; every window & app target is preserved.
      expect(Object.hasOwn(preparedFactored.request.questions, 'target_controls')).toBe(false);
      const routerCriteria = (preparedFactored.request.questions.target as { criteria: Record<string, string> }).criteria;
      expect(Object.hasOwn(routerCriteria, 'group_controls')).toBe(false);
      expect(Object.hasOwn(routerCriteria, 'group_windows')).toBe(true);
      expect(Object.hasOwn(routerCriteria, 'group_app')).toBe(true);
      const keptWindows = preparedFactored.request.questions.target_windows as { instructions: string; criteria: Record<string, string> };
      const keptApp = preparedFactored.request.questions.target_app as { instructions: string; criteria: Record<string, string> };
      expect(Object.keys(keptWindows.criteria)).toEqual(Object.keys(windowCriteria));
      expect(keptWindows.instructions).toBe('Pick a window management action.');
      expect(Object.keys(keptApp.criteria)).toEqual(Object.keys(otherCriteria));
      expect(keptApp.criteria.windows_command_missing).toContain('windows_app');
      expect(keptApp.instructions).toContain('windows_app');
      expect(keptApp.instructions).toContain('choose `none` here');
      expect(keptApp.instructions).not.toContain('main_agent');
      expect(preparedFactored.deduplicatedBaseTargets?.map((t) => t.choice)).toEqual(expectedNonControlBaseChoices);
    });

    it('Item 5: aligns outgoing base target/whole_request instructions with v2, prioritizes valid v2 over base windows_command_missing, preserves browser/navigation/PC choices, and sends zero private context without an active turn even when options.origin is provided', async () => {
      const secretSelection = 'PRIVATE_ABSENT_TURN_SECRET_7721';
      const snapshot: WorkspaceSnapshot = {
        ...makeRichV2Snapshot({ revision: 'rev-dedup', targetCount: 6, recentCount: 2, includeDraftWindow: false }),
        windows: [
          { viewId: 'win-1', title: 'Private Notes', state: 'open', front: true, selection: secretSelection },
        ],
      };
      const prompt = 'Turn on Focus mode or open https://docs.example.com/guide';
      const webDestinations = listWindowsWebDestinations(prompt);
      const tools: readonly RegisteredTool[] = [
        { ...workspaceCommandTool, moduleId: 'core' },
        {
          name: 'browser_do',
          moduleId: 'browser',
          description: 'Control shared internal browser or open allowed web URL',
          inputSchema: { type: 'object', properties: { goal: { type: 'string' }, url: { type: 'string' } } },
          reflexSafe: true,
          execute: async () => ({ ok: true, applied: true }),
        },
        {
          name: 'pc_media',
          moduleId: 'pc',
          description: 'Control media playback',
          inputSchema: { type: 'object', properties: { action: { type: 'string' } } },
          reflexSafe: true,
          execute: async () => ({ ok: true, applied: true }),
        },
      ];
      const targets = createReflexTargets(tools, [], prompt, snapshot, undefined, {
        windows: true,
        health: true,
        sharedTab: true,
        webDestinations,
        turnEnding: true,
      });

      // A. Real outgoing request inspection + combined precedence (base says windows_command_missing, v2 decodes valid enable).
      const harness = createTestHarness({ snapshot });
      let outgoingBody: ReflexDecisionRequestShape | undefined;
      const classifier = createJevReflexClassifier(
        async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
        async (_url, init) => {
          outgoingBody = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
          return new Response(
            JSON.stringify(makeNativeDecisionResponse(outgoingBody, {
              target: choice('windows_command_missing', 0.99),
              whole_request: noul(0.99),
              win_app_route: choice('control', 0.99),
              win_app_control_action: choice('enable', 0.99),
              win_app_control_target: choice('t_0', 0.99),
            })),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      );

      const item5AV2Context: WindowsV2ReflexContext = {
        request: harness.request,
        channel: 'chat',
        turnId: 'turn-item-5-a',
        origin: harness.origin,
        rawText: prompt,
      };
      const classified = await windowsTurn.run(harness.origin, () =>
        classifier.classify(prompt, targets, new AbortController().signal, {
          windows: { surface: harness.origin.surface, sharedTab: true },
          windowsV2: item5AV2Context,
        }),
      );

      expect(outgoingBody).toBeDefined();
      const outgoingState = outgoingBody!.state as Record<string, unknown>;
      const outgoingWinApp = outgoingState[WINDOWS_APP_DECISION_STATE_KEY] as {
        readonly channel?: unknown;
        readonly surface?: unknown;
      };
      expect(outgoingWinApp?.channel).toBe('chat');
      expect(outgoingWinApp?.surface).toBe('home');
      expect(outgoingState.windows_surface).toBe('desktop');
      expect(outgoingState.windows_tab_shared).toBe(true);
      const targetQuestion = outgoingBody!.questions.target as {
        readonly instructions: string;
        readonly criteria: Record<string, string>;
      };
      const wholeRequestQuestion = outgoingBody!.questions.whole_request as { readonly instructions: string } | undefined;
      // Outgoing instructions cleanly scope base questions & terminal choices to remaining window/panel/navigation/browser commands
      // using self-contained `windows_app` wording with ZERO `win_app_*` question-ID references and ZERO duplicate/contradictory suffixes.
      expect(targetQuestion.instructions).toContain('windows_app');
      expect(targetQuestion.instructions).toContain('choose `main_agent` here for them instead of `windows_command_missing`');
      for (const terminalKey of ['windows_command_missing', 'windows_command_ambiguous', 'windows_command_unsupported'] as const) {
        const desc = targetQuestion.criteria[terminalKey] ?? '';
        expect(desc, terminalKey).toContain('do not pick this for screen controls or guided data/note requests advertised in `windows_app` (choose `main_agent` instead)');
        expect(desc.match(/advertised in `windows_app`/gu)?.length, terminalKey).toBe(1);
      }
      expect(wholeRequestQuestion?.instructions).toContain('covered by `windows_app`');
      for (const [qKey, qDef] of Object.entries(outgoingBody!.questions)) {
        const serializedQ = JSON.stringify(qDef);
        expect(serializedQ, qKey).not.toContain('win_app_*');
      }
      // Duplicate v1 control choices are removed, while browser, navigation, window, and PC media choices remain intact.
      expect(Object.values(targetQuestion.criteria).some((desc) => desc.includes('"operation":"control"'))).toBe(false);
      expect(targetQuestion.criteria.browser_shared_page).toBeDefined();
      expect(Object.keys(targetQuestion.criteria).some((k) => k.startsWith('open_web_'))).toBe(true);
      expect(Object.values(targetQuestion.criteria).some((desc) => desc.includes('"operation":"navigate"'))).toBe(true);
      expect(Object.values(targetQuestion.criteria).some((desc) => desc.includes('"action":"play_pause"'))).toBe(true);

      // Combined precedence: valid v2 command wins over base target=windows_command_missing!
      expect(classified && 'windowsV2' in classified && classified.windowsV2 !== undefined).toBe(true);
      const execRequest = Object.assign(Object.create(harness.request), {
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        routeOptions: { url: '/chat' },
        server: Object.assign(Object.create(harness.request.server), {
          jarvisActivityHub: { publish: vi.fn() },
          systemHealthDiagnostics: { record: vi.fn() },
        }),
      }) as FastifyRequest;
      const executed = await windowsTurn.run(harness.origin, () =>
        executeReflexAction(
          classified as Exclude<typeof classified, null | { failure: unknown }>,
          execRequest,
          'msg-dedup-1',
          new AbortController().signal,
        ),
      );
      expect(executed?.outcome).toBe('ok');
      expect(harness.sentCommands).toHaveLength(1);
      expect(harness.sentCommands[0]).toMatchObject({ operation: 'control', action: 'enable' });

      // B. Preserved browser/navigation/PC choices and independent questions work end-to-end through execution when v2 chooses noncommand.
      const navTarget = targets.find((t) => t.arguments.operation === 'navigate');
      const navChoice = navTarget?.choice;
      expect(navChoice).toBeDefined();
      const nonCommandHarness = createTestHarness({ snapshot });
      let navCapturedBody: ReflexDecisionRequestShape | undefined;
      const navClassifier = createJevReflexClassifier(
        async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
        async (_url, init) => {
          navCapturedBody = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
          return new Response(
            JSON.stringify(makeNativeDecisionResponse(navCapturedBody, {
              target: choice(navChoice!, 0.99),
              whole_request: noul(0.99),
              win_app_route: choice('noncommand', 0.99),
            })),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      );
      const item5BV2Context: WindowsV2ReflexContext = {
        request: nonCommandHarness.request,
        channel: 'chat',
        turnId: 'turn-item-5-b',
        origin: nonCommandHarness.origin,
        rawText: 'Go to Calendar',
      };
      const navClassified = await windowsTurn.run(nonCommandHarness.origin, () =>
        navClassifier.classify('Go to Calendar', targets, new AbortController().signal, {
          windows: { surface: nonCommandHarness.origin.surface, sharedTab: true },
          windowsV2: item5BV2Context,
        }),
      );
      expect(navCapturedBody).toBeDefined();
      const navState = navCapturedBody!.state as Record<string, unknown>;
      const navWinApp = navState[WINDOWS_APP_DECISION_STATE_KEY] as { readonly channel?: unknown; readonly surface?: unknown };
      expect(navWinApp?.channel).toBe('chat');
      expect(navWinApp?.surface).toBe('home');
      expect(navState.windows_surface).toBe('desktop');
      expect(navState.windows_tab_shared).toBe(true);
      expect(navClassified && 'target' in navClassified && navClassified.target?.choice).toBe(navChoice);

      const navExecRequest = Object.assign(Object.create(nonCommandHarness.request), {
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        routeOptions: { url: '/chat' },
        compileValidationSchema: () => () => true,
        server: Object.assign(Object.create(nonCommandHarness.request.server), {
          jarvisActivityHub: { publish: vi.fn() },
          systemHealthDiagnostics: { record: vi.fn() },
        }),
      }) as FastifyRequest;
      const navExecuted = await windowsTurn.run(nonCommandHarness.origin, () =>
        executeReflexAction(
          navClassified as Exclude<typeof navClassified, null | { failure: unknown }>,
          navExecRequest,
          'msg-dedup-nav-1',
          new AbortController().signal,
        ),
      );
      expect(navExecuted?.outcome).toBe('ok');
      expect(nonCommandHarness.sentCommands).toHaveLength(1);
      expect(nonCommandHarness.sentCommands[0]).toMatchObject({
        operation: 'navigate',
        page: navTarget!.arguments.page,
      });

      // C. Absent active turn MUST NOT send any private screen context or win_app_* questions to Decision, EVEN when options.origin is passed explicitly.
      const absentTurnHarness = createTestHarness({ snapshot });
      const directPrep = prepareWindowsAppDecisionRequest(
        absentTurnHarness.request,
        makeBaseDecisionRequest('Replace that with hello'),
        { text: 'Replace that with hello', origin: absentTurnHarness.origin },
      );
      expect(directPrep).toMatchObject({ status: 'ineligible', reason: 'missing_origin' });

      let absentTurnBody: ReflexDecisionRequestShape | undefined;
      const absentTurnClassifier = createJevReflexClassifier(
        async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
        async (_url, init) => {
          absentTurnBody = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
          return new Response(
            JSON.stringify(makeNativeDecisionResponse(absentTurnBody, { target: choice('main_agent', 0.99) })),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      );
      // Deliberately run OUTSIDE windowsTurn.run(...) while still supplying windowsV2.origin!
      await absentTurnClassifier.classify('Replace that with hello', targets, new AbortController().signal, {
        windows: { surface: absentTurnHarness.origin.surface, sharedTab: true },
        windowsV2: {
          request: absentTurnHarness.request,
          channel: 'chat',
          turnId: 'turn-item-5-c',
          origin: absentTurnHarness.origin,
          rawText: 'Replace that with hello',
        },
      });
      expect(absentTurnBody).toBeDefined();
      expect(Object.hasOwn(absentTurnBody!.state, WINDOWS_APP_DECISION_STATE_KEY)).toBe(false);
      expect(Object.keys(absentTurnBody!.questions).some((k) => k.startsWith(WINDOWS_APP_DECISION_QUESTION_PREFIX))).toBe(false);
      expect(JSON.stringify(absentTurnBody)).not.toContain(secretSelection);
    });

    it('stops ambiguous quoted measurements, missing-closer/incomplete replacements, and clipped tok_47 before lookup, dispatch, save, retry, or PI fallback while keeping Replace "10" with "-5", trailing-whitespace/bracket edits before punctuation, exact Unicode measurements, literal quote content, and valid titles working across Chat and Voice without leaking internal metadata (d300fa7ef..96e4ebb16)', async () => {
      const pad45 = Array.from({ length: 45 }, (_, i) => `p${i + 1}`).join(' ');
      const pad44 = Array.from({ length: 44 }, (_, i) => `p${i + 1}`).join(' ');
      const draftSnapshot = (): WorkspaceSnapshot => ({
        ...makeRichV2Snapshot({ revision: 'rev-d300', includeDraftWindow: true }),
        windows: [
          { viewId: 'notes_editor', title: 'Reply draft to Alex', state: 'open', front: true, selection: 'selected_target' },
        ],
      });
      const makeReflexRequest = (
        harness: ReturnType<typeof createTestHarness>,
        source: 'chat' | 'voice-final' = 'chat',
      ): FastifyRequest =>
        Object.assign(Object.create(harness.request), {
          log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          routeOptions: { url: source === 'chat' ? '/chat' : '/voice' },
          server: Object.assign(Object.create(harness.request.server), {
            jarvisActivityHub: { publish: vi.fn() },
            systemHealthDiagnostics: { record: vi.fn() },
          }),
        }) as FastifyRequest;
      const reflexChannels = ['chat', 'voice-final'] as const;

      // 1a. Ambiguous quoted measurement in control (`replace`) stops through runReflexTurn (Chat + Voice) before lookup, dispatch, save, retry, or PI fallback.
      for (const source of reflexChannels) {
        const text = 'Replace "10" with 12" private_monitor_secret';
        const harness = createTestHarness({ snapshot: draftSnapshot() });
        let decisionCalls = 0;
        const classifier = createJevReflexClassifier(
          async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
          async (_url, init) => {
            decisionCalls += 1;
            const body = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
            return new Response(
              JSON.stringify(makeNativeDecisionResponse(body, {
                ...(source === 'voice-final' ? { complete_command: noul(0.99) } : {}),
                target: choice('windows_command_missing', 0.99),
                whole_request: noul(0.99),
                win_app_route: choice('control', 0.99),
                win_app_control_target: choice('t_1', 0.99),
                win_app_control_action: choice('replace', 0.99),
                win_app_text_span: choice('none', 0.99),
                win_app_match_source: choice('snapshot_selection', 0.99),
                win_app_explicit_save: noul(0.05),
              })),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
        );
        const action = await windowsTurn.run(harness.origin, () =>
          runReflexTurn(
            makeReflexRequest(harness, source),
            classifier,
            text,
            `msg-d300-ambig-ctrl-${source}`,
            new AbortController().signal,
            { source, budgetMs: 5_000, turnEnding: true, turnId: `turn-d300-ambig-ctrl-${source}`, rawText: text },
          ),
        );
        expect(decisionCalls, source).toBe(1);
        expect(action, source).not.toBeNull();
        expect(action, source).toMatchObject({
          tool: 'windows_command',
          outcome: 'refused',
          terminalStatus: 'ambiguous',
          arguments: expect.objectContaining({ redacted: true, status: 'refused', reason: 'ambiguous_quoted_text' }),
          result: expect.objectContaining({
            redacted: true,
            status: 'refused',
            reason: 'ambiguous_quoted_text',
            dispatched: false,
          }),
        });
        expect(harness.toolCalls, source).toHaveLength(0);
        expect(harness.injectCalls, source).toHaveLength(0);
        expect(harness.sentCommands, source).toHaveLength(0);
        const serialized = JSON.stringify(action);
        expect(serialized, source).not.toContain('private_monitor_secret');
        expect(serialized, source).not.toContain('10"');
        expect(serialized, source).not.toContain('12"');
      }

      // 1b. Ambiguous quoted measurement in note title (`show-data`) stops before /notes lookup, dispatch, retry, or PI fallback.
      {
        const text = 'Open note "10" with 12" private_title_secret';
        const harness = createTestHarness({ snapshot: draftSnapshot() });
        const result = await windowsTurn.run(harness.origin, () =>
          runWindowsAppDecisionTurn(
            harness.request,
            makeBaseDecisionRequest(text),
            async (req) =>
              makeNativeDecisionResponse(req, {
                win_app_route: choice('show_data', 0.99),
                win_app_data_topic: choice('note', 0.99),
                win_app_data_mode: choice('view', 0.99),
                win_app_note_mode: choice('title_span', 0.99),
                win_app_note_title_start: choice('tok_2', 0.99),
                win_app_note_title_end: choice('tok_5', 0.99),
              }),
            new AbortController().signal,
            { text, timeZone: OWNER_ZONE, channel: 'chat', turnId: 'turn-d300-ambig-note' },
          ),
        );
        expect(result.decisionCalls).toBe(1);
        expect(result.outcome).toMatchObject({
          kind: 'error',
          code: 'ambiguous',
          reason: 'ambiguous_quoted_text',
          terminal: true,
          retryable: false,
          fallbackToPi: false,
          dispatchState: 'not_sent',
          dispatched: false,
        });
        expect(harness.injectCalls).toHaveLength(0);
        expect(harness.toolCalls).toHaveLength(0);
        expect(harness.sentCommands).toHaveLength(0);
        if (result.outcome.kind === 'error') {
          expect(result.outcome.message).not.toContain('private_title_secret');
          expect(result.outcome.message).not.toContain('10"');
          expect(result.outcome.message).not.toContain('12"');
        }
      }

      // 2a. Clipped tok_47 with trailing punctuation (`append`) stops through runReflexTurn (Chat + Voice) before lookup, dispatch, save, retry, or PI fallback.
      for (const source of reflexChannels) {
        const text = `Append ${pad45} status PrivateDone!`;
        const harness = createTestHarness({ snapshot: draftSnapshot() });
        let decisionCalls = 0;
        const classifier = createJevReflexClassifier(
          async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
          async (_url, init) => {
            decisionCalls += 1;
            const body = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
            return new Response(
              JSON.stringify(makeNativeDecisionResponse(body, {
                ...(source === 'voice-final' ? { complete_command: noul(0.99) } : {}),
                target: choice('windows_command_missing', 0.99),
                whole_request: noul(0.99),
                win_app_route: choice('control', 0.99),
                win_app_control_target: choice('t_1', 0.99),
                win_app_control_action: choice('append', 0.99),
                win_app_text_span: choice('token_range', 0.99),
                win_app_text_start: choice('tok_46', 0.99),
                win_app_text_end: choice('tok_47', 0.99),
                win_app_explicit_save: noul(0.05),
              })),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
        );
        const action = await windowsTurn.run(harness.origin, () =>
          runReflexTurn(
            makeReflexRequest(harness, source),
            classifier,
            text,
            `msg-d300-tok47-punct-${source}`,
            new AbortController().signal,
            { source, budgetMs: 5_000, turnEnding: true, turnId: `turn-d300-tok47-punct-${source}`, rawText: text },
          ),
        );
        expect(decisionCalls, source).toBe(1);
        expect(action, source).not.toBeNull();
        expect(action, source).toMatchObject({
          tool: 'windows_command',
          outcome: 'refused',
          terminalStatus: 'unsupported',
          arguments: expect.objectContaining({ redacted: true, status: 'refused', reason: 'text_span_exceeds_bound' }),
          result: expect.objectContaining({
            redacted: true,
            status: 'refused',
            reason: 'text_span_exceeds_bound',
            dispatched: false,
          }),
        });
        expect(harness.toolCalls, source).toHaveLength(0);
        expect(harness.injectCalls, source).toHaveLength(0);
        expect(harness.sentCommands, source).toHaveLength(0);
        const serialized = JSON.stringify(action);
        expect(serialized, source).not.toContain('PrivateDone');
        expect(serialized, source).not.toContain('p45');
      }

      // 2b. Clipped tok_47 with multiline continuation (`show-data` note title) stops before /notes lookup, dispatch, retry, or PI fallback.
      {
        const text = `Open ${pad45} line1_a PrivateLine1End\nprivate_line2_secret`;
        const harness = createTestHarness({ snapshot: draftSnapshot() });
        const result = await windowsTurn.run(harness.origin, () =>
          runWindowsAppDecisionTurn(
            harness.request,
            makeBaseDecisionRequest(text),
            async (req) =>
              makeNativeDecisionResponse(req, {
                win_app_route: choice('show_data', 0.99),
                win_app_data_topic: choice('note', 0.99),
                win_app_data_mode: choice('view', 0.99),
                win_app_note_mode: choice('title_span', 0.99),
                win_app_note_title_start: choice('tok_46', 0.99),
                win_app_note_title_end: choice('tok_47', 0.99),
              }),
            new AbortController().signal,
            { text, timeZone: OWNER_ZONE, channel: 'chat', turnId: 'turn-d300-tok47-multiline' },
          ),
        );
        expect(result.decisionCalls).toBe(1);
        expect(result.outcome).toMatchObject({
          kind: 'error',
          code: 'unsupported',
          reason: 'text_span_exceeds_bound',
          terminal: true,
          retryable: false,
          fallbackToPi: false,
          dispatchState: 'not_sent',
          dispatched: false,
        });
        expect(harness.injectCalls).toHaveLength(0);
        expect(harness.toolCalls).toHaveLength(0);
        expect(harness.sentCommands).toHaveLength(0);
        if (result.outcome.kind === 'error') {
          expect(result.outcome.message).not.toContain('PrivateLine1End');
          expect(result.outcome.message).not.toContain('private_line2_secret');
          expect(result.outcome.message).not.toContain('p45');
        }
      }

      // 3a. Exact complete unambiguous quoted measurement in control `append` still dispatches verbatim without saving.
      {
        const text = 'Append "Buy 10" monitor" to draft';
        const harness = createTestHarness({ snapshot: draftSnapshot() });
        const result = await windowsTurn.run(harness.origin, () =>
          runWindowsAppDecisionTurn(
            harness.request,
            makeBaseDecisionRequest(text),
            async (req) =>
              makeNativeDecisionResponse(req, {
                win_app_route: choice('control', 0.99),
                win_app_control_target: choice('t_1', 0.99),
                win_app_control_action: choice('append', 0.99),
                win_app_text_span: choice('quote_0', 0.99),
                win_app_explicit_save: noul(0.05),
              }),
            new AbortController().signal,
            { text, timeZone: OWNER_ZONE, channel: 'chat', turnId: 'turn-d300-valid-quote' },
          ),
        );
        expect(result.outcome.kind).toBe('control_applied');
        expect(harness.sentCommands).toHaveLength(1);
        expect(harness.sentCommands[0]).toMatchObject({
          operation: 'control',
          ref: 'draft_body',
          action: 'append',
          text: 'Buy 10" monitor',
        });
      }

      // 3b. Exact complete multiline block (`block_0`) past tok_47 still dispatches verbatim.
      {
        const text = `Append ${pad45} hdr\r\nLine one\r\n€50`;
        const harness = createTestHarness({ snapshot: draftSnapshot() });
        const result = await windowsTurn.run(harness.origin, () =>
          runWindowsAppDecisionTurn(
            harness.request,
            makeBaseDecisionRequest(text),
            async (req) =>
              makeNativeDecisionResponse(req, {
                win_app_route: choice('control', 0.99),
                win_app_control_target: choice('t_1', 0.99),
                win_app_control_action: choice('append', 0.99),
                win_app_text_span: choice('block_0', 0.99),
                win_app_explicit_save: noul(0.05),
              }),
            new AbortController().signal,
            { text, timeZone: OWNER_ZONE, channel: 'chat', turnId: 'turn-d300-valid-block' },
          ),
        );
        expect(result.outcome.kind).toBe('control_applied');
        expect(harness.sentCommands).toHaveLength(1);
        expect(harness.sentCommands[0]).toMatchObject({
          operation: 'control',
          ref: 'draft_body',
          action: 'append',
          text: 'Line one\r\n€50',
        });
      }

      // 3c. Valid unambiguous quoted note title with embedded measurement and exact 48-token boundary note title both resolve and dispatch.
      {
        const text = 'Open note "10" monitor specs"';
        const harness = createTestHarness({
          snapshot: draftSnapshot(),
          notesSearchResult: {
            hasMore: false,
            notes: [
              { path: 'Personal/monitor-specs.md', title: '10" monitor specs', updatedAt: '2026-04-19T10:00:00.000Z' },
            ],
          },
        });
        const result = await windowsTurn.run(harness.origin, () =>
          runWindowsAppDecisionTurn(
            harness.request,
            makeBaseDecisionRequest(text),
            async (req) =>
              makeNativeDecisionResponse(req, {
                win_app_route: choice('show_data', 0.99),
                win_app_data_topic: choice('note', 0.99),
                win_app_data_mode: choice('view', 0.99),
                win_app_note_mode: choice('quote_0', 0.99),
              }),
            new AbortController().signal,
            { text, timeZone: OWNER_ZONE, channel: 'chat', turnId: 'turn-d300-valid-note-quote' },
          ),
        );
        expect(result.outcome.kind).toBe('show_data_applied');
        expect(harness.injectCalls).toHaveLength(1);
        expect(harness.sentCommands).toHaveLength(1);
        expect(harness.sentCommands[0]).toMatchObject({
          operation: 'show-data',
          topic: 'note',
          notePath: 'Personal/monitor-specs.md',
        });
      }

      {
        const text = `Open ${pad44} Q4 Goals?   `;
        const harness = createTestHarness({
          snapshot: draftSnapshot(),
          notesSearchResult: {
            hasMore: false,
            notes: [
              { path: 'Personal/q4-goals.md', title: 'Q4 Goals?', updatedAt: '2026-04-19T10:00:00.000Z' },
            ],
          },
        });
        const result = await windowsTurn.run(harness.origin, () =>
          runWindowsAppDecisionTurn(
            harness.request,
            makeBaseDecisionRequest(text),
            async (req) =>
              makeNativeDecisionResponse(req, {
                win_app_route: choice('show_data', 0.99),
                win_app_data_topic: choice('note', 0.99),
                win_app_data_mode: choice('view', 0.99),
                win_app_note_mode: choice('title_span', 0.99),
                win_app_note_title_start: choice('tok_45', 0.99),
                win_app_note_title_end: choice('tok_47', 0.99),
              }),
            new AbortController().signal,
            { text, timeZone: OWNER_ZONE, channel: 'chat', turnId: 'turn-d300-valid-exact48-note' },
          ),
        );
        expect(result.outcome.kind).toBe('show_data_applied');
        expect(harness.injectCalls).toHaveLength(1);
        expect(harness.sentCommands).toHaveLength(1);
        expect(harness.sentCommands[0]).toMatchObject({
          operation: 'show-data',
          topic: 'note',
          notePath: 'Personal/q4-goals.md',
        });
      }

      const allowedOwnerSpansKeys = new Set([
        'spans',
        'tokens',
        'tokens_truncated',
        'quotes_ambiguous',
        'quotes_truncated',
        'blocks_truncated',
        'tails_truncated',
      ]);
      const forbiddenInternalMetadataKeys = [
        'quoteScanSteps',
        'quote_scan_steps',
        'scanSteps',
        'firstTopLevelStraightQuoteOffset',
        'first_top_level_straight_quote_offset',
        'quotedAmbiguous',
        'quotedTruncated',
        'blocksTruncated',
        'tailsTruncated',
        'tokensTruncated',
        'totalTokens',
        'hasOpenerAmbiguousInchSpan',
        'has_opener_ambiguous_inch_span',
        'nonStraightQuotePairs',
        'non_straight_quote_pairs',
      ] as const;
      const assertNoInternalOwnerSpanMetadata = (body: ReflexDecisionRequestShape | undefined, label: string): void => {
        expect(body, `${label}:capturedBody`).toBeDefined();
        const serialized = JSON.stringify(body);
        for (const forbidden of forbiddenInternalMetadataKeys) {
          expect(serialized, `${label}:no-${forbidden}`).not.toContain(forbidden);
        }
        const winApp = (body!.state as { readonly windows_app?: { readonly owner_spans?: Record<string, unknown> } })
          .windows_app;
        expect(winApp?.owner_spans, `${label}:owner_spans`).toBeDefined();
        for (const key of Object.keys(winApp!.owner_spans!)) {
          expect(allowedOwnerSpansKeys.has(key), `${label}:unexpected-owner_spans-key:${key}`).toBe(true);
        }
      };

      // 3d. Valid negative-number quote pair `Replace "10" with "-5"` dispatches verbatim in both Chat and Voice without implicit Save (12584898 + 32eccf809).
      for (const source of reflexChannels) {
        const text = 'Replace "10" with "-5"';
        const harness = createTestHarness({ snapshot: draftSnapshot() });
        let decisionCalls = 0;
        let capturedBody: ReflexDecisionRequestShape | undefined;
        const classifier = createJevReflexClassifier(
          async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
          async (_url, init) => {
            decisionCalls += 1;
            const body = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
            capturedBody = body;
            return new Response(
              JSON.stringify(makeNativeDecisionResponse(body, {
                ...(source === 'voice-final' ? { complete_command: noul(0.99) } : {}),
                target: choice('windows_command_missing', 0.99),
                whole_request: noul(0.99),
                win_app_route: choice('control', 0.99),
                win_app_control_target: choice('t_1', 0.99),
                win_app_control_action: choice('replace', 0.99),
                win_app_match_source: choice('quote_0', 0.99),
                win_app_text_span: choice('quote_1', 0.99),
                win_app_explicit_save: noul(0.05),
              })),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
        );
        const action = await windowsTurn.run(harness.origin, () =>
          runReflexTurn(
            makeReflexRequest(harness, source),
            classifier,
            text,
            `msg-12584898-neg-replace-${source}`,
            new AbortController().signal,
            { source, budgetMs: 5_000, turnEnding: true, turnId: `turn-12584898-neg-replace-${source}`, rawText: text },
          ),
        );
        expect(decisionCalls, source).toBe(1);
        assertNoInternalOwnerSpanMetadata(capturedBody, `neg-replace:${source}`);
        expect(action, source).not.toBeNull();
        expect(action, source).toMatchObject({
          tool: 'workspace_command',
          outcome: 'ok',
        });
        expect(harness.toolCalls, source).toHaveLength(0);
        expect(harness.injectCalls, source).toHaveLength(0);
        expect(harness.sentCommands, source).toHaveLength(1);
        expect(harness.sentCommands[0], source).toMatchObject({
          operation: 'control',
          ref: 'draft_body',
          action: 'replace',
          match: '10',
          text: '-5',
        });
        expect(
          harness.sentCommands.some((cmd) => cmd.operation === 'control' && cmd.action === 'save'),
          `${source}:no-implicit-save`,
        ).toBe(false);
      }

      // 3e. Valid literal quotation mark as exact content (`Append: Use " for inches` via clean colon tail and ``Append `"` `` via quote_0) dispatches verbatim in both Chat and Voice without implicit Save (12584898).
      const literalQuoteCases: Array<{
        readonly label: string;
        readonly text: string;
        readonly spanChoice: 'tail_0' | 'quote_0';
        readonly expectedText: string;
      }> = [
        {
          label: 'colon-tail-literal-quote',
          text: 'Append: Use " for inches',
          spanChoice: 'tail_0',
          expectedText: 'Use " for inches',
        },
        {
          label: 'backtick-lone-quote',
          text: 'Append `"`',
          spanChoice: 'quote_0',
          expectedText: '"',
        },
      ];
      for (const tc of literalQuoteCases) {
        for (const source of reflexChannels) {
          const harness = createTestHarness({ snapshot: draftSnapshot() });
          let decisionCalls = 0;
          const classifier = createJevReflexClassifier(
            async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
            async (_url, init) => {
              decisionCalls += 1;
              const body = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
              return new Response(
                JSON.stringify(makeNativeDecisionResponse(body, {
                  ...(source === 'voice-final' ? { complete_command: noul(0.99) } : {}),
                  target: choice('windows_command_missing', 0.99),
                  whole_request: noul(0.99),
                  win_app_route: choice('control', 0.99),
                  win_app_control_target: choice('t_1', 0.99),
                  win_app_control_action: choice('append', 0.99),
                  win_app_text_span: choice(tc.spanChoice, 0.99),
                  win_app_explicit_save: noul(0.05),
                })),
                { status: 200, headers: { 'content-type': 'application/json' } },
              );
            },
          );
          const action = await windowsTurn.run(harness.origin, () =>
            runReflexTurn(
              makeReflexRequest(harness, source),
              classifier,
              tc.text,
              `msg-12584898-${tc.label}-${source}`,
              new AbortController().signal,
              {
                source,
                budgetMs: 5_000,
                turnEnding: true,
                turnId: `turn-12584898-${tc.label}-${source}`,
                rawText: tc.text,
              },
            ),
          );
          expect(decisionCalls, `${tc.label}:${source}`).toBe(1);
          expect(action, `${tc.label}:${source}`).not.toBeNull();
          expect(action, `${tc.label}:${source}`).toMatchObject({
            tool: 'workspace_command',
            outcome: 'ok',
          });
          expect(harness.toolCalls, `${tc.label}:${source}`).toHaveLength(0);
          expect(harness.injectCalls, `${tc.label}:${source}`).toHaveLength(0);
          expect(harness.sentCommands, `${tc.label}:${source}`).toHaveLength(1);
          expect(harness.sentCommands[0], `${tc.label}:${source}`).toMatchObject({
            operation: 'control',
            ref: 'draft_body',
            action: 'append',
            text: tc.expectedText,
          });
          expect(
            harness.sentCommands.some((cmd) => cmd.operation === 'control' && cmd.action === 'save'),
            `${tc.label}:${source}:no-implicit-save`,
          ).toBe(false);
        }
      }

      // 3f. Exact trailing-whitespace and bracket edits before ASCII and CJK punctuation dispatch verbatim across Chat and Voice with zero implicit save and zero internal metadata in outbound Decision (32eccf809).
      const trailingPunctuationCases: Array<
        | {
            readonly label: string;
            readonly action: 'append';
            readonly text: string;
            readonly expectedText: string;
          }
        | {
            readonly label: string;
            readonly action: 'replace';
            readonly text: string;
            readonly expectedMatch: string;
            readonly expectedText: string;
          }
      > = [
        { label: 'append-space-period', action: 'append', text: 'Append "TODO: ".', expectedText: 'TODO: ' },
        { label: 'append-open-paren-period', action: 'append', text: 'Append "(".', expectedText: '(' },
        { label: 'append-space-cjk-period', action: 'append', text: 'Append "TODO: "。', expectedText: 'TODO: ' },
        {
          label: 'replace-space-period',
          action: 'replace',
          text: 'Replace "TODO: " with "DONE: ".',
          expectedMatch: 'TODO: ',
          expectedText: 'DONE: ',
        },
        {
          label: 'replace-brackets-comma',
          action: 'replace',
          text: 'Replace "(", "["',
          expectedMatch: '(',
          expectedText: '[',
        },
      ];
      for (const tc of trailingPunctuationCases) {
        for (const source of reflexChannels) {
          const harness = createTestHarness({ snapshot: draftSnapshot() });
          let decisionCalls = 0;
          let capturedBody: ReflexDecisionRequestShape | undefined;
          const classifier = createJevReflexClassifier(
            async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
            async (_url, init) => {
              decisionCalls += 1;
              const body = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
              capturedBody = body;
              return new Response(
                JSON.stringify(
                  makeNativeDecisionResponse(body, {
                    ...(source === 'voice-final' ? { complete_command: noul(0.99) } : {}),
                    target: choice('windows_command_missing', 0.99),
                    whole_request: noul(0.99),
                    win_app_route: choice('control', 0.99),
                    win_app_control_target: choice('t_1', 0.99),
                    win_app_control_action: choice(tc.action, 0.99),
                    ...(tc.action === 'replace'
                      ? {
                          win_app_match_source: choice('quote_0', 0.99),
                          win_app_text_span: choice('quote_1', 0.99),
                        }
                      : {
                          win_app_text_span: choice('quote_0', 0.99),
                        }),
                    win_app_explicit_save: noul(0.05),
                  }),
                ),
                { status: 200, headers: { 'content-type': 'application/json' } },
              );
            },
          );
          const action = await windowsTurn.run(harness.origin, () =>
            runReflexTurn(
              makeReflexRequest(harness, source),
              classifier,
              tc.text,
              `msg-32eccf809-${tc.label}-${source}`,
              new AbortController().signal,
              {
                source,
                budgetMs: 5_000,
                turnEnding: true,
                turnId: `turn-32eccf809-${tc.label}-${source}`,
                rawText: tc.text,
              },
            ),
          );
          expect(decisionCalls, `${tc.label}:${source}`).toBe(1);
          assertNoInternalOwnerSpanMetadata(capturedBody, `${tc.label}:${source}`);
          expect(action, `${tc.label}:${source}`).toMatchObject({
            tool: 'workspace_command',
            outcome: 'ok',
          });
          expect(harness.toolCalls, `${tc.label}:${source}`).toHaveLength(0);
          expect(harness.injectCalls, `${tc.label}:${source}`).toHaveLength(0);
          expect(harness.sentCommands, `${tc.label}:${source}`).toHaveLength(1);
          expect(harness.sentCommands[0], `${tc.label}:${source}`).toMatchObject(
            tc.action === 'replace'
              ? {
                  operation: 'control',
                  ref: 'draft_body',
                  action: 'replace',
                  match: tc.expectedMatch,
                  text: tc.expectedText,
                }
              : {
                  operation: 'control',
                  ref: 'draft_body',
                  action: 'append',
                  text: tc.expectedText,
                },
          );
          expect(
            harness.sentCommands.some((cmd) => cmd.operation === 'control' && cmd.action === 'save'),
            `${tc.label}:${source}:no-implicit-save`,
          ).toBe(false);
        }
      }

      // 3g. Missing-closer three-quote negative replacement (`Replace "10" with "-5`) refuses with `ambiguous_quoted_text`
      //     (even if Decision attempts token-range bypass) with ZERO action, ZERO save, ZERO lookup, ZERO PI fallback,
      //     and ZERO internal metadata (`quoteScanSteps`, etc.) in outbound Decision across Chat and Voice (32eccf809).
      {
        const missingCloserText = 'Replace "10" with "-5';
        for (const source of reflexChannels) {
          const harness = createTestHarness({ snapshot: draftSnapshot() });
          let decisionCalls = 0;
          let capturedBody: ReflexDecisionRequestShape | undefined;
          const classifier = createJevReflexClassifier(
            async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
            async (_url, init) => {
              decisionCalls += 1;
              const body = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
              capturedBody = body;
              return new Response(
                JSON.stringify(
                  makeNativeDecisionResponse(body, {
                    ...(source === 'voice-final' ? { complete_command: noul(0.99) } : {}),
                    target: choice('windows_command_missing', 0.99),
                    whole_request: noul(0.99),
                    win_app_route: choice('control', 0.99),
                    win_app_control_target: choice('t_1', 0.99),
                    win_app_control_action: choice('replace', 0.99),
                    // Attempt token bypass on unclosed 3-quote input — must still fail closed.
                    win_app_match_source: choice('owner_span', 0.99),
                    win_app_match_start: choice('tok_1', 0.99),
                    win_app_match_end: choice('tok_1', 0.99),
                    win_app_text_span: choice('token_range', 0.99),
                    win_app_text_start: choice('tok_3', 0.99),
                    win_app_text_end: choice('tok_3', 0.99),
                    win_app_explicit_save: noul(0.05),
                  }),
                ),
                { status: 200, headers: { 'content-type': 'application/json' } },
              );
            },
          );
          const action = await windowsTurn.run(harness.origin, () =>
            runReflexTurn(
              makeReflexRequest(harness, source),
              classifier,
              missingCloserText,
              `msg-32eccf809-missing-closer-${source}`,
              new AbortController().signal,
              {
                source,
                budgetMs: 5_000,
                turnEnding: true,
                turnId: `turn-32eccf809-missing-closer-${source}`,
                rawText: missingCloserText,
              },
            ),
          );
          expect(decisionCalls, `missing-closer:${source}`).toBe(1);
          assertNoInternalOwnerSpanMetadata(capturedBody, `missing-closer:${source}`);
          const ownerSpansOut = (
            capturedBody!.state as { readonly windows_app?: { readonly owner_spans?: { readonly quotes_ambiguous?: boolean } } }
          ).windows_app?.owner_spans;
          expect(ownerSpansOut?.quotes_ambiguous, `missing-closer:${source}:quotes_ambiguous`).toBe(true);
          expect(action, `missing-closer:${source}`).not.toBeNull();
          expect(action, `missing-closer:${source}`).toMatchObject({
            tool: 'windows_command',
            outcome: 'refused',
            terminalStatus: 'ambiguous',
            arguments: expect.objectContaining({ redacted: true, status: 'refused', reason: 'ambiguous_quoted_text' }),
          });
          expect(harness.toolCalls, `missing-closer:${source}`).toHaveLength(0);
          expect(harness.injectCalls, `missing-closer:${source}`).toHaveLength(0);
          expect(harness.sentCommands, `missing-closer:${source}`).toHaveLength(0);
        }

        // Direct adapter check confirming `fallbackToPi: false`, `terminal: true`, `retryable: false`, `dispatchState: 'not_sent'`.
        const directHarness = createTestHarness({ snapshot: draftSnapshot() });
        let directCapturedReq: ReflexDecisionRequestShape | undefined;
        const directResult = await windowsTurn.run(directHarness.origin, () =>
          runWindowsAppDecisionTurn(
            directHarness.request,
            makeBaseDecisionRequest(missingCloserText),
            async (req) => {
              directCapturedReq = req;
              return makeNativeDecisionResponse(req, {
                win_app_route: choice('control', 0.99),
                win_app_control_target: choice('t_1', 0.99),
                win_app_control_action: choice('replace', 0.99),
                win_app_match_source: choice('owner_span', 0.99),
                win_app_match_start: choice('tok_1', 0.99),
                win_app_match_end: choice('tok_1', 0.99),
                win_app_text_span: choice('token_range', 0.99),
                win_app_text_start: choice('tok_3', 0.99),
                win_app_text_end: choice('tok_3', 0.99),
                win_app_explicit_save: noul(0.05),
              });
            },
            new AbortController().signal,
            { text: missingCloserText, timeZone: OWNER_ZONE, channel: 'chat', turnId: 'turn-32eccf809-missing-closer-direct' },
          ),
        );
        expect(directResult.decisionCalls).toBe(1);
        assertNoInternalOwnerSpanMetadata(directCapturedReq, 'missing-closer:direct');
        expect(directResult.outcome).toMatchObject({
          kind: 'error',
          code: 'ambiguous',
          reason: 'ambiguous_quoted_text',
          terminal: true,
          retryable: false,
          fallbackToPi: false,
          dispatchState: 'not_sent',
          dispatched: false,
        });
        expect(directHarness.toolCalls).toHaveLength(0);
        expect(directHarness.injectCalls).toHaveLength(0);
        expect(directHarness.sentCommands).toHaveLength(0);
      }

      // 3h. Incomplete replacements (EOF, ASCII arrow `->`, variation-selector emoji `➡️`) refuse as `ambiguous_quoted_text`
      //     with zero action/save/lookup/PI fallback while exact quoted measurements (closing-bracket, CJK, NFD) dispatch
      //     verbatim across Chat and Voice with zero implicit Save and zero internal metadata (0d238c826..96e4ebb16).
      const incompleteReplaceCases: readonly { readonly label: string; readonly text: string }[] = [
        { label: 'incomplete-eof', text: 'Replace "10" with "' },
        { label: 'incomplete-ascii-arrow', text: 'Replace "10"->"-5' },
        { label: 'incomplete-emoji-arrow', text: 'Replace "10"➡️"-5' },
      ];
      for (const tc of incompleteReplaceCases) {
        for (const source of reflexChannels) {
          const harness = createTestHarness({ snapshot: draftSnapshot() });
          let decisionCalls = 0;
          let capturedBody: ReflexDecisionRequestShape | undefined;
          const classifier = createJevReflexClassifier(
            async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
            async (_url, init) => {
              decisionCalls += 1;
              const body = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
              capturedBody = body;
              return new Response(
                JSON.stringify(
                  makeNativeDecisionResponse(body, {
                    ...(source === 'voice-final' ? { complete_command: noul(0.99) } : {}),
                    target: choice('windows_command_missing', 0.99),
                    whole_request: noul(0.99),
                    win_app_route: choice('control', 0.99),
                    win_app_control_target: choice('t_1', 0.99),
                    win_app_control_action: choice('replace', 0.99),
                    win_app_match_source: choice('owner_span', 0.99),
                    win_app_match_start: choice('tok_1', 0.99),
                    win_app_match_end: choice('tok_1', 0.99),
                    win_app_text_span: choice('token_range', 0.99),
                    win_app_text_start: choice('tok_1', 0.99),
                    win_app_text_end: choice('tok_1', 0.99),
                    win_app_explicit_save: noul(0.05),
                  }),
                ),
                { status: 200, headers: { 'content-type': 'application/json' } },
              );
            },
          );
          const action = await windowsTurn.run(harness.origin, () =>
            runReflexTurn(
              makeReflexRequest(harness, source),
              classifier,
              tc.text,
              `msg-0d238c826-${tc.label}-${source}`,
              new AbortController().signal,
              {
                source,
                budgetMs: 5_000,
                turnEnding: true,
                turnId: `turn-0d238c826-${tc.label}-${source}`,
                rawText: tc.text,
              },
            ),
          );
          expect(decisionCalls, `${tc.label}:${source}`).toBe(1);
          assertNoInternalOwnerSpanMetadata(capturedBody, `${tc.label}:${source}`);
          const ownerSpansOut = (
            capturedBody!.state as { readonly windows_app?: { readonly owner_spans?: { readonly quotes_ambiguous?: boolean } } }
          ).windows_app?.owner_spans;
          expect(ownerSpansOut?.quotes_ambiguous, `${tc.label}:${source}:quotes_ambiguous`).toBe(true);
          expect(action, `${tc.label}:${source}`).toMatchObject({
            tool: 'windows_command',
            outcome: 'refused',
            terminalStatus: 'ambiguous',
            arguments: expect.objectContaining({ redacted: true, status: 'refused', reason: 'ambiguous_quoted_text' }),
          });
          expect(harness.toolCalls, `${tc.label}:${source}`).toHaveLength(0);
          expect(harness.injectCalls, `${tc.label}:${source}`).toHaveLength(0);
          expect(harness.sentCommands, `${tc.label}:${source}`).toHaveLength(0);
        }
      }

      const exactUnicodeMeasurementCases: readonly {
        readonly label: string;
        readonly text: string;
        readonly expectedText: string;
      }[] = [
        { label: 'exact-measurement-closing-bracket', text: 'Append "10" (wide)".', expectedText: '10" (wide)' },
        { label: 'exact-measurement-cjk', text: 'メモに"10"幅"を追加', expectedText: '10"幅' },
        { label: 'exact-measurement-nfd', text: 'Append "10" cafe\u0301"', expectedText: '10" cafe\u0301' },
      ];
      for (const tc of exactUnicodeMeasurementCases) {
        for (const source of reflexChannels) {
          const harness = createTestHarness({ snapshot: draftSnapshot() });
          let decisionCalls = 0;
          let capturedBody: ReflexDecisionRequestShape | undefined;
          const classifier = createJevReflexClassifier(
            async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
            async (_url, init) => {
              decisionCalls += 1;
              const body = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
              capturedBody = body;
              return new Response(
                JSON.stringify(
                  makeNativeDecisionResponse(body, {
                    ...(source === 'voice-final' ? { complete_command: noul(0.99) } : {}),
                    target: choice('windows_command_missing', 0.99),
                    whole_request: noul(0.99),
                    win_app_route: choice('control', 0.99),
                    win_app_control_target: choice('t_1', 0.99),
                    win_app_control_action: choice('append', 0.99),
                    win_app_text_span: choice('quote_0', 0.99),
                    win_app_explicit_save: noul(0.05),
                  }),
                ),
                { status: 200, headers: { 'content-type': 'application/json' } },
              );
            },
          );
          const action = await windowsTurn.run(harness.origin, () =>
            runReflexTurn(
              makeReflexRequest(harness, source),
              classifier,
              tc.text,
              `msg-0d238c826-${tc.label}-${source}`,
              new AbortController().signal,
              {
                source,
                budgetMs: 5_000,
                turnEnding: true,
                turnId: `turn-0d238c826-${tc.label}-${source}`,
                rawText: tc.text,
              },
            ),
          );
          expect(decisionCalls, `${tc.label}:${source}`).toBe(1);
          assertNoInternalOwnerSpanMetadata(capturedBody, `${tc.label}:${source}`);
          expect(action, `${tc.label}:${source}`).toMatchObject({
            tool: 'workspace_command',
            outcome: 'ok',
          });
          expect(harness.toolCalls, `${tc.label}:${source}`).toHaveLength(0);
          expect(harness.injectCalls, `${tc.label}:${source}`).toHaveLength(0);
          expect(harness.sentCommands, `${tc.label}:${source}`).toHaveLength(1);
          expect(harness.sentCommands[0], `${tc.label}:${source}`).toMatchObject({
            operation: 'control',
            ref: 'draft_body',
            action: 'append',
            text: tc.expectedText,
          });
          expect(
            harness.sentCommands.some((cmd) => cmd.operation === 'control' && cmd.action === 'save'),
            `${tc.label}:${source}:no-implicit-save`,
          ).toBe(false);
        }
      }

      // 3i. Combined Chat + Voice end-to-end check for planner 90c3acca3:
      //     (a) multiline block/tail quote crossing and opener-ambiguous incomplete replacements stop terminally
      //         with zero action, zero Save (even when explicit save is answered yes), zero lookup, and zero PI retry;
      //     (b) valid measurement sentences keep exact trailing punctuation across Chat and Voice.
      const quoteCrossingAndIncompleteCases: readonly {
        readonly label: string;
        readonly text: string;
        readonly expectedTerminalStatus: 'ambiguous' | 'unsupported';
        readonly expectedReason: 'ambiguous_quoted_text' | 'compound_edit_and_save';
        readonly answers: (body: ReflexDecisionRequestShape) => Record<string, ReturnType<typeof choice> | ReturnType<typeof noul>>;
      }[] = [
        {
          label: 'multiline-block-lf-quote-crossing',
          text: 'Append \'old "a\nb\' and "new',
          expectedTerminalStatus: 'ambiguous',
          expectedReason: 'ambiguous_quoted_text',
          answers: () => ({
            target: choice('windows_command_missing', 0.99),
            whole_request: noul(0.99),
            win_app_route: choice('control', 0.99),
            win_app_control_target: choice('t_1', 0.99),
            win_app_control_action: choice('append', 0.99),
            win_app_text_span: choice('block_0', 0.99),
            win_app_explicit_save: noul(0.05),
          }),
        },
        {
          label: 'multiline-block-lf-quote-crossing-explicit-save',
          text: 'Append \'old "a\nb\' and "new',
          expectedTerminalStatus: 'unsupported',
          expectedReason: 'compound_edit_and_save',
          answers: () => ({
            target: choice('windows_command_missing', 0.99),
            whole_request: noul(0.99),
            win_app_route: choice('control', 0.99),
            win_app_control_target: choice('t_1', 0.99),
            win_app_control_action: choice('append', 0.99),
            win_app_text_span: choice('block_0', 0.99),
            win_app_explicit_save: noul(0.99),
          }),
        },
        {
          label: 'multiline-block-crlf-quote-crossing',
          text: 'Append \'old "a\r\nb\' and "new',
          expectedTerminalStatus: 'ambiguous',
          expectedReason: 'ambiguous_quoted_text',
          answers: () => ({
            target: choice('windows_command_missing', 0.99),
            whole_request: noul(0.99),
            win_app_route: choice('control', 0.99),
            win_app_control_target: choice('t_1', 0.99),
            win_app_control_action: choice('append', 0.99),
            win_app_text_span: choice('block_0', 0.99),
            win_app_explicit_save: noul(0.05),
          }),
        },
        {
          label: 'tail-quote-crossing',
          text: 'Append 「old: b」 and "new',
          expectedTerminalStatus: 'ambiguous',
          expectedReason: 'ambiguous_quoted_text',
          answers: () => ({
            target: choice('windows_command_missing', 0.99),
            whole_request: noul(0.99),
            win_app_route: choice('control', 0.99),
            win_app_control_target: choice('t_1', 0.99),
            win_app_control_action: choice('append', 0.99),
            win_app_text_span: choice('tail_0', 0.99),
            win_app_explicit_save: noul(0.05),
          }),
        },
        {
          label: 'opener-ambiguous-cjk-incomplete-replace',
          text: 'メモの"10"を"明日の12',
          expectedTerminalStatus: 'ambiguous',
          expectedReason: 'ambiguous_quoted_text',
          answers: (body) => {
            const tokens =
              (
                body.state as {
                  readonly windows_app?: { readonly owner_spans?: { readonly tokens?: readonly { readonly id: string }[] } };
                }
              ).windows_app?.owner_spans?.tokens ?? [];
            const lastTok = tokens[tokens.length - 1]?.id ?? 'tok_0';
            return {
              target: choice('windows_command_missing', 0.99),
              whole_request: noul(0.99),
              win_app_route: choice('control', 0.99),
              win_app_control_target: choice('t_1', 0.99),
              win_app_control_action: choice('replace', 0.99),
              win_app_match_source: choice('quote_0', 0.99),
              win_app_text_span: choice('token_range', 0.99),
              win_app_text_start: choice(lastTok, 0.99),
              win_app_text_end: choice(lastTok, 0.99),
              win_app_explicit_save: noul(0.05),
            };
          },
        },
      ];
      for (const tc of quoteCrossingAndIncompleteCases) {
        for (const source of reflexChannels) {
          const harness = createTestHarness({ snapshot: draftSnapshot() });
          let decisionCalls = 0;
          let capturedBody: ReflexDecisionRequestShape | undefined;
          const classifier = createJevReflexClassifier(
            async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
            async (_url, init) => {
              decisionCalls += 1;
              const body = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
              capturedBody = body;
              return new Response(
                JSON.stringify(makeNativeDecisionResponse(body, tc.answers(body))),
                { status: 200, headers: { 'content-type': 'application/json' } },
              );
            },
          );
          const action = await windowsTurn.run(harness.origin, () =>
            runReflexTurn(
              makeReflexRequest(harness, source),
              classifier,
              tc.text,
              `msg-90c3acca3-${tc.label}-${source}`,
              new AbortController().signal,
              {
                source,
                budgetMs: 5_000,
                turnEnding: true,
                turnId: `turn-90c3acca3-${tc.label}-${source}`,
                rawText: tc.text,
              },
            ),
          );
          expect(decisionCalls, `${tc.label}:${source}`).toBe(1);
          assertNoInternalOwnerSpanMetadata(capturedBody, `${tc.label}:${source}`);
          expect(action, `${tc.label}:${source}`).toMatchObject({
            tool: 'windows_command',
            outcome: 'refused',
            terminalStatus: tc.expectedTerminalStatus,
            arguments: expect.objectContaining({ redacted: true, status: 'refused', reason: tc.expectedReason }),
          });
          expect(harness.toolCalls, `${tc.label}:${source}`).toHaveLength(0);
          expect(harness.injectCalls, `${tc.label}:${source}`).toHaveLength(0);
          expect(harness.sentCommands, `${tc.label}:${source}`).toHaveLength(0);
        }
      }

      const measurementSentenceCases: readonly {
        readonly label: string;
        readonly text: string;
        readonly action: 'append' | 'replace';
        readonly expectedText: string;
        readonly expectedMatch?: string;
      }[] = [
        {
          label: 'measurement-sentence-period',
          text: 'Append "The screen is 27" wide."',
          action: 'append',
          expectedText: 'The screen is 27" wide.',
        },
        {
          label: 'measurement-sentence-question',
          text: 'Append "Need 27" screen?"',
          action: 'append',
          expectedText: 'Need 27" screen?',
        },
        {
          label: 'measurement-sentence-replace-periods',
          text: 'Replace "Old 10" screen." with "New 27" screen."',
          action: 'replace',
          expectedMatch: 'Old 10" screen.',
          expectedText: 'New 27" screen.',
        },
      ];
      for (const tc of measurementSentenceCases) {
        for (const source of reflexChannels) {
          const harness = createTestHarness({ snapshot: draftSnapshot() });
          let decisionCalls = 0;
          let capturedBody: ReflexDecisionRequestShape | undefined;
          const classifier = createJevReflexClassifier(
            async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
            async (_url, init) => {
              decisionCalls += 1;
              const body = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
              capturedBody = body;
              return new Response(
                JSON.stringify(
                  makeNativeDecisionResponse(
                    body,
                    tc.action === 'append'
                      ? {
                          target: choice('windows_command_missing', 0.99),
                          whole_request: noul(0.99),
                          win_app_route: choice('control', 0.99),
                          win_app_control_target: choice('t_1', 0.99),
                          win_app_control_action: choice('append', 0.99),
                          win_app_text_span: choice('quote_0', 0.99),
                          win_app_explicit_save: noul(0.05),
                        }
                      : {
                          target: choice('windows_command_missing', 0.99),
                          whole_request: noul(0.99),
                          win_app_route: choice('control', 0.99),
                          win_app_control_target: choice('t_1', 0.99),
                          win_app_control_action: choice('replace', 0.99),
                          win_app_match_source: choice('quote_0', 0.99),
                          win_app_text_span: choice('quote_1', 0.99),
                          win_app_explicit_save: noul(0.05),
                        },
                  ),
                ),
                { status: 200, headers: { 'content-type': 'application/json' } },
              );
            },
          );
          const action = await windowsTurn.run(harness.origin, () =>
            runReflexTurn(
              makeReflexRequest(harness, source),
              classifier,
              tc.text,
              `msg-90c3acca3-${tc.label}-${source}`,
              new AbortController().signal,
              {
                source,
                budgetMs: 5_000,
                turnEnding: true,
                turnId: `turn-90c3acca3-${tc.label}-${source}`,
                rawText: tc.text,
              },
            ),
          );
          expect(decisionCalls, `${tc.label}:${source}`).toBe(1);
          assertNoInternalOwnerSpanMetadata(capturedBody, `${tc.label}:${source}`);
          expect(action, `${tc.label}:${source}`).toMatchObject({
            tool: 'workspace_command',
            outcome: 'ok',
          });
          expect(harness.toolCalls, `${tc.label}:${source}`).toHaveLength(0);
          expect(harness.injectCalls, `${tc.label}:${source}`).toHaveLength(0);
          expect(harness.sentCommands, `${tc.label}:${source}`).toHaveLength(1);
          expect(harness.sentCommands[0], `${tc.label}:${source}`).toMatchObject({
            operation: 'control',
            ref: 'draft_body',
            action: tc.action,
            ...(tc.expectedMatch !== undefined ? { match: tc.expectedMatch } : {}),
            text: tc.expectedText,
          });
          expect(
            harness.sentCommands.some((cmd) => cmd.operation === 'control' && cmd.action === 'save'),
            `${tc.label}:${source}:no-implicit-save`,
          ).toBe(false);
        }
      }
    });
  });

  describe('independent review 6a9a51b0d..64ec7c53f regressions', () => {
    it('Item 1: maps 20,001-char input_too_long to unsupported/input_exceeds_decision_bound, distinguishes owner_text_mismatch vs collision, enforces exact 256 KiB shared ceiling and stricter limits with zero calls/reads/writes', async () => {
      expect(DEFAULT_WINDOWS_APP_DECISION_MAX_REQUEST_BYTES).toBe(WINDOWS_DECISION_MAX_REQUEST_BYTES);
      expect(DEFAULT_WINDOWS_APP_DECISION_MAX_REQUEST_BYTES).toBe(256 * 1024);

      // 1. Exact 20,001 chars -> terminal unsupported/input_exceeds_decision_bound with 0 Decision calls, 0 reads, 0 writes, and no base/PI execution through reflex.ts.
      const text20001 = 'A'.repeat(20_001);
      const harness = createTestHarness();
      const sender = vi.fn(async (req: ReflexDecisionRequestShape) => makeNativeDecisionResponse(req, {}));
      const tooLongTurn = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          makeBaseDecisionRequest(text20001),
          sender,
          new AbortController().signal,
          { text: text20001, timeZone: OWNER_ZONE },
        ),
      );
      expect(tooLongTurn.prepared.status).toBe('error');
      expect(tooLongTurn.decisionCalls).toBe(0);
      expect(sender).not.toHaveBeenCalled();
      expect(harness.toolCalls).toHaveLength(0);
      expect(harness.sentCommands).toHaveLength(0);
      expect(tooLongTurn.outcome.kind).toBe('error');
      if (tooLongTurn.outcome.kind === 'error') {
        expect(tooLongTurn.outcome.code).toBe('unsupported');
        expect(tooLongTurn.outcome.reason).toBe('input_exceeds_decision_bound');
        expect(tooLongTurn.outcome.terminal).toBe(true);
        expect(tooLongTurn.outcome.retryable).toBe(false);
        expect(tooLongTurn.outcome.fallbackToPi).toBe(false);
        expect(tooLongTurn.outcome.dispatchState).toBe('not_sent');
      }

      // Through real createJevReflexClassifier + executeReflexAction: zero Decision HTTP fetches, terminal result (no PI fallback).
      const fetchCalls: string[] = [];
      const reflexClassifier = createJevReflexClassifier(
        async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
        async (url) => {
          fetchCalls.push(String(url));
          return new Response('{}', { status: 200 });
        },
      );
      const execRequest = Object.assign(Object.create(harness.request), {
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        routeOptions: { url: '/chat' },
        server: Object.assign(Object.create(harness.request.server), {
          jarvisActivityHub: { publish: vi.fn() },
          systemHealthDiagnostics: { record: vi.fn() },
        }),
      }) as FastifyRequest;
      const rawText20001 = ` ${'x'.repeat(20_000)}`;
      const reflexClassification = await windowsTurn.run(harness.origin, () =>
        reflexClassifier.classify(rawText20001.trim(), [], new AbortController().signal, {
          windows: { surface: harness.origin.surface, sharedTab: false },
          windowsV2: {
            request: execRequest,
            channel: 'chat',
            turnId: 'turn-20001',
            origin: harness.origin,
            rawText: rawText20001,
          },
        }),
      );
      expect(fetchCalls).toHaveLength(0);
      expect(
        reflexClassification && 'windowsV2' in reflexClassification && reflexClassification.windowsV2?.prepared.status,
      ).toBe('error');
      const reflexOutcome = await windowsTurn.run(harness.origin, () =>
        executeReflexAction(
          reflexClassification as Exclude<typeof reflexClassification, null | { failure: unknown }>,
          execRequest,
          'msg-20001',
          new AbortController().signal,
        ),
      );
      expect(reflexOutcome).not.toBeNull();
      expect(reflexOutcome?.outcome).toBe('refused');
      expect(reflexOutcome?.safeConversationOnly).toBe(true);
      expect(reflexOutcome?.safeConversationReason).toBe('input_exceeds_decision_bound');
      expect(reflexOutcome?.reply).toBeUndefined();
      expect(fetchCalls).toHaveLength(0);
      expect(harness.toolCalls).toHaveLength(0);
      expect(harness.sentCommands).toHaveLength(0);

      // 2. Distinguish mismatched owner text (owner_text_mismatch) vs key collision (decision_request_collision).
      const mismatchBase = makeBaseDecisionRequest('Different base text');
      const mismatchRes = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          mismatchBase,
          sender,
          new AbortController().signal,
          { text: 'Turn on Dark mode', timeZone: OWNER_ZONE },
        ),
      );
      expect(mismatchRes.prepared.status).toBe('error');
      expect(mismatchRes.decisionCalls).toBe(0);
      expect(mismatchRes.outcome.kind).toBe('error');
      if (mismatchRes.outcome.kind === 'error') {
        expect(mismatchRes.outcome.code).toBe('failed');
        expect(mismatchRes.outcome.reason).toBe('owner_text_mismatch');
        expect(mismatchRes.outcome.terminal).toBe(true);
        expect(mismatchRes.outcome.fallbackToPi).toBe(false);
      }

      const rawNonStringBase = makeBaseDecisionRequest('Turn on Dark mode');
      const nonStringBase: ReflexDecisionRequestShape = {
        ...rawNonStringBase,
        state: { ...rawNonStringBase.state, text: 42 },
      };
      const nonStringRes = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          nonStringBase,
          sender,
          new AbortController().signal,
          { text: 'Turn on Dark mode', timeZone: OWNER_ZONE },
        ),
      );
      expect(nonStringRes.prepared.status).toBe('error');
      expect(nonStringRes.outcome.kind).toBe('error');
      if (nonStringRes.outcome.kind === 'error') {
        expect(nonStringRes.outcome.code).toBe('failed');
        expect(nonStringRes.outcome.reason).toBe('owner_text_mismatch');
      }

      const rawStateCollisionBase = makeBaseDecisionRequest('Turn on Dark mode');
      const stateCollisionBase: ReflexDecisionRequestShape = {
        ...rawStateCollisionBase,
        state: { ...rawStateCollisionBase.state, [WINDOWS_APP_DECISION_STATE_KEY]: { colliding: true } },
      };
      const stateCollisionRes = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          stateCollisionBase,
          sender,
          new AbortController().signal,
          { text: 'Turn on Dark mode', timeZone: OWNER_ZONE },
        ),
      );
      expect(stateCollisionRes.prepared.status).toBe('error');
      expect(stateCollisionRes.outcome.kind).toBe('error');
      if (stateCollisionRes.outcome.kind === 'error') {
        expect(stateCollisionRes.outcome.code).toBe('failed');
        expect(stateCollisionRes.outcome.reason).toBe('decision_request_collision');
      }

      const rawQuestionCollisionBase = makeBaseDecisionRequest('Turn on Dark mode');
      const questionCollisionBase: ReflexDecisionRequestShape = {
        ...rawQuestionCollisionBase,
        questions: {
          ...rawQuestionCollisionBase.questions,
          [`${WINDOWS_APP_DECISION_QUESTION_PREFIX}route`]: {
            type: 'choice',
            criteria: { a: 'A' },
          },
        },
      };
      const questionCollisionRes = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          questionCollisionBase,
          sender,
          new AbortController().signal,
          { text: 'Turn on Dark mode', timeZone: OWNER_ZONE },
        ),
      );
      expect(questionCollisionRes.prepared.status).toBe('error');
      expect(questionCollisionRes.outcome.kind).toBe('error');
      if (questionCollisionRes.outcome.kind === 'error') {
        expect(questionCollisionRes.outcome.code).toBe('failed');
        expect(questionCollisionRes.outcome.reason).toBe('decision_request_collision');
      }

      // 3. Per-choice overflow (> 255 options) -> terminal decision_choice_limit_exceeded with 0 calls/reads/writes.
      const overflowChoiceBase = makeBaseDecisionRequest('Turn on Dark mode');
      const criteria256: Record<string, string> = {};
      for (let i = 0; i < 256; i += 1) {
        criteria256[`choice_${i}`] = `Option ${i}`;
      }
      (overflowChoiceBase.questions.target as { criteria: Record<string, string> }).criteria = criteria256;
      const overflowChoiceRes = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          overflowChoiceBase,
          sender,
          new AbortController().signal,
          { text: 'Turn on Dark mode', timeZone: OWNER_ZONE },
        ),
      );
      expect(overflowChoiceRes.prepared.status).toBe('error');
      expect(overflowChoiceRes.decisionCalls).toBe(0);
      expect(overflowChoiceRes.outcome.kind).toBe('error');
      if (overflowChoiceRes.outcome.kind === 'error') {
        expect(overflowChoiceRes.outcome.code).toBe('failed');
        expect(overflowChoiceRes.outcome.reason).toBe('decision_choice_limit_exceeded');
        expect(overflowChoiceRes.outcome.fallbackToPi).toBe(false);
      }

      // 4. Both sides of custom soft cap below hard limit (160 KiB), default hard cap (256 KiB), and custom cap
      //    above hard limit (512 KiB clamped to 256 KiB): augmentation-only overflow degrades consistently to one
      //    bounded classification when minimal classification fits (allowing clear conversation while refusing uncertain/app
      //    commands, preserving exact raw text and Voice situation), while genuinely overlong base input (> 256 KiB) or
      //    unfit minimal degraded input fails terminally with 0 calls and no truncation/retry.
      const rawCustomSoftCap = 160 * 1024;
      const rawProbeText = '  Turn on Dark mode\n';
      const rawProbeBase = makeBaseDecisionRequest(rawProbeText, { voice: true });
      const probeBase: ReflexDecisionRequestShape = {
        ...rawProbeBase,
        state: { ...rawProbeBase.state, text: rawProbeText, boundary_pad: '' },
      };
      const probePrep = windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(harness.request, probeBase, {
          text: rawProbeText,
          channel: 'voice',
          voiceMode: 'final',
          turnId: 'turn-cap-probe',
        }),
      );
      expect(probePrep.status).toBe('eligible');
      if (probePrep.status !== 'eligible') return;
      const neededForExactSoftCap = rawCustomSoftCap - probePrep.metrics.augmentedBytes;
      const neededForExactHardCap = WINDOWS_DECISION_MAX_REQUEST_BYTES - probePrep.metrics.augmentedBytes;
      expect(neededForExactSoftCap).toBeGreaterThan(0);
      expect(neededForExactHardCap).toBeGreaterThan(neededForExactSoftCap);

      const makeBoundaryBase = (padLen: number, rawText = rawProbeText): ReflexDecisionRequestShape => {
        const base = makeBaseDecisionRequest(rawText, { voice: true });
        return {
          ...base,
          state: { ...base.state, text: rawText, boundary_pad: 'B'.repeat(padLen) },
        };
      };

      // 4a. Below-hard custom cap (160 KiB): exact 160 KiB succeeds; 160 KiB + 1 byte (augmentation-only overflow) degrades.
      const exactSoftPrep = windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(harness.request, makeBoundaryBase(neededForExactSoftCap), {
          text: rawProbeText,
          channel: 'voice',
          voiceMode: 'final',
          turnId: 'turn-cap-exact-soft',
          maxRequestBytes: rawCustomSoftCap,
        }),
      );
      expect(exactSoftPrep.status).toBe('eligible');
      if (exactSoftPrep.status === 'eligible') {
        expect(exactSoftPrep.metrics.augmentedBytes).toBe(rawCustomSoftCap);
      }

      const overSoftBy1Base = makeBoundaryBase(neededForExactSoftCap + 1);
      expect(Buffer.byteLength(JSON.stringify(overSoftBy1Base), 'utf8')).toBeLessThan(rawCustomSoftCap);
      const overSoftBy1Prep = windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(harness.request, overSoftBy1Base, {
          text: rawProbeText,
          channel: 'voice',
          voiceMode: 'final',
          turnId: 'turn-cap-over-soft',
          maxRequestBytes: rawCustomSoftCap,
        }),
      );
      expect(overSoftBy1Prep.status).toBe('degraded');
      if (overSoftBy1Prep.status === 'degraded') {
        expect(overSoftBy1Prep.degradedReason).toBe('decision_request_too_large');
        expect(overSoftBy1Prep.request.state.text).toBe(rawProbeText);
        expect(typeof (overSoftBy1Prep.request.state as { situation?: unknown }).situation).toBe('string');
        expect(Buffer.byteLength(JSON.stringify(overSoftBy1Prep.request), 'utf8')).toBeLessThanOrEqual(rawCustomSoftCap);
      }

      // 4b. Default hard cap (256 KiB) & above-hard cap (512 KiB clamped to 256 KiB):
      //     - Exact 256 KiB -> eligible.
      //     - Base <= 256 KiB, merged === 256 KiB + 1 byte (augmentation-only overflow) -> degraded (NOT dead code),
      //       strictly <= 256 KiB, preserving exact raw text and Voice situation:
      //         * clear ordinary conversation (`win_app_route: 'noncommand'`) -> allowed to PI in 1 call;
      //         * app command or uncertain classification -> terminal refusal (`decision_request_too_large`), 1 call, 0 dispatches, 0 PI.
      for (const configuredCap of [undefined, WINDOWS_DECISION_MAX_REQUEST_BYTES, 512 * 1024] as const) {
        const capLabel = configuredCap === undefined ? 'default-256k' : `cap-${configuredCap}`;
        const exact256KPrep = windowsTurn.run(harness.origin, () =>
          prepareWindowsAppDecisionRequest(harness.request, makeBoundaryBase(neededForExactHardCap), {
            text: rawProbeText,
            channel: 'voice',
            voiceMode: 'final',
            turnId: `turn-cap-exact-${capLabel}`,
            ...(configuredCap !== undefined ? { maxRequestBytes: configuredCap } : {}),
          }),
        );
        expect(exact256KPrep.status, `${capLabel}:exact`).toBe('eligible');
        if (exact256KPrep.status === 'eligible') {
          expect(exact256KPrep.metrics.augmentedBytes, `${capLabel}:exact-bytes`).toBe(WINDOWS_DECISION_MAX_REQUEST_BYTES);
          expect(Buffer.byteLength(JSON.stringify(exact256KPrep.request), 'utf8'), `${capLabel}:exact-wire`).toBe(
            WINDOWS_DECISION_MAX_REQUEST_BYTES,
          );
        }

        const rawConversation = '  What is the weather in Aarhus tomorrow?\n';
        // Measure exact augmentation overhead for rawConversation so base <= 256 KiB and merged === 256 KiB + 1 byte.
        const convProbe = windowsTurn.run(harness.origin, () =>
          prepareWindowsAppDecisionRequest(harness.request, makeBoundaryBase(0, rawConversation), {
            text: rawConversation,
            channel: 'voice',
            voiceMode: 'final',
            turnId: `turn-cap-conv-probe-${capLabel}`,
          }),
        );
        expect(convProbe.status).toBe('eligible');
        if (convProbe.status !== 'eligible') return;
        const convOverBy1Pad = WINDOWS_DECISION_MAX_REQUEST_BYTES - convProbe.metrics.augmentedBytes + 1;
        const convOverBy1Base = makeBoundaryBase(convOverBy1Pad, rawConversation);
        expect(Buffer.byteLength(JSON.stringify(convOverBy1Base), 'utf8')).toBeLessThan(WINDOWS_DECISION_MAX_REQUEST_BYTES);

        let conversationCalls = 0;
        let capturedConvBody: ReflexDecisionRequestShape | undefined;
        const convRes = await windowsTurn.run(harness.origin, () =>
          runWindowsAppDecisionTurn(
            harness.request,
            convOverBy1Base,
            async (req) => {
              conversationCalls += 1;
              capturedConvBody = req;
              return makeNativeDecisionResponse(req, {
                complete_command: noul(0.99),
                target: choice('main_agent', 0.99),
                whole_request: noul(0.05),
                win_app_route: choice('noncommand', 0.98),
              });
            },
            new AbortController().signal,
            {
              text: rawConversation,
              channel: 'voice',
              voiceMode: 'final',
              timeZone: OWNER_ZONE,
              turnId: `turn-degraded-conv-${capLabel}`,
              ...(configuredCap !== undefined ? { maxRequestBytes: configuredCap } : {}),
            },
          ),
        );
        expect(convRes.prepared.status, `${capLabel}:conv-degraded`).toBe('degraded');
        expect(conversationCalls, `${capLabel}:conv-1call`).toBe(1);
        expect(capturedConvBody?.state.text, `${capLabel}:conv-raw-text`).toBe(rawConversation);
        expect(
          typeof (capturedConvBody?.state as { situation?: unknown } | undefined)?.situation,
          `${capLabel}:conv-voice-situation`,
        ).toBe('string');
        expect(
          Buffer.byteLength(JSON.stringify(capturedConvBody), 'utf8'),
          `${capLabel}:conv-hard-bound`,
        ).toBeLessThanOrEqual(WINDOWS_DECISION_MAX_REQUEST_BYTES);
        expect(convRes.outcome.kind, `${capLabel}:conv-noncommand`).toBe('noncommand');
        if (convRes.outcome.kind === 'noncommand') {
          expect(convRes.outcome.reason, `${capLabel}:conv-reason`).toBe('ordinary_conversation_while_degraded');
          expect(convRes.outcome.fallbackToPi).toBe(true);
        }

        // Uncertain command while degraded under default/above-hard cap -> terminal refusal, 1 call, 0 retries, 0 dispatches, 0 PI.
        let uncertainCalls = 0;
        const uncertainRes = await windowsTurn.run(harness.origin, () =>
          runWindowsAppDecisionTurn(
            harness.request,
            makeBoundaryBase(neededForExactHardCap + 1),
            async (req) => {
              uncertainCalls += 1;
              return makeNativeDecisionResponse(req, {
                complete_command: noul(0.99),
                target: choice('main_agent', 0.55),
                win_app_route: {
                  type: 'choice',
                  choice: 'noncommand',
                  confidence: 0.52,
                  probabilities: { noncommand: 0.52, control: 0.48 },
                },
              });
            },
            new AbortController().signal,
            {
              text: '  Turn on Dark mode\n',
              channel: 'voice',
              voiceMode: 'final',
              timeZone: OWNER_ZONE,
              turnId: `turn-degraded-uncertain-${capLabel}`,
              ...(configuredCap !== undefined ? { maxRequestBytes: configuredCap } : {}),
            },
          ),
        );
        expect(uncertainRes.prepared.status, `${capLabel}:uncertain-degraded`).toBe('degraded');
        expect(uncertainCalls, `${capLabel}:uncertain-1call`).toBe(1);
        expect(uncertainRes.outcome.kind, `${capLabel}:uncertain-error`).toBe('error');
        if (uncertainRes.outcome.kind === 'error') {
          expect(uncertainRes.outcome.code).toBe('failed');
          expect(uncertainRes.outcome.reason).toBe('decision_request_too_large');
          expect(uncertainRes.outcome.fallbackToPi).toBe(false);
          expect(uncertainRes.outcome.dispatched).toBe(false);
        }
      }

      // 5. Genuinely overlong base input (> 256 KiB before augmentation) AND unfit minimal degraded input
      //    are ALWAYS terminal (`decision_request_too_large`, 0 calls, 0 retries, 0 truncation) across all caps.
      const overHardBase = makeBoundaryBase(WINDOWS_DECISION_MAX_REQUEST_BYTES + 1);
      expect(Buffer.byteLength(JSON.stringify(overHardBase), 'utf8')).toBeGreaterThan(WINDOWS_DECISION_MAX_REQUEST_BYTES);
      for (const configuredCap of [rawCustomSoftCap, undefined, 512 * 1024] as const) {
        const overBaseRes = await windowsTurn.run(harness.origin, () =>
          runWindowsAppDecisionTurn(
            harness.request,
            overHardBase,
            sender,
            new AbortController().signal,
            {
              text: '  Turn on Dark mode\n',
              timeZone: OWNER_ZONE,
              ...(configuredCap !== undefined ? { maxRequestBytes: configuredCap } : {}),
            },
          ),
        );
        expect(overBaseRes.prepared.status).toBe('error');
        expect(overBaseRes.decisionCalls).toBe(0);
        expect(overBaseRes.outcome.kind).toBe('error');
        if (overBaseRes.outcome.kind === 'error') {
          expect(overBaseRes.outcome.code).toBe('failed');
          expect(overBaseRes.outcome.reason).toBe('decision_request_too_large');
          expect(overBaseRes.outcome.fallbackToPi).toBe(false);
        }
      }

      // Minimal degraded itself exceeds custom soft cap (e.g., 20,000-char pure CJK raw text = 60 KiB UTF-8 under 24 KiB cap):
      // zero truncation, zero calls, terminal error.
      const pureCjk20k = '漢'.repeat(WINDOWS_OWNER_TEXT_MAX_CHARS);
      const unfitMinimalRes = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          harness.request,
          makeBaseDecisionRequest(pureCjk20k),
          sender,
          new AbortController().signal,
          { text: pureCjk20k, timeZone: OWNER_ZONE, maxRequestBytes: 24 * 1024 },
        ),
      );
      expect(unfitMinimalRes.prepared.status).toBe('error');
      expect(unfitMinimalRes.decisionCalls).toBe(0);
      expect(unfitMinimalRes.outcome.kind).toBe('error');
      if (unfitMinimalRes.outcome.kind === 'error') {
        expect(unfitMinimalRes.outcome.reason).toBe('decision_request_too_large');
        expect(unfitMinimalRes.outcome.fallbackToPi).toBe(false);
      }

      // Outer reflex.ts reconciliation: trimmed `text` <= 20,000 while raw `windowsV2.rawText` is 20,001 ->
      // rejected at the outer reflex gate before resolveTarget or any HTTP call.
      let resolveTargetCalled = false;
      let outerFetchCalled = false;
      const outerClassifier = createJevReflexClassifier(
        async () => {
          resolveTargetCalled = true;
          return { provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' };
        },
        async () => {
          outerFetchCalled = true;
          return new Response('{}', { status: 200 });
        },
        { maxRequestBytes: 512 * 1024 },
      );
      const paddedRawOver20k = ` ${'a'.repeat(WINDOWS_OWNER_TEXT_MAX_CHARS)}`;
      expect(paddedRawOver20k.trim().length).toBe(WINDOWS_OWNER_TEXT_MAX_CHARS);
      expect(paddedRawOver20k.length).toBe(WINDOWS_OWNER_TEXT_MAX_CHARS + 1);
      const outerOverRaw = await windowsTurn.run(harness.origin, () =>
        outerClassifier.classify(paddedRawOver20k.trim(), [], new AbortController().signal, {
          windowsV2: {
            request: harness.request,
            channel: 'chat',
            turnId: 'turn-outer-raw-20001',
            origin: harness.origin,
            rawText: paddedRawOver20k,
          },
        }),
      );
      expect(resolveTargetCalled).toBe(false);
      expect(outerFetchCalled).toBe(false);
      const outerPrepared =
        outerOverRaw && !('failure' in outerOverRaw) ? outerOverRaw.windowsV2?.prepared : undefined;
      expect(outerPrepared?.status).toBe('error');
      if (outerPrepared?.status === 'error') {
        expect(outerPrepared.error.reason).toBe('input_exceeds_decision_bound');
        expect(outerPrepared.error.fallbackToPi).toBe(false);
      }

      expect(sender).not.toHaveBeenCalled();
      expect(harness.toolCalls).toHaveLength(0);
      expect(harness.sentCommands).toHaveLength(0);
    });

    it('Item 3: preserves planner view intent on month-only Steps and week-only Sleep without inserting defaults or lookups, while honoring explicit data (standalone or show+answer) and separate PI analysis without duplicate execution', async () => {
      const monthOnlyStepsSnapshot: WorkspaceSnapshot = {
        ...makeRichV2Snapshot({ revision: 'rev-month-steps' }),
        controlContext: {
          ...makeRichV2Snapshot({ revision: 'rev-month-steps' }).controlContext!,
          showData: [
            { topic: 'steps', periods: ['month'] },
            { topic: 'sleep', periods: ['week'] },
          ],
        },
      };

      // 1. "Can you show my steps?" on month-only capability with base intent='question', mode='view', period='none':
      // preserves pure view, omits period (no silently inserted 'today'), performs 0 data lookups.
      const stepsHarness = createTestHarness({ snapshot: monthOnlyStepsSnapshot });
      const stepsPrompt = 'Can you show my steps?';
      const stepsRes = await windowsTurn.run(stepsHarness.origin, () =>
        runWindowsAppDecisionTurn(
          stepsHarness.request,
          makeBaseDecisionRequest(stepsPrompt),
          async (req) =>
            makeNativeDecisionResponse(req, {
              intent: choice('question', 0.97),
              win_app_route: choice('show_data', 0.98),
              win_app_data_topic: choice('steps', 0.98),
              win_app_data_mode: choice('view', 0.98),
              win_app_data_period: choice('none', 0.97),
              win_app_pi_analysis: noul(0.05),
            }),
          new AbortController().signal,
          { text: stepsPrompt, timeZone: OWNER_ZONE, createCommandId: () => 'cmd-steps-month-view' },
        ),
      );
      expect(stepsRes.decisionCalls).toBe(1);
      expect(stepsRes.outcome.kind).toBe('show_data_applied');
      if (stepsRes.outcome.kind === 'show_data_applied') {
        expect(stepsRes.outcome.intent).toBe('view');
        expect(stepsRes.outcome.mixedAnswerAndShow).toBe(false);
        expect(stepsRes.outcome.separatePiAnalysisRequested).toBe(false);
        expect(stepsRes.outcome.answer).toBe('Opening steps view.');
      }
      expect(stepsHarness.toolCalls).toHaveLength(0);
      expect(stepsHarness.sentCommands).toHaveLength(1);
      expect(stepsHarness.sentCommands[0]).toEqual({
        commandId: 'cmd-steps-month-view',
        operation: 'show-data',
        topic: 'steps',
      });
      expect('period' in (stepsHarness.sentCommands[0] as unknown as Record<string, unknown>)).toBe(false);

      // 2. Analogous Sleep ("Can you show my sleep?") on week-only capability with base intent='question', mode='view', period='none'.
      const sleepHarness = createTestHarness({ snapshot: monthOnlyStepsSnapshot });
      const sleepPrompt = 'Can you show my sleep?';
      const sleepRes = await windowsTurn.run(sleepHarness.origin, () =>
        runWindowsAppDecisionTurn(
          sleepHarness.request,
          makeBaseDecisionRequest(sleepPrompt),
          async (req) =>
            makeNativeDecisionResponse(req, {
              intent: choice('question', 0.97),
              win_app_route: choice('show_data', 0.98),
              win_app_data_topic: choice('sleep', 0.98),
              win_app_data_mode: choice('view', 0.98),
              win_app_data_period: choice('none', 0.97),
              win_app_pi_analysis: noul(0.05),
            }),
          new AbortController().signal,
          { text: sleepPrompt, timeZone: OWNER_ZONE, createCommandId: () => 'cmd-sleep-week-view' },
        ),
      );
      expect(sleepRes.decisionCalls).toBe(1);
      expect(sleepRes.outcome.kind).toBe('show_data_applied');
      if (sleepRes.outcome.kind === 'show_data_applied') {
        expect(sleepRes.outcome.intent).toBe('view');
        expect(sleepRes.outcome.mixedAnswerAndShow).toBe(false);
        expect(sleepRes.outcome.answer).toBe('Opening sleep view.');
      }
      expect(sleepHarness.toolCalls).toHaveLength(0);
      expect(sleepHarness.sentCommands).toHaveLength(1);
      expect(sleepHarness.sentCommands[0]).toEqual({
        commandId: 'cmd-sleep-week-view',
        operation: 'show-data',
        topic: 'sleep',
      });
      expect('period' in (sleepHarness.sentCommands[0] as unknown as Record<string, unknown>)).toBe(false);

      // 3. Explicit data (both standalone question and combined show+answer) still resolves intent='data' and performs exactly 1 lookup + 1 dispatch.
      for (const tc of [
        { label: 'standalone_question', prompt: 'How many steps did I walk today?' },
        { label: 'combined_show_and_answer', prompt: 'Show my steps today and tell me the total' },
      ] as const) {
        const dataHarness = createTestHarness();
        const dataRes = await windowsTurn.run(dataHarness.origin, () =>
          runWindowsAppDecisionTurn(
            dataHarness.request,
            makeBaseDecisionRequest(tc.prompt),
            async (req) =>
              makeNativeDecisionResponse(req, {
                intent: choice('question', 0.97),
                win_app_route: choice('show_data', 0.98),
                win_app_data_topic: choice('steps', 0.98),
                win_app_data_mode: choice('data', 0.98),
                win_app_data_period: choice('today', 0.98),
                win_app_pi_analysis: noul(0.05),
              }),
            new AbortController().signal,
            { text: tc.prompt, timeZone: OWNER_ZONE, createCommandId: () => `cmd-steps-${tc.label}` },
          ),
        );
        expect(dataRes.outcome.kind, tc.label).toBe('show_data_applied');
        if (dataRes.outcome.kind === 'show_data_applied') {
          expect(dataRes.outcome.intent, tc.label).toBe('data');
          expect(dataRes.outcome.mixedAnswerAndShow, tc.label).toBe(true);
          expect(dataRes.outcome.answer, tc.label).toContain('9,420');
        }
        expect(dataHarness.toolCalls, tc.label).toHaveLength(1);
        expect(dataHarness.sentCommands, tc.label).toHaveLength(1);
        expect(dataHarness.sentCommands[0], tc.label).toMatchObject({
          operation: 'show-data',
          topic: 'steps',
          period: 'today',
        });
      }

      // 4. Pure view + separatePiAnalysisRequested=true preserves intent='view' (0 lookups, no inserted period) and executes ONCE with no duplicate execution.
      const separateViewHarness = createTestHarness({ snapshot: monthOnlyStepsSnapshot });
      const separatePrompt = 'Can you show my steps and suggest a weekly running plan?';
      const separateRes = await windowsTurn.run(separateViewHarness.origin, () =>
        runWindowsAppDecisionTurn(
          separateViewHarness.request,
          makeBaseDecisionRequest(separatePrompt),
          async (req) =>
            makeNativeDecisionResponse(req, {
              intent: choice('question', 0.96),
              whole_request: noul(0.96),
              win_app_route: choice('show_data', 0.98),
              win_app_data_topic: choice('steps', 0.98),
              win_app_data_mode: choice('view', 0.98),
              win_app_data_period: choice('none', 0.97),
              win_app_pi_analysis: noul(0.94),
            }),
          new AbortController().signal,
          { text: separatePrompt, timeZone: OWNER_ZONE, createCommandId: () => 'cmd-steps-separate-view' },
        ),
      );
      expect(separateRes.decisionCalls).toBe(1);
      expect(separateRes.outcome.kind).toBe('show_data_applied');
      if (separateRes.outcome.kind === 'show_data_applied') {
        expect(separateRes.outcome.intent).toBe('view');
        expect(separateRes.outcome.mixedAnswerAndShow).toBe(false);
        expect(separateRes.outcome.separatePiAnalysisRequested).toBe(true);
      }
      expect(separateViewHarness.toolCalls).toHaveLength(0);
      expect(separateViewHarness.sentCommands).toHaveLength(1);
      expect(separateViewHarness.sentCommands[0]).toEqual({
        commandId: 'cmd-steps-separate-view',
        operation: 'show-data',
        topic: 'steps',
      });
    });

    it('Item 4: binds one coherent selection snapshot across preparation, planner selectionWindowViewId, and broker expectedSelectionViewId, rejecting bind/planner/live window drift even with identical text', async () => {
      const identicalSelection = 'Quarterly budget review summary';
      const replacePrompt = 'Replace the selected text with "Updated quarterly summary"';
      const makeSelectionSnapshot = (viewId: string, revision = 'rev-sel-1'): WorkspaceSnapshot => {
        const base = makeRichV2Snapshot({ revision, includeDraftWindow: true, draftBody: identicalSelection });
        return {
          ...base,
          windows: [
            { viewId, title: 'Reply to Alex', state: 'open', front: true, selection: identicalSelection },
          ],
        };
      };

      // 1. Valid selection-backed replace forwards exact expectedSelection and expectedSelectionViewId to broker.dispatchWindowsControlV2.
      const validHarness = createTestHarness({ snapshot: makeSelectionSnapshot('draft-win-a') });
      const dispatchSpy = vi.spyOn(validHarness.broker, 'dispatchWindowsControlV2');
      const validRes = await windowsTurn.run(validHarness.origin, () =>
        runWindowsAppDecisionTurn(
          validHarness.request,
          makeBaseDecisionRequest(replacePrompt),
          async (req) =>
            makeNativeDecisionResponse(req, {
              win_app_route: choice('control', 0.99),
              win_app_control_action: choice('replace', 0.98),
              win_app_control_target: choice('t_1', 0.98),
              win_app_match_source: choice('snapshot_selection', 0.98),
              win_app_text_span: choice('quote_0', 0.98),
              win_app_explicit_save: noul(0.05),
            }),
          new AbortController().signal,
          { text: replacePrompt, timeZone: OWNER_ZONE, createCommandId: () => 'cmd-sel-forward' },
        ),
      );
      expect(validRes.outcome.kind).toBe('control_applied');
      expect(dispatchSpy).toHaveBeenCalledTimes(1);
      const forwardedBrokerRequest = dispatchSpy.mock.calls[0]?.[1];
      expect(forwardedBrokerRequest).toMatchObject({
        commandId: 'cmd-sel-forward',
        revision: 'rev-sel-1',
        action: 'replace',
        ref: 'draft_body',
        match: identicalSelection,
        text: 'Updated quarterly summary',
        expectedSelection: identicalSelection,
        expectedSelectionViewId: 'draft-win-a',
      });

      // 2. Bind-vs-preparation snapshot drift (identical text in draft-win-b between bind and read during prepare) -> stale/stale_selection, 0 Decision calls / 0 dispatches.
      const prepDriftHarness = createTestHarness({ snapshot: makeSelectionSnapshot('draft-win-a') });
      const origBind = prepDriftHarness.broker.bindWindowsControlV2.bind(prepDriftHarness.broker);
      vi.spyOn(prepDriftHarness.broker, 'bindWindowsControlV2').mockImplementation((origin, opts) => {
        const res = origBind(origin, opts);
        // Simulate active window shifting to draft-win-b with identical selection text immediately after bind.
        prepDriftHarness.broker.updateSnapshot(
          OWNER_ID,
          prepDriftHarness.sessionId,
          makeSelectionSnapshot('draft-win-b', 'rev-sel-1'),
          CLIENT_ID,
        );
        return res;
      });
      const neverSender = vi.fn(async (req: ReflexDecisionRequestShape) => makeNativeDecisionResponse(req, {}));
      const prepDriftRes = await windowsTurn.run(prepDriftHarness.origin, () =>
        runWindowsAppDecisionTurn(
          prepDriftHarness.request,
          makeBaseDecisionRequest(replacePrompt),
          neverSender,
          new AbortController().signal,
          { text: replacePrompt, timeZone: OWNER_ZONE },
        ),
      );
      expect(prepDriftRes.prepared.status).toBe('error');
      expect(prepDriftRes.decisionCalls).toBe(0);
      expect(neverSender).not.toHaveBeenCalled();
      expect(prepDriftHarness.sentCommands).toHaveLength(0);
      expect(prepDriftRes.outcome.kind).toBe('error');
      if (prepDriftRes.outcome.kind === 'error') {
        expect(prepDriftRes.outcome.code).toBe('stale');
        expect(prepDriftRes.outcome.reason).toBe('stale_selection');
        expect(prepDriftRes.outcome.fallbackToPi).toBe(false);
      }

      // 3. Planner selectionWindowViewId drift vs bound snapshotSelection.viewId (identical selection text) -> stale/stale_selection before live read/dispatch.
      const plannerDriftHarness = createTestHarness({ snapshot: makeSelectionSnapshot('draft-win-a') });
      const preparedClean = windowsTurn.run(plannerDriftHarness.origin, () =>
        prepareWindowsAppDecisionRequest(
          plannerDriftHarness.request,
          makeBaseDecisionRequest(replacePrompt),
          { text: replacePrompt },
        ),
      );
      expect(preparedClean.status).toBe('eligible');
      if (preparedClean.status !== 'eligible') return;
      expect(preparedClean.binding.snapshotSelection?.viewId).toBe('draft-win-a');
      expect(preparedClean.augmentation.selectionWindowViewId).toBe('draft-win-a');

      const driftedPrepared = {
        ...preparedClean,
        augmentation: {
          ...preparedClean.augmentation,
          selectionWindowViewId: 'draft-win-other',
        },
      };
      const readSpy = vi.spyOn(plannerDriftHarness.broker, 'readBoundWindowsControlV2Snapshot');
      const plannerDriftOutcome = await windowsTurn.run(plannerDriftHarness.origin, () =>
        executeWindowsAppDecisionOutcome(
          plannerDriftHarness.request,
          driftedPrepared,
          makeNativeDecisionResponse(preparedClean.request, {
            win_app_route: choice('control', 0.99),
            win_app_control_action: choice('replace', 0.98),
            win_app_control_target: choice('t_1', 0.98),
            win_app_match_source: choice('snapshot_selection', 0.98),
            win_app_text_span: choice('quote_0', 0.98),
            win_app_explicit_save: noul(0.05),
          }),
          new AbortController().signal,
          { timeZone: OWNER_ZONE },
        ),
      );
      expect(readSpy).not.toHaveBeenCalled();
      expect(plannerDriftHarness.sentCommands).toHaveLength(0);
      expect(plannerDriftOutcome.kind).toBe('error');
      if (plannerDriftOutcome.kind === 'error') {
        expect(plannerDriftOutcome.code).toBe('stale');
        expect(plannerDriftOutcome.reason).toBe('stale_selection');
        expect(plannerDriftOutcome.fallbackToPi).toBe(false);
      }

      // 4. Live snapshot window drift between prepare and execute with identical text -> stale/stale_selection, 0 dispatches.
      const liveDriftHarness = createTestHarness({ snapshot: makeSelectionSnapshot('draft-win-a') });
      const liveDriftPrepared = windowsTurn.run(liveDriftHarness.origin, () =>
        prepareWindowsAppDecisionRequest(
          liveDriftHarness.request,
          makeBaseDecisionRequest(replacePrompt),
          { text: replacePrompt },
        ),
      );
      expect(liveDriftPrepared.status).toBe('eligible');
      if (liveDriftPrepared.status !== 'eligible') return;
      liveDriftHarness.broker.updateSnapshot(
        OWNER_ID,
        liveDriftHarness.sessionId,
        makeSelectionSnapshot('draft-win-b', 'rev-sel-1'),
        CLIENT_ID,
      );
      const liveDriftOutcome = await windowsTurn.run(liveDriftHarness.origin, () =>
        executeWindowsAppDecisionOutcome(
          liveDriftHarness.request,
          liveDriftPrepared,
          makeNativeDecisionResponse(liveDriftPrepared.request, {
            win_app_route: choice('control', 0.99),
            win_app_control_action: choice('replace', 0.98),
            win_app_control_target: choice('t_1', 0.98),
            win_app_match_source: choice('snapshot_selection', 0.98),
            win_app_text_span: choice('quote_0', 0.98),
            win_app_explicit_save: noul(0.05),
          }),
          new AbortController().signal,
          { timeZone: OWNER_ZONE },
        ),
      );
      expect(liveDriftHarness.sentCommands).toHaveLength(0);
      expect(liveDriftOutcome.kind).toBe('error');
      if (liveDriftOutcome.kind === 'error') {
        expect(liveDriftOutcome.code).toBe('stale');
        expect(liveDriftOutcome.reason).toBe('stale_selection');
        expect(liveDriftOutcome.fallbackToPi).toBe(false);
      }
    });

    it('Item 5: enforces active origin, owner/client/surface, and principal before noncommand/pi_analysis exits on prepared v2 while preserving ordinary chat and v1/ineligible clients', async () => {
      const harness = createTestHarness();
      const chatText = 'What is the weather in Copenhagen tomorrow?';
      const preparedEligible = windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(harness.request, makeBaseDecisionRequest(chatText), {
          text: chatText,
        }),
      );
      expect(preparedEligible.status).toBe('eligible');
      if (preparedEligible.status !== 'eligible') return;

      const preparedDegraded = windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(harness.request, makeBaseDecisionRequest(chatText), {
          text: chatText,
          maxRequestBytes: 4096,
        }),
      );
      expect(preparedDegraded.status).toBe('degraded');
      if (preparedDegraded.status !== 'degraded') return;

      const eligibleNoncommand = makeNativeDecisionResponse(preparedEligible.request, {
        win_app_route: choice('noncommand', 0.98),
        win_app_pi_analysis: noul(0.05),
      });
      const eligiblePiAnalysis = makeNativeDecisionResponse(preparedEligible.request, {
        win_app_route: choice('noncommand', 0.98),
        win_app_pi_analysis: noul(0.95),
      });
      const degradedNoncommand = makeNativeDecisionResponse(preparedDegraded.request, {
        win_app_route: choice('noncommand', 0.98),
        win_app_pi_analysis: noul(0.05),
      });
      const degradedPiAnalysis = makeNativeDecisionResponse(preparedDegraded.request, {
        win_app_route: choice('noncommand', 0.98),
        win_app_pi_analysis: noul(0.95),
      });

      const tamperedCases: ReadonlyArray<{
        readonly label: string;
        readonly activeOrigin: WindowsTurnOrigin | undefined;
        readonly requestOverride?: FastifyRequest;
        readonly expectedCode: string;
        readonly expectedReason: string;
      }> = [
        {
          label: 'missing active origin',
          activeOrigin: undefined,
          expectedCode: 'refused',
          expectedReason: 'originating_client_mismatch',
        },
        {
          label: 'changed clientId',
          activeOrigin: { ...harness.origin, clientId: '22222222-2222-4222-8222-222222222222' },
          expectedCode: 'refused',
          expectedReason: 'originating_client_mismatch',
        },
        {
          label: 'changed ownerId',
          activeOrigin: { ...harness.origin, ownerId: '00000000-0000-4000-8000-000000000099' },
          expectedCode: 'refused',
          expectedReason: 'unauthorized',
        },
        {
          label: 'missing authenticated principal',
          activeOrigin: harness.origin,
          requestOverride: {
            ...harness.request,
            principal: undefined,
          } as unknown as FastifyRequest,
          expectedCode: 'refused',
          expectedReason: 'unauthorized',
        },
        {
          label: 'changed surface',
          activeOrigin: { ...harness.origin, surface: 'widget' },
          expectedCode: 'stale',
          expectedReason: 'origin_disconnected',
        },
        {
          label: 'invalid non-UUID clientId',
          activeOrigin: { ...harness.origin, clientId: 'not-a-valid-uuid' },
          expectedCode: 'refused',
          expectedReason: 'invalid_origin',
        },
        {
          label: 'invalid surface value',
          activeOrigin: { ...harness.origin, surface: 'invalid' as WindowsTurnOrigin['surface'] },
          expectedCode: 'refused',
          expectedReason: 'invalid_origin',
        },
        {
          label: 'invalid browser origin missing tabId',
          activeOrigin: { ...harness.origin, surface: 'browser' },
          expectedCode: 'refused',
          expectedReason: 'invalid_origin',
        },
      ];

      for (const tc of tamperedCases) {
        const targetReq = tc.requestOverride ?? harness.request;
        const pairs = [
          { tag: 'eligible/noncommand', prep: preparedEligible, resp: eligibleNoncommand },
          { tag: 'eligible/pi_analysis', prep: preparedEligible, resp: eligiblePiAnalysis },
          { tag: 'degraded/noncommand', prep: preparedDegraded, resp: degradedNoncommand },
          { tag: 'degraded/pi_analysis', prep: preparedDegraded, resp: degradedPiAnalysis },
        ] as const;
        for (const pair of pairs) {
          const outcome = await windowsTurn.run(tc.activeOrigin, () =>
            executeWindowsAppDecisionOutcome(
              targetReq,
              pair.prep,
              pair.resp,
              new AbortController().signal,
              { timeZone: OWNER_ZONE },
            ),
          );
          expect(outcome.kind, `${tc.label} (${pair.tag})`).toBe('error');
          if (outcome.kind === 'error') {
            expect(outcome.code, `${tc.label} (${pair.tag})`).toBe(tc.expectedCode);
            expect(outcome.reason, `${tc.label} (${pair.tag})`).toBe(tc.expectedReason);
            expect(outcome.terminal, `${tc.label} (${pair.tag})`).toBe(true);
            expect(outcome.fallbackToPi, `${tc.label} (${pair.tag})`).toBe(false);
            expect(outcome.dispatched, `${tc.label} (${pair.tag})`).toBe(false);
          }
        }
      }

      // Legitimate ordinary chat and pi_analysis with valid matching active origin & principal still pass through.
      const legitNoncommand = await windowsTurn.run(harness.origin, () =>
        executeWindowsAppDecisionOutcome(
          harness.request,
          preparedEligible,
          eligibleNoncommand,
          new AbortController().signal,
          { timeZone: OWNER_ZONE },
        ),
      );
      expect(legitNoncommand.kind).toBe('noncommand');
      expect(legitNoncommand.fallbackToPi).toBe(true);

      const legitPiAnalysis = await windowsTurn.run(harness.origin, () =>
        executeWindowsAppDecisionOutcome(
          harness.request,
          preparedEligible,
          eligiblePiAnalysis,
          new AbortController().signal,
          { timeZone: OWNER_ZONE },
        ),
      );
      expect(legitPiAnalysis.kind).toBe('pi_analysis');
      expect(legitPiAnalysis.fallbackToPi).toBe(true);

      // v1 client and ineligible clients (missing or invalid origin) return ineligible cleanly without blocking base flow.
      const invalidPrep = windowsTurn.run(
        { ...harness.origin, clientId: 'not-a-uuid' },
        () => prepareWindowsAppDecisionRequest(harness.request, makeBaseDecisionRequest(chatText), { text: chatText }),
      );
      expect(invalidPrep.status).toBe('ineligible');
      if (invalidPrep.status === 'ineligible') {
        expect(invalidPrep.reason).toBe('invalid_origin');
      }

      const v1Harness = createTestHarness({
        snapshot: {
          device: { kind: 'desktop' },
          windows: [{ viewId: 'win-1', title: 'Home', state: 'open', front: true }],
          contextPanelOpen: false,
          controlContext: {
            surface: 'home',
            revision: 'rev-v1',
            targets: [{ ref: 'dark_mode', label: 'Dark mode', actions: ['enable'] }],
            recent: [],
          },
        },
      });
      const v1Prep = windowsTurn.run(v1Harness.origin, () =>
        prepareWindowsAppDecisionRequest(v1Harness.request, makeBaseDecisionRequest(chatText), { text: chatText }),
      );
      expect(v1Prep.status).toBe('ineligible');
      if (v1Prep.status === 'ineligible') {
        expect(v1Prep.reason).toBe('v1_client');
      }
      expect(harness.sentCommands).toHaveLength(0);
    });

    it('Item 6: aligns deduplicatedBaseTargets with merged criteria including stale-revision controls and show-data while preserving PC, navigation, and browser targets', () => {
      const snapshot = makeRichV2Snapshot();
      const harness = createTestHarness({ snapshot });
      const text = 'Turn on Dark mode or open Spotify or open docs';
      const dummyTool = { name: 'workspace_command' };
      const pcTool = { name: 'pc_open' };
      const browserTool = { name: 'browser_do' };

      const baseTargets: readonly WindowsAppBaseReflexTarget[] = [
        // Current-revision v1 control -> must be removed
        {
          choice: 'workspace_control_dark_mode_enable',
          tool: dummyTool,
          arguments: { operation: 'control', revision: 'rev-1', ref: 'dark_mode', action: 'enable' },
        },
        // Stale-revision v1 control -> must ALSO be removed to match merged criteria
        {
          choice: 'workspace_control_stale_old_toggle',
          tool: dummyTool,
          arguments: { operation: 'control', revision: 'rev-stale-0', ref: 'old_toggle', action: 'enable' },
        },
        // show-data base target -> must ALSO be removed to match merged criteria
        {
          choice: 'workspace_show_data_steps',
          tool: dummyTool,
          arguments: { operation: 'show-data', topic: 'steps', period: 'today' },
        },
        // Navigation / layout / window targets -> must be preserved
        {
          choice: 'workspace_navigate_calendar',
          tool: dummyTool,
          arguments: { operation: 'navigate', page: 'calendar' },
        },
        {
          choice: 'workspace_focus_notes',
          tool: dummyTool,
          arguments: { operation: 'focus', viewId: 'win-notes' },
        },
        // PC target -> must be preserved
        {
          choice: 'pc_open_spotify',
          tool: pcTool,
          arguments: { target: 'spotify' },
        },
        // Browser target -> must be preserved
        {
          choice: 'browser_open_docs',
          tool: browserTool,
          arguments: { surface: 'panel', url: 'https://docs.example.com' },
        },
      ];

      const targetDescriptions: Record<string, string> = {
        workspace_control_dark_mode_enable:
          'workspace_command {"operation":"control","revision":"rev-1","ref":"dark_mode","action":"enable"}',
        workspace_control_stale_old_toggle:
          'workspace_command {"operation":"control","revision":"rev-stale-0","ref":"old_toggle","action":"enable"}',
        workspace_show_data_steps:
          'workspace_command {"operation":"show-data","topic":"steps","period":"today"}',
        workspace_navigate_calendar: 'workspace_command {"operation":"navigate","page":"calendar"}',
        workspace_focus_notes: 'workspace_command {"operation":"focus","viewId":"win-notes"}',
        pc_open_spotify: 'Open Spotify on the PC',
        browser_open_docs: 'Open docs.example.com in the internal browser',
      };

      // Direct helper check: strips current control, stale-revision control, and show-data; preserves nav, focus, PC, browser.
      const controlContextV2 = snapshot.controlContext;
      expect(controlContextV2?.version).toBe(2);
      if (!controlContextV2 || controlContextV2.version !== 2) return;
      const stripped = stripDuplicateV1ControlTargets(baseTargets, { ...controlContextV2, version: 2 });
      expect([...stripped.removedChoices].sort()).toEqual([
        'workspace_control_dark_mode_enable',
        'workspace_control_stale_old_toggle',
        'workspace_show_data_steps',
      ]);
      expect(stripped.targets.map((t) => t.choice)).toEqual([
        'workspace_navigate_calendar',
        'workspace_focus_notes',
        'pc_open_spotify',
        'browser_open_docs',
      ]);

      // Combined preparation check: both flat target question and factored base choice question stay 100% aligned with deduplicatedBaseTargets.
      const baseReq = makeBaseDecisionRequest(text);
      const targetCriteria: Record<string, string> = { main_agent: 'Main agent' };
      for (const t of baseTargets) {
        targetCriteria[t.choice] = targetDescriptions[t.choice]!;
      }
      (baseReq.questions.target as { criteria: Record<string, string> }).criteria = targetCriteria;

      const prepared = windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(harness.request, baseReq, {
          text,
          baseTargets,
        }),
      );
      expect(prepared.status).toBe('eligible');
      if (prepared.status !== 'eligible') return;

      const mergedCriteriaKeys = Object.keys(
        (prepared.request.questions.target as { criteria: Record<string, string> }).criteria,
      );
      expect(mergedCriteriaKeys).not.toContain('workspace_control_dark_mode_enable');
      expect(mergedCriteriaKeys).not.toContain('workspace_control_stale_old_toggle');
      expect(mergedCriteriaKeys).not.toContain('workspace_show_data_steps');
      expect(mergedCriteriaKeys).toContain('workspace_navigate_calendar');
      expect(mergedCriteriaKeys).toContain('workspace_focus_notes');
      expect(mergedCriteriaKeys).toContain('pc_open_spotify');
      expect(mergedCriteriaKeys).toContain('browser_open_docs');

      expect(prepared.deduplicatedBaseTargets?.map((t) => t.choice)).toEqual([
        'workspace_navigate_calendar',
        'workspace_focus_notes',
        'pc_open_spotify',
        'browser_open_docs',
      ]);
      expect(prepared.metrics.deduplicatedV1ControlTargets).toBe(3);
    });

    it('exercises tasks data intent from Decision through real /vault/tasks saved dueDate across time zones without inferring day from dueAt, and refuses health_query detailMetricsTruncated', async () => {
      // At 2026-03-29T00:30:00.000Z:
      // - Europe/Copenhagen (CET/CEST boundary, UTC+1 -> 01:30 on 2026-03-29): todayKey is '2026-03-29'.
      // - America/Los_Angeles (PDT, UTC-7 -> 17:30 on 2026-03-28): todayKey is '2026-03-28'.
      const boundaryNowMs = Date.parse('2026-03-29T00:30:00.000Z');
      const syntheticTasksPayload = {
        items: [
          {
            id: 'a'.repeat(64),
            text: 'Saved Mar 29 with UTC Mar 28 dueAt',
            done: false,
            dueDate: '2026-03-29',
            dueTime: '00:30',
            dueAt: '2026-03-28T23:30:00.000Z',
            scope: 'personal',
            priority: 'normal',
            path: 'Personal/Tasks.md',
            line: 1,
            heading: null,
            version: '1'.repeat(64),
          },
          {
            id: 'b'.repeat(64),
            text: 'Saved Mar 28 with UTC Mar 29 dueAt',
            done: false,
            dueDate: '2026-03-28',
            dueTime: '23:30',
            dueAt: '2026-03-29T00:30:00.000Z',
            scope: 'work',
            priority: 'high',
            path: 'Work/Tasks.md',
            line: 2,
            heading: null,
            version: '2'.repeat(64),
          },
          {
            id: 'c'.repeat(64),
            text: 'Null dueDate with Mar 29 dueAt only',
            done: false,
            dueDate: null,
            dueTime: null,
            dueAt: '2026-03-29T10:00:00.000Z',
            scope: 'personal',
            priority: 'normal',
            path: 'Personal/Tasks.md',
            line: 3,
            heading: null,
            version: '3'.repeat(64),
          },
          {
            id: 'd'.repeat(64),
            text: 'Null dueDate with Mar 28 dueAt only',
            done: false,
            dueDate: null,
            dueTime: null,
            dueAt: '2026-03-28T20:00:00.000Z',
            scope: 'work',
            priority: 'normal',
            path: 'Work/Tasks.md',
            line: 4,
            heading: null,
            version: '4'.repeat(64),
          },
        ],
        truncated: false,
      };

      // 1. Europe/Copenhagen (today = 2026-03-29): today matches ONLY saved dueDate='2026-03-29'; overdue matches ONLY saved dueDate='2026-03-28'; null dueDate items are NEVER inferred from dueAt.
      const cphTodayHarness = createTestHarness({
        initialNowMs: boundaryNowMs,
        tasksResult: syntheticTasksPayload,
      });
      const cphTodayRes = await windowsTurn.run(cphTodayHarness.origin, () =>
        runWindowsAppDecisionTurn(
          cphTodayHarness.request,
          makeBaseDecisionRequest('What tasks are due today?'),
          async (req) =>
            makeNativeDecisionResponse(req, {
              intent: choice('question', 0.98),
              win_app_route: choice('show_data', 0.99),
              win_app_data_topic: choice('tasks', 0.99),
              win_app_data_mode: choice('data', 0.99),
              win_app_data_period: choice('today', 0.99),
            }),
          new AbortController().signal,
          { text: 'What tasks are due today?', timeZone: 'Europe/Copenhagen', createCommandId: () => 'cmd-tasks-cph-today' },
        ),
      );
      expect(cphTodayHarness.injectCalls).toEqual(['GET /vault/tasks?state=open']);
      expect(cphTodayRes.outcome.kind).toBe('show_data_applied');
      if (cphTodayRes.outcome.kind === 'show_data_applied') {
        expect(cphTodayRes.outcome.answer).toContain('1 open Vault task due today (2026-03-29)');
        expect(cphTodayRes.outcome.answer).toContain('Saved Mar 29 with UTC Mar 28 dueAt');
        expect(cphTodayRes.outcome.answer).not.toContain('Saved Mar 28 with UTC Mar 29 dueAt');
        expect(cphTodayRes.outcome.answer).not.toContain('Null dueDate with Mar 29 dueAt only');
        expect(cphTodayRes.outcome.answer).not.toContain('Null dueDate with Mar 28 dueAt only');
      }
      expect(cphTodayHarness.sentCommands).toEqual([
        { commandId: 'cmd-tasks-cph-today', operation: 'show-data', topic: 'tasks', period: 'today' },
      ]);

      const cphOverdueHarness = createTestHarness({
        initialNowMs: boundaryNowMs,
        tasksResult: syntheticTasksPayload,
      });
      const cphOverdueRes = await windowsTurn.run(cphOverdueHarness.origin, () =>
        runWindowsAppDecisionTurn(
          cphOverdueHarness.request,
          makeBaseDecisionRequest('What tasks are overdue?'),
          async (req) =>
            makeNativeDecisionResponse(req, {
              intent: choice('question', 0.98),
              win_app_route: choice('show_data', 0.99),
              win_app_data_topic: choice('tasks', 0.99),
              win_app_data_mode: choice('data', 0.99),
              win_app_data_filter: choice('overdue', 0.99),
            }),
          new AbortController().signal,
          { text: 'What tasks are overdue?', timeZone: 'Europe/Copenhagen', createCommandId: () => 'cmd-tasks-cph-overdue' },
        ),
      );
      expect(cphOverdueHarness.injectCalls).toEqual(['GET /vault/tasks?state=open']);
      expect(cphOverdueRes.outcome.kind).toBe('show_data_applied');
      if (cphOverdueRes.outcome.kind === 'show_data_applied') {
        expect(cphOverdueRes.outcome.answer).toContain('1 overdue Vault task:');
        expect(cphOverdueRes.outcome.answer).toContain('Saved Mar 28 with UTC Mar 29 dueAt');
        expect(cphOverdueRes.outcome.answer).not.toContain('Null dueDate');
      }
      expect(cphOverdueHarness.sentCommands).toEqual([
        { commandId: 'cmd-tasks-cph-overdue', operation: 'show-data', topic: 'tasks', filter: 'overdue' },
      ]);

      // 2. America/Los_Angeles at the exact same instant (today = 2026-03-28): today matches ONLY saved dueDate='2026-03-28';
      //    saved dueDate='2026-03-29' (despite dueAt='2026-03-28T23:30:00Z' being Mar 28 in LA!) and null dueDate items are excluded.
      const laTodayHarness = createTestHarness({
        initialNowMs: boundaryNowMs,
        tasksResult: syntheticTasksPayload,
      });
      const laTodayRes = await windowsTurn.run(laTodayHarness.origin, () =>
        runWindowsAppDecisionTurn(
          laTodayHarness.request,
          makeBaseDecisionRequest('What tasks are due today?'),
          async (req) =>
            makeNativeDecisionResponse(req, {
              intent: choice('question', 0.98),
              win_app_route: choice('show_data', 0.99),
              win_app_data_topic: choice('tasks', 0.99),
              win_app_data_mode: choice('data', 0.99),
              win_app_data_period: choice('today', 0.99),
            }),
          new AbortController().signal,
          { text: 'What tasks are due today?', timeZone: 'America/Los_Angeles', createCommandId: () => 'cmd-tasks-la-today' },
        ),
      );
      expect(laTodayHarness.injectCalls).toEqual(['GET /vault/tasks?state=open']);
      expect(laTodayRes.outcome.kind).toBe('show_data_applied');
      if (laTodayRes.outcome.kind === 'show_data_applied') {
        expect(laTodayRes.outcome.answer).toContain('1 open Vault task due today (2026-03-28)');
        expect(laTodayRes.outcome.answer).toContain('Saved Mar 28 with UTC Mar 29 dueAt');
        expect(laTodayRes.outcome.answer).not.toContain('Saved Mar 29 with UTC Mar 28 dueAt');
        expect(laTodayRes.outcome.answer).not.toContain('Null dueDate with Mar 29 dueAt only');
        expect(laTodayRes.outcome.answer).not.toContain('Null dueDate with Mar 28 dueAt only');
      }
      expect(laTodayHarness.sentCommands).toEqual([
        { commandId: 'cmd-tasks-la-today', operation: 'show-data', topic: 'tasks', period: 'today' },
      ]);

      // 3. Real HealthQueryService incomplete detail refusal (status:'partial' + detailMetricsTruncated:true) fails closed through Decision with zero dispatch.
      const truncatedHealthHarness = createTestHarness({
        initialNowMs: boundaryNowMs,
        healthResult: makeHealthQueryPayload([{ metric_date: '2026-03-29', value: 9420 }], {
          detailMetricsTruncated: true,
        }),
      });
      const truncatedHealthRes = await windowsTurn.run(truncatedHealthHarness.origin, () =>
        runWindowsAppDecisionTurn(
          truncatedHealthHarness.request,
          makeBaseDecisionRequest('How many steps did I walk today?'),
          async (req) =>
            makeNativeDecisionResponse(req, {
              intent: choice('question', 0.98),
              win_app_route: choice('show_data', 0.99),
              win_app_data_topic: choice('steps', 0.99),
              win_app_data_mode: choice('data', 0.99),
              win_app_data_period: choice('today', 0.99),
            }),
          new AbortController().signal,
          { text: 'How many steps did I walk today?', timeZone: 'Europe/Copenhagen' },
        ),
      );
      expect(truncatedHealthHarness.toolCalls).toHaveLength(1);
      expect(truncatedHealthHarness.sentCommands).toHaveLength(0);
      expect(truncatedHealthRes.outcome.kind).toBe('error');
      if (truncatedHealthRes.outcome.kind === 'error') {
        expect(truncatedHealthRes.outcome.code).toBe('unavailable');
        expect(truncatedHealthRes.outcome.reason).toBe('upstream_unavailable');
        expect(truncatedHealthRes.outcome.fallbackToPi).toBe(false);
        expect(truncatedHealthRes.outcome.dispatchState).toBe('not_sent');
      }
    });

    it('handles both flat and #2553-partitioned merged payloads with active v2 + large request (dedup before partitioning, partitioned extra targets, genuine v1 fallback, ambiguity, unlisted controls, late window/browser, valid v2 selection, <=255 with sentinels, shared byte budget, 1 Decision, <=1 action)', async () => {
      const busyV2Targets: WorkspaceControlEntry[] = Array.from({ length: 40 }, (_, i) => ({
        ref: `vis_${String(i + 1).padStart(2, '0')}`,
        label: `Visible Control ${String(i + 1).padStart(2, '0')}`,
        actions: ['activate', 'enable', 'disable'],
        checked: false,
      }));
      const busyV1Targets: WorkspaceControlEntry[] = Array.from({ length: 40 }, (_, i) => ({
        ref: `vis_${String(i + 1).padStart(2, '0')}`,
        label: `Visible Control ${String(i + 1).padStart(2, '0')}`,
        actions: ['open', 'select', 'resume'],
      }));
      const busyRecent: WorkspaceControlEntry[] = Array.from({ length: 10 }, (_, i) => ({
        ref: `rec_${String(i + 1).padStart(2, '0')}`,
        label: `Recent Item ${String(i + 1).padStart(2, '0')}`,
        actions: ['open', 'select', 'resume'],
      }));
      const busyWindows: WorkspaceSnapshot['windows'] = Array.from({ length: 32 }, (_, i) => ({
        viewId: `win-${String(i + 1).padStart(2, '0')}`,
        title: `Busy Window ${i + 1}`,
        state: i % 3 === 0 ? 'minimised' : 'open',
        front: i === 0,
      }));
      const richV2Snapshot: WorkspaceSnapshot = {
        contextPanelOpen: true,
        view: { page: 'notes' },
        device: { kind: 'desktop' },
        windows: busyWindows,
        controlContext: {
          version: 2,
          revision: 'rev-part-2553',
          surface: 'notes',
          targets: busyV2Targets,
          recent: busyRecent,
          showData: [...fullShowDataCapabilities],
        },
      };
      // Genuine v1 client snapshot (no `version: 2`) on the exact same busy screen.
      const legacyV1Snapshot: WorkspaceSnapshot = {
        contextPanelOpen: true,
        view: { page: 'notes' },
        device: { kind: 'desktop' },
        windows: busyWindows,
        controlContext: {
          revision: 'rev-v1-2553',
          surface: 'notes',
          targets: busyV1Targets,
          recent: busyRecent,
        },
      };
      expect(isWorkspaceSnapshot(richV2Snapshot)).toBe(true);
      expect(isWorkspaceSnapshot(legacyV1Snapshot)).toBe(true);

      const assertAllChoiceQuestionsWithin255 = (body: ReflexDecisionRequestShape, label: string): void => {
        for (const [qKey, qVal] of Object.entries(body.questions)) {
          if (typeof qVal === 'object' && qVal !== null && (qVal as { type?: unknown }).type === 'choice') {
            const criteria = (qVal as { criteria: Record<string, string> }).criteria;
            expect(Object.keys(criteria).length, `${label}:${qKey}`).toBeLessThanOrEqual(DECISION_CHOICE_MAX_OPTIONS);
          }
        }
      };

      const makePartitionedTurnSetup = (
        snapshot: WorkspaceSnapshot,
        extraToolCount: number,
      ) => {
        const harness = createTestHarness({ snapshot });
        const browserCalls: Array<Record<string, unknown>> = [];
        const extraToolCalls: Array<{ readonly name: string; readonly args: Record<string, unknown> }> = [];

        const extraTools: RegisteredTool[] = Array.from({ length: extraToolCount }, (_, i) => {
          const name = `safe_extra_tool_${String(i + 1).padStart(3, '0')}`;
          return {
            name,
            moduleId: 'extra',
            description: `Run safe extra tool ${i + 1}`,
            inputSchema: { type: 'object', properties: {} },
            reflexSafe: true,
            execute: async (args) => {
              const record = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
              extraToolCalls.push({ name, args: record });
              return { ok: true, id: i + 1 };
            },
          };
        });
        const browserTool: RegisteredTool = {
          name: 'browser_do',
          moduleId: 'browser',
          description: 'Control shared browser tab or open website',
          inputSchema: { type: 'object', properties: { goal: { type: 'string' }, url: { type: 'string' } } },
          reflexSafe: true,
          execute: async (args) => {
            const record = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
            browserCalls.push(record);
            return { status: 'completed', navigated: true, url: record.url };
          },
        };
        const registeredTools: readonly RegisteredTool[] = [
          { ...workspaceCommandTool, moduleId: 'core' },
          browserTool,
          ...extraTools,
        ];
        const toolMap = new Map<string, RegisteredTool>(registeredTools.map((t) => [t.name, t]));
        const fullRequest = Object.assign(Object.create(Object.getPrototypeOf(harness.request)), harness.request, {
          routeOptions: { url: '/chat' },
          compileValidationSchema: () => () => true,
          log: {
            info: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
            debug: vi.fn(),
            trace: vi.fn(),
            fatal: vi.fn(),
          },
          server: Object.assign(Object.create(Object.getPrototypeOf(harness.request.server)), harness.request.server, {
            jarvisTools: {
              list: () => registeredTools,
              get: (name: string) => toolMap.get(name),
            },
            jarvisActivityHub: { publish: vi.fn() },
            systemHealthDiagnostics: { record: vi.fn() },
          }),
        }) as FastifyRequest;

        return { harness, fullRequest, browserCalls, extraToolCalls };
      };

      // 1. Flat merged payload after dedup-before-partitioning:
      //    Raw #2553 base targets exceed 300 (would partition on v1), but stripping 150 v1 controls
      //    for eligible v2 drops surviving targets <= 255 -> single FLAT `questions.target` with ZERO partitions/groups.
      {
        const { harness, fullRequest, browserCalls, extraToolCalls } = makePartitionedTurnSetup(richV2Snapshot, 0);
        let decisionCalls = 0;
        let capturedBody: ReflexDecisionRequestShape | undefined;
        const classifier = createJevReflexClassifier(
          async () => ({ provider: 'jev', endpoint: 'https://api.typesafe.ai/v1/systemone', model: 'jev-test', token: 'tok' }),
          async (_url, init) => {
            decisionCalls += 1;
            capturedBody = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
            return new Response(
              JSON.stringify(makeNativeDecisionResponse(capturedBody, {
                whole_request: noul(0.99),
                target: choice('main_agent', 0.98),
                win_app_route: choice('control', 0.99),
                win_app_control_action: choice('enable', 0.99),
                win_app_control_target: choice('t_0', 0.99),
              })),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
        );
        const res = await windowsTurn.run(harness.origin, () =>
          runReflexTurn(fullRequest, classifier, 'Enable Visible Control 01', 'part-flat-1', new AbortController().signal, {
            source: 'chat',
            budgetMs: 5_000,
            turnId: 'turn-part-flat-1',
          }),
        );
        expect(decisionCalls).toBe(1);
        expect(capturedBody).toBeDefined();
        assertAllChoiceQuestionsWithin255(capturedBody!, 'flat-after-dedup');
        expect(Buffer.byteLength(JSON.stringify(capturedBody!), 'utf8')).toBeLessThanOrEqual(
          DEFAULT_WINDOWS_APP_DECISION_MAX_REQUEST_BYTES,
        );
        // Collapsed cleanly to flat `target` (zero `target_*` partition questions, zero `group_*` choices).
        expect(Object.keys(capturedBody!.questions).filter((k) => k.startsWith('target_'))).toEqual([]);
        const flatTargetCriteria = (capturedBody!.questions.target as { criteria: Record<string, string> }).criteria;
        expect(Object.keys(flatTargetCriteria).filter((k) => k.startsWith('group_'))).toEqual([]);
        expect(res?.terminalStatus).toBe('completed');
        expect(harness.sentCommands).toHaveLength(1);
        expect(harness.sentCommands[0]).toMatchObject({ operation: 'control', ref: 'vis_01', action: 'enable' });
        expect(browserCalls).toHaveLength(0);
        expect(extraToolCalls).toHaveLength(0);
      }

      // 2. Partitioned merged payload with active v2 + large #2553 request + 270 partitioned extra targets
      //    (forces `target_windows`, `target_app`, `target_tools_1`, `target_tools_2` with NO `group_controls` or `target_controls`).
      const runPartitionedV2Case = async (
        label: string,
        prompt: string,
        turnId: string,
        buildOverrides: (body: ReflexDecisionRequestShape) => Record<string, unknown>,
      ) => {
        const setup = makePartitionedTurnSetup(richV2Snapshot, 270);
        let decisionCalls = 0;
        let capturedBody: ReflexDecisionRequestShape | undefined;
        const classifier = createJevReflexClassifier(
          async () => ({ provider: 'jev', endpoint: 'https://api.typesafe.ai/v1/systemone', model: 'jev-test', token: 'tok' }),
          async (_url, init) => {
            decisionCalls += 1;
            capturedBody = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
            return new Response(
              JSON.stringify(makeNativeDecisionResponse(capturedBody, buildOverrides(capturedBody))),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
        );
        const res = await windowsTurn.run(setup.harness.origin, () =>
          runReflexTurn(setup.fullRequest, classifier, prompt, `msg-${turnId}`, new AbortController().signal, {
            source: 'chat',
            budgetMs: 5_000,
            turnId,
          }),
        );
        expect(decisionCalls, label).toBe(1);
        expect(capturedBody, label).toBeDefined();
        assertAllChoiceQuestionsWithin255(capturedBody!, label);
        expect(Buffer.byteLength(JSON.stringify(capturedBody!), 'utf8'), `${label}:bytes`).toBeLessThanOrEqual(
          DEFAULT_WINDOWS_APP_DECISION_MAX_REQUEST_BYTES,
        );

        // Verify exact partition structure: NO phantom `group_controls`, NO zombie `target_controls*`,
        // numbered `target_tools_1` + `target_tools_2` present; Windows partitions retain `none` + 3 terminals
        // scoped to `none`, while `group_tools` stays isolated (`none` + tool targets only, NO Windows sentinels).
        const targetQ = capturedBody!.questions.target as { instructions: string; criteria: Record<string, string> };
        expect(Object.hasOwn(targetQ.criteria, 'group_controls'), `${label}:no-phantom-group_controls`).toBe(false);
        expect(targetQ.instructions, `${label}:no-group_controls-in-instructions`).not.toContain('group_controls');
        expect(targetQ.instructions, `${label}:group_tools-isolated-from-windows-parenthetical`).toContain(
          '(group_windows or group_app)',
        );
        expect(targetQ.instructions, `${label}:group_tools-separate-sentence`).toContain('choose group_tools');
        expect(Object.hasOwn(targetQ.criteria, 'group_windows'), `${label}:group_windows`).toBe(true);
        expect(Object.hasOwn(targetQ.criteria, 'group_app'), `${label}:group_app`).toBe(true);
        expect(Object.hasOwn(targetQ.criteria, 'group_tools'), `${label}:group_tools`).toBe(true);
        expect(
          Object.keys(capturedBody!.questions).filter((k) => k.startsWith('target_controls')),
          `${label}:no-zombie-target_controls`,
        ).toEqual([]);
        expect(Object.hasOwn(capturedBody!.questions, 'target_windows'), `${label}:target_windows`).toBe(true);
        expect(Object.hasOwn(capturedBody!.questions, 'target_app'), `${label}:target_app`).toBe(true);
        expect(Object.hasOwn(capturedBody!.questions, 'target_tools_1'), `${label}:target_tools_1`).toBe(true);
        expect(Object.hasOwn(capturedBody!.questions, 'target_tools_2'), `${label}:target_tools_2`).toBe(true);
        for (const pKey of ['target_windows', 'target_app'] as const) {
          const pQ = capturedBody!.questions[pKey] as { instructions: string; criteria: Record<string, string> };
          expect(Object.hasOwn(pQ.criteria, 'none'), `${label}:${pKey}:none`).toBe(true);
          expect(Object.hasOwn(pQ.criteria, 'windows_command_missing'), `${label}:${pKey}:missing`).toBe(true);
          expect(Object.hasOwn(pQ.criteria, 'windows_command_ambiguous'), `${label}:${pKey}:ambiguous`).toBe(true);
          expect(Object.hasOwn(pQ.criteria, 'windows_command_unsupported'), `${label}:${pKey}:unsupported`).toBe(true);
          expect(pQ.instructions, `${label}:${pKey}:none-scope`).toContain('choose `none`');
          expect(pQ.instructions, `${label}:${pKey}:no-main_agent`).not.toContain('choose `main_agent`');
        }
        for (const pKey of ['target_tools_1', 'target_tools_2'] as const) {
          const pQ = capturedBody!.questions[pKey] as { instructions: string; criteria: Record<string, string> };
          expect(Object.hasOwn(pQ.criteria, 'none'), `${label}:${pKey}:none`).toBe(true);
          expect(Object.hasOwn(pQ.criteria, 'windows_command_missing'), `${label}:${pKey}:no-missing`).toBe(false);
          expect(Object.hasOwn(pQ.criteria, 'windows_command_ambiguous'), `${label}:${pKey}:no-ambiguous`).toBe(false);
          expect(Object.hasOwn(pQ.criteria, 'windows_command_unsupported'), `${label}:${pKey}:no-unsupported`).toBe(false);
          expect(pQ.instructions, `${label}:${pKey}:none-scope`).toContain('choose none');
          expect(pQ.instructions, `${label}:${pKey}:no-main_agent`).not.toContain('choose `main_agent`');
        }
        return { ...setup, res, capturedBody: capturedBody! };
      };

      // 2a. Valid v2 selection on partitioned merged payload (even when base target answers windows_command_missing): 1 Decision, 1 v2 action.
      {
        const out = await runPartitionedV2Case(
          'partitioned-valid-v2',
          'Enable Visible Control 01',
          'turn-part-v2-ok',
          () => ({
            whole_request: noul(0.99),
            target: choice('windows_command_missing', 0.95),
            win_app_route: choice('control', 0.99),
            win_app_control_action: choice('enable', 0.99),
            win_app_control_target: choice('t_0', 0.99),
          }),
        );
        expect(out.res?.terminalStatus).toBe('completed');
        expect(out.harness.sentCommands).toHaveLength(1);
        expect(out.harness.sentCommands[0]).toMatchObject({ operation: 'control', ref: 'vis_01', action: 'enable' });
        expect(out.browserCalls).toHaveLength(0);
        expect(out.extraToolCalls).toHaveLength(0);
      }

      // 2b. Late window target (32nd window `win-32` in `target_windows`) with v2 noncommand: 1 Decision, 1 window action.
      {
        const out = await runPartitionedV2Case(
          'partitioned-late-window',
          'Focus Busy Window 32',
          'turn-part-late-win',
          (body) => {
            const winCriteria = (body.questions.target_windows as { criteria: Record<string, string> }).criteria;
            const win32Choice = Object.entries(winCriteria).find(([, desc]) =>
              desc.includes('"operation":"focus"') && desc.includes('"viewId":"win-32"'),
            )?.[0];
            expect(win32Choice).toBeDefined();
            return {
              whole_request: noul(0.99),
              target: choice('group_windows', 0.98),
              target_windows: choice(win32Choice!, 0.98),
              win_app_route: choice('noncommand', 0.97),
              win_app_pi_analysis: noul(0.02),
            };
          },
        );
        expect(out.res?.terminalStatus).toBe('completed');
        expect(out.harness.sentCommands).toHaveLength(1);
        expect(out.harness.sentCommands[0]).toMatchObject({ operation: 'focus', viewId: 'win-32' });
        expect(out.browserCalls).toHaveLength(0);
        expect(out.extraToolCalls).toHaveLength(0);
      }

      // 2c. Late browser destination (`open_web_url` in `target_app`) with v2 noncommand: 1 Decision, 1 browser action.
      {
        const out = await runPartitionedV2Case(
          'partitioned-late-browser',
          'Open https://example.org/docs',
          'turn-part-late-browser',
          () => ({
            whole_request: noul(0.99),
            target: choice('group_app', 0.98),
            target_app: choice('open_web_url', 0.98),
            win_app_route: choice('noncommand', 0.97),
            win_app_pi_analysis: noul(0.02),
          }),
        );
        expect(out.res?.terminalStatus).toBe('completed');
        expect(out.browserCalls).toEqual([{ goal: 'Open https://example.org/docs', url: 'https://example.org/docs' }]);
        expect(out.harness.sentCommands).toHaveLength(0);
        expect(out.extraToolCalls).toHaveLength(0);
      }

      // 2d. Late partitioned extra tool target past option #255 (in `target_tools_2`) with v2 noncommand: 1 Decision, 1 tool action.
      {
        let tool270Choice: string | undefined;
        const out = await runPartitionedV2Case(
          'partitioned-late-extra-tool',
          'Run safe extra tool 270',
          'turn-part-late-tool',
          (body) => {
            const t2Criteria = (body.questions.target_tools_2 as { criteria: Record<string, string> }).criteria;
            tool270Choice = Object.entries(t2Criteria).find(([, desc]) =>
              desc.startsWith('safe_extra_tool_270 '),
            )?.[0];
            return {
              whole_request: noul(0.99),
              target: choice('group_tools', 0.98),
              target_tools_2: choice(tool270Choice ?? 'none', 0.98),
              win_app_route: choice('noncommand', 0.97),
              win_app_pi_analysis: noul(0.02),
            };
          },
        );
        expect(tool270Choice).toBeDefined();
        expect(out.res?.tool).toBe('safe_extra_tool_270');
        expect(out.extraToolCalls).toHaveLength(1);
        expect(out.extraToolCalls[0]?.name).toBe('safe_extra_tool_270');
        expect(out.harness.sentCommands).toHaveLength(0);
        expect(out.browserCalls).toHaveLength(0);
      }

      // 2e. Ambiguity across non-Windows numbered utility chunks (`target_tools_1` AND `target_tools_2` both pick
      //     concrete tools): `group_tools` is isolated from Windows terminals -> 1 Decision, 0 actions, clean defer (`null`).
      {
        let tool001Choice: string | undefined;
        let tool270Choice: string | undefined;
        const out = await runPartitionedV2Case(
          'partitioned-chunk-ambiguity',
          'Run one of the extra tools',
          'turn-part-ambig-chunk',
          (body) => {
            const t1Criteria = (body.questions.target_tools_1 as { criteria: Record<string, string> }).criteria;
            const t2Criteria = (body.questions.target_tools_2 as { criteria: Record<string, string> }).criteria;
            tool001Choice = Object.entries(t1Criteria).find(([, desc]) =>
              desc.startsWith('safe_extra_tool_001 '),
            )?.[0];
            tool270Choice = Object.entries(t2Criteria).find(([, desc]) =>
              desc.startsWith('safe_extra_tool_270 '),
            )?.[0];
            return {
              whole_request: noul(0.99),
              target: choice('group_tools', 0.98),
              target_tools_1: choice(tool001Choice ?? 'none', 0.95),
              target_tools_2: choice(tool270Choice ?? 'none', 0.94),
              win_app_route: choice('noncommand', 0.97),
              win_app_pi_analysis: noul(0.02),
            };
          },
        );
        expect(tool001Choice).toBeDefined();
        expect(tool270Choice).toBeDefined();
        expect(out.res).toBeNull();
        expect(out.harness.sentCommands).toHaveLength(0);
        expect(out.browserCalls).toHaveLength(0);
        expect(out.extraToolCalls).toHaveLength(0);
      }

      // 2f. Unlisted control on partitioned merged payload: 1 Decision, 0 actions, terminal missing (`unlisted_control`).
      {
        const out = await runPartitionedV2Case(
          'partitioned-unlisted-control',
          'Enable Warp Drive switch',
          'turn-part-unlisted',
          () => ({
            whole_request: noul(0.99),
            target: choice('main_agent', 0.96),
            win_app_route: choice('control', 0.99),
            win_app_control_action: choice('enable', 0.98),
            win_app_control_target: choice('unlisted', 0.99),
          }),
        );
        expect(out.res).toMatchObject({
          tool: 'windows_command',
          outcome: 'error',
          terminalStatus: 'missing',
          arguments: expect.objectContaining({ reason: 'target_not_advertised' }),
        });
        expect(out.harness.sentCommands).toHaveLength(0);
        expect(out.browserCalls).toHaveLength(0);
        expect(out.extraToolCalls).toHaveLength(0);
      }

      // 3. Genuine v1 fallback on the EXACT same large #2553 request (legacy v1 client without version:2):
      //    v2 is ineligible, `rebuildBaseRequestForTargets` is NOT called, full `#2553` partitioning
      //    preserves `group_controls` + `target_controls`, and a selected v1 control dispatches ONCE.
      {
        const { harness, fullRequest, browserCalls, extraToolCalls } = makePartitionedTurnSetup(legacyV1Snapshot, 270);
        let decisionCalls = 0;
        let capturedBody: ReflexDecisionRequestShape | undefined;
        let openVis01: string | undefined;
        const classifier = createJevReflexClassifier(
          async () => ({ provider: 'jev', endpoint: 'https://api.typesafe.ai/v1/systemone', model: 'jev-test', token: 'tok' }),
          async (_url, init) => {
            decisionCalls += 1;
            capturedBody = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
            const ctrlCriteria = (capturedBody.questions.target_controls as { criteria: Record<string, string> }).criteria;
            openVis01 = Object.entries(ctrlCriteria).find(([, desc]) =>
              desc.includes('"operation":"control"') && desc.includes('"ref":"vis_01"') && desc.includes('"action":"open"'),
            )?.[0];
            return new Response(
              JSON.stringify(makeNativeDecisionResponse(capturedBody, {
                whole_request: noul(0.99),
                target: choice('group_controls', 0.98),
                target_controls: choice(openVis01 ?? 'none', 0.98),
              })),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
        );
        const res = await windowsTurn.run(harness.origin, () =>
          runReflexTurn(fullRequest, classifier, 'Open Visible Control 01', 'part-v1-fallback', new AbortController().signal, {
            source: 'chat',
            budgetMs: 5_000,
            turnId: 'turn-part-v1-fallback',
          }),
        );
        expect(openVis01).toBeDefined();
        expect(decisionCalls).toBe(1);
        expect(capturedBody).toBeDefined();
        assertAllChoiceQuestionsWithin255(capturedBody!, 'genuine-v1-fallback');
        const v1TargetCriteria = (capturedBody!.questions.target as { criteria: Record<string, string> }).criteria;
        expect(Object.hasOwn(v1TargetCriteria, 'group_controls')).toBe(true);
        expect(Object.hasOwn(capturedBody!.questions, 'target_controls')).toBe(true);
        expect(Object.hasOwn(capturedBody!.questions, 'win_app_route')).toBe(false);
        expect(res?.terminalStatus).toBe('completed');
        expect(harness.sentCommands).toHaveLength(1);
        expect(harness.sentCommands[0]).toMatchObject({ operation: 'control', ref: 'vis_01', action: 'open' });
        expect(browserCalls).toHaveLength(0);
        expect(extraToolCalls).toHaveLength(0);
      }

      // 4. Shared byte budget enforcement: when a tighter caller `maxRequestBytes` is smaller than the
      //    merged partitioned payload, `reflex.ts` forwards the shared cap so v2 degrades cleanly within
      //    the cap in 1 Decision call and dispatches ZERO actions.
      {
        const { harness, fullRequest, browserCalls, extraToolCalls } = makePartitionedTurnSetup(richV2Snapshot, 270);
        const tightCapBytes = 12_000;
        let decisionCalls = 0;
        let capturedBody: ReflexDecisionRequestShape | undefined;
        const classifier = createJevReflexClassifier(
          async () => ({ provider: 'jev', endpoint: 'https://api.typesafe.ai/v1/systemone', model: 'jev-test', token: 'tok' }),
          async (_url, init) => {
            decisionCalls += 1;
            capturedBody = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
            return new Response(
              JSON.stringify(makeNativeDecisionResponse(capturedBody, {
                win_app_route: choice('control', 0.99),
              })),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
          { maxRequestBytes: tightCapBytes },
        );
        const res = await windowsTurn.run(harness.origin, () =>
          runReflexTurn(fullRequest, classifier, 'Enable Visible Control 01', 'part-tight-bytes', new AbortController().signal, {
            source: 'chat',
            budgetMs: 5_000,
            turnId: 'turn-part-tight-bytes',
          }),
        );
        expect(decisionCalls).toBe(1);
        expect(capturedBody).toBeDefined();
        expect(Buffer.byteLength(JSON.stringify(capturedBody!), 'utf8')).toBeLessThanOrEqual(tightCapBytes);
        expect(Object.hasOwn(capturedBody!.questions, 'win_app_route')).toBe(true);
        expect(Object.hasOwn(capturedBody!.questions, 'target')).toBe(false);
        expect(Object.keys(capturedBody!.questions).filter((k) => k.startsWith('target_'))).toEqual([]);
        expect(res).toMatchObject({
          tool: 'windows_command',
          outcome: 'error',
          terminalStatus: 'failed',
          arguments: expect.objectContaining({ reason: 'decision_request_too_large' }),
        });
        expect(harness.sentCommands).toHaveLength(0);
        expect(browserCalls).toHaveLength(0);
        expect(extraToolCalls).toHaveLength(0);
      }
    });

    it('preserves #2553 7e2297c0e spoken-vs-literal conflict guard, provider question IDs, URL query/fragment, raw CRLF token alignment, v2 vs utility precedence, and 256 KiB pre-send cap', async () => {
      const snapshot = makeRichV2Snapshot({
        revision: 'rev-2553-7e2297',
        targetCount: 12,
        recentCount: 4,
        includeDraftWindow: true,
        draftBody: 'Hi Alex, let us meet at 14:00 to review the docs.',
      });

      const makeCombinedSetup = (extraToolCount: number, customSnapshot: WorkspaceSnapshot = snapshot) => {
        const harness = createTestHarness({ snapshot: customSnapshot });
        const browserCalls: Array<Record<string, unknown>> = [];
        const utilityCalls: Array<{ readonly name: string; readonly args: Record<string, unknown> }> = [];
        const extraTools: RegisteredTool[] = Array.from({ length: extraToolCount }, (_, i) => {
          const name = `safe_util_tool_${String(i + 1).padStart(3, '0')}`;
          return {
            name,
            moduleId: 'util',
            description: `Run safe utility tool ${i + 1}`,
            inputSchema: { type: 'object', properties: {} },
            reflexSafe: true,
            execute: async (args) => {
              const record = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
              utilityCalls.push({ name, args: record });
              return { ok: true, id: i + 1 };
            },
          };
        });
        const browserTool: RegisteredTool = {
          name: 'browser_do',
          moduleId: 'browser',
          description: 'Control shared browser tab or open website',
          inputSchema: { type: 'object', properties: { goal: { type: 'string' }, url: { type: 'string' } } },
          reflexSafe: true,
          execute: async (args) => {
            const record = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
            browserCalls.push(record);
            return { status: 'completed', navigated: true, url: record.url };
          },
        };
        const registeredTools: readonly RegisteredTool[] = [
          { ...workspaceCommandTool, moduleId: 'core' },
          browserTool,
          ...extraTools,
        ];
        const toolMap = new Map<string, RegisteredTool>(registeredTools.map((t) => [t.name, t]));
        const fullRequest = Object.assign(Object.create(Object.getPrototypeOf(harness.request)), harness.request, {
          routeOptions: { url: '/chat' },
          compileValidationSchema: () => () => true,
          log: {
            info: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
            debug: vi.fn(),
            trace: vi.fn(),
            fatal: vi.fn(),
          },
          server: Object.assign(Object.create(Object.getPrototypeOf(harness.request.server)), harness.request.server, {
            jarvisTools: {
              list: () => registeredTools,
              get: (name: string) => toolMap.get(name),
            },
            jarvisActivityHub: { publish: vi.fn() },
            systemHealthDiagnostics: { record: vi.fn() },
          }),
        }) as FastifyRequest;
        return { harness, fullRequest, browserCalls, utilityCalls };
      };

      // A. Literal vs spoken address conflict guard + exact provider question IDs + URL ?query/#fragment
      //    verified on BOTH flat (extraToolCount = 1) and partitioned (extraToolCount = 270) v2-merged requests.
      const literalUrl = 'https://example.org/docs?tab=1&mode=edit#section-2';
      const mixedPrompt = `Open ${literalUrl} or dr dot dk`;
      for (const mode of [
        { label: 'flat', extraTools: 1 },
        { label: 'partitioned', extraTools: 270 },
      ] as const) {
        // A1: Conflict — model selects BOTH literal `open_web_url` AND spoken `dr dot dk` -> blocked (null, 0 actions).
        {
          const setup = makeCombinedSetup(mode.extraTools);
          let capturedBody: ReflexDecisionRequestShape | undefined;
          let startIdx = -1;
          let endIdx = -1;
          let sepChoice: string | undefined;
          const classifier = createJevReflexClassifier(
            async () => ({ provider: 'jev', endpoint: 'https://api.typesafe.ai/v1/systemone', model: 'jev-test', token: 'tok' }),
            async (_url, init) => {
              capturedBody = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
              const tokens = (capturedBody.state as { text_tokens?: readonly string[] }).text_tokens ?? [];
              startIdx = tokens.findIndex((t) => t.endsWith(': dr'));
              endIdx = tokens.findIndex((t) => t.endsWith(': dk'));
              const sepCriteria = (capturedBody.questions.spoken_domain_separator as { criteria?: Record<string, string> } | undefined)?.criteria ?? {};
              sepChoice = Object.entries(sepCriteria).find(([, desc]) => desc.includes('"dot"'))?.[0];
              const overrides: Record<string, unknown> = {
                whole_request: noul(0.99),
                win_app_route: choice('noncommand', 0.98),
                win_app_pi_analysis: noul(0.02),
                spoken_domain_start: choice(`tok_${startIdx}`, 0.98),
                spoken_domain_end: choice(`tok_${endIdx}`, 0.98),
                spoken_domain_separator: choice(sepChoice ?? 'none', 0.98),
                ...(mode.label === 'partitioned'
                  ? { target: choice('group_app', 0.98), target_app: choice('open_web_url', 0.98) }
                  : { target: choice('open_web_url', 0.98) }),
              };
              return new Response(
                JSON.stringify(makeNativeDecisionResponse(capturedBody, overrides)),
                { status: 200, headers: { 'content-type': 'application/json' } },
              );
            },
          );
          const res = await windowsTurn.run(setup.harness.origin, () =>
            runReflexTurn(setup.fullRequest, classifier, mixedPrompt, `msg-conflict-${mode.label}`, new AbortController().signal, {
              source: 'chat',
              budgetMs: 5_000,
              turnId: `turn-conflict-${mode.label}`,
            }),
          );
          expect(capturedBody, `${mode.label}:capturedBody`).toBeDefined();
          expect(startIdx, `${mode.label}:startIdx`).toBeGreaterThanOrEqual(0);
          expect(endIdx, `${mode.label}:endIdx`).toBeGreaterThan(startIdx);
          expect(sepChoice, `${mode.label}:sepChoice`).toBeDefined();
          // Exact provider question IDs preserved untouched through v2 augmentation.
          expect(Object.hasOwn(capturedBody!.questions, 'spoken_domain_start'), `${mode.label}:spoken_domain_start`).toBe(true);
          expect(Object.hasOwn(capturedBody!.questions, 'spoken_domain_end'), `${mode.label}:spoken_domain_end`).toBe(true);
          expect(Object.hasOwn(capturedBody!.questions, 'spoken_domain_separator'), `${mode.label}:spoken_domain_separator`).toBe(true);
          expect(res, `${mode.label}:conflict-ambiguous`).toMatchObject({
            tool: 'windows_command',
            outcome: 'refused',
            terminalStatus: 'ambiguous',
          });
          expect(setup.browserCalls, `${mode.label}:zero-browser-calls`).toHaveLength(0);
          expect(setup.harness.sentCommands, `${mode.label}:zero-win-commands`).toHaveLength(0);
          expect(setup.utilityCalls, `${mode.label}:zero-util-calls`).toHaveLength(0);
        }

        // A2: Literal URL only (`spoken_domain_* = none`) -> preserves exact `?query` and `#fragment` verbatim.
        {
          const setup = makeCombinedSetup(mode.extraTools);
          const classifier = createJevReflexClassifier(
            async () => ({ provider: 'jev', endpoint: 'https://api.typesafe.ai/v1/systemone', model: 'jev-test', token: 'tok' }),
            async (_url, init) => {
              const body = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
              const overrides: Record<string, unknown> = {
                whole_request: noul(0.99),
                win_app_route: choice('noncommand', 0.98),
                win_app_pi_analysis: noul(0.02),
                ...(mode.label === 'partitioned'
                  ? { target: choice('group_app', 0.98), target_app: choice('open_web_url', 0.98) }
                  : { target: choice('open_web_url', 0.98) }),
              };
              return new Response(
                JSON.stringify(makeNativeDecisionResponse(body, overrides)),
                { status: 200, headers: { 'content-type': 'application/json' } },
              );
            },
          );
          const res = await windowsTurn.run(setup.harness.origin, () =>
            runReflexTurn(setup.fullRequest, classifier, `Open ${literalUrl} now`, `msg-url-${mode.label}`, new AbortController().signal, {
              source: 'chat',
              budgetMs: 5_000,
              turnId: `turn-url-${mode.label}`,
            }),
          );
          expect(res?.terminalStatus, `${mode.label}:url-completed`).toBe('completed');
          expect(setup.browserCalls, `${mode.label}:url-query-fragment`).toEqual([
            { goal: `Open ${literalUrl}`, url: literalUrl },
          ]);
          expect(setup.harness.sentCommands).toHaveLength(0);
          expect(setup.utilityCalls).toHaveLength(0);
        }
      }

      // B. Raw owner text with leading whitespace + CRLF anchors `state.text`, `state.text_tokens`,
      //    and `state.windows_app` edit spans identically through v2 augmentation.
      {
        const rawOwnerText = '  Open dr dot dk\r\nReplace "14:00" with "15:30"';
        const setup = makeCombinedSetup(1);
        let capturedBody: ReflexDecisionRequestShape | undefined;
        let drIdx = -1;
        let dkIdx = -1;
        let sepChoice: string | undefined;
        const classifier = createJevReflexClassifier(
          async () => ({ provider: 'jev', endpoint: 'https://api.typesafe.ai/v1/systemone', model: 'jev-test', token: 'tok' }),
          async (_url, init) => {
            capturedBody = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
            const tokens = (capturedBody.state as { text_tokens?: readonly string[] }).text_tokens ?? [];
            drIdx = tokens.findIndex((t) => t.endsWith(': dr'));
            dkIdx = tokens.findIndex((t) => t.endsWith(': dk'));
            const sepCriteria = (capturedBody.questions.spoken_domain_separator as { criteria?: Record<string, string> } | undefined)?.criteria ?? {};
            sepChoice = Object.entries(sepCriteria).find(([, desc]) => desc.includes('"dot"'))?.[0];
            return new Response(
              JSON.stringify(makeNativeDecisionResponse(capturedBody, {
                whole_request: noul(0.99),
                target: choice('open_web_spoken', 0.98),
                spoken_domain_start: choice(`tok_${drIdx}`, 0.98),
                spoken_domain_end: choice(`tok_${dkIdx}`, 0.98),
                spoken_domain_separator: choice(sepChoice ?? 'none', 0.98),
                win_app_route: choice('noncommand', 0.98),
                win_app_pi_analysis: noul(0.02),
              })),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
        );
        const res = await windowsTurn.run(setup.harness.origin, () =>
          runReflexTurn(setup.fullRequest, classifier, rawOwnerText, 'msg-raw-crlf', new AbortController().signal, {
            source: 'chat',
            budgetMs: 5_000,
            turnId: 'turn-raw-crlf',
          }),
        );
        expect(capturedBody).toBeDefined();
        expect(drIdx).toBe(1);
        expect(dkIdx).toBe(3);
        expect(sepChoice).toBeDefined();
        const state = capturedBody!.state as {
          text: string;
          text_tokens?: readonly string[];
          windows_app?: {
            owner_spans?: {
              spans: ReadonlyArray<{ id: string; start: number; end: number; preview: string }>;
              tokens: ReadonlyArray<{ id: string; start: number; end: number; text: string; line: number }>;
            };
          };
        };
        // Exact raw text preserved with leading spaces and `\r\n` (not trimmed/normalized).
        expect(state.text).toBe(rawOwnerText);
        expect(state.text_tokens).toEqual([
          '0: Open',
          '1: dr',
          '2: dot',
          '3: dk',
          '4: Replace',
          '5: "14:00"',
          '6: with',
          '7: "15:30"',
        ]);
        // Both `owner_spans.spans` (quoted `"14:00"`/`"15:30"`) and `owner_spans.tokens` anchor to the exact same
        // raw owner text including the 2 leading spaces (`tok_0.start === 2`) and `\r\n` (`line: 2`).
        const ownerSpans = state.windows_app?.owner_spans;
        expect(ownerSpans).toBeDefined();
        expect(ownerSpans!.spans.length).toBeGreaterThanOrEqual(2);
        expect(ownerSpans!.tokens.length).toBeGreaterThanOrEqual(8);
        expect(ownerSpans!.tokens[0]?.start).toBe(2);
        expect(ownerSpans!.tokens.find((t) => t.text === 'Replace')?.line).toBe(2);
        for (const tok of ownerSpans!.tokens) {
          expect(rawOwnerText.slice(tok.start, tok.end)).toBe(tok.text);
        }
        for (const span of ownerSpans!.spans) {
          expect(rawOwnerText.slice(span.start, span.end)).toBe(span.preview);
        }
        expect(res?.terminalStatus).toBe('completed');
        expect(setup.browserCalls).toEqual([{ goal: 'Open https://dr.dk/', url: 'https://dr.dk/' }]);
        expect(setup.harness.sentCommands).toHaveLength(0);
      }

      // C. V2 decode precedence vs ordinary utility routes without double action:
      //    C1: v2 control wins over simultaneously selected base utility route -> 1 v2 action, 0 utility actions.
      //    C2: v2 noncommand defers to ordinary utility route -> 0 v2 actions, 1 utility action.
      {
        const setup = makeCombinedSetup(1);
        const classifier = createJevReflexClassifier(
          async () => ({ provider: 'jev', endpoint: 'https://api.typesafe.ai/v1/systemone', model: 'jev-test', token: 'tok' }),
          async (_url, init) => {
            const body = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
            const targetCriteria = (body.questions.target as { criteria: Record<string, string> }).criteria;
            const utilChoice = Object.entries(targetCriteria).find(([, desc]) =>
              desc.startsWith('safe_util_tool_001 '),
            )?.[0];
            expect(utilChoice).toBeDefined();
            return new Response(
              JSON.stringify(makeNativeDecisionResponse(body, {
                whole_request: noul(0.99),
                target: choice(utilChoice!, 0.98),
                win_app_route: choice('control', 0.99),
                win_app_control_action: choice('enable', 0.99),
                win_app_control_target: choice('t_0', 0.99),
              })),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
        );
        const res = await windowsTurn.run(setup.harness.origin, () =>
          runReflexTurn(setup.fullRequest, classifier, 'Enable Visible Control 01', 'msg-v2-vs-util', new AbortController().signal, {
            source: 'chat',
            budgetMs: 5_000,
            turnId: 'turn-v2-vs-util',
          }),
        );
        expect(res?.terminalStatus).toBe('completed');
        expect(setup.harness.sentCommands).toHaveLength(1);
        expect(setup.utilityCalls).toHaveLength(0);
      }
      {
        const setup = makeCombinedSetup(1);
        const classifier = createJevReflexClassifier(
          async () => ({ provider: 'jev', endpoint: 'https://api.typesafe.ai/v1/systemone', model: 'jev-test', token: 'tok' }),
          async (_url, init) => {
            const body = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
            const targetCriteria = (body.questions.target as { criteria: Record<string, string> }).criteria;
            const utilChoice = Object.entries(targetCriteria).find(([, desc]) =>
              desc.startsWith('safe_util_tool_001 '),
            )?.[0];
            expect(utilChoice).toBeDefined();
            return new Response(
              JSON.stringify(makeNativeDecisionResponse(body, {
                whole_request: noul(0.99),
                target: choice(utilChoice!, 0.98),
                win_app_route: choice('noncommand', 0.98),
                win_app_pi_analysis: noul(0.02),
              })),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
        );
        const res = await windowsTurn.run(setup.harness.origin, () =>
          runReflexTurn(setup.fullRequest, classifier, 'Run safe utility tool 1', 'msg-util-when-v2-none', new AbortController().signal, {
            source: 'chat',
            budgetMs: 5_000,
            turnId: 'turn-util-when-v2-none',
          }),
        );
        expect(res?.tool).toBe('safe_util_tool_001');
        expect(setup.utilityCalls).toHaveLength(1);
        expect(setup.harness.sentCommands).toHaveLength(0);
      }

      // D. Merged planner 256 KiB pre-send budget enforced even when caller base `maxRequestBytes` is 512 KiB.
      //    Create a valid v2 snapshot + enough extra utility tools with long descriptions that the un-degraded
      //    merged payload exceeds 256 KiB while remaining under 512 KiB; verify the pre-send cap keeps every
      //    outbound Decision body <= 256 KiB and degrades cleanly with zero dispatched actions.
      {
        const harness = createTestHarness({ snapshot });
        const utilityCalls: Array<{ readonly name: string }> = [];
        const namePad = 'x'.repeat(180);
        const extraTools: RegisteredTool[] = Array.from({ length: 1200 }, (_, i) => {
          const name = `safe_big_util_${namePad}_${String(i + 1).padStart(4, '0')}`;
          return {
            name,
            moduleId: 'util',
            description: `Run safe utility ${i + 1}`,
            inputSchema: { type: 'object', properties: {} },
            reflexSafe: true,
            execute: async () => {
              utilityCalls.push({ name });
              return { ok: true };
            },
          };
        });
        const registeredTools: readonly RegisteredTool[] = [
          { ...workspaceCommandTool, moduleId: 'core' },
          ...extraTools,
        ];
        const toolMap = new Map<string, RegisteredTool>(registeredTools.map((t) => [t.name, t]));
        const fullRequest = Object.assign(Object.create(Object.getPrototypeOf(harness.request)), harness.request, {
          routeOptions: { url: '/chat' },
          compileValidationSchema: () => () => true,
          log: {
            info: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
            debug: vi.fn(),
            trace: vi.fn(),
            fatal: vi.fn(),
          },
          server: Object.assign(Object.create(Object.getPrototypeOf(harness.request.server)), harness.request.server, {
            jarvisTools: {
              list: () => registeredTools,
              get: (name: string) => toolMap.get(name),
            },
            jarvisActivityHub: { publish: vi.fn() },
            systemHealthDiagnostics: { record: vi.fn() },
          }),
        }) as FastifyRequest;
        const sentSizes: number[] = [];
        let capturedBody: ReflexDecisionRequestShape | undefined;
        const classifier = createJevReflexClassifier(
          async () => ({ provider: 'jev', endpoint: 'https://api.typesafe.ai/v1/systemone', model: 'jev-test', token: 'tok' }),
          async (_url, init) => {
            const raw = String(init?.body ?? '');
            sentSizes.push(Buffer.byteLength(raw, 'utf8'));
            capturedBody = JSON.parse(raw) as ReflexDecisionRequestShape;
            return new Response(
              JSON.stringify(makeNativeDecisionResponse(capturedBody, {
                win_app_route: choice('control', 0.99),
              })),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
          { maxRequestBytes: 512 * 1024 },
        );
        const res = await windowsTurn.run(harness.origin, () =>
          runReflexTurn(fullRequest, classifier, 'Enable Visible Control 01', 'msg-256k-cap', new AbortController().signal, {
            source: 'chat',
            budgetMs: 5_000,
            turnId: 'turn-256k-cap',
          }),
        );
        // Blocked strictly before sending: zero outbound HTTP calls (never sends a >256 KiB body even when
        // base `maxRequestBytes` is 512 KiB), terminal `decision_request_too_large`, zero actions.
        expect(sentSizes).toHaveLength(0);
        expect(capturedBody).toBeUndefined();
        expect(res).toMatchObject({
          tool: 'windows_command',
          outcome: 'error',
          terminalStatus: 'failed',
          arguments: expect.objectContaining({ reason: 'decision_request_too_large' }),
        });
        expect(harness.sentCommands).toHaveLength(0);
        expect(utilityCalls).toHaveLength(0);
      }
    });
  });

  describe('real backend Chat & Decision provider v2 integration (#2563)', () => {
    it('createSingleAttemptDecisionSender enforces max 1 provider attempt with typed JevFailure receipts and zero retry on 429, Microsoft 404, malformed JSON, and pre-fetch abort', async () => {
      // 1. HTTP 429 -> single attempt, typed decision_rate_limited, zero dispatch/PI fallback.
      const h429 = createTestHarness();
      let calls429 = 0;
      const sender429 = createSingleAttemptDecisionSender(
        async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
        async () => {
          calls429 += 1;
          return new Response('slow down', { status: 429, headers: { 'retry-after': '0' } });
        },
      );
      const res429 = await windowsTurn.run(h429.origin, () =>
        runWindowsAppDecisionTurn(
          h429.request,
          makeBaseDecisionRequest('Turn on Dark mode'),
          sender429,
          new AbortController().signal,
          { text: 'Turn on Dark mode', timeZone: OWNER_ZONE },
        ),
      );
      expect(calls429).toBe(1);
      expect(res429.decisionCalls).toBe(1);
      expect(res429.outcome).toMatchObject({
        kind: 'error',
        code: 'unavailable',
        reason: 'decision_rate_limited',
        terminal: true,
        retryable: false,
        fallbackToPi: false,
        dispatchState: 'not_sent',
        dispatched: false,
      });
      expect(h429.sentCommands).toHaveLength(0);

      // 2. Microsoft multi-host HTTP 404 through real createDecisionResolver -> single attempt ONLY (no host fallback loop), typed decision_http_404.
      let msFetchCalls = 0;
      const msDecisions = createDecisionResolver({
        getProvider: async () => 'microsoft',
        getJevApiKey: async () => undefined,
        microsoft: {
          hosts: [
            'https://foundry-a.services.ai.azure.com',
            'https://foundry-b.services.ai.azure.com',
          ],
          deployment: 'decision-1',
          getToken: async () => 'ms-test-token',
        },
        fetcher: async () => {
          msFetchCalls += 1;
          return new Response('not found', { status: 404 });
        },
      });
      const h404 = createTestHarness();
      const sender404 = createSingleAttemptDecisionSender(msDecisions.resolve, msDecisions.fetch);
      const res404 = await windowsTurn.run(h404.origin, () =>
        runWindowsAppDecisionTurn(
          h404.request,
          makeBaseDecisionRequest('Turn on Dark mode'),
          sender404,
          new AbortController().signal,
          { text: 'Turn on Dark mode', timeZone: OWNER_ZONE },
        ),
      );
      expect(msFetchCalls).toBe(1);
      expect(res404.decisionCalls).toBe(1);
      expect(res404.outcome).toMatchObject({
        kind: 'error',
        code: 'unavailable',
        reason: 'decision_http_404',
        terminal: true,
        retryable: false,
        fallbackToPi: false,
        dispatchState: 'not_sent',
      });
      expect(h404.sentCommands).toHaveLength(0);

      // Standard non-v2 decisions.fetch still performs Microsoft multi-host failover on 404.
      let legacyFallbackCalls = 0;
      const legacyDecisions = createDecisionResolver({
        getProvider: async () => 'microsoft',
        getJevApiKey: async () => undefined,
        microsoft: {
          hosts: [
            'https://foundry-a.services.ai.azure.com',
            'https://foundry-b.services.ai.azure.com',
          ],
          deployment: 'decision-1',
          getToken: async () => 'ms-test-token',
        },
        fetcher: async () => {
          legacyFallbackCalls += 1;
          return legacyFallbackCalls === 1
            ? new Response('not found', { status: 404 })
            : new Response(JSON.stringify({ answers: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
        },
      });
      const legacyTarget = await legacyDecisions.resolve();
      expect(legacyTarget).toBeDefined();
      const legacyRes = await legacyDecisions.fetch(legacyTarget!.endpoint, {
        method: 'POST',
        body: '{}',
      });
      expect(legacyRes.status).toBe(200);
      expect(legacyFallbackCalls).toBe(2);

      // 3. Malformed JSON response -> single attempt, typed decision_invalid_answer.
      const hBadJson = createTestHarness();
      let badJsonCalls = 0;
      const senderBadJson = createSingleAttemptDecisionSender(
        async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
        async () => {
          badJsonCalls += 1;
          return new Response('not-json', { status: 200, headers: { 'content-type': 'text/plain' } });
        },
      );
      const resBadJson = await windowsTurn.run(hBadJson.origin, () =>
        runWindowsAppDecisionTurn(
          hBadJson.request,
          makeBaseDecisionRequest('Turn on Dark mode'),
          senderBadJson,
          new AbortController().signal,
          { text: 'Turn on Dark mode', timeZone: OWNER_ZONE },
        ),
      );
      expect(badJsonCalls).toBe(1);
      expect(resBadJson.decisionCalls).toBe(1);
      expect(resBadJson.outcome).toMatchObject({
        kind: 'error',
        code: 'failed',
        reason: 'decision_invalid_answer',
        terminal: true,
        retryable: false,
        fallbackToPi: false,
      });

      // 4. Already-aborted signal before fetch -> 0 provider attempts, cancelled terminal receipt.
      const hAbort = createTestHarness();
      let abortFetchCalls = 0;
      const senderAbort = createSingleAttemptDecisionSender(
        async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
        async () => {
          abortFetchCalls += 1;
          return new Response('{}', { status: 200 });
        },
      );
      const aborted = new AbortController();
      aborted.abort();
      const resAbort = await windowsTurn.run(hAbort.origin, () =>
        runWindowsAppDecisionTurn(
          hAbort.request,
          makeBaseDecisionRequest('Turn on Dark mode'),
          senderAbort,
          aborted.signal,
          { text: 'Turn on Dark mode', timeZone: OWNER_ZONE },
        ),
      );
      expect(abortFetchCalls).toBe(0);
      expect(resAbort.decisionCalls).toBe(0);
      expect(resAbort.outcome).toMatchObject({
        kind: 'error',
        code: 'unavailable',
        reason: 'cancelled',
        terminal: true,
        retryable: false,
        fallbackToPi: false,
      });
    });

    it('real Chat route exercises v1 navigation, safe PC tool, v2 control + separatePiAnalysis replay guard, ordinary conversation, and Microsoft 404/malformed base failure receipts with zero duplicate PI action', async () => {
      const chatConfig = loadConfig({
        STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net',
      });
      const owner = chatConfig.auth.ownerObjectId;

      const workspaceCommandsSent: WorkspaceCommand[] = [];
      const pcMediaCalls: Array<Record<string, unknown>> = [];
      const piInputs: ConversationAgentInput[] = [];
      const messages: Array<{ id: string; sessionId: string; role: string; text: string; replyToTurnId?: string }> = [];
      const decisionBodies: ReflexDecisionRequestShape[] = [];
      let decisionFetchCalls = 0;
      let nextDecisionHandler: (body: ReflexDecisionRequestShape) => Response = () => new Response('unset', { status: 500 });

      const decisions = createDecisionResolver({
        getProvider: async () => 'microsoft',
        getJevApiKey: async () => undefined,
        microsoft: {
          hosts: [
            'https://foundry-chat-a.services.ai.azure.com',
            'https://foundry-chat-b.services.ai.azure.com',
          ],
          deployment: 'decision-1',
          getToken: async () => 'ms-test-token',
        },
        fetcher: async (_url, init) => {
          decisionFetchCalls += 1;
          const parsed = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
          decisionBodies.push(parsed);
          return nextDecisionHandler(parsed);
        },
      });
      const reflexClassifier = createJevReflexClassifier(decisions.resolve, decisions.fetch);

      const store = {
        getSession: async (id: string) => ({ id, channel: 'chat', language: 'en', startedAt: new Date(), endedAt: null }),
        addMessage: async (input: { sessionId: string; role: 'dan' | 'jarvis'; text: string; model: string | null; replyToTurnId?: string }) => {
          const message = {
            id: String(400_000 + messages.length + 1),
            sessionId: input.sessionId,
            role: input.role,
            text: input.text,
            model: input.model,
            at: new Date(),
            ...(input.replyToTurnId ? { replyToTurnId: input.replyToTurnId } : {}),
          };
          messages.push(message);
          return message;
        },
        getHistory: async () => ({ messages }),
        getDanMessagesAfter: async () => [],
        readRecentUserMessages: async () => [],
      } as unknown as ConversationStore;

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

      const browserAgent = createBrowserAgent(
        { decide: vi.fn(async () => ({ operation: 'done' as const, confidence: 1 })) },
        { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' as const }) },
      );

      let duplicatePiReplayObserved: unknown;
      let duplicatePcMediaReplayObserved: unknown;
      let invokeControl = true;
      const controlToolResults: Array<Record<string, unknown>> = [];
      const piAuth = createPiAuth(chatConfig.auth.tenantId, 'X'.repeat(43));
      const piBearer = `Bearer ${piAuth.dispatch.token}`;
      const appBox: { current?: ReturnType<typeof buildApp> } = {};
      const app = buildApp(chatConfig, createLogger({ ...chatConfig, logLevel: 'silent' } as unknown as typeof chatConfig), {
        modules: [
          coreModule,
          createConversationModule(),
          createBrowserAgentModule(browserAgent),
          { id: 'pc', tools: [pcMediaTool], registerRoutes: async () => {} },
        ],
        auth: async () => ({ objectId: owner, tenantId: chatConfig.auth.tenantId, displayName: 'Owner' }),
        piAuth,
        conversationStore: store,
        piAgent: {
          async *stream(input) {
            piInputs.push(input);
            if (invokeControl) {
              const controlRes = await appBox.current!.inject({
                method: 'POST',
                url: '/tools/control_windows',
                headers: {
                  authorization: piBearer,
                  'x-jarvis-pi': 'turn',
                  'x-jarvis-message-id': input.messageId,
                  'content-type': 'application/json',
                },
                payload: { request: input.text },
              });
              const controlBody = controlRes.json() as Record<string, unknown>;
              controlToolResults.push(controlBody);
              const resultObj = (controlBody.result && typeof controlBody.result === 'object'
                ? controlBody.result
                : {}) as Record<string, unknown>;
              if (typeof resultObj.note === 'string' && resultObj.note.includes('pc_media')) {
                duplicatePcMediaReplayObserved = await findChatReflexReplay(
                  input.messageId,
                  'pc_media',
                  { action: 'play_pause' },
                );
              }
              if (typeof resultObj.note === 'string' && resultObj.note.includes('Windows v2 control')) {
                // Simulate PI attempting a duplicate workspace_command on the same messageId after v2 already applied it.
                duplicatePiReplayObserved = await findChatReflexReplay(
                  input.messageId,
                  'workspace_command',
                  { operation: 'control', ref: 'sw_dark', action: 'enable' },
                );
              }
            }
            yield 'PI follow-up analysis.';
          },
        },
        reflexClassifier,
        ownerTimeZone: OWNER_ZONE,
        toolCallStore: { record: async () => undefined } as unknown as ToolCallStore,
      });
      appBox.current = app;
      try {
        const lease = randomUUID();
        const connection = app.workspaceCommands.connect(
          owner,
          (event, data) => {
            if (event === 'workspace-command' && 'command' in data) {
              const cmd = data.command as WorkspaceCommand;
              workspaceCommandsSent.push(cmd);
              setImmediate(() =>
                app.workspaceCommands.acknowledge(
                  owner,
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
        app.workspaceCommands.updateSnapshot(owner, connection.sessionId, makeRichV2Snapshot({ revision: 'rev-chat-real' }), lease);

        const sendChat = async (text: string, opts?: { callControl?: boolean }) => {
          invokeControl = opts?.callControl ?? true;
          const res = await app.inject({
            method: 'POST',
            url: '/conversation/sessions/999/turns',
            headers: {
              authorization: 'Bearer a.b.c',
              'content-type': 'application/json',
            },
            payload: {
              text,
              windowsOrigin: { sessionId: connection.sessionId, surface: 'desktop' },
            },
          });
          expect(res.statusCode).toBe(200);
          return res.body;
        };

        const selectBaseTarget = (
          body: ReflexDecisionRequestShape,
          matcher: (desc: string) => boolean,
        ): Record<string, unknown> => {
          const directCriteria = (body.questions.target as { criteria: Record<string, string> }).criteria;
          const directKey = Object.entries(directCriteria).find(([, desc]) => matcher(desc))?.[0];
          if (directKey) return { target: choice(directKey, 0.99) };
          for (const [qKey, q] of Object.entries(body.questions)) {
            if (!qKey.startsWith('target_')) continue;
            const criteria = (q as { criteria?: Record<string, string> }).criteria;
            if (!criteria) continue;
            const matchKey = Object.entries(criteria).find(([, desc]) => matcher(desc))?.[0];
            if (matchKey) {
              const domain = qKey.replace(/^target_/u, '').replace(/_\d+$/u, '');
              return {
                target: choice(`group_${domain}`, 0.99),
                [qKey]: choice(matchKey, 0.99),
              };
            }
          }
          throw new Error(`No base target matched in questions: ${Object.keys(body.questions).join(', ')}`);
        };

        // A. v1 navigation via explicit PI control_windows (win_app_route = noncommand, base target = navigate) -> 1 Decision, 1 navigate command.
        nextDecisionHandler = (body) =>
          new Response(
            JSON.stringify(makeNativeDecisionResponse(body, {
              addressed: noul(0.99),
              intent: choice('action', 0.99),
              ...selectBaseTarget(body, (desc) => desc.includes('"operation":"navigate"') && desc.includes('"page":"daily"')),
              whole_request: noul(0.99),
              win_app_route: choice('noncommand', 0.99),
            })),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        await sendChat('Open Calendar');
        expect(decisionFetchCalls).toBe(1);
        expect(workspaceCommandsSent).toHaveLength(1);
        expect(workspaceCommandsSent[0]).toMatchObject({ operation: 'navigate', page: 'daily' });
        expect(piInputs).toHaveLength(1);

        // B. Safe PC tool (pc_media) preserved after v2 legacy control dedup -> 1 Decision, 1 pc_media execution, replay guard blocks duplicate execution.
        nextDecisionHandler = (body) =>
          new Response(
            JSON.stringify(makeNativeDecisionResponse(body, {
              addressed: noul(0.99),
              intent: choice('action', 0.99),
              ...selectBaseTarget(body, (desc) => desc.includes('"action":"play_pause"')),
              whole_request: noul(0.99),
              win_app_route: choice('noncommand', 0.99),
            })),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        await sendChat('Pause playback');
        expect(decisionFetchCalls).toBe(2);
        expect(pcMediaCalls).toHaveLength(1);
        expect(pcMediaCalls[0]).toMatchObject({ action: 'play_pause' });
        expect(piInputs).toHaveLength(2);
        expect(duplicatePcMediaReplayObserved).toMatchObject({
          tool: 'pc_media',
          outcome: 'ok',
        });

        // C. v2 control + separatePiAnalysisRequested=true -> 1 control dispatch, PI gets receipt via control_windows, and findChatReflexReplay blocks duplicate workspace_command on same messageId.
        nextDecisionHandler = (body) =>
          new Response(
            JSON.stringify(makeNativeDecisionResponse(body, {
              addressed: noul(0.99),
              intent: choice('action', 0.99),
              target: choice('main_agent', 0.96),
              whole_request: noul(0.96),
              win_app_route: choice('control', 0.99),
              win_app_control_action: choice('enable', 0.99),
              win_app_control_target: choice('t_0', 0.99),
              win_app_pi_analysis: noul(0.95),
            })),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        const mixedBody = await sendChat('Turn on Dark mode and explain why dark themes save OLED battery');
        expect(decisionFetchCalls).toBe(3);
        expect(workspaceCommandsSent).toHaveLength(2);
        expect(workspaceCommandsSent[1]).toMatchObject({ operation: 'control', ref: 'sw_dark', action: 'enable' });
        expect(piInputs).toHaveLength(3);
        expect(duplicatePiReplayObserved).toMatchObject({
          tool: 'workspace_command',
          outcome: 'refused',
          result: expect.objectContaining({ refused: expect.stringContaining('Not repeated') }),
        });
        expect(mixedBody).toContain('PI follow-up analysis.');

        // D. Ordinary conversation goes directly to PI with 0 Decision calls and 0 new workspace commands.
        const chatBody = await sendChat('What is the capital of Denmark?', { callControl: false });
        expect(decisionFetchCalls).toBe(3);
        expect(workspaceCommandsSent).toHaveLength(2);
        expect(piInputs).toHaveLength(4);
        expect(chatBody).toContain('PI follow-up analysis.');

        // E. Microsoft multi-host HTTP 404 on eligible v2 turn -> EXACTLY 1 HTTP attempt (no host fallback loop), 0 dispatches, safe-conversation refused result.
        nextDecisionHandler = () => new Response('not found', { status: 404 });
        const err404Body = await sendChat('Turn on Dark mode');
        expect(decisionFetchCalls).toBe(4);
        expect(workspaceCommandsSent).toHaveLength(2);
        expect(piInputs).toHaveLength(5);
        expect(controlToolResults.at(-1)).toMatchObject({
          tool: 'control_windows',
          outcome: 'ok',
          result: expect.objectContaining({ ok: false, status: 'refused', dispatched: false, reason: expect.any(String) }),
        });
        expect(err404Body).toContain('PI follow-up analysis.');

        // F. Malformed base question answer (invalid target choice) on eligible v2 turn -> 1 attempt, 0 dispatches, safe-conversation refused result.
        nextDecisionHandler = (body) =>
          new Response(
            JSON.stringify({
              answers: {
                ...makeNativeDecisionResponse(body, { win_app_route: choice('control', 0.99) }).answers,
                target: 'not-a-valid-choice-object',
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        const malformedBody = await sendChat('Turn on Dark mode');
        expect(decisionFetchCalls).toBe(5);
        expect(workspaceCommandsSent).toHaveLength(2);
        expect(piInputs).toHaveLength(6);
        expect(controlToolResults.at(-1)).toMatchObject({
          tool: 'control_windows',
          outcome: 'ok',
          result: expect.objectContaining({ ok: false, status: 'refused', dispatched: false, reason: expect.any(String) }),
        });
        expect(malformedBody).toContain('PI follow-up analysis.');
      } finally {
        await app.close();
      }
    });
  });

  describe('independent review cbeb5bacc Findings 1-5 regressions', () => {
    it('Finding 1: preserves bounded owner context and non-app routes on degraded base without leaking app data, and aligns asked-vs-validated complete_command across real Voice partial/final/streaming shapes', async () => {
      const secretNoteText = 'PRIVATE_DRAFT_SECRET_987654';
      const snapshot = makeRichV2Snapshot({
        revision: 'rev-f1-degraded',
        targetCount: 25,
        recentCount: 6,
        includeDraftWindow: true,
        draftBody: secretNoteText,
        draftSelection: 'PRIVATE_SELECTION_SECRET_123456',
      });
      const harness = createTestHarness({ snapshot });
      const pcCalls: Array<Record<string, unknown>> = [];
      const pcTool: RegisteredTool = {
        name: 'pc_media',
        moduleId: 'pc',
        description: 'Control PC media playback and volume',
        inputSchema: { type: 'object', properties: { action: { type: 'string' } } },
        reflexSafe: true,
        execute: async (args) => {
          pcCalls.push((args ?? {}) as Record<string, unknown>);
          return { ok: true };
        },
      };
      const baseReq: ReflexDecisionRequestShape = {
        model: 'jev-test',
        state: {
          text: 'Open Spotify on my PC',
          situation: 'Owner is on desktop chat.',
          already_executed: ['checked_calendar'],
          workspace_revision: snapshot.controlContext!.revision,
          windows_app: { leaked_should_not_appear: secretNoteText },
        },
        questions: {
          addressed: { type: 'noul', question: 'Addressed?' },
          intent: { type: 'choice', question: 'Intent?', criteria: { action: 'Action', question: 'Question' } },
          target: {
            type: 'choice',
            question: 'Which action route?',
            criteria: {
              main_agent: 'Use main agent',
              pc_open: 'pc_open {"target":"spotify"}',
              workspace_0: 'workspace_command {"operation":"control","revision":"rev-f1-degraded","ref":"dark_mode","action":"enable"}',
            },
          },
          whole_request: { type: 'noul', question: 'Whole request?' },
        },
      };

      // 1. Degraded preparation (stale snapshot forces degraded mode) preserves state.text, situation,
      //    already_executed, and eligible non-app choices (`main_agent`, `pc_open`) while stripping
      //    duplicate v1 control choices and leaking ZERO app snapshot / selection / draft data.
      harness.setNow(Date.parse('2026-03-29T10:00:10.000Z'));
      const degraded = windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(harness.request, baseReq, {
          text: 'Open Spotify on my PC',
          maxSnapshotAgeMs: 1,
          baseTargets: [
            { choice: 'pc_open', tool: pcTool, arguments: { target: 'spotify' } },
            {
              choice: 'workspace_0',
              tool: workspaceCommandTool,
              arguments: { operation: 'control', revision: 'rev-f1-degraded', ref: 'dark_mode', action: 'enable' },
            },
          ],
        }),
      );
      expect(degraded.status).toBe('degraded');
      if (degraded.status !== 'degraded') return;
      const degradedState = degraded.request.state as Record<string, unknown>;
      expect(degradedState.text).toBe('Open Spotify on my PC');
      expect(degradedState.situation).toBe('Owner is on desktop chat.');
      expect(degradedState.already_executed).toEqual(['checked_calendar']);
      expect(degradedState.windows_app).toEqual({
        version: 2,
        channel: 'chat',
        degraded: true,
        reason: 'stale_snapshot',
      });
      expect(Object.hasOwn(degradedState, 'workspace_revision')).toBe(false);
      const degradedTargetCriteria = (degraded.request.questions.target as { criteria?: Record<string, string> } | undefined)?.criteria ?? {};
      expect(Object.hasOwn(degradedTargetCriteria, 'main_agent')).toBe(true);
      expect(Object.hasOwn(degradedTargetCriteria, 'pc_open')).toBe(true);
      expect(Object.hasOwn(degradedTargetCriteria, 'workspace_0')).toBe(false);
      const degradedWire = JSON.stringify(degraded.request);
      expect(degradedWire).not.toContain(secretNoteText);
      expect(degradedWire).not.toContain('PRIVATE_SELECTION_SECRET_123456');

      // Refresh live snapshot before exercising live Voice request shapes below.
      harness.broker.updateSnapshot(OWNER_ID, harness.sessionId, snapshot, CLIENT_ID);

      // 2. Real #2553 non-streaming `voice-final` omits `complete_command`, while `voice-partial`
      //    and streaming `voice-final` ask and validate `complete_command`. Exercise ordinary Voice,
      //    PC utility, and v2 app commands through real `runReflexTurn`.
      const fullReq = Object.assign(Object.create(Object.getPrototypeOf(harness.request)), harness.request, {
        routeOptions: { url: '/voice/turn' },
        compileValidationSchema: () => () => true,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn() },
        server: Object.assign(Object.create(Object.getPrototypeOf(harness.request.server)), harness.request.server, {
          jarvisTools: {
            list: () => [{ ...workspaceCommandTool, moduleId: 'core' }, pcTool],
            get: (name: string) => (name === 'pc_media' ? pcTool : name === 'workspace_command' ? workspaceCommandTool : undefined),
          },
          jarvisActivityHub: { publish: vi.fn() },
          systemHealthDiagnostics: { record: vi.fn() },
        }),
      }) as FastifyRequest;

      // 2a. Non-streaming voice-final v2 control: `complete_command` NOT asked, v2 command succeeds.
      {
        let askedCompleteCommand: boolean | undefined;
        const classifier = createJevReflexClassifier(
          async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
          async (_url, init) => {
            const body = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
            askedCompleteCommand = Object.hasOwn(body.questions, 'complete_command');
            return new Response(
              JSON.stringify(
                makeNativeDecisionResponse(body, {
                  addressed: noul(0.99),
                  whole_request: noul(0.99),
                  target: choice('windows_command_missing', 0.99),
                  win_app_route: choice('control', 0.99),
                  win_app_control_action: choice('enable', 0.99),
                  win_app_control_target: choice('t_0', 0.99),
                }),
              ),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
        );
        const res = await windowsTurn.run(harness.origin, () =>
          runReflexTurn(fullReq, classifier, 'Enable Target 1', 'f1-vf-app', new AbortController().signal, {
            source: 'voice-final',
            turnEnding: true,
            budgetMs: 5_000,
            turnId: 'turn-f1-vf-app',
          }),
        );
        expect(askedCompleteCommand).toBe(false);
        expect(res).toMatchObject({ tool: 'workspace_command', outcome: 'ok', terminalStatus: 'completed' });
        expect(harness.sentCommands).toHaveLength(1);
      }

      // 2b. Non-streaming voice-final PC utility: `complete_command` NOT asked, PC tool executes cleanly.
      {
        let askedCompleteCommand: boolean | undefined;
        let sawPcTarget = false;
        const classifier = createJevReflexClassifier(
          async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
          async (_url, init) => {
            const body = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
            askedCompleteCommand = Object.hasOwn(body.questions, 'complete_command');
            const targetCriteria = (body.questions.target as { criteria: Record<string, string> }).criteria;
            const flatPcKey = Object.entries(targetCriteria).find(([, d]) => d.includes('pc_media') && d.includes('mute'))?.[0];
            const overrides: Record<string, unknown> = {
              addressed: noul(0.99),
              whole_request: noul(0.99),
              win_app_route: choice('noncommand', 0.99),
              win_app_pi_analysis: noul(0.02),
            };
            if (flatPcKey) {
              sawPcTarget = true;
              overrides.target = choice(flatPcKey, 0.99);
            } else {
              const partEntry = Object.entries(body.questions).find(
                ([k, q]) =>
                  k.startsWith('target_') &&
                  typeof q === 'object' &&
                  q !== null &&
                  'criteria' in q &&
                  Object.values((q as { criteria: Record<string, string> }).criteria).some(
                    (d) => d.includes('pc_media') && d.includes('mute'),
                  ),
              );
              if (partEntry) {
                const [partKey, partQ] = partEntry;
                const partPcKey = Object.entries((partQ as { criteria: Record<string, string> }).criteria).find(
                  ([, d]) => d.includes('pc_media') && d.includes('mute'),
                )?.[0];
                if (partPcKey) {
                  sawPcTarget = true;
                  overrides.target = choice('group_tools', 0.99);
                  overrides[partKey] = choice(partPcKey, 0.99);
                }
              }
            }
            return new Response(
              JSON.stringify(makeNativeDecisionResponse(body, overrides)),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
        );
        const res = await windowsTurn.run(harness.origin, () =>
          runReflexTurn(fullReq, classifier, 'Mute the PC', 'f1-vf-pc', new AbortController().signal, {
            source: 'voice-final',
            turnEnding: true,
            budgetMs: 5_000,
            turnId: 'turn-f1-vf-pc',
          }),
        );
        expect(askedCompleteCommand).toBe(false);
        expect(sawPcTarget).toBe(true);
        expect(res?.tool).toBe('pc_media');
        expect(pcCalls).toHaveLength(1);
        expect(pcCalls[0]).toEqual({ action: 'mute' });
      }

      // 2c. Non-streaming voice-final ordinary conversation -> returns null (PI fallback) with 0 commands.
      {
        const classifier = createJevReflexClassifier(
          async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
          async (_url, init) => {
            const body = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
            return new Response(
              JSON.stringify(
                makeNativeDecisionResponse(body, {
                  addressed: noul(0.99),
                  whole_request: noul(0.99),
                  target: choice('main_agent', 0.99),
                  win_app_route: choice('noncommand', 0.99),
                  win_app_pi_analysis: noul(0.05),
                }),
              ),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
        );
        const res = await windowsTurn.run(harness.origin, () =>
          runReflexTurn(fullReq, classifier, 'How is my schedule looking?', 'f1-vf-conv', new AbortController().signal, {
            source: 'voice-final',
            turnEnding: true,
            budgetMs: 5_000,
            turnId: 'turn-f1-vf-conv',
          }),
        );
        expect(res).toBeNull();
        expect(harness.sentCommands).toHaveLength(1);
        expect(pcCalls).toHaveLength(1);
      }

      // 2d. `voice-partial` asks `complete_command` and validates it (missing/low `complete_command` defers with 0 dispatch).
      {
        let askedCompleteCommand: boolean | undefined;
        const classifier = createJevReflexClassifier(
          async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
          async (_url, init) => {
            const body = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
            askedCompleteCommand = Object.hasOwn(body.questions, 'complete_command');
            return new Response(
              JSON.stringify(
                makeNativeDecisionResponse(body, {
                  addressed: noul(0.99),
                  complete_command: noul(0.25),
                  whole_request: noul(0.99),
                  target: choice('windows_command_missing', 0.99),
                  win_app_route: choice('control', 0.99),
                  win_app_control_action: choice('enable', 0.99),
                  win_app_control_target: choice('t_0', 0.99),
                }),
              ),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
        );
        const res = await windowsTurn.run(harness.origin, () =>
          runReflexTurn(fullReq, classifier, 'Enable Target', 'f1-vp-incomplete', new AbortController().signal, {
            source: 'voice-partial',
            budgetMs: 5_000,
            turnId: 'turn-f1-vp-incomplete',
          }),
        );
        expect(askedCompleteCommand).toBe(true);
        expect(res).toBeNull();
        expect(harness.sentCommands).toHaveLength(1);
      }
    });

    it('Finding 2: strips exact duplicate workspace_0..N control keys across flat and target_controls* partitions with zero orphan group_controls for both structured metadata and missing-metadata fallback while preserving navigation and v1', () => {
      const v2Snapshot = makeRichV2Snapshot({ revision: 'rev-f2', targetCount: 15, recentCount: 4 });
      const harness = createTestHarness({ snapshot: v2Snapshot });
      const realTargets = createWorkspaceReflexTargets({ ...workspaceCommandTool, moduleId: 'core' }, v2Snapshot, { windows: true });
      const controlKeys = realTargets
        .filter((t) => t.arguments.operation === 'control' || t.arguments.operation === 'show-data')
        .map((t) => t.choice);
      const navKeys = realTargets
        .filter((t) => t.arguments.operation === 'navigate' || t.arguments.operation === 'focus')
        .map((t) => t.choice);
      expect(controlKeys.length).toBeGreaterThanOrEqual(4);
      expect(navKeys.length).toBeGreaterThanOrEqual(2);
      expect(controlKeys.every((k) => /^workspace_\d+$/.test(k))).toBe(true);

      const half = Math.ceil(controlKeys.length / 2);
      const part1Criteria = Object.fromEntries(
        controlKeys.slice(0, half).map((k) => [k, realTargets.find((t) => t.choice === k)!.description]),
      );
      const part2Criteria = Object.fromEntries(
        controlKeys.slice(half).map((k) => [k, realTargets.find((t) => t.choice === k)!.description]),
      );
      const navCriteria = Object.fromEntries(
        navKeys.map((k) => [k, realTargets.find((t) => t.choice === k)!.description]),
      );
      const partitionedBaseReq: ReflexDecisionRequestShape = {
        model: 'jev-test',
        state: { text: 'Open Calendar or turn on Dark mode' },
        questions: {
          addressed: { type: 'noul', question: 'Addressed?' },
          target: {
            type: 'choice',
            question: 'Group?',
            criteria: {
              main_agent: 'Main agent',
              group_controls: 'Screen controls on the active Windows page',
              group_app: 'Switch Windows pages or focus windows',
            },
          },
          target_controls_1: { type: 'choice', question: 'Control part 1?', criteria: { none: 'None', ...part1Criteria } },
          target_controls_2: { type: 'choice', question: 'Control part 2?', criteria: { none: 'None', ...part2Criteria } },
          target_app: { type: 'choice', question: 'Navigation?', criteria: { none: 'None', ...navCriteria } },
        },
      };

      // A. With structured `baseTargets` metadata AND B. With missing `baseTargets` metadata fallback:
      for (const withMetadata of [true, false] as const) {
        const prepared = windowsTurn.run(harness.origin, () =>
          prepareWindowsAppDecisionRequest(harness.request, partitionedBaseReq, {
            text: 'Open Calendar or turn on Dark mode',
            ...(withMetadata ? { baseTargets: realTargets } : {}),
          }),
        );
        expect(prepared.status, `withMetadata=${String(withMetadata)}`).toBe('eligible');
        if (prepared.status !== 'eligible') return;
        const qs = prepared.request.questions;
        expect(Object.hasOwn(qs, 'target_controls_1'), `no target_controls_1 (${String(withMetadata)})`).toBe(false);
        expect(Object.hasOwn(qs, 'target_controls_2'), `no target_controls_2 (${String(withMetadata)})`).toBe(false);
        const topCriteria = (qs.target as { criteria: Record<string, string> }).criteria;
        expect(Object.hasOwn(topCriteria, 'group_controls'), `no orphan group_controls (${String(withMetadata)})`).toBe(false);
        expect(Object.hasOwn(topCriteria, 'group_app'), `preserves group_app (${String(withMetadata)})`).toBe(true);
        const navOutCriteria = (qs.target_app as { criteria: Record<string, string> }).criteria;
        for (const navKey of navKeys) {
          expect(Object.hasOwn(navOutCriteria, navKey), `preserves ${navKey} (${String(withMetadata)})`).toBe(true);
        }
        for (const [qName, qDef] of Object.entries(qs)) {
          if (qName !== 'target' && !qName.startsWith('target_')) continue;
          const criteria = (qDef as { criteria?: Record<string, string> }).criteria ?? {};
          for (const ck of controlKeys) {
            expect(Object.hasOwn(criteria, ck), `${qName} strips ${ck} (${String(withMetadata)})`).toBe(false);
          }
        }
      }

      // C. Legacy v1 snapshot keeps all v1 targets untouched (`ineligible` / `v1_client`).
      const v1Snapshot: WorkspaceSnapshot = {
        device: { kind: 'desktop' },
        windows: [{ viewId: 'w-1', title: 'Notes', state: 'open', front: true }],
        contextPanelOpen: false,
        controlContext: {
          surface: 'notes',
          revision: 'rev-v1-only',
          targets: [{ ref: 'note_1', label: 'Note 1', actions: ['open', 'select'] }],
          recent: [],
        },
      };
      const v1Harness = createTestHarness({ snapshot: v1Snapshot });
      const v1Prep = windowsTurn.run(v1Harness.origin, () =>
        prepareWindowsAppDecisionRequest(v1Harness.request, partitionedBaseReq, { text: 'Open Note 1' }),
      );
      expect(v1Prep.status).toBe('ineligible');
      if (v1Prep.status === 'ineligible') {
        expect(v1Prep.reason).toBe('v1_client');
      }
    });

    it('Finding 3: enforces stable Voice turnId, serializes overlapping partial/final with fresh snapshot binding, coalesces concurrent identical calls with isolated waiter cancellation, revalidates origin on sequential replay, never redispatches on sent/uncertain, distinguishes pre-send cancel, honors TTL clock and capacity without evicting live work', async () => {
      // 1. Voice call without stable real `turnId` fails closed (`invalid_turn_id`, 0 Decision calls).
      {
        const harness = createTestHarness();
        const sender = vi.fn(async (req: ReflexDecisionRequestShape) => makeNativeDecisionResponse(req, {}));
        const missingTurnRes = await windowsTurn.run(harness.origin, () =>
          runWindowsAppDecisionTurn(
            harness.request,
            makeBaseDecisionRequest('Turn on Dark mode'),
            sender,
            new AbortController().signal,
            { text: 'Turn on Dark mode', timeZone: OWNER_ZONE, channel: 'voice', voiceMode: 'final' },
          ),
        );
        expect(sender).not.toHaveBeenCalled();
        expect(missingTurnRes.outcome).toMatchObject({
          kind: 'error',
          code: 'failed',
          reason: 'invalid_turn_id',
          terminal: true,
          fallbackToPi: false,
          dispatchState: 'not_sent',
        });
      }

      // 2. Concurrent identical coalescing + isolated waiter cancellation + sequential verified replay
      //    with full origin (`tabId` + `grant`) revalidation and owner auth check.
      {
        let nowMs = Date.parse('2026-04-01T10:00:00.000Z');
        const ledger = new WindowsAppDecisionTurnLedger({ ttlMs: 10_000, now: () => nowMs });
        const browserOrigin: WindowsTurnOrigin = {
          ownerId: OWNER_ID,
          clientId: CLIENT_ID,
          surface: 'browser',
          tabId: 'web-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          grant: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        };
        const harness = createTestHarness({ origin: browserOrigin, initialNowMs: nowMs });
        let decisionCalls = 0;
        let releaseDecision!: () => void;
        const gate = new Promise<void>((resolve) => {
          releaseDecision = resolve;
        });

        const sender = async (req: ReflexDecisionRequestShape, signal: AbortSignal) => {
          decisionCalls += 1;
          await gate;
          if (signal.aborted) throw new Error('aborted');
          return makeNativeDecisionResponse(req, {
            win_app_route: choice('control', 0.99),
            win_app_control_action: choice('enable', 0.99),
            win_app_control_target: choice('t_0', 0.99),
          });
        };

        const waiterAController = new AbortController();
        const waiterBController = new AbortController();
        const pA = windowsTurn.run(browserOrigin, () =>
          runWindowsAppDecisionTurn(harness.request, makeBaseDecisionRequest('Enable Target 1'), sender, waiterAController.signal, {
            text: 'Enable Target 1',
            timeZone: OWNER_ZONE,
            channel: 'chat',
            turnId: 'turn-f3-coalesce',
            turnLedger: ledger,
          }),
        );
        const pB = windowsTurn.run(browserOrigin, () =>
          runWindowsAppDecisionTurn(harness.request, makeBaseDecisionRequest('Enable Target 1'), sender, waiterBController.signal, {
            text: 'Enable Target 1',
            timeZone: OWNER_ZONE,
            channel: 'chat',
            turnId: 'turn-f3-coalesce',
            turnLedger: ledger,
          }),
        );

        // Cancel Waiter A while Decision is in-flight: Waiter A gets cancelled, Waiter B still completes cleanly with 1 call & 1 dispatch.
        waiterAController.abort();
        releaseDecision();
        const [resA, resB] = await Promise.all([pA, pB]);
        expect(decisionCalls).toBe(1);
        expect(harness.sentCommands).toHaveLength(1);
        expect(resA.outcome).toMatchObject({ kind: 'error', reason: 'cancelled', dispatchState: 'not_sent' });
        expect(resB.outcome.kind).toBe('control_applied');

        // Sequential identical call with matching browser origin (`tabId` + `grant`) replays verified receipt (0 extra calls/dispatches).
        const replayOk = await windowsTurn.run(browserOrigin, () =>
          runWindowsAppDecisionTurn(harness.request, makeBaseDecisionRequest('Enable Target 1'), sender, new AbortController().signal, {
            text: 'Enable Target 1',
            timeZone: OWNER_ZONE,
            channel: 'chat',
            turnId: 'turn-f3-coalesce',
            turnLedger: ledger,
          }),
        );
        expect(decisionCalls).toBe(1);
        expect(harness.sentCommands).toHaveLength(1);
        expect(replayOk.outcome.kind).toBe('control_applied');

        // Sequential identical call with mismatched `grant` must NOT replay -> fails closed (`originating_client_mismatch`).
        const wrongGrantOrigin: WindowsTurnOrigin = {
          ...browserOrigin,
          grant: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        };
        const replayBadGrant = await windowsTurn.run(wrongGrantOrigin, () =>
          runWindowsAppDecisionTurn(harness.request, makeBaseDecisionRequest('Enable Target 1'), sender, new AbortController().signal, {
            text: 'Enable Target 1',
            timeZone: OWNER_ZONE,
            channel: 'chat',
            turnId: 'turn-f3-coalesce',
            turnLedger: ledger,
          }),
        );
        expect(decisionCalls).toBe(1);
        expect(replayBadGrant.outcome).toMatchObject({
          kind: 'error',
          code: 'refused',
          reason: 'originating_client_mismatch',
          dispatchState: 'not_sent',
        });

        // Advance injected clock past TTL -> entry expires so a fresh call runs Decision again.
        nowMs += 15_000;
        harness.setNow(nowMs);
        const postTtl = await windowsTurn.run(browserOrigin, () =>
          runWindowsAppDecisionTurn(harness.request, makeBaseDecisionRequest('Enable Target 1'), sender, new AbortController().signal, {
            text: 'Enable Target 1',
            timeZone: OWNER_ZONE,
            channel: 'chat',
            turnId: 'turn-f3-coalesce',
            turnLedger: ledger,
          }),
        );
        expect(decisionCalls).toBe(2);
        expect(postTtl.outcome.kind).toBe('control_applied');
      }

      // 3. Overlapping partial + final with revised text & snapshot (`rev-1` -> `rev-2`):
      //    queued final binds fresh `rev-2` after queue delay, and pre-send cancellation never blocks follow-up.
      {
        const ledger = new WindowsAppDecisionTurnLedger();
        const snap1 = makeRichV2Snapshot({ revision: 'rev-1', targetCount: 4, recentCount: 1 });
        const snap2 = makeRichV2Snapshot({ revision: 'rev-2', targetCount: 4, recentCount: 1 });
        const harness = createTestHarness({ snapshot: snap1 });
        let releasePartial!: () => void;
        const partialGate = new Promise<void>((resolve) => {
          releasePartial = resolve;
        });
        const observedRevisions: string[] = [];

        const partialPromise = windowsTurn.run(harness.origin, () =>
          runWindowsAppDecisionTurn(
            harness.request,
            makeBaseDecisionRequest('Enable Target'),
            async (req) => {
              observedRevisions.push(
                String((req.state as { windows_app?: { revision?: string } }).windows_app?.revision ?? ''),
              );
              await partialGate;
              // Advance snapshot to rev-2 before partial completes (and partial defers without dispatching).
              harness.broker.updateSnapshot(OWNER_ID, harness.sessionId, snap2, CLIENT_ID);
              return makeNativeDecisionResponse(req, {
                complete_command: noul(0.2),
                win_app_route: choice('control', 0.95),
                win_app_control_action: choice('enable', 0.95),
                win_app_control_target: choice('t_0', 0.95),
              });
            },
            new AbortController().signal,
            {
              text: 'Enable Target',
              timeZone: OWNER_ZONE,
              channel: 'voice',
              voiceMode: 'partial',
              turnId: 'turn-f3-partial-final',
              turnLedger: ledger,
            },
          ),
        );

        const finalPromise = windowsTurn.run(harness.origin, () =>
          runWindowsAppDecisionTurn(
            harness.request,
            makeBaseDecisionRequest('Enable Target 1'),
            async (req) => {
              observedRevisions.push(
                String((req.state as { windows_app?: { revision?: string } }).windows_app?.revision ?? ''),
              );
              return makeNativeDecisionResponse(req, {
                win_app_route: choice('control', 0.99),
                win_app_control_action: choice('enable', 0.99),
                win_app_control_target: choice('t_0', 0.99),
              });
            },
            new AbortController().signal,
            {
              text: 'Enable Target 1',
              timeZone: OWNER_ZONE,
              channel: 'voice',
              voiceMode: 'final',
              turnId: 'turn-f3-partial-final',
              turnLedger: ledger,
            },
          ),
        );

        releasePartial();
        const [partialRes, finalRes] = await Promise.all([partialPromise, finalPromise]);
        expect(partialRes.outcome.kind).toBe('deferred_partial');
        expect(finalRes.outcome.kind).toBe('control_applied');
        expect(observedRevisions).toEqual(['rev-1', 'rev-2']);
        expect(harness.sentCommands).toHaveLength(1);
        expect(harness.sentCommands[0]).toMatchObject({ revision: 'rev-2', ref: 'sw_dark', action: 'enable' });
      }

      // 4. Pre-send cancellation (`not_sent`) does NOT block follow-up, whereas `sent_refused` / `uncertain` blocks redispatch.
      {
        const ledger = new WindowsAppDecisionTurnLedger();
        const harness = createTestHarness();
        harness.setAutoAck('decline');
        const preCancel = new AbortController();
        preCancel.abort();
        const cancelledRes = await windowsTurn.run(harness.origin, () =>
          runWindowsAppDecisionTurn(
            harness.request,
            makeBaseDecisionRequest('Enable Target 1'),
            async (req) => makeNativeDecisionResponse(req, {}),
            preCancel.signal,
            { text: 'Enable Target 1', timeZone: OWNER_ZONE, channel: 'chat', turnId: 'turn-f3-sent', turnLedger: ledger },
          ),
        );
        expect(cancelledRes.outcome).toMatchObject({ kind: 'error', reason: 'cancelled', dispatchState: 'not_sent' });
        expect(harness.sentCommands).toHaveLength(0);

        // Next attempt executes because the prior pre-send cancellation was `not_sent`; broker refuses after send -> `sent_refused`.
        const refusedRes = await windowsTurn.run(harness.origin, () =>
          runWindowsAppDecisionTurn(
            harness.request,
            makeBaseDecisionRequest('Enable Target 1'),
            async (req) =>
              makeNativeDecisionResponse(req, {
                win_app_route: choice('control', 0.99),
                win_app_control_action: choice('enable', 0.99),
                win_app_control_target: choice('t_0', 0.99),
              }),
            new AbortController().signal,
            { text: 'Enable Target 1', timeZone: OWNER_ZONE, channel: 'chat', turnId: 'turn-f3-sent', turnLedger: ledger },
          ),
        );
        expect(refusedRes.outcome).toMatchObject({ kind: 'error', dispatchState: 'sent_refused', dispatched: true });
        expect(harness.sentCommands).toHaveLength(1);

        // Repeat with same turnId + revised wording targeting the same action -> NEVER redispatches.
        const secondTry = await windowsTurn.run(harness.origin, () =>
          runWindowsAppDecisionTurn(
            harness.request,
            makeBaseDecisionRequest('Please enable Target 1'),
            async (req) =>
              makeNativeDecisionResponse(req, {
                win_app_route: choice('control', 0.99),
                win_app_control_action: choice('enable', 0.99),
                win_app_control_target: choice('t_0', 0.99),
              }),
            new AbortController().signal,
            { text: 'Please enable Target 1', timeZone: OWNER_ZONE, channel: 'chat', turnId: 'turn-f3-sent', turnLedger: ledger },
          ),
        );
        expect(harness.sentCommands).toHaveLength(1);
        expect(secondTry.outcome).toMatchObject({ kind: 'error', reason: 'duplicate_attempt', dispatchState: 'not_sent' });
      }

      // 5. Capacity update never evicts live in-flight work (`maxEntries: 1` rejects a second active turn cleanly while first finishes).
      {
        const ledger = new WindowsAppDecisionTurnLedger({ maxEntries: 1 });
        const harness = createTestHarness();
        let releaseFirst!: () => void;
        const firstGate = new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });

        const firstPromise = windowsTurn.run(harness.origin, () =>
          runWindowsAppDecisionTurn(
            harness.request,
            makeBaseDecisionRequest('Enable Target 1'),
            async (req) => {
              await firstGate;
              return makeNativeDecisionResponse(req, {
                win_app_route: choice('control', 0.99),
                win_app_control_action: choice('enable', 0.99),
                win_app_control_target: choice('t_0', 0.99),
              });
            },
            new AbortController().signal,
            { text: 'Enable Target 1', timeZone: OWNER_ZONE, channel: 'chat', turnId: 'turn-f3-cap-1', turnLedger: ledger },
          ),
        );

        const secondSender = vi.fn(async (req: ReflexDecisionRequestShape) => makeNativeDecisionResponse(req, {}));
        const secondRes = await windowsTurn.run(harness.origin, () =>
          runWindowsAppDecisionTurn(
            harness.request,
            makeBaseDecisionRequest('Enable Target 2'),
            secondSender,
            new AbortController().signal,
            { text: 'Enable Target 2', timeZone: OWNER_ZONE, channel: 'chat', turnId: 'turn-f3-cap-2', turnLedger: ledger },
          ),
        );
        expect(secondSender).not.toHaveBeenCalled();
        expect(secondRes.outcome).toMatchObject({
          kind: 'error',
          code: 'unavailable',
          reason: 'turn_ledger_capacity',
          dispatchState: 'not_sent',
        });

        releaseFirst();
        const firstRes = await firstPromise;
        expect(firstRes.outcome.kind).toBe('control_applied');
        expect(harness.sentCommands).toHaveLength(1);
      }
    });

    it('Finding 4: enforces verified owner before any provider/private lookup even on ineligible calls, allows legitimate wrapped Voice requests, and rejects wrapped model-tool, deploy-smoke, watch, and inbox credentials with zero calls', async () => {
      const harness = createTestHarness();
      const sender = vi.fn(async (req: ReflexDecisionRequestShape) => makeNativeDecisionResponse(req, {}));

      // 1. Ineligible call (no Windows origin, empty text) with unauthenticated principal -> rejected as `unauthorized` before any lookup/provider call.
      const unauthReq = Object.assign(Object.create(Object.getPrototypeOf(harness.request)), harness.request, {
        principal: undefined,
      }) as FastifyRequest;
      const unauthIneligible = await runWindowsAppDecisionTurn(
        unauthReq,
        makeBaseDecisionRequest(''),
        sender,
        new AbortController().signal,
        { text: '', timeZone: OWNER_ZONE, channel: 'chat', turnId: 'turn-f4-unauth' },
      );
      expect(sender).not.toHaveBeenCalled();
      expect(unauthIneligible.outcome).toMatchObject({
        kind: 'error',
        code: 'refused',
        reason: 'unauthorized',
        terminal: true,
        fallbackToPi: false,
      });

      // 2. Legitimate wrapped Voice request (Object.create(req)) succeeds when outside model-tool scope.
      const wrappedVoiceReq = Object.create(harness.request) as FastifyRequest;
      const wrappedVoiceRes = await windowsTurn.run(harness.origin, () =>
        runWindowsAppDecisionTurn(
          wrappedVoiceReq,
          makeBaseDecisionRequest('Enable Target 1'),
          async (req) =>
            makeNativeDecisionResponse(req, {
              win_app_route: choice('control', 0.99),
              win_app_control_action: choice('enable', 0.99),
              win_app_control_target: choice('t_0', 0.99),
            }),
          new AbortController().signal,
          { text: 'Enable Target 1', timeZone: OWNER_ZONE, channel: 'voice', voiceMode: 'final', turnId: 'turn-f4-voice-wrap' },
        ),
      );
      expect(wrappedVoiceRes.outcome.kind).toBe('control_applied');
      expect(harness.sentCommands).toHaveLength(1);

      // 3. Wrapped model-tool request inside `runModelToolCall(req, ...)` -> rejected with zero Decision calls.
      const modelToolRes = await windowsTurn.run(harness.origin, () =>
        runModelToolCall(harness.request, async () =>
          runWindowsAppDecisionTurn(
            Object.create(harness.request) as FastifyRequest,
            makeBaseDecisionRequest('Enable Target 1'),
            sender,
            new AbortController().signal,
            { text: 'Enable Target 1', timeZone: OWNER_ZONE, channel: 'chat', turnId: 'turn-f4-model-tool' },
          ),
        ),
      );
      expect(sender).not.toHaveBeenCalled();
      expect(modelToolRes.outcome).toMatchObject({
        kind: 'error',
        code: 'refused',
        reason: 'unauthorized',
        fallbackToPi: false,
      });

      // 4. Deploy smoke config/path/header, Watch (`jw.` / `watchCredentialHash` / `/watch/transcribe`),
      //    and Inbox (`ji.` / `jp.` / `inboxCaptureCredentialHash` / `/inbox/mcp`) credentials all fail closed with 0 calls.
      const forbiddenRequests: ReadonlyArray<{ readonly label: string; readonly req: FastifyRequest }> = [
        {
          label: 'deploy-smoke-path',
          req: Object.assign(Object.create(Object.getPrototypeOf(harness.request)), harness.request, {
            url: '/pi/smoke',
            routeOptions: { url: '/pi/smoke' },
          }) as FastifyRequest,
        },
        {
          label: 'deploy-smoke-header',
          req: Object.assign(Object.create(Object.getPrototypeOf(harness.request)), harness.request, {
            headers: { ...harness.request.headers, 'x-jarvis-smoke': 'true' },
          }) as FastifyRequest,
        },
        {
          label: 'deploy-smoke-approval-header',
          req: Object.assign(Object.create(Object.getPrototypeOf(harness.request)), harness.request, {
            headers: { ...harness.request.headers, 'x-jarvis-smoke-approval': 'true' },
          }) as FastifyRequest,
        },
        {
          label: 'deploy-smoke-config',
          req: Object.assign(Object.create(Object.getPrototypeOf(harness.request)), harness.request, {
            routeOptions: { url: '/chat', config: { jarvisDeploySmoke: true } },
          }) as FastifyRequest,
        },
        {
          label: 'watch-bearer-jw',
          req: Object.assign(Object.create(Object.getPrototypeOf(harness.request)), harness.request, {
            headers: { ...harness.request.headers, authorization: 'Bearer jw.synthetic-watch-token' },
          }) as FastifyRequest,
        },
        {
          label: 'watch-credential-hash',
          req: Object.assign(Object.create(Object.getPrototypeOf(harness.request)), harness.request, {
            watchCredentialHash: 'watch-hash',
          }) as FastifyRequest,
        },
        {
          label: 'watch-route',
          req: Object.assign(Object.create(Object.getPrototypeOf(harness.request)), harness.request, {
            url: '/watch/transcribe',
            routeOptions: { url: '/watch/transcribe' },
          }) as FastifyRequest,
        },
        {
          label: 'inbox-bearer-ji',
          req: Object.assign(Object.create(Object.getPrototypeOf(harness.request)), harness.request, {
            headers: { ...harness.request.headers, authorization: 'Bearer ji.synthetic-inbox-token' },
          }) as FastifyRequest,
        },
        {
          label: 'inbox-bearer-jp',
          req: Object.assign(Object.create(Object.getPrototypeOf(harness.request)), harness.request, {
            headers: { ...harness.request.headers, authorization: 'Bearer jp.synthetic-inbox-token' },
          }) as FastifyRequest,
        },
        {
          label: 'inbox-credential-hash',
          req: Object.assign(Object.create(Object.getPrototypeOf(harness.request)), harness.request, {
            inboxCaptureCredentialHash: 'inbox-hash',
          }) as FastifyRequest,
        },
        {
          label: 'inbox-route',
          req: Object.assign(Object.create(Object.getPrototypeOf(harness.request)), harness.request, {
            url: '/inbox/mcp',
            routeOptions: { url: '/inbox/mcp' },
          }) as FastifyRequest,
        },
      ];

      for (const tc of forbiddenRequests) {
        const res = await windowsTurn.run(harness.origin, () =>
          runWindowsAppDecisionTurn(
            tc.req,
            makeBaseDecisionRequest('Enable Target 1'),
            sender,
            new AbortController().signal,
            { text: 'Enable Target 1', timeZone: OWNER_ZONE, channel: 'chat', turnId: `turn-f4-${tc.label}` },
          ),
        );
        expect(sender, tc.label).not.toHaveBeenCalled();
        expect(res.outcome, tc.label).toMatchObject({
          kind: 'error',
          code: 'refused',
          reason: 'unauthorized',
          terminal: true,
          fallbackToPi: false,
          dispatchState: 'not_sent',
        });
      }
      expect(harness.sentCommands).toHaveLength(1);
    });

    it('Finding 5: enforces single-attempt sender without retries and rejects forged/mismatched clientId, training muscle, or commandDigest receipts as unconfirmed_receipt without leaking private paths or availability', async () => {
      // 1. Single-attempt sender never retries on 503 or thrown network error (attempts === 1).
      for (const mode of ['503', 'network'] as const) {
        let attempts = 0;
        const sender = createSingleAttemptDecisionSender(
          async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
          async () => {
            attempts += 1;
            if (mode === '503') return new Response('unavailable', { status: 503 });
            throw new TypeError('network down');
          },
        );
        const h = createTestHarness();
        const res = await windowsTurn.run(h.origin, () =>
          runWindowsAppDecisionTurn(
            h.request,
            makeBaseDecisionRequest('Enable Target 1'),
            sender,
            new AbortController().signal,
            { text: 'Enable Target 1', timeZone: OWNER_ZONE, channel: 'chat', turnId: `turn-f5-${mode}` },
          ),
        );
        expect(attempts, mode).toBe(1);
        expect(res.decisionCalls, mode).toBe(1);
        expect(res.outcome, mode).toMatchObject({
          kind: 'error',
          code: 'unavailable',
          terminal: true,
          retryable: false,
          fallbackToPi: false,
          dispatchState: 'not_sent',
        });
      }

      // 2. Forged/tampered v2 control receipts (wrong clientId or wrong commandDigest) are rejected
      //    as `unconfirmed_receipt` (`uncertain`, no retry, no PI fallback).
      for (const tamper of ['wrong_client', 'wrong_digest'] as const) {
        const harness = createTestHarness();
        const origDispatch = harness.broker.dispatchWindowsControlV2.bind(harness.broker);
        vi.spyOn(harness.broker, 'dispatchWindowsControlV2').mockImplementation(async (binding, cmd, signal, opts) => {
          const receipt = await origDispatch(binding, cmd, signal, opts);
          return {
            ...receipt,
            ...(tamper === 'wrong_client' ? { clientId: '22222222-2222-4222-8222-222222222222' } : {}),
            ...(tamper === 'wrong_digest' ? { commandDigest: '0'.repeat(64) } : {}),
          };
        });

        const res = await windowsTurn.run(harness.origin, () =>
          runWindowsAppDecisionTurn(
            harness.request,
            makeBaseDecisionRequest('Enable Target 1'),
            async (req) =>
              makeNativeDecisionResponse(req, {
                win_app_route: choice('control', 0.99),
                win_app_control_action: choice('enable', 0.99),
                win_app_control_target: choice('t_0', 0.99),
              }),
            new AbortController().signal,
            { text: 'Enable Target 1', timeZone: OWNER_ZONE, channel: 'chat', turnId: `turn-f5-ctrl-${tamper}` },
          ),
        );
        expect(res.outcome, tamper).toMatchObject({
          kind: 'error',
          code: 'failed',
          reason: 'unconfirmed_receipt',
          terminal: true,
          retryable: false,
          fallbackToPi: false,
          dispatchState: 'uncertain',
        });
      }

      // 3. Forged show-data training receipt with mismatched `muscle` is rejected as `unconfirmed_receipt`.
      {
        const harness = createTestHarness();
        const origShowData = harness.broker.dispatchWindowsShowDataV2.bind(harness.broker);
        vi.spyOn(harness.broker, 'dispatchWindowsShowDataV2').mockImplementation(async (binding, cmd, signal, opts) => {
          const receipt = await origShowData(binding, cmd, signal, opts);
          return {
            ...receipt,
            muscle: 'legs',
          };
        });

        const res = await windowsTurn.run(harness.origin, () =>
          runWindowsAppDecisionTurn(
            harness.request,
            makeBaseDecisionRequest('Show chest training'),
            async (req) =>
              makeNativeDecisionResponse(req, {
                intent: choice('action', 0.99),
                win_app_route: choice('show_data', 0.99),
                win_app_data_topic: choice('training', 0.99),
                win_app_data_mode: choice('view', 0.99),
                win_app_data_muscle: choice('chest', 0.99),
              }),
            new AbortController().signal,
            { text: 'Show chest training', timeZone: OWNER_ZONE, channel: 'chat', turnId: 'turn-f5-training-muscle' },
          ),
        );
        expect(res.outcome, 'training muscle mismatch').toMatchObject({
          kind: 'error',
          code: 'failed',
          reason: 'unconfirmed_receipt',
          terminal: true,
          retryable: false,
          fallbackToPi: false,
          dispatchState: 'uncertain',
        });
      }
    });
  });

  describe('02cf0ddba..7acf84af5 independent review integration fixes (Findings 1–5 + real Chat route e2e)', () => {
    it('Finding 1 (real Chat route): enforces aligned whole_request criteria across negated save, append+email+analysis, standalone steps, normal append, and permitted data+analysis with one Decision request and zero bypass via separatePiAnalysisRequested', async () => {
      const snapshot = makeRichV2Snapshot({ targetCount: 4, recentCount: 1 });
      const draftTarget = { ref: 'draft_1', label: 'Weekly Draft', actions: ['append', 'replace', 'save'] as const };
      const richSnap: WorkspaceSnapshot = {
        ...snapshot,
        controlContext: {
          ...snapshot.controlContext!,
          targets: [draftTarget, ...(snapshot.controlContext?.targets ?? [])],
        },
      };

      const capturedRequests: Array<Record<string, unknown>> = [];
      let nextDecisionHandler: (body: ReflexDecisionRequestShape) => Response = () => {
        throw new Error('Decision handler not set');
      };

      const fakeFetch: typeof fetch = async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as ReflexDecisionRequestShape;
        capturedRequests.push(body as unknown as Record<string, unknown>);
        return nextDecisionHandler(body);
      };

      const chatConfig = loadConfig({
        STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net',
      });
      const owner = chatConfig.auth.ownerObjectId;
      const decisions = createDecisionResolver({
        getProvider: async () => 'jev',
        getJevApiKey: async () => 'jev-test-tok',
        fetcher: fakeFetch,
      });
      const classifier = createJevReflexClassifier(decisions.resolve, decisions.fetch, undefined, decisions.singleAttemptFetch);

      const workspaceCommandsSent: WorkspaceCommand[] = [];
      const piInputs: ConversationAgentInput[] = [];
      const messages: Array<{ id: string; sessionId: string; role: string; text: string; replyToTurnId?: string }> = [];
      const store = {
        getSession: async (id: string) => ({ id, channel: 'chat', language: 'en', startedAt: new Date(), endedAt: null }),
        addMessage: async (input: { sessionId: string; role: 'dan' | 'jarvis'; text: string; model: string | null; replyToTurnId?: string }) => {
          const msg = {
            id: String(500_000 + messages.length + 1),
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
        getHistory: async () => ({ messages }),
        getDanMessagesAfter: async () => [],
        readRecentUserMessages: async () => [],
      } as unknown as ConversationStore;
      const recordedAudit: Array<Record<string, unknown>> = [];
      const toolCallStore = {
        record: vi.fn(async (entry: Record<string, unknown>) => {
          recordedAudit.push(entry);
        }),
      } as unknown as ToolCallStore;
      const healthTool: RegisteredTool = {
        name: 'health_query',
        moduleId: 'health',
        description: 'Health query',
        inputSchema: { type: 'object', properties: {} },
        execute: async () => makeHealthQueryPayload([{ metric_date: ownerDateKey(), value: 7840 }]),
      };
      const piAuth = createPiAuth(chatConfig.auth.tenantId, 'Y'.repeat(43));
      const piBearer = `Bearer ${piAuth.dispatch.token}`;
      const controlResults: Array<Record<string, unknown>> = [];
      const appBox: { current?: ReturnType<typeof buildApp> } = {};
      const chatAgent: ConversationAgent = {
        async *stream(input) {
          piInputs.push(input);
          const controlRes = await appBox.current!.inject({
            method: 'POST',
            url: '/tools/control_windows',
            headers: {
              authorization: piBearer,
              'x-jarvis-pi': 'turn',
              'x-jarvis-message-id': input.messageId,
              'content-type': 'application/json',
            },
            payload: { request: input.text },
          });
          const body = controlRes.json() as Record<string, unknown>;
          controlResults.push(body);
          const resultObj = (body.result && typeof body.result === 'object' ? body.result : {}) as Record<string, unknown>;
          if (typeof resultObj.message === 'string') {
            yield `${resultObj.message} PI follow-up advice.`;
            return;
          }
          yield 'PI follow-up advice.';
        },
      };

      const app = buildApp(chatConfig, createLogger({ ...chatConfig, logLevel: 'silent' } as unknown as typeof chatConfig), {
        modules: [
          coreModule,
          createConversationModule(),
          { id: 'health', tools: [healthTool], registerRoutes: async () => {} },
        ],
        auth: async () => ({ objectId: owner, tenantId: chatConfig.auth.tenantId, displayName: 'Owner' }),
        piAuth,
        conversationStore: store,
        piAgent: chatAgent,
        reflexClassifier: classifier,
        ownerTimeZone: OWNER_ZONE,
        toolCallStore,
      });
      appBox.current = app;

      const conn = app.workspaceCommands.connect(
        owner,
        (event, data) => {
          if (event === 'workspace-command' && 'command' in data) {
            const cmd = data.command as WorkspaceCommand;
            workspaceCommandsSent.push(cmd);
            setImmediate(() =>
              app.workspaceCommands.acknowledge(owner, conn.sessionId, cmd.commandId, true, undefined, undefined, undefined, undefined, CLIENT_ID),
            );
          }
          return true;
        },
        false,
        CLIENT_ID,
      );
      app.workspaceCommands.updateSnapshot(owner, conn.sessionId, richSnap, CLIENT_ID);

      const sendChat = async (text: string) => {
        const res = await app.inject({
          method: 'POST',
          url: '/conversation/sessions/101/turns',
          headers: {
            authorization: 'Bearer a.b.c',
            'content-type': 'application/json',
          },
          payload: {
            text,
            windowsOrigin: { sessionId: conn.sessionId, surface: 'desktop' },
          },
        });
        expect(res.statusCode).toBe(200);
        return res.body;
      };

      try {
        // 1a. "Don't save my note, just advise me" — even if model sets win_app_pi_analysis=0.96 with whole_request=0.08,
        //     separatePiAnalysisRequested NEVER bypasses whole_request (0 dispatches, 1 Decision request, refused tool receipt).
        nextDecisionHandler = (body) => {
          const wholeQ = body.questions.whole_request as { instructions: string };
          expect(wholeQ.instructions).toContain('negates the action');
          expect(wholeQ.instructions).toContain('factual app data view/question');
          return new Response(
            JSON.stringify(
              makeNativeDecisionResponse(body, {
                addressed: noul(0.99),
                intent: choice('action', 0.96),
                target: choice('main_agent', 0.96),
                whole_request: noul(0.08),
                win_app_route: choice('control', 0.97),
                win_app_control_action: choice('save', 0.97),
                win_app_control_target: choice('t_0', 0.97),
                win_app_explicit_save: noul(0.96),
                win_app_pi_analysis: noul(0.96),
              }),
            ),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        };
        const negatedBody = await sendChat("Don't save my note, just advise me");
        expect(capturedRequests).toHaveLength(1);
        expect(workspaceCommandsSent).toHaveLength(0);
        expect(piInputs).toHaveLength(1);
        expect(negatedBody).toContain('nothing was changed');

        // 1b. Append + email + analysis — whole_request=0.10 + win_app_pi_analysis=0.96 MUST NOT bypass whole_request.
        nextDecisionHandler = (body) =>
          new Response(
            JSON.stringify(
              makeNativeDecisionResponse(body, {
                addressed: noul(0.99),
                intent: choice('action', 0.97),
                target: choice('main_agent', 0.96),
                whole_request: noul(0.10),
                win_app_route: choice('control', 0.98),
                win_app_control_action: choice('append', 0.98),
                win_app_control_target: choice('t_0', 0.98),
                win_app_text_span: choice('quote_0', 0.98),
                win_app_pi_analysis: noul(0.96),
              }),
            ),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        const compoundBody = await sendChat('Append "Q4 ready" to draft, email Alex, and advise on next steps');
        expect(capturedRequests).toHaveLength(2);
        expect(workspaceCommandsSent).toHaveLength(0);
        expect(piInputs).toHaveLength(2);
        expect(compoundBody).toContain('nothing was changed');

        // 1c. Standalone factual steps question — whole_request=0.97, 1 Decision request, 1 show-data dispatch.
        nextDecisionHandler = (body) =>
          new Response(
            JSON.stringify(
              makeNativeDecisionResponse(body, {
                addressed: noul(0.99),
                intent: choice('question', 0.98),
                target: choice('main_agent', 0.96),
                whole_request: noul(0.97),
                win_app_route: choice('show_data', 0.99),
                win_app_data_topic: choice('steps', 0.99),
                win_app_data_mode: choice('data', 0.99),
                win_app_data_period: choice('today', 0.99),
                win_app_pi_analysis: noul(0.02),
              }),
            ),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        const stepsBody = await sendChat('How many steps did I take today?');
        expect(capturedRequests).toHaveLength(3);
        expect(workspaceCommandsSent).toHaveLength(1);
        expect(workspaceCommandsSent[0]).toMatchObject({ operation: 'show-data', topic: 'steps', period: 'today' });
        expect(piInputs).toHaveLength(3);
        expect(stepsBody).toContain('7,840');

        // 1d. Normal append — whole_request=0.98, 1 Decision request, 1 control dispatch.
        nextDecisionHandler = (body) =>
          new Response(
            JSON.stringify(
              makeNativeDecisionResponse(body, {
                addressed: noul(0.99),
                intent: choice('action', 0.99),
                target: choice('main_agent', 0.96),
                whole_request: noul(0.98),
                win_app_route: choice('control', 0.99),
                win_app_control_action: choice('append', 0.99),
                win_app_control_target: choice('t_0', 0.99),
                win_app_text_span: choice('quote_0', 0.99),
                win_app_pi_analysis: noul(0.02),
              }),
            ),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        await sendChat('Append "Call Alex" to Weekly Draft');
        expect(capturedRequests).toHaveLength(4);
        expect(workspaceCommandsSent).toHaveLength(2);
        expect(workspaceCommandsSent[1]).toMatchObject({ operation: 'control', ref: 'draft_1', action: 'append', text: 'Call Alex' });
        expect(piInputs).toHaveLength(4);

        // 1e. Permitted data + explicitly requested separate analysis — whole_request=0.97 + win_app_pi_analysis=0.96 -> 1 dispatch + factual receipt returned to PI.
        nextDecisionHandler = (body) =>
          new Response(
            JSON.stringify(
              makeNativeDecisionResponse(body, {
                addressed: noul(0.99),
                intent: choice('question', 0.97),
                target: choice('main_agent', 0.96),
                whole_request: noul(0.97),
                win_app_route: choice('show_data', 0.99),
                win_app_data_topic: choice('steps', 0.99),
                win_app_data_mode: choice('data', 0.99),
                win_app_data_period: choice('today', 0.99),
                win_app_pi_analysis: noul(0.96),
              }),
            ),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        const dataAndAdviceBody = await sendChat('Show my steps today and advise how to hit my goal');
        expect(capturedRequests).toHaveLength(5);
        expect(workspaceCommandsSent).toHaveLength(3);
        expect(piInputs).toHaveLength(5);
        expect(JSON.stringify(controlResults.at(-1))).toContain('7,840');
        expect(dataAndAdviceBody).toContain('PI follow-up advice.');
        expect(recordedAudit.length).toBeGreaterThanOrEqual(3);
      } finally {
        await app.close();
      }
    });

    it('Finding 2 (real provider + Chat route): enforces strictly 1 transport POST on Windows (Foundry multi-host 404, 429, bad JSON, degraded malformed base answer, budget abort) with 0 PI fallback, while preserving non-Windows retry, ordinary conversation, and legacy v1', async () => {
      let transportPosts = 0;
      let nextResponse: (url: string, body: ReflexDecisionRequestShape) => Promise<Response> | Response = () => {
        throw new Error('transport handler not configured');
      };

      const chatConfig = loadConfig({
        STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net',
      });
      const owner = chatConfig.auth.ownerObjectId;

      // Real Microsoft Foundry endpoint with multi-host candidates (*.services.ai.azure.com -> *.cognitiveservices.azure.com).
      const decisions = createDecisionResolver({
        getProvider: async () => 'microsoft',
        getJevApiKey: async () => undefined,
        microsoft: {
          hosts: [
            'https://jarvis-unit.services.ai.azure.com',
            'https://jarvis-unit.cognitiveservices.azure.com',
          ],
          deployment: 'decision-1',
          getToken: async () => 'foundry-token',
        },
        fetcher: async (input, init) => {
          transportPosts += 1;
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const body = JSON.parse(String(init?.body ?? '{}')) as ReflexDecisionRequestShape;
          return nextResponse(url, body);
        },
      });
      const classifier = createJevReflexClassifier(
        decisions.resolve,
        decisions.fetch,
        undefined,
        decisions.singleAttemptFetch,
      );

      // 2a. Non-Windows turn preserves legacy Foundry multi-host 404 fallback (>1 transport attempt).
      const safePingTool: RegisteredTool = {
        name: 'safe_ping',
        moduleId: 'ping',
        description: 'Ping status',
        inputSchema: { type: 'object', properties: {} },
        reflexSafe: true,
        execute: async () => ({ ok: true }),
      };
      const nonWindowsTargets: ReflexTarget[] = [
        {
          choice: 'target_0',
          tool: safePingTool,
          arguments: {},
        },
      ];
      nextResponse = () => new Response('not found', { status: 404 });
      const nonWinBefore = transportPosts;
      await classifier.classify('Ping status', nonWindowsTargets, new AbortController().signal);
      expect(transportPosts - nonWinBefore).toBeGreaterThan(1);

      // Now run real Chat route with both a v2 client and a legacy v1 client.
      const sentCommands: WorkspaceCommand[] = [];
      const piInputs: ConversationAgentInput[] = [];
      const messages: Array<{ id: string; sessionId: string; role: string; text: string; replyToTurnId?: string }> = [];
      const store = {
        getSession: async (id: string) => ({ id, channel: 'chat', language: 'en', startedAt: new Date(), endedAt: null }),
        addMessage: async (input: { sessionId: string; role: 'dan' | 'jarvis'; text: string; model: string | null; replyToTurnId?: string }) => {
          const msg = {
            id: String(600_000 + messages.length + 1),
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
        getHistory: async () => ({ messages }),
        getDanMessagesAfter: async () => [],
        readRecentUserMessages: async () => [],
      } as unknown as ConversationStore;
      const piAuth = createPiAuth(chatConfig.auth.tenantId, 'Z'.repeat(43));
      const piBearer = `Bearer ${piAuth.dispatch.token}`;
      const controlResults: Array<Record<string, unknown>> = [];
      let invokeControl = true;
      const appBox: { current?: ReturnType<typeof buildApp> } = {};
      const chatAgent: ConversationAgent = {
        async *stream(input) {
          piInputs.push(input);
          if (invokeControl) {
            const controlRes = await appBox.current!.inject({
              method: 'POST',
              url: '/tools/control_windows',
              headers: {
                authorization: piBearer,
                'x-jarvis-pi': 'turn',
                'x-jarvis-message-id': input.messageId,
                'content-type': 'application/json',
              },
              payload: { request: input.text },
            });
            controlResults.push(controlRes.json() as Record<string, unknown>);
          }
          yield 'PI ordinary reply.';
        },
      };
      const app = buildApp(chatConfig, createLogger({ ...chatConfig, logLevel: 'silent' } as unknown as typeof chatConfig), {
        modules: [
          coreModule,
          createConversationModule(),
        ],
        auth: async () => ({ objectId: owner, tenantId: chatConfig.auth.tenantId, displayName: 'Owner' }),
        piAuth,
        conversationStore: store,
        piAgent: chatAgent,
        reflexClassifier: classifier,
        ownerTimeZone: OWNER_ZONE,
        toolCallStore: { record: vi.fn(async () => undefined) } as unknown as ToolCallStore,
      });
      appBox.current = app;
      const v2Conn = app.workspaceCommands.connect(
        owner,
        (event, data) => {
          if (event === 'workspace-command' && 'command' in data) {
            const cmd = data.command as WorkspaceCommand;
            sentCommands.push(cmd);
            setImmediate(() =>
              app.workspaceCommands.acknowledge(owner, v2Conn.sessionId, cmd.commandId, true, undefined, undefined, undefined, undefined, CLIENT_ID),
            );
          }
          return true;
        },
        false,
        CLIENT_ID,
      );
      const v2Snap = makeRichV2Snapshot({ targetCount: 4, recentCount: 1 });
      app.workspaceCommands.updateSnapshot(owner, v2Conn.sessionId, v2Snap, CLIENT_ID);

      const v1ClientId = '22222222-2222-4222-8222-222222222222';
      const v1Conn = app.workspaceCommands.connect(
        owner,
        (event, data) => {
          if (event === 'workspace-command' && 'command' in data) {
            const cmd = data.command as WorkspaceCommand;
            sentCommands.push(cmd);
            setImmediate(() =>
              app.workspaceCommands.acknowledge(owner, v1Conn.sessionId, cmd.commandId, true, undefined, undefined, undefined, undefined, v1ClientId),
            );
          }
          return true;
        },
        false,
        v1ClientId,
      );
      app.workspaceCommands.updateSnapshot(owner, v1Conn.sessionId, makeV1Snapshot(), v1ClientId);

      const sendTurn = async (text: string, conn: { sessionId: string }, opts?: { callControl?: boolean }) => {
        invokeControl = opts?.callControl ?? true;
        const res = await app.inject({
          method: 'POST',
          url: '/conversation/sessions/102/turns',
          headers: {
            authorization: 'Bearer a.b.c',
            'content-type': 'application/json',
          },
          payload: {
            text,
            windowsOrigin: { sessionId: conn.sessionId, surface: 'desktop' },
          },
        });
        expect(res.statusCode).toBe(200);
        return res.body;
      };

      try {
        // 2b. Foundry multi-host 404 on eligible v2 turn -> EXACTLY 1 transport POST, 0 dispatches, safe-conversation refused result.
        transportPosts = 0;
        let captured404Body: ReflexDecisionRequestShape | undefined;
        nextResponse = (_url, body) => {
          captured404Body = body;
          return new Response('not found', { status: 404 });
        };
        const body404 = await sendTurn('Enable Dark mode', v2Conn);
        expect(transportPosts).toBe(1);
        expect(Object.hasOwn(captured404Body?.questions ?? {}, 'win_app_control_action')).toBe(true);
        expect(piInputs).toHaveLength(1);
        expect(controlResults.at(-1)).toMatchObject({
          tool: 'control_windows',
          outcome: 'ok',
          result: expect.objectContaining({ ok: false, status: 'refused', dispatched: false, reason: expect.any(String) }),
        });
        expect(sentCommands).toHaveLength(0);
        expect(body404).toContain('PI ordinary reply.');

        // 2c. HTTP 429 on v2 turn -> EXACTLY 1 transport POST, 0 dispatches, safe-conversation refused result.
        transportPosts = 0;
        nextResponse = () => new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } });
        const body429 = await sendTurn('Enable Dark mode', v2Conn);
        expect(transportPosts).toBe(1);
        expect(piInputs).toHaveLength(2);
        expect(controlResults.at(-1)).toMatchObject({
          tool: 'control_windows',
          outcome: 'ok',
          result: expect.objectContaining({ ok: false, status: 'refused', dispatched: false, reason: expect.any(String) }),
        });
        expect(body429).toContain('PI ordinary reply.');

        // 2d. Bad JSON on v2 turn -> EXACTLY 1 transport POST, 0 dispatches, safe-conversation refused result.
        transportPosts = 0;
        nextResponse = () => new Response('{not valid json', { status: 200, headers: { 'content-type': 'application/json' } });
        const bodyBadJson = await sendTurn('Enable Dark mode', v2Conn);
        expect(transportPosts).toBe(1);
        expect(piInputs).toHaveLength(3);
        expect(controlResults.at(-1)).toMatchObject({
          tool: 'control_windows',
          outcome: 'ok',
          result: expect.objectContaining({ ok: false, status: 'refused', dispatched: false, reason: expect.any(String) }),
        });
        expect(bodyBadJson).toContain('PI ordinary reply.');

        // 2e. Degraded v2 (connected v2 client with invalid v2 controlContext -> degraded win_app_route) with malformed base answer ->
        //     1 POST, 0 dispatches, safe-conversation refused result; assertions run outside fetcher so reflex catch{} cannot swallow them.
        const degradedClientId = '33333333-3333-4333-8333-333333333333';
        const degradedConn = app.workspaceCommands.connect(owner, () => true, false, degradedClientId);
        const invalidV2Snap: WorkspaceSnapshot = {
          ...v2Snap,
          controlContext: {
            ...v2Snap.controlContext!,
            revision: '',
          },
        };
        app.workspaceCommands.updateSnapshot(owner, degradedConn.sessionId, invalidV2Snap, degradedClientId);
        transportPosts = 0;
        let capturedDegradedBody: ReflexDecisionRequestShape | undefined;
        nextResponse = (_url, body) => {
          capturedDegradedBody = body;
          return new Response(
            JSON.stringify({
              answers: {
                addressed: { type: 'noul', noul: 0.99 },
                intent: { type: 'choice', choice: 'action', confidence: 0.99 },
                target: { type: 'choice', choice: 'not_a_real_choice', confidence: 0.99 },
                whole_request: { type: 'noul', noul: 'bad_type' },
                win_app_route: { type: 'choice', choice: 'control', confidence: 0.99 },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        };
        try {
          const bodyDegradedBad = await sendTurn('Enable Dark mode', degradedConn);
          expect(transportPosts).toBe(1);
          expect(Object.hasOwn(capturedDegradedBody?.questions ?? {}, 'win_app_route')).toBe(true);
          expect(Object.hasOwn(capturedDegradedBody?.questions ?? {}, 'win_app_control_action')).toBe(false);
          expect(piInputs).toHaveLength(4);
          expect(controlResults.at(-1)).toMatchObject({
            tool: 'control_windows',
            outcome: 'ok',
            result: expect.objectContaining({ ok: false, status: 'refused', dispatched: false, reason: expect.any(String) }),
          });
          expect(bodyDegradedBad).toContain('PI ordinary reply.');
        } finally {
          degradedConn.close();
        }

        // 2f. Budget abort on active v2 origin (`runReflexTurn` with 25ms budget and slow provider) -> 1 POST, safe-conversation PI handoff (Windows actions blocked).
        transportPosts = 0;
        nextResponse = () =>
          new Promise<Response>(() => {
            // intentionally never resolves before budget abort
          });
        const v2Req = {
          id: 'req-budget-abort',
          principal: { objectId: owner, tenantId: chatConfig.auth.tenantId, displayName: 'Owner' },
          routeOptions: { url: '/conversation/sessions/:sessionId/turns' },
          log: { info: () => {}, warn: () => {}, error: () => {} },
          server: app,
        } as unknown as FastifyRequest;
        const budgetRes = await windowsTurn.run(
          { ownerId: owner, surface: 'desktop', clientId: CLIENT_ID },
          () =>
            runReflexTurn(
              v2Req,
              classifier,
              'Enable Dark mode',
              '9026',
              new AbortController().signal,
              { source: 'chat', budgetMs: 25 },
            ),
        );
        expect(transportPosts).toBe(1);
        expect(budgetRes).not.toBeNull();
        expect(budgetRes?.safeConversationOnly).toBe(true);
        expect(budgetRes?.safeConversationReason).toBe('decision_timeout');
        expect(budgetRes?.reply).toBeUndefined();

        // 2g. Ordinary conversation on v2 -> goes straight to PI with 0 Decision POSTs and 0 dispatches.
        transportPosts = 0;
        const bodyChat = await sendTurn('What is the capital of Denmark?', v2Conn, { callControl: false });
        expect(transportPosts).toBe(0);
        expect(piInputs).toHaveLength(5);
        expect(bodyChat).toContain('PI ordinary reply.');

        // 2h. Legacy v1 client calling control_windows on Decision 404 failure (1 POST, no_action returned cleanly to PI).
        transportPosts = 0;
        nextResponse = () => new Response('not found', { status: 404 });
        const bodyV1 = await sendTurn('Switch to Calendar', v1Conn);
        expect(transportPosts).toBe(1);
        expect(piInputs).toHaveLength(6);
        expect(bodyV1).toContain('PI ordinary reply.');
      } finally {
        await app.close();
      }
    });

    it('Finding 3: prevents first-caller abort from poisoning concurrent replacement, isolates coalescing across origin/audit changes, and dedups failed/refused/degraded/applied replays across SSE reconnect and revision bump BEFORE Decision', async () => {
      // 3a. First caller abort on same Voice group/requestKey does NOT poison synchronous replacement.
      {
        const ledger = new WindowsAppDecisionTurnLedger();
        const harness = createTestHarness();
        let calls = 0;
        const firstController = new AbortController();
        const replacementController = new AbortController();
        let releaseSecond!: () => void;
        const secondGate = new Promise<void>((resolve) => {
          releaseSecond = resolve;
        });

        let firstStarted!: () => void;
        const firstStartedPromise = new Promise<void>((resolve) => {
          firstStarted = resolve;
        });
        let replacementPromise!: Promise<Awaited<ReturnType<typeof runWindowsAppDecisionTurn>>>;

        const firstPromise = windowsTurn.run(harness.origin, () =>
          runWindowsAppDecisionTurn(
            harness.request,
            makeBaseDecisionRequest('Enable Target 1'),
            async (_req, sharedSignal) => {
              calls += 1;
              firstStarted();
              return new Promise((resolve) => {
                sharedSignal.addEventListener(
                  'abort',
                  () => {
                    // Trigger synchronous replacement immediately when first caller aborts.
                    replacementPromise = windowsTurn.run(harness.origin, () =>
                      runWindowsAppDecisionTurn(
                        harness.request,
                        makeBaseDecisionRequest('Enable Target 1'),
                        async (req2, sig2) => {
                          calls += 1;
                          expect(sig2.aborted).toBe(false);
                          await secondGate;
                          expect(sig2.aborted).toBe(false);
                          return makeNativeDecisionResponse(req2, {
                            win_app_route: choice('control', 0.99),
                            win_app_control_action: choice('enable', 0.99),
                            win_app_control_target: choice('t_0', 0.99),
                          });
                        },
                        replacementController.signal,
                        {
                          text: 'Enable Target 1',
                          timeZone: OWNER_ZONE,
                          channel: 'voice',
                          voiceMode: 'final',
                          turnId: 'voice-group-1',
                          turnLedger: ledger,
                        },
                      ),
                    );
                    resolve({ failure: 'aborted', message: 'aborted' });
                  },
                  { once: true },
                );
              });
            },
            firstController.signal,
            {
              text: 'Enable Target 1',
              timeZone: OWNER_ZONE,
              channel: 'voice',
              voiceMode: 'final',
              turnId: 'voice-group-1',
              turnLedger: ledger,
            },
          ),
        );

        await firstStartedPromise;
        firstController.abort();
        const firstRes = await firstPromise;
        expect(firstRes.outcome).toMatchObject({ kind: 'error', reason: 'cancelled', dispatchState: 'not_sent' });
        releaseSecond();
        const secondRes = await replacementPromise;
        expect(calls).toBe(2);
        expect(secondRes.outcome.kind).toBe('control_applied');
        expect(harness.sentCommands).toHaveLength(1);
      }

      // 3b. No coalescing across surface / grant / audit-store differences.
      {
        const ledger = new WindowsAppDecisionTurnLedger();
        const harness = createTestHarness();
        let releaseGate!: () => void;
        const gate = new Promise<void>((resolve) => {
          releaseGate = resolve;
        });
        let calls = 0;

        const p1 = windowsTurn.run({ ...harness.origin, surface: 'desktop' }, () =>
          runWindowsAppDecisionTurn(
            harness.request,
            makeBaseDecisionRequest('Show my steps today'),
            async (req) => {
              calls += 1;
              await gate;
              return makeNativeDecisionResponse(req, {
                win_app_route: choice('show_data', 0.99),
                win_app_data_topic: choice('steps', 0.99),
                win_app_data_mode: choice('view', 0.99),
                win_app_data_period: choice('today', 0.99),
              });
            },
            new AbortController().signal,
            { text: 'Show my steps today', timeZone: OWNER_ZONE, channel: 'chat', turnId: 'turn-iso', turnLedger: ledger },
          ),
        );

        const noAuditReq = Object.assign(Object.create(Object.getPrototypeOf(harness.request)), harness.request, {
          server: { ...harness.request.server, toolCallStore: undefined },
        }) as FastifyRequest;
        const p2 = windowsTurn.run({ ...harness.origin, surface: 'browser', tabId: 'tab-9', grant: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }, () =>
          runWindowsAppDecisionTurn(
            noAuditReq,
            makeBaseDecisionRequest('Show my steps today'),
            async (req) => {
              calls += 1;
              return makeNativeDecisionResponse(req, {
                win_app_route: choice('noncommand', 0.99),
              });
            },
            new AbortController().signal,
            { text: 'Show my steps today', timeZone: OWNER_ZONE, channel: 'chat', turnId: 'turn-iso', turnLedger: ledger },
          ),
        );

        releaseGate();
        const [r1, r2] = await Promise.all([p1, p2]);
        expect(r1.outcome.kind).toBe('show_data_applied');
        // Different surface/tab/grant/audit did NOT join p1's in-flight entry (ran independently with zero shared result).
        expect(r2.outcome.kind).toBe('noncommand');
        expect(r2.outcome).not.toEqual(r1.outcome);
        expect(calls).toBe(2);
      }

      // 3c. Failed replay (pre-dispatch refusal AND degraded error AND dispatched sent_refused) deduped BEFORE Decision
      //     even after same-lease SSE reconnect (`sess-1` -> `sess-2`) and snapshot revision bump (`rev-1` -> `rev-2`),
      //     while a separate legitimate new turnId still runs cleanly.
      {
        const ledger = new WindowsAppDecisionTurnLedger();
        const harness = createTestHarness({ snapshot: makeRichV2Snapshot({ revision: 'rev-1', targetCount: 4, recentCount: 1 }) });
        let decisionCalls = 0;

        // First: pre-dispatch refusal (`partial_request`) on turn-refusal.
        const firstRefusal = await windowsTurn.run(harness.origin, () =>
          runWindowsAppDecisionTurn(
            harness.request,
            makeBaseDecisionRequest('Enable Target 1 and email Alex'),
            async (req) => {
              decisionCalls += 1;
              return makeNativeDecisionResponse(req, {
                whole_request: noul(0.05),
                win_app_route: choice('control', 0.98),
                win_app_control_action: choice('enable', 0.98),
                win_app_control_target: choice('t_0', 0.98),
              });
            },
            new AbortController().signal,
            {
              text: 'Enable Target 1 and email Alex',
              timeZone: OWNER_ZONE,
              channel: 'chat',
              turnId: 'turn-refusal',
              turnLedger: ledger,
            },
          ),
        );
        expect(decisionCalls).toBe(1);
        expect(firstRefusal.outcome).toMatchObject({ kind: 'error', reason: 'partial_request', dispatchState: 'not_sent' });

        // Reconnect same client lease on a NEW SSE sessionId + NEW revision `rev-2`.
        harness.disconnect();
        const conn2 = harness.broker.connect(
          OWNER_ID,
          (event, data) => {
            if (event === 'workspace-command' && 'command' in data) {
              const cmd = data.command as WorkspaceCommand;
              harness.sentCommands.push(cmd);
              setImmediate(() =>
                harness.broker.acknowledge(OWNER_ID, conn2.sessionId, cmd.commandId, true, undefined, undefined, undefined, undefined, CLIENT_ID),
              );
            }
            return true;
          },
          false,
          CLIENT_ID,
        );
        harness.broker.updateSnapshot(OWNER_ID, conn2.sessionId, makeRichV2Snapshot({ revision: 'rev-2', targetCount: 4, recentCount: 1 }), CLIENT_ID);
        const reconnectedOrigin: WindowsTurnOrigin = { ...harness.origin };

        const replayRefusal = await windowsTurn.run(reconnectedOrigin, () =>
          runWindowsAppDecisionTurn(
            harness.request,
            makeBaseDecisionRequest('Enable Target 1 and email Alex'),
            async () => {
              decisionCalls += 1;
              throw new Error('Decision must NOT be called on replayed refused turn');
            },
            new AbortController().signal,
            {
              text: 'Enable Target 1 and email Alex',
              timeZone: OWNER_ZONE,
              channel: 'chat',
              turnId: 'turn-refusal',
              turnLedger: ledger,
            },
          ),
        );
        expect(decisionCalls).toBe(1);
        expect(replayRefusal.outcome).toMatchObject({ kind: 'error', reason: 'partial_request', dispatchState: 'not_sent' });

        // Legitimate NEW turnId on reconnected session runs cleanly and dispatches once.
        const freshTurn = await windowsTurn.run(reconnectedOrigin, () =>
          runWindowsAppDecisionTurn(
            harness.request,
            makeBaseDecisionRequest('Enable Target 1'),
            async (req) => {
              decisionCalls += 1;
              return makeNativeDecisionResponse(req, {
                win_app_route: choice('control', 0.99),
                win_app_control_action: choice('enable', 0.99),
                win_app_control_target: choice('t_0', 0.99),
              });
            },
            new AbortController().signal,
            {
              text: 'Enable Target 1',
              timeZone: OWNER_ZONE,
              channel: 'chat',
              turnId: 'turn-fresh-new',
              turnLedger: ledger,
            },
          ),
        );
        expect(decisionCalls).toBe(2);
        expect(freshTurn.outcome.kind).toBe('control_applied');
        expect(harness.sentCommands).toHaveLength(1);
      }
    });

    it('Finding 4: requires toolCallStore before any read or dispatch, publishes tool-call-started before work with matching terminal activity (no private text), and reports truthful unverified status on audit failures including dispatched refusals', async () => {
      // 4a. Absent toolCallStore -> fails closed BEFORE any data read or broker dispatch (0 reads, 0 dispatches, 0 started activities).
      {
        const harness = createTestHarness();
        let healthReads = 0;
        const activities: Array<{ type: string; [key: string]: unknown }> = [];
        const healthTool: RegisteredTool = {
          name: 'health_query',
          moduleId: 'health',
          description: 'Health query',
          inputSchema: { type: 'object', properties: {} },
          execute: async () => {
            healthReads += 1;
            return makeHealthQueryPayload([{ metric_date: '2026-04-20', value: 5000 }]);
          },
        };
        const noAuditServer = {
          ...harness.request.server,
          ownerTimeZone: OWNER_ZONE,
          toolCallStore: undefined,
          windowsAppTurnLedger: new WindowsAppDecisionTurnLedger(),
          jarvisActivityHub: {
            publish: (event: { type: string; [key: string]: unknown }) => {
              activities.push(event);
            },
          },
          systemHealthDiagnostics: { record: vi.fn() },
          jarvisTools: {
            list: () => [workspaceCommandTool, healthTool],
            get: (name: string) =>
              name === 'workspace_command'
                ? workspaceCommandTool
                : name === 'health_query'
                  ? healthTool
                  : undefined,
          },
        };
        const noAuditReq = {
          ...harness.request,
          routeOptions: { url: '/conversation/sessions/:sessionId/turns' },
          log: { info: () => {}, warn: () => {}, error: () => {} },
          server: noAuditServer,
        } as unknown as FastifyRequest;

        const classifier = createJevReflexClassifier(
          async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
          async (_u, init) => {
            const body = JSON.parse(String(init?.body ?? '{}')) as ReflexDecisionRequestShape;
            return new Response(
              JSON.stringify(
                makeNativeDecisionResponse(body, {
                  addressed: noul(0.99),
                  intent: choice('question', 0.98),
                  target: choice('main_agent', 0.96),
                  whole_request: noul(0.98),
                  win_app_route: choice('show_data', 0.99),
                  win_app_data_topic: choice('steps', 0.99),
                  win_app_data_mode: choice('data', 0.99),
                  win_app_data_period: choice('today', 0.99),
                }),
              ),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
        );
        const res = await windowsTurn.run(harness.origin, () =>
          runReflexTurn(
            noAuditReq,
            classifier,
            'How many steps today?',
            '9041',
            new AbortController().signal,
            { source: 'chat', budgetMs: 2_000 },
          ),
        );
        expect(healthReads).toBe(0);
        expect(harness.sentCommands).toHaveLength(0);
        expect(activities.filter((a) => a.type === 'tool-call-started')).toHaveLength(0);
        expect(res).toMatchObject({
          outcome: 'error',
          terminalStatus: 'failed',
        });
        expect(res?.reply).toContain('audit');
      }

      // 4b. Throwing toolCallStore on applied AND on dispatched refusal (`sent_refused`):
      //     tool-call-started published BEFORE dispatch, matching terminal `failed` published (no private text),
      //     and returns truthful `terminalStatus: 'unverified'` (never hides audit failure behind clean refusal!).
      for (const mode of ['applied', 'refused'] as const) {
        const secretPayload = 'PRIVATE_SECRET_NOTE_PAYLOAD_42';
        const timeline: string[] = [];
        const activities: Array<Record<string, unknown>> = [];
        const harness = createTestHarness();
        const origDispatch = harness.broker.dispatchWindowsControlV2.bind(harness.broker);
        vi.spyOn(harness.broker, 'dispatchWindowsControlV2').mockImplementation(async (binding, cmd, signal, opts) => {
          timeline.push('dispatch');
          if (mode === 'refused') {
            return {
              commandId: 'cmd-refused-audit',
              applied: false,
              outcome: 'refused',
              reason: 'target_disabled',
              ownerId: binding.ownerId,
              operation: 'control',
              action: cmd.action,
              revision: cmd.revision,
              ref: cmd.ref,
              sessionId: binding.sessionId,
              clientId: binding.clientId,
              commandDigest: 'a'.repeat(64),
            } as unknown as Awaited<ReturnType<typeof origDispatch>>;
          }
          return origDispatch(binding, cmd, signal, opts);
        });

        const throwingStore = {
          record: vi.fn(async () => {
            timeline.push('audit-throw');
            throw new Error('SQL write unavailable');
          }),
        } as unknown as ToolCallStore;
        const throwingReq = {
          ...harness.request,
          routeOptions: { url: '/conversation/sessions/:sessionId/turns' },
          log: { info: () => {}, warn: () => {}, error: () => {} },
          server: {
            ...harness.request.server,
            ownerTimeZone: OWNER_ZONE,
            toolCallStore: throwingStore,
            windowsAppTurnLedger: new WindowsAppDecisionTurnLedger(),
            jarvisActivityHub: {
              publish: (event: Record<string, unknown>) => {
                timeline.push(`activity:${String(event.type)}`);
                activities.push(event);
              },
            },
            systemHealthDiagnostics: { record: vi.fn() },
            jarvisTools: {
              list: () => [workspaceCommandTool],
              get: (name: string) => (name === 'workspace_command' ? workspaceCommandTool : undefined),
            },
          },
        } as unknown as FastifyRequest;

        const classifier = createJevReflexClassifier(
          async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
          async (_u, init) => {
            const body = JSON.parse(String(init?.body ?? '{}')) as ReflexDecisionRequestShape;
            return new Response(
              JSON.stringify(
                makeNativeDecisionResponse(body, {
                  addressed: noul(0.99),
                  intent: choice('action', 0.99),
                  target: choice('main_agent', 0.96),
                  whole_request: noul(0.99),
                  win_app_route: choice('control', 0.99),
                  win_app_control_action: choice('append', 0.99),
                  win_app_control_target: choice('t_1', 0.99),
                  win_app_text_span: choice('quote_0', 0.99),
                }),
              ),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
        );

        const res = await windowsTurn.run(harness.origin, () =>
          runReflexTurn(
            throwingReq,
            classifier,
            `Append "${secretPayload}" to Reply draft to Alex`,
            mode === 'applied' ? '9042' : '9043',
            new AbortController().signal,
            { source: 'chat', budgetMs: 2_000 },
          ),
        );

        expect(timeline[0], mode).toBe('activity:tool-call-started');
        expect(timeline.indexOf('activity:tool-call-started'), mode).toBeLessThan(timeline.indexOf('dispatch'));
        expect(timeline.at(-1), mode).toBe('activity:failed');
        expect(activities[0]?.activityId, mode).toBe(activities.at(-1)?.activityId);
        expect(JSON.stringify(activities), mode).not.toContain(secretPayload);
        expect(res, mode).toMatchObject({
          outcome: 'error',
          terminalStatus: 'unverified',
        });
        expect(res?.reply, mode).not.toContain(secretPayload);
        expect(res?.reply?.toLowerCase(), mode).toContain('record');
      }
    });

    it('Finding 5 (degraded path): aligns whole_request instructions and uses actual app action enum (no invented verbs) BEFORE final serialized byte measurement close to cap', () => {
      const harness = createTestHarness();
      const baseWithPad = (padChars: number): ReflexDecisionRequestShape => ({
        model: 'jev-test',
        state: {
          text: 'Enable Target 1',
          situation: 'Direct message.',
          pad: 'p'.repeat(padChars),
        },
        questions: {
          addressed: { type: 'noul', instructions: 'Is this addressed to Jarvis?' },
          intent: { type: 'choice', instructions: 'Classify intent.', criteria: { action: 'Action', question: 'Question' } },
          target: {
            type: 'choice',
            instructions: 'Choose exact advertised action or main_agent.',
            criteria: { main_agent: 'Use main agent.' },
          },
          whole_request: {
            type: 'noul',
            instructions: 'Does this request ask for only a single standalone Jarvis Windows app or internal browser command?',
          },
        },
      });

      // Force degraded via maxRequestBytes tight enough to reject full v2 augmentation while allowing degraded request.
      const probeDegraded = windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(harness.request, baseWithPad(0), {
          text: 'Enable Target 1',
          maxRequestBytes: 2_600,
        }),
      );
      expect(probeDegraded.status).toBe('degraded');
      if (probeDegraded.status !== 'degraded') return;

      const degradedRoute = probeDegraded.request.questions.win_app_route as { criteria: Record<string, string> };
      const degradedWhole = probeDegraded.request.questions.whole_request as { instructions: string };
      expect(degradedRoute.criteria.control).not.toMatch(/\b(clear|undo|filter|switch|toggle)\b/i);
      expect(degradedWhole.instructions).toContain('negates the action');
      expect(degradedWhole.instructions).toContain('explicitly requested separate analysis');

      const exactDegradedBytes = measureDecisionRequest(probeDegraded.request).augmentedBytes;
      expect(probeDegraded.metrics.augmentedBytes).toBe(exactDegradedBytes);

      // Exact cap fits cleanly; 1 byte over cap fails closed instead of exceeding cap.
      const fitAtCap = windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(harness.request, baseWithPad(0), {
          text: 'Enable Target 1',
          maxRequestBytes: exactDegradedBytes,
        }),
      );
      expect(fitAtCap.status).toBe('degraded');
      if (fitAtCap.status === 'degraded') {
        expect(measureDecisionRequest(fitAtCap.request).augmentedBytes).toBe(exactDegradedBytes);
      }

      const overByOne = windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(harness.request, baseWithPad(0), {
          text: 'Enable Target 1',
          maxRequestBytes: exactDegradedBytes - 1,
        }),
      );
      expect(overByOne.status).toBe('error');
      if (overByOne.status === 'error') {
        expect(overByOne.error.code).toBe('failed');
        expect(overByOne.error.reason).toBe('decision_request_too_large');
        expect(overByOne.error.fallbackToPi).toBe(false);
        expect(overByOne.error.dispatchState).toBe('not_sent');
      }
    });
  });

  describe('bf960bcb..972d2adea integration regressions (#2563)', () => {
    it('Objection 1: degraded preparation uses exact raw options.text over mismatched/trimmed base state, preserves safe Voice state.situation for addressed, keeps privacy, and enforces hard 256 KiB ceiling even when configured limit is higher', () => {
      const harness = createTestHarness();
      // Expire snapshot past DEFAULT_WINDOWS_CONTROL_V2_MAX_SNAPSHOT_AGE_MS (30m) so broker bind degrades with stale_snapshot.
      harness.setNow(Date.parse('2026-03-29T10:31:00.000Z'));

      const exactRawText = '  Add "hello\r\n  world" to the draft  ';
      const baseWithMismatchedStateAndSecrets: ReflexDecisionRequestShape = {
        model: 'jev-test',
        state: {
          text: 'mismatched or trimmed text',
          situation: '   ',
          draftText: 'PRIVATE_DRAFT_BODY_MUST_NOT_LEAK',
          noteBody: 'PRIVATE_NOTE_BODY_MUST_NOT_LEAK',
          selectedText: 'PRIVATE_SELECTION_MUST_NOT_LEAK',
          secretToken: 'SUPER_SECRET_VALUE',
        },
        questions: {
          addressed: { type: 'noul', instructions: 'Is Dan directly addressing Jarvis?' },
          intent: {
            type: 'choice',
            instructions: 'Classify intent.',
            criteria: { action: 'Action', question: 'Question' },
          },
          target: {
            type: 'choice',
            instructions: 'Choose target.',
            criteria: { main_agent: 'Main agent' },
          },
        },
      };

      const degradedVoice = windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(harness.request, baseWithMismatchedStateAndSecrets, {
          text: exactRawText,
          channel: 'voice',
          voiceMode: 'final',
          turnId: 'turn-degraded-voice-blank-situation',
        }),
      );
      expect(degradedVoice.status).toBe('degraded');
      if (degradedVoice.status !== 'degraded') return;
      expect(degradedVoice.degradedReason).toBe('stale_snapshot');

      // Uses exact raw options.text (untrimmed, preserving \r\n and surrounding spaces), never mismatched baseRequest.state.text.
      expect(degradedVoice.request.state.text).toBe(exactRawText);
      // Preserves required safe Voice state.situation when addressed is present even if base state omitted/blanked it.
      expect(typeof degradedVoice.request.state.situation).toBe('string');
      expect((degradedVoice.request.state.situation as string).trim().length).toBeGreaterThan(20);
      expect((degradedVoice.request.state.situation as string).length).toBeLessThanOrEqual(512);
      // Keeps privacy: no arbitrary/private baseRequest.state fields survive into degraded state.
      const serialized = JSON.stringify(degradedVoice.request);
      expect(serialized).not.toContain('PRIVATE_DRAFT_BODY_MUST_NOT_LEAK');
      expect(serialized).not.toContain('PRIVATE_NOTE_BODY_MUST_NOT_LEAK');
      expect(serialized).not.toContain('PRIVATE_SELECTION_MUST_NOT_LEAK');
      expect(serialized).not.toContain('SUPER_SECRET_VALUE');
      expect(Object.keys(degradedVoice.request.state).sort()).toEqual([
        'situation',
        'text',
        WINDOWS_APP_DECISION_STATE_KEY,
      ]);

      // When base state provides a safe bounded Voice situation, degraded state preserves it verbatim.
      const explicitVoiceSituation = 'Voice session on Windows desktop. Live microphone transcript.';
      const degradedVoiceWithExplicitSituation = windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(
          harness.request,
          {
            ...baseWithMismatchedStateAndSecrets,
            state: {
              ...baseWithMismatchedStateAndSecrets.state,
              situation: explicitVoiceSituation,
            },
          },
          {
            text: exactRawText,
            channel: 'voice',
            voiceMode: 'final',
            turnId: 'turn-degraded-voice-explicit-situation',
          },
        ),
      );
      expect(degradedVoiceWithExplicitSituation.status).toBe('degraded');
      if (degradedVoiceWithExplicitSituation.status === 'degraded') {
        expect(degradedVoiceWithExplicitSituation.request.state.situation).toBe(explicitVoiceSituation);
        expect((degradedVoiceWithExplicitSituation.request.state as { text?: unknown }).text).toBe(exactRawText);
        expect(JSON.stringify(degradedVoiceWithExplicitSituation.request)).not.toContain('PRIVATE_DRAFT_BODY_MUST_NOT_LEAK');
      }

      // Degraded length check uses rawText only (oversized mismatched baseRequest.state.text must not reject valid rawText).
      const oversizedBaseText: ReflexDecisionRequestShape = {
        ...baseWithMismatchedStateAndSecrets,
        state: { text: 'Z'.repeat(WINDOWS_OWNER_TEXT_MAX_CHARS + 500) },
      };
      const degradedValidRaw = windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(harness.request, oversizedBaseText, {
          text: exactRawText,
          channel: 'voice',
          voiceMode: 'final',
          turnId: 'turn-degraded-voice-oversized-base-text',
        }),
      );
      expect(degradedValidRaw.status).toBe('degraded');
      if (degradedValidRaw.status === 'degraded') {
        expect(degradedValidRaw.request.state.text).toBe(exactRawText);
      }

      // Hard 256 KiB ceiling enforced on degraded path even when caller configures maxRequestBytes: 512 KiB.
      const oversizedDegradedBase: ReflexDecisionRequestShape = {
        model: 'jev-test',
        state: { text: 'trimmed' },
        questions: {
          addressed: { type: 'noul', instructions: 'A'.repeat(WINDOWS_DECISION_MAX_REQUEST_BYTES) },
          intent: {
            type: 'choice',
            instructions: 'Classify intent.',
            criteria: { action: 'Action', question: 'Question' },
          },
          target: {
            type: 'choice',
            instructions: 'Choose target.',
            criteria: { main_agent: 'Main agent' },
          },
        },
      };
      const degradedOverHardCap = windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(harness.request, oversizedDegradedBase, {
          text: 'Turn on Dark mode',
          maxRequestBytes: 512 * 1024,
        }),
      );
      expect(degradedOverHardCap.status).toBe('error');
      if (degradedOverHardCap.status === 'error') {
        expect(degradedOverHardCap.error.code).toBe('failed');
        expect(degradedOverHardCap.error.reason).toBe('decision_request_too_large');
        expect(degradedOverHardCap.error.terminal).toBe(true);
        expect(degradedOverHardCap.error.fallbackToPi).toBe(false);
        expect(degradedOverHardCap.error.dispatchState).toBe('not_sent');
      }

      // Hard 256 KiB ceiling enforced on eligible path too even when caller configures maxRequestBytes: 512 KiB.
      const freshHarness = createTestHarness();
      const overHardCapEligibleBase: ReflexDecisionRequestShape = {
        ...makeBaseDecisionRequest('Turn on Dark mode'),
        state: {
          text: 'Turn on Dark mode',
          extra_padding: 'P'.repeat(WINDOWS_DECISION_MAX_REQUEST_BYTES + 1024),
        },
      };
      const eligibleOverHardCap = windowsTurn.run(freshHarness.origin, () =>
        prepareWindowsAppDecisionRequest(freshHarness.request, overHardCapEligibleBase, {
          text: 'Turn on Dark mode',
          maxRequestBytes: 512 * 1024,
        }),
      );
      expect(eligibleOverHardCap.status).toBe('error');
      if (eligibleOverHardCap.status === 'error') {
        expect(eligibleOverHardCap.error.code).toBe('failed');
        expect(eligibleOverHardCap.error.reason).toBe('decision_request_too_large');
        expect(eligibleOverHardCap.error.fallbackToPi).toBe(false);
        expect(eligibleOverHardCap.error.dispatchState).toBe('not_sent');
      }
    });

    it('Objection 2: direct eligible/degraded v2 callers get truthful terminal errors (no dispatch/retry/PI) on classifier >20k early return and non-budget augmentation exceptions, while preserving ordinary conversation and legacy v1 scope', async () => {
      const fetchCalls: string[] = [];
      const classifier = createJevReflexClassifier(
        async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
        async (url) => {
          fetchCalls.push(String(url));
          return new Response('{}', { status: 200 });
        },
      );

      // 1. Direct >20k classify with shorter rawText on BOTH live eligible v2 AND degraded (stale) v2 -> terminal unsupported, 0 fetches, no PI fallback.
      for (const stale of [false, true] as const) {
        const harness = createTestHarness();
        if (stale) {
          harness.setNow(Date.parse('2026-03-29T10:31:00.000Z'));
          const staleProbe = windowsTurn.run(harness.origin, () =>
            harness.broker.bindWindowsControlV2(harness.origin, { requireActiveTurn: true }),
          );
          expect(staleProbe.ok).toBe(false);
          if (!staleProbe.ok) expect(staleProbe.code).toBe('stale_snapshot');
        }
        const execReq = Object.assign(Object.create(harness.request), {
          log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          routeOptions: { url: '/chat' },
          server: Object.assign(Object.create(harness.request.server), {
            jarvisActivityHub: { publish: vi.fn() },
            systemHealthDiagnostics: { record: vi.fn() },
            toolCallStore: { record: vi.fn(async () => undefined) },
          }),
        }) as FastifyRequest;
        const text20001 = 'x'.repeat(20_001);
        const classification = await windowsTurn.run(harness.origin, () =>
          classifier.classify(text20001, [], new AbortController().signal, {
            windows: { surface: harness.origin.surface, sharedTab: false },
            windowsV2: {
              request: execReq,
              channel: 'chat',
              turnId: `turn-direct-20k-${String(stale)}`,
              origin: harness.origin,
              rawText: 'short rawText',
            },
          }),
        );
        expect(fetchCalls, `stale=${String(stale)}`).toHaveLength(0);
        expect(classification && 'windowsV2' in classification ? classification.windowsV2?.prepared.status : null).toBe('error');
        expect(classification && 'windowsV2' in classification ? classification.windowsV2?.providerAttempts : -1).toBe(0);
        const executed = await windowsTurn.run(harness.origin, () =>
          executeReflexAction(
            classification as Exclude<typeof classification, null | { failure: unknown }>,
            execReq,
            `msg-direct-20k-${String(stale)}`,
            new AbortController().signal,
          ),
        );
        expect(executed).toMatchObject({
          tool: 'windows_command',
          outcome: 'refused',
          safeConversationOnly: true,
          safeConversationReason: 'input_exceeds_decision_bound',
          arguments: expect.objectContaining({ status: 'refused', reason: 'input_exceeds_decision_bound' }),
          result: expect.objectContaining({
            status: 'refused',
            reason: 'input_exceeds_decision_bound',
            dispatched: false,
            dispatchState: 'not_sent',
            safeConversationOnly: true,
          }),
        });
        expect(executed?.reply).toBeUndefined();
        expect(harness.sentCommands).toHaveLength(0);
      }

      // Legacy v1 client with >20k still returns null (legacy scope preserved).
      const v1Harness = createTestHarness({
        snapshot: {
          windows: [],
          device: { kind: 'desktop' },
          contextPanelOpen: false,
          controlContext: { version: 1, revision: 'v1-rev', surface: 'home', targets: [], recent: [] },
        } as unknown as WorkspaceSnapshot,
      });
      const v1Over20k = await windowsTurn.run(v1Harness.origin, () =>
        classifier.classify('x'.repeat(20_001), [], new AbortController().signal, {
          windows: { surface: v1Harness.origin.surface, sharedTab: false },
          windowsV2: {
            request: v1Harness.request,
            channel: 'chat',
            turnId: 'turn-v1-20k',
            origin: v1Harness.origin,
            rawText: 'x'.repeat(20_001),
          },
        }),
      );
      expect(v1Over20k).toBeNull();
      expect(fetchCalls).toHaveLength(0);

      // 2. Non-budget exception inside buildWindowsAppDecisionAugmentation -> terminal failed/augmentation_failed (never throws or falls back to PI).
      const augHarness = createTestHarness();
      const throwingRecentContext = Object.defineProperty({}, 'selectedTargetRef', {
        enumerable: true,
        get() {
          throw new TypeError('synthetic non-budget augmentation failure');
        },
      }) as unknown as Parameters<typeof prepareWindowsAppDecisionRequest>[2]['recentContext'];
      const prepFailed = windowsTurn.run(augHarness.origin, () =>
        prepareWindowsAppDecisionRequest(augHarness.request, makeBaseDecisionRequest('Turn on Dark mode'), {
          text: 'Turn on Dark mode',
          ...(throwingRecentContext !== undefined ? { recentContext: throwingRecentContext } : {}),
        }),
      );
      expect(prepFailed.status).toBe('error');
      if (prepFailed.status === 'error') {
        expect(prepFailed.error.code).toBe('failed');
        expect(prepFailed.error.reason).toBe('augmentation_failed');
        expect(prepFailed.error.terminal).toBe(true);
        expect(prepFailed.error.retryable).toBe(false);
        expect(prepFailed.error.fallbackToPi).toBe(false);
        expect(prepFailed.error.dispatchState).toBe('not_sent');
      }

      // Same non-budget augmentation throw through real createJevReflexClassifier + runReflexTurn -> truthful terminal error, 0 fetches, 0 dispatches, no PI fallback.
      const turnHarness = createTestHarness();
      const poisonedSnapshot = structuredClone(turnHarness.broker.snapshot(OWNER_ID)!);
      const poisonedControl = poisonedSnapshot.controlContext as unknown as Record<string, unknown>;
      Object.defineProperty(poisonedControl, 'targets', {
        enumerable: true,
        get() {
          throw new RangeError('unexpected non-budget planner throw');
        },
      });
      vi.spyOn(turnHarness.broker, 'readBoundWindowsControlV2Snapshot').mockReturnValueOnce({
        ok: true,
        value: poisonedSnapshot,
      });
      const turnReq = Object.assign(Object.create(turnHarness.request), {
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        routeOptions: { url: '/chat' },
        server: Object.assign(Object.create(turnHarness.request.server), {
          jarvisActivityHub: { publish: vi.fn() },
          systemHealthDiagnostics: { record: vi.fn() },
          toolCallStore: { record: vi.fn(async () => undefined) },
        }),
      }) as FastifyRequest;
      const turnResult = await windowsTurn.run(turnHarness.origin, () =>
        runReflexTurn(turnReq, classifier, 'Turn on Dark mode', 'msg-aug-throw', new AbortController().signal, {
          source: 'chat',
          budgetMs: 5_000,
          turnId: 'turn-aug-throw',
        }),
      );
      expect(fetchCalls).toHaveLength(0);
      expect(turnHarness.sentCommands).toHaveLength(0);
      expect(turnResult).toMatchObject({
        tool: 'windows_command',
        outcome: 'error',
        terminalStatus: 'failed',
        arguments: expect.objectContaining({ reason: 'augmentation_failed' }),
      });

      // 3. Ordinary positively classified conversation on live v2 still returns null so PI handles it normally.
      const chatHarness = createTestHarness();
      let chatFetches = 0;
      const convoClassifier = createJevReflexClassifier(
        async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
        async (_url, init) => {
          chatFetches += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as ReflexDecisionRequestShape;
          return new Response(
            JSON.stringify(makeNativeDecisionResponse(body, {
              addressed: noul(0.99),
              intent: choice('question', 0.99),
              target: choice('main_agent', 0.99),
              win_app_route: choice('noncommand', 0.99),
            })),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      );
      const chatReq = Object.assign(Object.create(chatHarness.request), {
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        routeOptions: { url: '/chat' },
        server: Object.assign(Object.create(chatHarness.request.server), {
          jarvisActivityHub: { publish: vi.fn() },
          systemHealthDiagnostics: { record: vi.fn() },
          toolCallStore: { record: vi.fn(async () => undefined) },
        }),
      }) as FastifyRequest;
      const convoResult = await windowsTurn.run(chatHarness.origin, () =>
        runReflexTurn(chatReq, convoClassifier, 'How is the weather in Copenhagen?', 'msg-convo-ok', new AbortController().signal, {
          source: 'chat',
          budgetMs: 5_000,
          turnId: 'turn-convo-ok',
        }),
      );
      expect(chatFetches).toBe(1);
      expect(convoResult).toBeNull();
      expect(chatHarness.sentCommands).toHaveLength(0);
    });

    it('Objection 3: preserves exact untrimmed provider text and whitespace-sensitive span offsets across real integrated classifier + Chat + Voice and enforces final 256 KiB serialized ceiling', async () => {
      const exactRaw = '  Append "first line\r\n  second line  " to the draft  ';
      const expectedSpanText = 'first line\r\n  second line  ';

      for (const source of ['chat', 'voice-final'] as const) {
        const harness = createTestHarness({
          snapshot: makeRichV2Snapshot({ includeDraftWindow: true, draftBody: 'Existing body' }),
        });
        const capturedRequests: ReflexDecisionRequestShape[] = [];
        const capturedBytes: number[] = [];
        const classifier = createJevReflexClassifier(
          async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
          async (_url, init) => {
            const rawBody = String(init?.body ?? '');
            capturedBytes.push(Buffer.byteLength(rawBody, 'utf8'));
            const body = JSON.parse(rawBody) as ReflexDecisionRequestShape;
            capturedRequests.push(body);
            return new Response(
              JSON.stringify(makeNativeDecisionResponse(body, {
                addressed: noul(0.99),
                ...(source === 'voice-final' ? { complete_command: noul(0.99), contradicted_action: choice('none', 0.99) } : {}),
                intent: choice('action', 0.99),
                needs_confirmation: noul(0.02),
                whole_request: noul(0.99),
                win_app_route: choice('control', 0.99),
                win_app_control_action: choice('append', 0.99),
                win_app_control_target: choice('t_1', 0.99),
                win_app_text_span: choice('quote_0', 0.99),
                win_app_explicit_save: noul(0.02),
              })),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
          { maxRequestBytes: 512 * 1024 },
        );

        const req = Object.assign(Object.create(harness.request), {
          log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          routeOptions: { url: source === 'chat' ? '/chat' : '/voice' },
          server: Object.assign(Object.create(harness.request.server), {
            jarvisActivityHub: { publish: vi.fn() },
            systemHealthDiagnostics: { record: vi.fn() },
            toolCallStore: { record: vi.fn(async () => undefined) },
          }),
        }) as FastifyRequest;

        // Pass trimmed text + exact rawText (matching real HTTP/Voice ingress) to verify untrimmed text reaches the provider.
        const result = await windowsTurn.run(harness.origin, () =>
          runReflexTurn(req, classifier, exactRaw.trim(), `msg-raw-${source}`, new AbortController().signal, {
            source,
            rawText: exactRaw,
            budgetMs: 5_000,
            turnId: `turn-raw-${source}`,
          }),
        );
        expect(capturedRequests, source).toHaveLength(1);
        expect(capturedBytes[0], source).toBeLessThanOrEqual(WINDOWS_DECISION_MAX_REQUEST_BYTES);
        expect(capturedRequests[0]!.state.text, `${source}:exact-untrimmed-text`).toBe(exactRaw);
        const windowsAppState = capturedRequests[0]!.state[WINDOWS_APP_DECISION_STATE_KEY] as {
          owner_spans?: {
            spans?: Array<{ id: string; start: number; end: number }>;
          };
        };
        const quote0 = windowsAppState.owner_spans?.spans?.find((span) => span.id === 'quote_0');
        expect(quote0, `${source}:quote_0-span`).toBeDefined();
        expect(exactRaw.slice(quote0!.start, quote0!.end), `${source}:raw-offset-alignment`).toBe(expectedSpanText);
        expect(result?.outcome, source).toBe('ok');
        expect(harness.sentCommands, source).toHaveLength(1);
        expect(harness.sentCommands[0], source).toMatchObject({
          operation: 'control',
          ref: 'draft_body',
          action: 'append',
          text: expectedSpanText,
        });
      }
    });

    it('Objection 4: proves expectedSelectionViewId forwarding into broker.dispatchWindowsControlV2 on post-read pre-dispatch window drift while retaining earlier broker guard', async () => {
      const makeSelSnapshot = (viewId: string): WorkspaceSnapshot => ({
        contextPanelOpen: false,
        view: { page: 'notes' },
        device: { kind: 'desktop' },
        windows: [{
          viewId,
          title: 'Active Draft',
          state: 'open',
          front: true,
          selection: 'TODO: follow up',
        }],
        controlContext: {
          version: 2,
          revision: 'rev-sel-race-1',
          surface: 'notes',
          targets: [
            { ref: 'draft_body', label: 'Draft body', actions: ['append', 'replace', 'save'] },
          ],
          recent: [],
          showData: [],
        },
      });
      const replacePrompt = 'Replace the selected text with "Done"';

      // A. Retain earlier broker guard: drift before execute stops at readBoundWindowsControlV2Snapshot with 0 dispatch calls.
      const earlyHarness = createTestHarness({ snapshot: makeSelSnapshot('draft-win-a') });
      const earlyPrepared = windowsTurn.run(earlyHarness.origin, () =>
        prepareWindowsAppDecisionRequest(earlyHarness.request, makeBaseDecisionRequest(replacePrompt), {
          text: replacePrompt,
        }),
      );
      expect(earlyPrepared.status).toBe('eligible');
      if (earlyPrepared.status !== 'eligible') return;
      earlyHarness.broker.updateSnapshot(OWNER_ID, earlyHarness.sessionId, makeSelSnapshot('draft-win-b'), CLIENT_ID);
      const earlyDispatchSpy = vi.spyOn(earlyHarness.broker, 'dispatchWindowsControlV2');
      const earlyOutcome = await windowsTurn.run(earlyHarness.origin, () =>
        executeWindowsAppDecisionOutcome(
          earlyHarness.request,
          earlyPrepared,
          makeNativeDecisionResponse(earlyPrepared.request, {
            win_app_route: choice('control', 0.99),
            win_app_control_action: choice('replace', 0.98),
            win_app_control_target: choice('t_0', 0.98),
            win_app_match_source: choice('snapshot_selection', 0.98),
            win_app_text_span: choice('quote_0', 0.98),
            win_app_explicit_save: noul(0.05),
          }),
          new AbortController().signal,
          { timeZone: OWNER_ZONE },
        ),
      );
      expect(earlyDispatchSpy).not.toHaveBeenCalled();
      expect(earlyHarness.sentCommands).toHaveLength(0);
      expect(earlyOutcome).toMatchObject({ kind: 'error', code: 'stale', reason: 'stale_selection', fallbackToPi: false });

      // B. Targeted proof of expectedSelectionViewId forwarding:
      //    readBoundWindowsControlV2Snapshot succeeds on draft-win-a, then onBeforeWork mutates live selection window
      //    to draft-win-b (IDENTICAL selection text and revision) right before dispatchWindowsControlV2.
      //    Asserts both brokerRequest.expectedSelectionViewId and options.selectionGuard.expectedSelectionViewId are forwarded
      //    (would fail immediately if expectedSelectionViewId forwarding were removed) AND real broker rejects stale_selection.
      const raceHarness = createTestHarness({ snapshot: makeSelSnapshot('draft-win-a') });
      const racePrepared = windowsTurn.run(raceHarness.origin, () =>
        prepareWindowsAppDecisionRequest(raceHarness.request, makeBaseDecisionRequest(replacePrompt), {
          text: replacePrompt,
        }),
      );
      expect(racePrepared.status).toBe('eligible');
      if (racePrepared.status !== 'eligible') return;

      const readSpy = vi.spyOn(raceHarness.broker, 'readBoundWindowsControlV2Snapshot');
      const dispatchSpy = vi.spyOn(raceHarness.broker, 'dispatchWindowsControlV2');
      const raceOutcome = await windowsTurn.run(raceHarness.origin, () =>
        executeWindowsAppDecisionOutcome(
          raceHarness.request,
          racePrepared,
          makeNativeDecisionResponse(racePrepared.request, {
            win_app_route: choice('control', 0.99),
            win_app_control_action: choice('replace', 0.98),
            win_app_control_target: choice('t_0', 0.98),
            win_app_match_source: choice('snapshot_selection', 0.98),
            win_app_text_span: choice('quote_0', 0.98),
            win_app_explicit_save: noul(0.05),
          }),
          new AbortController().signal,
          {
            timeZone: OWNER_ZONE,
            onBeforeWork: () => {
              // Simulate TOCTOU selection window drift AFTER readBoundWindowsControlV2Snapshot succeeded.
              raceHarness.broker.updateSnapshot(OWNER_ID, raceHarness.sessionId, makeSelSnapshot('draft-win-b'), CLIENT_ID);
              return { ok: true };
            },
          },
        ),
      );

      expect(readSpy).toHaveBeenCalledTimes(1);
      expect(readSpy.mock.results[0]?.value).toMatchObject({ ok: true });
      expect(readSpy.mock.calls[0]?.[1]?.selectionGuard).toEqual({
        expectedSelection: 'TODO: follow up',
        expectedSelectionViewId: 'draft-win-a',
      });

      expect(dispatchSpy).toHaveBeenCalledTimes(1);
      const forwardedRequest = dispatchSpy.mock.calls[0]![1];
      const forwardedOptions = dispatchSpy.mock.calls[0]![3];
      expect(forwardedRequest.action).toBe('replace');
      expect(Object.hasOwn(forwardedRequest, 'expectedSelectionViewId')).toBe(true);
      if (forwardedRequest.action === 'replace') {
        expect(forwardedRequest.expectedSelection).toBe('TODO: follow up');
        expect(forwardedRequest.expectedSelectionViewId).toBe('draft-win-a');
      }
      expect(forwardedOptions?.selectionGuard).toEqual({
        expectedSelection: 'TODO: follow up',
        expectedSelectionViewId: 'draft-win-a',
      });

      expect(raceHarness.sentCommands).toHaveLength(0);
      expect(raceOutcome).toMatchObject({
        kind: 'error',
        code: 'stale',
        reason: 'stale_selection',
        dispatchState: 'not_sent',
        fallbackToPi: false,
      });
    });
  });

  describe('5354ddabc independent review: reconciled v2 whole_request, degraded activeChoices & effective caps, uncertain vs clear negative, missing principal & audit store', () => {
    function createReflexTestHarness(options?: {
      readonly snapshot?: WorkspaceSnapshot;
      readonly stale?: boolean;
      readonly omitPrincipal?: boolean;
      readonly omitToolCallStore?: boolean;
    }): TestHarness {
      const base = createTestHarness(options?.snapshot ? { snapshot: options.snapshot } : undefined);
      if (options?.stale) {
        base.setNow(Date.parse('2026-03-29T10:31:00.000Z'));
      }
      const safeWorkspaceTool: RegisteredTool = {
        name: 'workspace_command',
        moduleId: 'workspace',
        description: 'Workspace command',
        inputSchema: { type: 'object', properties: {} },
        reflexSafe: true,
        execute: async () => ({ ok: true }),
      };
      const serverOverrides: Record<string, unknown> = {
        jarvisActivityHub: { publish: vi.fn() },
        systemHealthDiagnostics: { record: vi.fn() },
        jarvisTools: {
          list: () => [safeWorkspaceTool],
          get: (name: string) => (name === 'workspace_command' ? safeWorkspaceTool : base.request.server.jarvisTools.get(name)),
        },
        ...(options?.omitToolCallStore ? { toolCallStore: undefined } : {}),
      };
      const request = Object.assign(Object.create(base.request), {
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        routeOptions: { url: '/chat' },
        ...(options?.omitPrincipal ? { principal: undefined } : {}),
        server: Object.assign(Object.create(base.request.server), serverOverrides),
      }) as FastifyRequest;
      return { ...base, request };
    }

    it('(1) sends one reconciled numeric 1/0 whole_request payload on eligible & degraded v2 Chat/Voice turns while keeping v1 #2553 whole_request unchanged', async () => {
      const capturedBodies: Array<{ label: string; body: ReflexDecisionRequestShape }> = [];
      let currentLabel = 'init';
      const decisions = createDecisionResolver({
        getProvider: async () => 'jev',
        getJevApiKey: async () => 'test-key',
        fetcher: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
          capturedBodies.push({ label: currentLabel, body });
          const hasV2Route = Object.hasOwn(body.questions, 'win_app_route');
          const hasTarget = Object.hasOwn(body.questions, 'target');
          return new Response(
            JSON.stringify(
              makeNativeDecisionResponse(body, {
                addressed: noul(0.99),
                intent: choice('other', 0.98),
                ...(hasTarget ? { target: choice('main_agent', 0.97) } : {}),
                whole_request: noul(0.03),
                ...(hasV2Route ? { win_app_route: choice('noncommand', 0.99) } : {}),
              }),
            ),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      });
      const classifier = createJevReflexClassifier(decisions.resolve, decisions.fetch);

      // 1a. Eligible v2 Chat & Voice turns
      const v2Harness = createReflexTestHarness({ snapshot: makeRichV2Snapshot() });
      currentLabel = 'v2-chat-eligible';
      const v2ChatRes = await windowsTurn.run(v2Harness.origin, () =>
        runReflexTurn(v2Harness.request, classifier, 'Show my steps today', 'msg-5354-v2-chat', new AbortController().signal, {
          source: 'chat',
          budgetMs: 2_000,
          turnId: 'turn-5354-v2-chat',
        }),
      );
      expect(v2ChatRes).toBeNull();

      currentLabel = 'v2-voice-eligible';
      const v2VoiceRes = await windowsTurn.run(v2Harness.origin, () =>
        runReflexTurn(v2Harness.request, classifier, 'Show my steps today', 'msg-5354-v2-voice', new AbortController().signal, {
          source: 'voice-final',
          budgetMs: 2_000,
          turnId: 'turn-5354-v2-voice',
        }),
      );
      expect(v2VoiceRes).toBeNull();

      // 1b. Degraded v2 Chat turn (stale snapshot -> degraded win_app_route)
      const degradedHarness = createReflexTestHarness({
        snapshot: makeRichV2Snapshot(),
        stale: true,
      });
      currentLabel = 'v2-chat-degraded';
      const v2DegradedRes = await windowsTurn.run(degradedHarness.origin, () =>
        runReflexTurn(degradedHarness.request, classifier, 'Hello Jarvis', 'msg-5354-v2-deg', new AbortController().signal, {
          source: 'chat',
          budgetMs: 2_000,
          turnId: 'turn-5354-v2-deg',
        }),
      );
      expect(v2DegradedRes).toBeNull();

      // 1c. Unchanged v1 client turn
      const v1Harness = createReflexTestHarness({ snapshot: makeV1Snapshot() });
      currentLabel = 'v1-chat';
      const v1Res = await windowsTurn.run(v1Harness.origin, () =>
        runReflexTurn(v1Harness.request, classifier, 'Hello Jarvis', 'msg-5354-v1', new AbortController().signal, {
          source: 'chat',
          budgetMs: 2_000,
          turnId: 'turn-5354-v1',
        }),
      );
      expect(v1Res).toBeNull();

      const byLabel = new Map(capturedBodies.map((entry) => [entry.label, entry.body]));
      for (const label of ['v2-chat-eligible', 'v2-voice-eligible', 'v2-chat-degraded'] as const) {
        const wholeQ = byLabel.get(label)!.questions.whole_request as { instructions: string };
        expect(wholeQ.instructions, `exact full v2 whole_request payload for ${label}`).toBe(
          WINDOWS_APP_V2_WHOLE_REQUEST_INSTRUCTIONS,
        );
        expect(wholeQ.instructions).not.toContain('Looking only at state.text, state.windows_surface, and state.windows_tab_shared');
        expect(wholeQ.instructions).not.toContain('answer yes');
        expect(wholeQ.instructions).not.toContain('Answer no');
        expect(wholeQ.instructions).not.toContain('a question or request to read/list/describe information');
      }

      const v1WholeQ = byLabel.get('v1-chat')!.questions.whole_request as { instructions: string };
      expect(v1WholeQ.instructions).toContain('Looking only at state.text, state.windows_surface, and state.windows_tab_shared');
      expect(v1WholeQ.instructions).toContain('a question or request to read/list/describe information');
      expect(v1WholeQ.instructions).not.toBe(WINDOWS_APP_V2_WHOLE_REQUEST_INSTRUCTIONS);
    });

    it('(2) recomputes degraded activeChoices cleanly when target is removed, enforces caller & hard maxChoices/maxRequestBytes after dedup/degraded, and fails explicitly with zero silent PI or substitute', async () => {
      const staleHarness = createReflexTestHarness({
        snapshot: makeRichV2Snapshot(),
        stale: true,
      });

      // Build oversized non-app targets (> 256 KiB and > 255 choices if not stripped) passed via extraWindowsTargets.
      const dummyTool: RegisteredTool = {
        name: 'pc_media_control',
        moduleId: 'pc',
        description: 'PC media control',
        inputSchema: { type: 'object', properties: {} },
        reflexSafe: true,
        execute: async () => ({ ok: true }),
      };
      const hugeNonAppTargets: ReflexTarget[] = Array.from({ length: 280 }, (_, idx) => ({
        choice: `pc_bulk_extra_${idx}`,
        description: `Safe bulk utility ${idx} ${'x'.repeat(1000)}`,
        tool: dummyTool,
        arguments: { operation: 'noop', idx },
      }));

      let calls = 0;
      let routeToReturn: 'noncommand' | 'control' = 'noncommand';
      const seenBodies: ReflexDecisionRequestShape[] = [];
      const decisions = createDecisionResolver({
        getProvider: async () => 'jev',
        getJevApiKey: async () => 'test-key',
        fetcher: async (_url, init) => {
          calls += 1;
          const body = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
          seenBodies.push(body);
          return new Response(
            JSON.stringify(
              makeNativeDecisionResponse(body, {
                addressed: noul(0.99),
                intent: choice(routeToReturn === 'noncommand' ? 'other' : 'action', 0.99),
                whole_request: noul(routeToReturn === 'noncommand' ? 0.04 : 0.95),
                win_app_route: choice(routeToReturn, 0.99),
              }),
            ),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      });
      const classifier = createJevReflexClassifier(decisions.resolve, decisions.fetch, {
        maxRequestBytes: 32_768,
        maxChoices: 6, // Exactly fits minimal 6-choice win_app_route once oversized target is removed!
      });

      // 2a. Degraded minimal route (target removed, activeChoices = {}): clear ordinary conversation reaches PI cleanly!
      routeToReturn = 'noncommand';
      const chatConv = await windowsTurn.run(staleHarness.origin, () =>
        runReflexTurn(staleHarness.request, classifier, 'How is the weather today?', 'msg-5354-deg-conv', new AbortController().signal, {
          source: 'chat',
          budgetMs: 2_000,
          turnId: 'turn-5354-deg-conv',
          extraWindowsTargets: () => hugeNonAppTargets,
        }),
      );
      expect(chatConv).toBeNull();
      expect(calls).toBe(1);
      expect(staleHarness.sentCommands).toHaveLength(0);
      expect(Object.hasOwn(seenBodies[0]!.questions, 'target')).toBe(false);
      expect(Object.hasOwn(seenBodies[0]!.questions, 'win_app_route')).toBe(true);
      expect(measureDecisionRequest(seenBodies[0]!).largestChoiceQuestionOptions).toBeLessThanOrEqual(6);

      // 2b. Degraded minimal route: app command stops with explicit degraded error, 0 dispatches, 0 PI, never executes substitute.
      routeToReturn = 'control';
      const chatCmd = await windowsTurn.run(staleHarness.origin, () =>
        runReflexTurn(staleHarness.request, classifier, 'Turn on Dark mode', 'msg-5354-deg-cmd', new AbortController().signal, {
          source: 'chat',
          budgetMs: 2_000,
          turnId: 'turn-5354-deg-cmd',
          extraWindowsTargets: () => hugeNonAppTargets,
        }),
      );
      expect(chatCmd).not.toBeNull();
      expect(chatCmd?.terminalStatus).toBe('stale');
      expect(chatCmd?.result).toMatchObject({ reason: 'stale_snapshot', fallbackToPi: false, dispatched: false });
      expect(calls).toBe(2);
      expect(staleHarness.sentCommands).toHaveLength(0);

      // 2c. Smaller caller maxChoices = 5 (< 6 options in win_app_route): fails explicitly on degraded with 0 Decision calls & 0 PI.
      const tooSmallChoiceClassifier = createJevReflexClassifier(decisions.resolve, decisions.fetch, {
        maxChoices: 5,
      });
      const degChoiceFail = await windowsTurn.run(staleHarness.origin, () =>
        runReflexTurn(staleHarness.request, tooSmallChoiceClassifier, 'Hello Jarvis', 'msg-5354-deg-choice-fail', new AbortController().signal, {
          source: 'chat',
          budgetMs: 2_000,
          turnId: 'turn-5354-deg-choice-fail',
        }),
      );
      expect(degChoiceFail).not.toBeNull();
      expect(degChoiceFail?.result).toMatchObject({
        reason: 'decision_choice_limit_exceeded',
        terminal: true,
        fallbackToPi: false,
        dispatched: false,
      });
      expect(calls).toBe(2);

      // 2d. Smaller caller maxChoices = 6 on eligible v2 turn (win_app_control_action has > 6 choices): explicit decision_choice_limit_exceeded, 0 calls, 0 PI.
      const freshHarness = createReflexTestHarness({ snapshot: makeRichV2Snapshot() });
      const eligibleChoiceFail = await windowsTurn.run(freshHarness.origin, () =>
        runReflexTurn(freshHarness.request, classifier, 'Turn on Dark mode', 'msg-5354-el-choice-fail', new AbortController().signal, {
          source: 'chat',
          budgetMs: 2_000,
          turnId: 'turn-5354-el-choice-fail',
        }),
      );
      expect(eligibleChoiceFail).not.toBeNull();
      expect(eligibleChoiceFail?.result).toMatchObject({
        reason: 'decision_choice_limit_exceeded',
        terminal: true,
        fallbackToPi: false,
        dispatched: false,
      });
      expect(calls).toBe(2);
      expect(freshHarness.sentCommands).toHaveLength(0);

      // 2e. Smaller caller maxRequestBytes too small even for minimal degraded route -> explicit decision_request_too_large, 0 calls, 0 PI.
      const tinyByteClassifier = createJevReflexClassifier(decisions.resolve, decisions.fetch, {
        maxRequestBytes: 512,
      });
      const tinyByteFail = await windowsTurn.run(freshHarness.origin, () =>
        runReflexTurn(freshHarness.request, tinyByteClassifier, 'Turn on Dark mode', 'msg-5354-byte-fail', new AbortController().signal, {
          source: 'chat',
          budgetMs: 2_000,
          turnId: 'turn-5354-byte-fail',
        }),
      );
      expect(tinyByteFail).not.toBeNull();
      expect(tinyByteFail?.result).toMatchObject({
        reason: 'decision_request_too_large',
        terminal: true,
        fallbackToPi: false,
        dispatched: false,
      });
      expect(calls).toBe(2);

      // 2f. Eligible turn with > 256 KiB of duplicate v1 control targets: dedup runs BEFORE byte/choice checks so eligible v2 succeeds!
      const dupV1Targets: WindowsAppBaseReflexTarget[] = Array.from({ length: 300 }, (_, idx) => ({
        choice: `workspace_dup_ctrl_${idx}`,
        tool: { name: 'workspace_command' },
        arguments: { operation: 'control', ref: 'dark_mode', action: 'enable', revision: 7, pad: 'z'.repeat(1000) },
      }));
      const baseWithHugeDups: ReflexDecisionRequestShape = {
        ...makeBaseDecisionRequest('Turn on Dark mode'),
        questions: {
          ...makeBaseDecisionRequest('Turn on Dark mode').questions,
          target: {
            type: 'choice',
            instructions: 'Choose target.',
            criteria: {
              main_agent: 'Main assistant.',
              ...Object.fromEntries(dupV1Targets.map((t) => [t.choice, `Duplicate v1 control ${'p'.repeat(1000)}`])),
            },
          },
        },
      };
      expect(Buffer.byteLength(JSON.stringify(baseWithHugeDups), 'utf8')).toBeGreaterThan(WINDOWS_DECISION_MAX_REQUEST_BYTES);
      const dedupPrep = windowsTurn.run(freshHarness.origin, () =>
        prepareWindowsAppDecisionRequest(freshHarness.request, baseWithHugeDups, {
          text: 'Turn on Dark mode',
          channel: 'chat',
          turnId: 'turn-5354-dedup-first',
          baseTargets: dupV1Targets,
        }),
      );
      expect(dedupPrep.status).toBe('eligible');
      if (dedupPrep.status === 'eligible') {
        expect(dedupPrep.metrics.augmentedBytes).toBeLessThanOrEqual(WINDOWS_DECISION_MAX_REQUEST_BYTES);
        expect(dedupPrep.metrics.largestChoiceQuestionOptions).toBeLessThanOrEqual(DECISION_CHOICE_MAX_OPTIONS);
        expect(dedupPrep.metrics.deduplicatedV1ControlTargets).toBe(300);
      }
    });

    it('(3) distinguishes uncertain whole_request (ambiguous), clear negative negated/mixed mutation (unsupported, never PI), and legitimate noncommand/pi_analysis across real Chat and Voice', async () => {
      const harness = createReflexTestHarness({ snapshot: makeRichV2Snapshot() });
      let nextAnswers: (body: ReflexDecisionRequestShape) => Record<string, unknown> = () => ({});
      const decisions = createDecisionResolver({
        getProvider: async () => 'jev',
        getJevApiKey: async () => 'test-key',
        fetcher: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
          return new Response(
            JSON.stringify(makeNativeDecisionResponse(body, nextAnswers(body))),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      });
      const classifier = createJevReflexClassifier(decisions.resolve, decisions.fetch);

      for (const source of ['chat', 'voice-final'] as const) {
        // 3a. Uncertain whole_request (0.45) on matched control WITH separatePiAnalysisRequested (0.96) -> ambiguous, zero bypass, 0 dispatches, 0 PI.
        nextAnswers = () => ({
          addressed: noul(0.99),
          intent: choice('action', 0.99),
          target: choice('main_agent', 0.96),
          whole_request: noul(0.45),
          win_app_route: choice('control', 0.99),
          win_app_control_action: choice('enable', 0.99),
          win_app_control_target: choice('t_0', 0.99),
          win_app_pi_analysis: noul(0.96),
        });
        const uncertainRes = await windowsTurn.run(harness.origin, () =>
          runReflexTurn(harness.request, classifier, 'Turn on Dark mode and maybe advise me', `msg-5354-unc-${source}`, new AbortController().signal, {
            source,
            budgetMs: 2_000,
            turnId: `turn-5354-unc-${source}`,
          }),
        );
        expect(uncertainRes).not.toBeNull();
        expect(uncertainRes?.terminalStatus).toBe('ambiguous');
        expect(uncertainRes?.result).toMatchObject({
          code: 'ambiguous',
          reason: 'whole_request_uncertain',
          fallbackToPi: false,
          dispatched: false,
        });

        // 3b. Clear negative whole_request (0.05) on negated/mixed mutation WITH separatePiAnalysisRequested (0.96) -> unsupported / partial_request, NEVER sent to PI.
        nextAnswers = () => ({
          addressed: noul(0.99),
          intent: choice('action', 0.99),
          target: choice('main_agent', 0.96),
          whole_request: noul(0.05),
          win_app_route: choice('control', 0.99),
          win_app_control_action: choice('save', 0.99),
          win_app_control_target: choice('t_1', 0.99),
          win_app_explicit_save: noul(0.99),
          win_app_pi_analysis: noul(0.96),
        });
        const negatedRes = await windowsTurn.run(harness.origin, () =>
          runReflexTurn(harness.request, classifier, "Don't save the draft and email Bob", `msg-5354-neg-${source}`, new AbortController().signal, {
            source,
            budgetMs: 2_000,
            turnId: `turn-5354-neg-${source}`,
          }),
        );
        expect(negatedRes).not.toBeNull();
        expect(negatedRes?.terminalStatus).toBe('unsupported');
        expect(negatedRes?.result).toMatchObject({
          code: 'unsupported',
          reason: 'partial_request',
          fallbackToPi: false,
          dispatched: false,
        });

        // 3c. Legitimate noncommand & pi_analysis handoff with clear negative whole_request (0.04) -> null (clean PI handoff).
        for (const piScore of [0.05, 0.96] as const) {
          nextAnswers = () => ({
            addressed: noul(0.99),
            intent: choice('question', 0.98),
            target: choice('main_agent', 0.97),
            whole_request: noul(0.04),
            win_app_route: choice('noncommand', 0.99),
            win_app_pi_analysis: noul(piScore),
          });
          const handoffRes = await windowsTurn.run(harness.origin, () =>
            runReflexTurn(harness.request, classifier, 'Should I reschedule my week?', `msg-5354-pi-${piScore}-${source}`, new AbortController().signal, {
              source,
              budgetMs: 2_000,
              turnId: `turn-5354-pi-${piScore}-${source}`,
            }),
          );
          expect(handoffRes).toBeNull();
        }
      }

      // 3d. Malformed whole_request (NaN) fails closed even when win_app_route is noncommand (eligible and degraded).
      const preparedEligible = windowsTurn.run(harness.origin, () =>
        prepareWindowsAppDecisionRequest(harness.request, makeBaseDecisionRequest('Hello'), {
          text: 'Hello',
          channel: 'chat',
          turnId: 'turn-5354-bad-whole-el',
        }),
      );
      expect(preparedEligible.status).toBe('eligible');
      if (preparedEligible.status === 'eligible') {
        const badWholeOutcome = await windowsTurn.run(harness.origin, () =>
          executeWindowsAppDecisionOutcome(
            harness.request,
            preparedEligible,
            makeNativeDecisionResponse(preparedEligible.request, {
              win_app_route: choice('noncommand', 0.99),
              whole_request: { type: 'noul', noul: Number.NaN },
            }),
            new AbortController().signal,
            { timeZone: OWNER_ZONE },
          ),
        );
        expect(badWholeOutcome).toMatchObject({
          kind: 'error',
          code: 'failed',
          reason: 'decision_invalid_answer',
          fallbackToPi: false,
          dispatched: false,
        });
      }
      expect(harness.sentCommands).toHaveLength(0);
    });

    it('(4) enforces missing principal across Chat HTTP 401 and eligible/degraded/error, and enforces missing toolCallStore across eligible, degraded, and error on real Chat & Voice turns', async () => {
      // 4a. Real Chat HTTP route rejects missing principal with 401 (production turn authorization preserved).
      const chatConfig = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
      const chatApp = buildApp(
        chatConfig,
        createLogger({ ...chatConfig, logLevel: 'silent' } as unknown as typeof chatConfig, undefined, new Writable({ write(_c, _e, cb) { cb(); } })),
      );
      await chatApp.ready();
      try {
        const unauthRes = await chatApp.inject({
          method: 'POST',
          url: '/api/conversation/message',
          payload: { text: 'Turn on Dark mode' },
        });
        expect(unauthRes.statusCode).toBe(401);
      } finally {
        await chatApp.close();
      }

      // 4b. Direct prepare / execute / runReflexTurn with missing principal across eligible, degraded, and error -> zero context, zero dispatches.
      const unauthHarness = createReflexTestHarness({ snapshot: makeRichV2Snapshot(), omitPrincipal: true });
      const prepUnauth = windowsTurn.run(unauthHarness.origin, () =>
        prepareWindowsAppDecisionRequest(unauthHarness.request, makeBaseDecisionRequest('Turn on Dark mode'), {
          text: 'Turn on Dark mode',
          channel: 'chat',
          turnId: 'turn-5354-unauth',
        }),
      );
      expect(prepUnauth.status).toBe('ineligible');
      if (prepUnauth.status === 'ineligible') {
        expect(prepUnauth.reason).toBe('unauthorized');
      }

      // Prepare under authenticated owner, then strip principal before executeWindowsAppDecisionOutcome (eligible + degraded).
      const authedEligibleHarness = createReflexTestHarness({ snapshot: makeRichV2Snapshot() });
      const prepAuthedEl = windowsTurn.run(authedEligibleHarness.origin, () =>
        prepareWindowsAppDecisionRequest(authedEligibleHarness.request, makeBaseDecisionRequest('Turn on Dark mode'), {
          text: 'Turn on Dark mode',
          channel: 'chat',
          turnId: 'turn-5354-strip-el',
        }),
      );
      expect(prepAuthedEl.status).toBe('eligible');
      if (prepAuthedEl.status === 'eligible') {
        const strippedReq = { ...authedEligibleHarness.request, principal: undefined } as unknown as FastifyRequest;
        const execUnauthEl = await windowsTurn.run(authedEligibleHarness.origin, () =>
          executeWindowsAppDecisionOutcome(
            strippedReq,
            prepAuthedEl,
            makeNativeDecisionResponse(prepAuthedEl.request, {
              whole_request: noul(0.99),
              win_app_route: choice('control', 0.99),
              win_app_control_action: choice('enable', 0.99),
              win_app_control_target: choice('t_0', 0.99),
            }),
            new AbortController().signal,
            { timeZone: OWNER_ZONE },
          ),
        );
        expect(execUnauthEl).toMatchObject({
          kind: 'error',
          code: 'refused',
          reason: 'unauthorized',
          fallbackToPi: false,
          dispatched: false,
        });
      }

      const authedDegHarness = createReflexTestHarness({ snapshot: makeRichV2Snapshot(), stale: true });
      const prepAuthedDeg = windowsTurn.run(authedDegHarness.origin, () =>
        prepareWindowsAppDecisionRequest(authedDegHarness.request, makeBaseDecisionRequest('Turn on Dark mode'), {
          text: 'Turn on Dark mode',
          channel: 'chat',
          turnId: 'turn-5354-strip-deg',
        }),
      );
      expect(prepAuthedDeg.status).toBe('degraded');
      if (prepAuthedDeg.status === 'degraded') {
        const strippedReq = { ...authedDegHarness.request, principal: undefined } as unknown as FastifyRequest;
        const execUnauthDeg = await windowsTurn.run(authedDegHarness.origin, () =>
          executeWindowsAppDecisionOutcome(
            strippedReq,
            prepAuthedDeg,
            makeNativeDecisionResponse(prepAuthedDeg.request, {
              whole_request: noul(0.99),
              win_app_route: choice('control', 0.99),
            }),
            new AbortController().signal,
            { timeZone: OWNER_ZONE },
          ),
        );
        expect(execUnauthDeg).toMatchObject({
          kind: 'error',
          code: 'refused',
          reason: 'unauthorized',
          fallbackToPi: false,
          dispatched: false,
        });
      }

      // runReflexTurn with missing principal never dispatches or leaks v2 state.
      let unauthDecisionCalls = 0;
      const unauthDecisions = createDecisionResolver({
        getProvider: async () => 'jev',
        getJevApiKey: async () => 'test-key',
        fetcher: async (_url, init) => {
          unauthDecisionCalls += 1;
          const body = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
          expect(Object.hasOwn(body.state, WINDOWS_APP_DECISION_STATE_KEY)).toBe(false);
          return new Response(
            JSON.stringify(
              makeNativeDecisionResponse(body, {
                addressed: noul(0.99),
                intent: choice('action', 0.99),
                target: choice('main_agent', 0.97),
                whole_request: noul(0.99),
              }),
            ),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      });
      const unauthClassifier = createJevReflexClassifier(unauthDecisions.resolve, unauthDecisions.fetch);
      const unauthTurnRes = await windowsTurn.run(unauthHarness.origin, () =>
        runReflexTurn(unauthHarness.request, unauthClassifier, 'Turn on Dark mode', 'msg-5354-unauth-run', new AbortController().signal, {
          source: 'chat',
          budgetMs: 2_000,
          turnId: 'turn-5354-unauth-run',
        }),
      );
      expect(unauthTurnRes).toBeNull();
      expect(unauthHarness.sentCommands).toHaveLength(0);
      expect(unauthDecisionCalls).toBeLessThanOrEqual(1);

      // 4c. Missing toolCallStore across eligible, degraded, and error on real Chat & Voice turns.
      let auditCalls = 0;
      let auditRoute: 'control' | 'noncommand' = 'control';
      const auditDecisions = createDecisionResolver({
        getProvider: async () => 'jev',
        getJevApiKey: async () => 'test-key',
        fetcher: async (_url, init) => {
          auditCalls += 1;
          const body = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
          return new Response(
            JSON.stringify(
              makeNativeDecisionResponse(body, {
                addressed: noul(0.99),
                intent: choice(auditRoute === 'control' ? 'action' : 'other', 0.99),
                ...(Object.hasOwn(body.questions, 'target') ? { target: choice('main_agent', 0.97) } : {}),
                whole_request: noul(auditRoute === 'control' ? 0.99 : 0.04),
                win_app_route: choice(auditRoute, 0.99),
                ...(auditRoute === 'control' && Object.hasOwn(body.questions, 'win_app_control_action')
                  ? {
                      win_app_control_action: choice('enable', 0.99),
                      win_app_control_target: choice('t_0', 0.99),
                    }
                  : {}),
              }),
            ),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      });
      const auditClassifier = createJevReflexClassifier(auditDecisions.resolve, auditDecisions.fetch);

      const noAuditEligible = createReflexTestHarness({ snapshot: makeRichV2Snapshot(), omitToolCallStore: true });
      const noAuditDegraded = createReflexTestHarness({ snapshot: makeRichV2Snapshot(), stale: true, omitToolCallStore: true });

      for (const source of ['chat', 'voice-final'] as const) {
        // Eligible matched control -> explicit audit_unavailable terminal error, 0 dispatches, 0 PI.
        auditRoute = 'control';
        const elCmd = await windowsTurn.run(noAuditEligible.origin, () =>
          runReflexTurn(noAuditEligible.request, auditClassifier, 'Turn on Dark mode', `msg-5354-noaudit-el-${source}`, new AbortController().signal, {
            source,
            budgetMs: 2_000,
            turnId: `turn-5354-noaudit-el-${source}`,
          }),
        );
        expect(elCmd).not.toBeNull();
        expect(elCmd?.terminalStatus).toBe('failed');
        expect(elCmd?.result).toMatchObject({ reason: 'audit_unavailable', fallbackToPi: false, dispatched: false });
        expect(noAuditEligible.sentCommands).toHaveLength(0);

        // Eligible ordinary conversation -> hands off to PI cleanly with 0 dispatches.
        auditRoute = 'noncommand';
        const elConv = await windowsTurn.run(noAuditEligible.origin, () =>
          runReflexTurn(noAuditEligible.request, auditClassifier, 'Hello Jarvis', `msg-5354-noaudit-elconv-${source}`, new AbortController().signal, {
            source,
            budgetMs: 2_000,
            turnId: `turn-5354-noaudit-elconv-${source}`,
          }),
        );
        expect(elConv).toBeNull();

        // Degraded app command -> explicit degraded terminal error, 0 dispatches, 0 PI.
        auditRoute = 'control';
        const degCmd = await windowsTurn.run(noAuditDegraded.origin, () =>
          runReflexTurn(noAuditDegraded.request, auditClassifier, 'Turn on Dark mode', `msg-5354-noaudit-deg-${source}`, new AbortController().signal, {
            source,
            budgetMs: 2_000,
            turnId: `turn-5354-noaudit-deg-${source}`,
          }),
        );
        expect(degCmd).not.toBeNull();
        expect(degCmd?.terminalStatus).toBe('stale');
        expect(degCmd?.result).toMatchObject({ reason: 'stale_snapshot', fallbackToPi: false, dispatched: false });
        expect(noAuditDegraded.sentCommands).toHaveLength(0);

        // Degraded ordinary conversation -> hands off to PI cleanly with 0 dispatches.
        auditRoute = 'noncommand';
        const degConv = await windowsTurn.run(noAuditDegraded.origin, () =>
          runReflexTurn(noAuditDegraded.request, auditClassifier, 'Hello Jarvis', `msg-5354-noaudit-degconv-${source}`, new AbortController().signal, {
            source,
            budgetMs: 2_000,
            turnId: `turn-5354-noaudit-degconv-${source}`,
          }),
        );
        expect(degConv).toBeNull();

        // Overlong owner text (> 20,000 UTF-16) -> safe conversation PI handoff (Windows/browser/PC action tools blocked), 0 Decision calls, 0 dispatches.
        const callsBeforeErr = auditCalls;
        const errRes = await windowsTurn.run(noAuditEligible.origin, () =>
          runReflexTurn(noAuditEligible.request, auditClassifier, 'a'.repeat(WINDOWS_OWNER_TEXT_MAX_CHARS + 1), `msg-5354-noaudit-err-${source}`, new AbortController().signal, {
            source,
            budgetMs: 2_000,
            turnId: `turn-5354-noaudit-err-${source}`,
          }),
        );
        expect(errRes).not.toBeNull();
        expect(errRes?.reply).toBeUndefined();
        expect(errRes?.safeConversationOnly).toBe(true);
        expect(errRes?.safeConversationReason).toBe('input_exceeds_decision_bound');
        expect(errRes?.result).toMatchObject({
          status: 'refused',
          reason: 'input_exceeds_decision_bound',
          dispatched: false,
          dispatchState: 'not_sent',
          safeConversationOnly: true,
        });
        expect(auditCalls).toBe(callsBeforeErr);
      }
      expect(noAuditEligible.sentCommands).toHaveLength(0);
      expect(noAuditDegraded.sentCommands).toHaveLength(0);
    });
  });

  describe('19ea5223e independent review findings (strict #2553 target router/partition scoping, sentinels, pruning & real Chat/Voice)', () => {
    it('(1-4) produces identical v2 scoping, exact dedup counts, and exact UTF-8 byte measurements with and without baseTargets across control-only & mixed numbered chunks, preserves contradicted_action collision / spoken_domain_* / unrelated Choices verbatim, and rejects non-target maxChoices independently of dedup', () => {
      const snapshot: WorkspaceSnapshot = {
        ...makeRichV2Snapshot({ revision: 'rev-19ea-scope', targetCount: 10, recentCount: 2 }),
        windows: [
          { viewId: 'win-1', title: 'Notes', state: 'open', front: true },
          { viewId: 'win-2', title: 'Tasks', state: 'open', front: false },
        ],
      };
      const realTargets = createWorkspaceReflexTargets({ ...workspaceCommandTool, moduleId: 'core' }, snapshot, {
        windows: true,
        health: true,
      });
      const controlTargets = realTargets.filter((t) => t.arguments.operation === 'control');
      const windowTargets = realTargets.filter((t) =>
        ['show', 'focus', 'minimise', 'restore', 'close', 'resize'].includes(String(t.arguments.operation)),
      );
      const healthTarget = realTargets.find(
        (t) => t.arguments.operation === 'navigate' && t.arguments.page === 'health',
      )!;
      expect(controlTargets.length).toBeGreaterThanOrEqual(6);
      expect(windowTargets.length).toBeGreaterThanOrEqual(2);
      expect(healthTarget).toBeDefined();

      const serializeTarget = (t: ReflexTarget): string =>
        `${t.description ?? t.tool.name} with arguments ${JSON.stringify(
          Object.fromEntries(Object.entries(t.arguments).filter(([k]) => k !== 'commandId')),
        )}`;

      const half = Math.ceil(controlTargets.length / 2);
      const ctrlChunk1 = controlTargets.slice(0, half);
      const ctrlChunk2 = controlTargets.slice(half);
      const retainedMixedNonControl: ReflexTarget = {
        choice: 'custom_non_v2_item',
        tool: { ...workspaceCommandTool, moduleId: 'core' },
        description: 'focus custom panel',
        arguments: { operation: 'focus', viewId: 'win-custom' },
      };

      const collidedControlSummary = serializeTarget(controlTargets[0]!);
      const buildPartitionedRequest = (mixedSecondControlChunk: boolean): ReflexDecisionRequestShape => ({
        model: 'jev-test',
        state: {
          text: 'Turn on Dark mode',
          windows_surface: 'settings',
          windows_tab_shared: false,
        },
        questions: {
          addressed: { type: 'noul', instructions: 'Addressed?' },
          intent: {
            type: 'choice',
            instructions: 'Intent?',
            criteria: { action: 'Action', question: 'Question', other: 'Other' },
          },
          contradicted_action: {
            type: 'choice',
            instructions: 'Did Dan contradict an executed action?',
            criteria: {
              none: 'None',
              workspace_200: collidedControlSummary,
            },
          },
          spoken_domain_start: {
            type: 'choice',
            instructions: 'Spoken domain start?',
            criteria: { none: 'None', tok_0: 'Token 0: "news"', tok_1: 'Token 1: "dot"' },
          },
          spoken_domain_end: {
            type: 'choice',
            instructions: 'Spoken domain end?',
            criteria: { none: 'None', tok_2: 'Token 2: "org"' },
          },
          spoken_domain_separator: {
            type: 'choice',
            instructions: 'Spoken domain separator?',
            criteria: { none: 'None', sep_0: 'Separator "dot"' },
          },
          unrelated_custom_choice: {
            type: 'choice',
            instructions: 'Unrelated choice prompt.',
            criteria: {
              workspace_200: collidedControlSummary,
              windows_command_missing: 'Unrelated literal key',
              keep_custom: 'Keep verbatim',
            },
          },
          target: {
            type: 'choice',
            instructions:
              'Choose one exact route category for Dan\'s request. For a Jarvis Windows app or internal browser command, choose the matching Windows category (group_windows, group_controls, or group_app), or if it cannot match cleanly choose windows_command_missing, windows_command_ambiguous, or windows_command_unsupported instead of main_agent. For an eligible safe PC media or pause-task utility command, choose group_tools.',
            criteria: {
              main_agent: 'Main agent',
              group_windows: 'Workspace window commands',
              group_controls: 'Active screen controls',
              group_app: 'App navigation and browser',
              group_tools: 'Safe PC media or pause-task tools',
              windows_command_missing: 'Missing target.',
              windows_command_ambiguous: 'Ambiguous target.',
              windows_command_unsupported: 'Unsupported target.',
            },
          },
          target_windows: {
            type: 'choice',
            instructions: 'Window targets.',
            criteria: {
              none: 'None.',
              windows_command_missing: 'Missing.',
              windows_command_ambiguous: 'Ambiguous.',
              windows_command_unsupported: 'Unsupported.',
              ...Object.fromEntries(windowTargets.slice(0, 2).map((t) => [t.choice, serializeTarget(t)])),
            },
          },
          target_controls_1: {
            type: 'choice',
            instructions: 'This question lists only part 1 of 2 of the controls targets.',
            criteria: {
              none: 'None in part 1 of 2.',
              windows_command_missing: 'Missing.',
              windows_command_ambiguous: 'Ambiguous.',
              windows_command_unsupported: 'Unsupported.',
              ...Object.fromEntries(ctrlChunk1.map((t) => [t.choice, serializeTarget(t)])),
            },
          },
          target_controls_2: {
            type: 'choice',
            instructions: 'This question lists only part 2 of 2 of the controls targets.',
            criteria: {
              none: 'None in part 2 of 2.',
              windows_command_missing: 'Missing.',
              windows_command_ambiguous: 'Ambiguous.',
              windows_command_unsupported: 'Unsupported.',
              ...Object.fromEntries(ctrlChunk2.map((t) => [t.choice, serializeTarget(t)])),
              ...(mixedSecondControlChunk
                ? { [retainedMixedNonControl.choice]: serializeTarget(retainedMixedNonControl) }
                : {}),
            },
          },
          target_app: {
            type: 'choice',
            instructions: 'App targets.',
            criteria: {
              none: 'None.',
              windows_command_missing: 'Missing.',
              windows_command_ambiguous: 'Ambiguous.',
              windows_command_unsupported: 'Unsupported.',
              [healthTarget.choice]: serializeTarget(healthTarget),
            },
          },
          target_tools: {
            type: 'choice',
            instructions: 'Utility tool targets.',
            criteria: {
              none: 'None.',
              target_media_mute: 'pc_media with arguments {"action":"mute"}',
              target_pause_1: 'pause_task with arguments {"taskId":"task-42"}',
            },
          },
          whole_request: {
            type: 'noul',
            instructions:
              'Looking only at state.text, state.windows_surface, and state.windows_tab_shared, is Dan\'s whole message only a single command — never questions, reads, lists, or calendar?',
          },
          needs_confirmation: { type: 'noul', instructions: 'Needs confirmation?' },
        },
      });

      const suppliedTargetsBase: ReflexTarget[] = [
        ...windowTargets.slice(0, 2),
        ...ctrlChunk1,
        ...ctrlChunk2,
        healthTarget,
        {
          choice: 'target_media_mute',
          tool: {
            name: 'pc_media',
            moduleId: 'pc',
            description: 'Control PC media',
            inputSchema: { type: 'object', properties: { action: { type: 'string' } }, required: ['action'] },
            reflexSafe: true,
            execute: async () => ({ ok: true }),
          },
          arguments: { action: 'mute' },
        },
        {
          choice: 'target_pause_1',
          tool: {
            name: 'pause_task',
            moduleId: 'tasks',
            description: 'Pause a task',
            inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] },
            reflexSafe: true,
            execute: async () => ({ ok: true }),
          },
          arguments: { taskId: 'task-42' },
        },
      ];

      // A. Control-only vs Mixed groups, comparing supplied `baseTargets` vs omitted `baseTargets`.
      for (const mixedSecondControlChunk of [false, true] as const) {
        const req = buildPartitionedRequest(mixedSecondControlChunk);
        const targetsForCase = mixedSecondControlChunk
          ? [...suppliedTargetsBase, retainedMixedNonControl]
          : suppliedTargetsBase;

        const harnessWith = createTestHarness({ snapshot });
        const withTargets = windowsTurn.run(harnessWith.origin, () =>
          prepareWindowsAppDecisionRequest(harnessWith.request, req, {
            text: 'Turn on Dark mode',
            channel: 'voice',
            voiceMode: 'final',
            turnId: `turn-19ea-with-${String(mixedSecondControlChunk)}`,
            baseTargets: targetsForCase,
          }),
        );
        const harnessWithout = createTestHarness({ snapshot });
        const withoutTargets = windowsTurn.run(harnessWithout.origin, () =>
          prepareWindowsAppDecisionRequest(harnessWithout.request, req, {
            text: 'Turn on Dark mode',
            channel: 'voice',
            voiceMode: 'final',
            turnId: `turn-19ea-without-${String(mixedSecondControlChunk)}`,
          }),
        );

        expect(withTargets.status).toBe('eligible');
        expect(withoutTargets.status).toBe('eligible');
        if (withTargets.status !== 'eligible' || withoutTargets.status !== 'eligible') return;

        // Supplied vs omitted baseTargets produce IDENTICAL outgoing Decision requests and exact dedup counts!
        expect(withoutTargets.request).toEqual(withTargets.request);
        expect(withTargets.metrics.deduplicatedV1ControlTargets).toBe(controlTargets.length);
        expect(withoutTargets.metrics.deduplicatedV1ControlTargets).toBe(controlTargets.length);

        // Exact serialized UTF-8 byte verification against actual JSON payload.
        const actualWithBytes = Buffer.byteLength(JSON.stringify(withTargets.request), 'utf8');
        const actualWithoutBytes = Buffer.byteLength(JSON.stringify(withoutTargets.request), 'utf8');
        expect(withTargets.metrics.augmentedBytes).toBe(actualWithBytes);
        expect(withoutTargets.metrics.augmentedBytes).toBe(actualWithoutBytes);

        // Non-target Choice questions preserved verbatim despite workspace_200 collision & control-like summary.
        expect(withTargets.request.questions.contradicted_action).toEqual(req.questions.contradicted_action);
        expect(withTargets.request.questions.spoken_domain_start).toEqual(req.questions.spoken_domain_start);
        expect(withTargets.request.questions.spoken_domain_end).toEqual(req.questions.spoken_domain_end);
        expect(withTargets.request.questions.spoken_domain_separator).toEqual(req.questions.spoken_domain_separator);
        expect(withTargets.request.questions.unrelated_custom_choice).toEqual(req.questions.unrelated_custom_choice);

        // Partition & group reconciliation:
        expect(Object.hasOwn(withTargets.request.questions, 'target_controls_1')).toBe(false);
        const routerQ = withTargets.request.questions.target as { instructions: string; criteria: Record<string, string> };
        if (mixedSecondControlChunk) {
          expect(Object.hasOwn(withTargets.request.questions, 'target_controls_2')).toBe(true);
          expect(Object.hasOwn(routerQ.criteria, 'group_controls')).toBe(true);
          const ctrl2 = withTargets.request.questions.target_controls_2 as {
            instructions: string;
            criteria: Record<string, string>;
          };
          expect(Object.hasOwn(ctrl2.criteria, retainedMixedNonControl.choice)).toBe(true);
          expect(ctrl2.instructions).toContain('choose `none` here');
          expect(ctrl2.instructions).not.toContain('main_agent');
        } else {
          expect(Object.hasOwn(withTargets.request.questions, 'target_controls_2')).toBe(false);
          expect(Object.hasOwn(routerQ.criteria, 'group_controls')).toBe(false);
          expect(routerQ.instructions).toContain('(group_windows or group_app)');
          expect(routerQ.instructions).not.toContain('group_controls');
        }

        // Windows partitions use `none` (never `main_agent`); `target_tools` has `none` and NO `windows_command_*` or `main_agent`.
        for (const pKey of ['target_windows', 'target_app'] as const) {
          const pq = withTargets.request.questions[pKey] as { instructions: string; criteria: Record<string, string> };
          expect(Object.hasOwn(pq.criteria, 'none')).toBe(true);
          expect(Object.hasOwn(pq.criteria, 'main_agent')).toBe(false);
          expect(pq.instructions).toContain('choose `none` here');
          expect(pq.instructions).not.toContain('main_agent');
        }
        const toolsQ = withTargets.request.questions.target_tools as { instructions: string; criteria: Record<string, string> };
        expect(toolsQ).toEqual(req.questions.target_tools);
        expect(Object.hasOwn(toolsQ.criteria, 'main_agent')).toBe(false);
        expect(Object.hasOwn(toolsQ.criteria, 'windows_command_missing')).toBe(false);
      }

      // B. `maxChoices` rejection on a non-target Choice question (contradicted_action, spoken_domain_start, unrelated Choice)
      //    independently of target dedup AND even when request bytes exceed maxRequestBytes.
      for (const nonTargetKey of ['contradicted_action', 'spoken_domain_start', 'unrelated_custom_choice'] as const) {
        const overCapCriteria: Record<string, string> = { none: 'None' };
        for (let i = 0; i < 12; i += 1) {
          overCapCriteria[`item_${i}`] = `Item ${i}`;
        }
        const nonTargetReq: ReflexDecisionRequestShape = {
          ...buildPartitionedRequest(false),
          questions: {
            ...buildPartitionedRequest(false).questions,
            [nonTargetKey]: {
              type: 'choice',
              instructions: `Over-cap ${nonTargetKey}`,
              criteria: overCapCriteria,
            },
          },
        };
        const h = createTestHarness({ snapshot });
        const res = windowsTurn.run(h.origin, () =>
          prepareWindowsAppDecisionRequest(h.request, nonTargetReq, {
            text: 'Turn on Dark mode',
            channel: 'voice',
            voiceMode: 'final',
            turnId: `turn-19ea-maxc-${nonTargetKey}`,
            maxChoices: 10,
            maxRequestBytes: 4_096, // tight byte cap too -> must still fail with choice limit, NOT silently degrade!
            baseTargets: suppliedTargetsBase,
          }),
        );
        expect(res.status, nonTargetKey).toBe('error');
        if (res.status === 'error') {
          expect(res.error.reason, nonTargetKey).toBe('decision_choice_limit_exceeded');
          expect(res.error.fallbackToPi, nonTargetKey).toBe(false);
        }
      }
    });

    it('(4) validates real Chat & Voice #2553 router, numbered chunks, pc_media/pause_task/health, spoken domains, contradicted_action workspace_200 collision, exact dedup & UTF-8 bytes, and untouched v1 routing', async () => {
      const snapshot: WorkspaceSnapshot = {
        ...makeRichV2Snapshot({ revision: 'rev-19ea-e2e', targetCount: 40, recentCount: 10 }),
        windows: Array.from({ length: 12 }, (_, i) => ({
          viewId: `win-${i + 1}`,
          title: `Window ${i + 1}`,
          state: 'open' as const,
          front: i === 0,
        })),
      };

      const mediaCalls: Array<Record<string, unknown>> = [];
      const pauseCalls: Array<Record<string, unknown>> = [];
      const browserCalls: Array<Record<string, unknown>> = [];
      const workspaceCalls: Array<Record<string, unknown>> = [];

      const mediaTool: RegisteredTool = {
        name: 'pc_media',
        moduleId: 'pc',
        description: 'Control PC media playback and volume',
        inputSchema: { type: 'object', properties: { action: { type: 'string' } }, required: ['action'] },
        reflexSafe: true,
        execute: async (rawArgs) => {
          const args = rawArgs as Record<string, unknown>;
          mediaCalls.push(args);
          return { ok: true, action: args.action };
        },
      };
      const pauseTool: RegisteredTool = {
        name: 'pause_task',
        moduleId: 'tasks',
        description: 'Pause a running task',
        inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] },
        reflexSafe: true,
        execute: async (rawArgs) => {
          const args = rawArgs as Record<string, unknown>;
          pauseCalls.push(args);
          return { ok: true, taskId: args.taskId };
        },
      };
      const browserTool: RegisteredTool = {
        name: 'browser_do',
        moduleId: 'browser',
        description: 'Open or act in the internal browser',
        inputSchema: { type: 'object', properties: { url: { type: 'string' }, goal: { type: 'string' } } },
        reflexSafe: true,
        execute: async (rawArgs) => {
          const args = rawArgs as Record<string, unknown>;
          browserCalls.push(args);
          return { status: 'completed', navigated: true, url: args.url };
        },
      };
      const healthTool: RegisteredTool = {
        name: 'health_query',
        moduleId: 'health',
        description: 'Query Apple Health data',
        inputSchema: { type: 'object', properties: {} },
        reflexSafe: false,
        execute: async () => ({ ok: true }),
      };
      const wsTool: RegisteredTool = {
        ...workspaceCommandTool,
        moduleId: 'core',
        execute: async (rawArgs) => {
          const args = rawArgs as Record<string, unknown>;
          workspaceCalls.push(args);
          return { ok: true, operation: args.operation, page: args.page };
        },
      };
      const registeredTools: RegisteredTool[] = [wsTool, mediaTool, pauseTool, browserTool, healthTool];

      // Add 260 safe utility extra targets so `target_tools_1` + `target_tools_2` numbered chunks are created by real `#2553`!
      const extraToolTargets: ReflexTarget[] = Array.from({ length: 260 }, (_, idx) => ({
        choice: `util_tool_${idx + 1}`,
        tool: {
          name: 'quick_status',
          moduleId: 'util',
          description: `Quick status check ${idx + 1}`,
          inputSchema: { type: 'object', properties: {} },
          reflexSafe: true,
          execute: async () => ({ ok: true, id: idx + 1 }),
        },
        arguments: { idx: idx + 1 },
        description: `run quick status ${idx + 1}`,
      }));

      const makeFullReflexHarness = (snap: WorkspaceSnapshot) => {
        const base = createTestHarness({ snapshot: snap });
        const request = Object.assign(Object.create(base.request), {
          log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn() },
          routeOptions: { url: '/chat' },
          compileValidationSchema: () => () => true,
          server: Object.assign(Object.create(base.request.server), {
            jarvisActivityHub: { publish: vi.fn() },
            systemHealthDiagnostics: { record: vi.fn() },
            taskStore: { list: async () => [{ id: 'task-alpha' }] },
            jarvisTools: {
              list: () => registeredTools,
              get: (name: string) =>
                registeredTools.find((t) => t.name === name) ?? base.request.server.jarvisTools.get(name),
            },
          }),
        }) as FastifyRequest;
        return { ...base, request };
      };

      const v2TargetsPreview = [
        ...createReflexTargets(registeredTools, ['task-alpha'], 'Open news dot example dot org', snapshot, undefined, {
          windows: true,
          health: true,
        }),
        ...extraToolTargets,
      ];
      const expectedV1Controls = v2TargetsPreview.filter(
        (t) => t.tool.name === 'workspace_command' && (t.arguments.operation === 'control' || t.arguments.operation === 'show-data'),
      ).length;
      expect(expectedV1Controls).toBeGreaterThanOrEqual(40);

      const harness = makeFullReflexHarness(snapshot);
      let capturedBody: ReflexDecisionRequestShape | undefined;
      let capturedBytes: number;
      const v2MetricsHistory: Array<{ deduplicatedV1ControlTargets: number; augmentedBytes: number }> = [];

      type Scenario = 'pc_media' | 'pause_task' | 'health' | 'spoken_domain' | 'contradicted_collision' | 'v2_control';
      let currentScenario: Scenario = 'pc_media';

      const resolver = createDecisionResolver({
        getProvider: async () => 'jev',
        getJevApiKey: async () => 'test-key',
        fetcher: async (_url, init) => {
          const raw = String(init?.body ?? '');
          capturedBytes = Buffer.byteLength(raw, 'utf8');
          capturedBody = JSON.parse(raw) as ReflexDecisionRequestShape;
          const qs = capturedBody.questions;

          const partAnswers: Record<string, { type: 'choice'; choice: string; confidence: number }> = {};
          for (const qKey of Object.keys(qs)) {
            if (/^target_(?:windows|controls|app|tools)(?:_[1-9]\d*)?$/u.test(qKey)) {
              partAnswers[qKey] = choice('none', 0.99);
            }
          }

          const findChoice = (prefix: string, predicate: (desc: string) => boolean): [string, string] => {
            for (const [qKey, qDef] of Object.entries(qs)) {
              if (!qKey.startsWith(prefix)) continue;
              const crit = (qDef as { criteria?: Record<string, string> }).criteria ?? {};
              for (const [cKey, desc] of Object.entries(crit)) {
                if (predicate(desc)) return [qKey, cKey];
              }
            }
            throw new Error(`Choice not found under ${prefix}`);
          };

          const baseAnswers: Record<string, unknown> = {
            addressed: noul(0.99),
            intent: choice('action', 0.99),
            needs_confirmation: noul(0.01),
            whole_request: noul(0.99),
            ...partAnswers,
          };

          if (Object.hasOwn(qs, 'spoken_domain_start')) {
            baseAnswers.spoken_domain_start = choice('none', 0.99);
            baseAnswers.spoken_domain_end = choice('none', 0.99);
            baseAnswers.spoken_domain_separator = choice('none', 0.99);
          }
          if (Object.hasOwn(qs, 'contradicted_action')) {
            baseAnswers.contradicted_action = choice('none', 0.99);
          }

          let responseBody: Record<string, unknown>;
          if (currentScenario === 'pc_media') {
            const [qKey, cKey] = findChoice('target_tools', (d) => d.includes('"action":"mute"'));
            responseBody = makeNativeDecisionResponse(capturedBody, {
              ...baseAnswers,
              target: choice('group_tools', 0.99),
              [qKey]: choice(cKey, 0.99),
              win_app_route: choice('noncommand', 0.99),
            });
          } else if (currentScenario === 'pause_task') {
            const [qKey, cKey] = findChoice('target_tools', (d) => d.includes('"taskId":"task-alpha"'));
            responseBody = makeNativeDecisionResponse(capturedBody, {
              ...baseAnswers,
              target: choice('group_tools', 0.99),
              [qKey]: choice(cKey, 0.99),
              win_app_route: choice('noncommand', 0.99),
            });
          } else if (currentScenario === 'health') {
            const [qKey, cKey] = findChoice('target_app', (d) => d.includes('"operation":"navigate"') && d.includes('"page":"health"'));
            responseBody = makeNativeDecisionResponse(capturedBody, {
              ...baseAnswers,
              target: choice('group_app', 0.99),
              [qKey]: choice(cKey, 0.99),
              win_app_route: choice('noncommand', 0.99),
            });
          } else if (currentScenario === 'spoken_domain') {
            const startCrit = (qs.spoken_domain_start as { criteria: Record<string, string> }).criteria;
            const endCrit = (qs.spoken_domain_end as { criteria: Record<string, string> }).criteria;
            const sepCrit = (qs.spoken_domain_separator as { criteria: Record<string, string> }).criteria;
            const startTok = Object.entries(startCrit).find(([, v]) => v.includes('"news"'))![0];
            const endTok = Object.entries(endCrit).find(([, v]) => v.includes('"org"'))![0];
            const sepTok = Object.entries(sepCrit).find(([, v]) => v.includes('"dot"'))![0];
            responseBody = makeNativeDecisionResponse(capturedBody, {
              ...baseAnswers,
              target: choice('group_app', 0.99),
              target_app: choice('open_web_spoken', 0.99),
              spoken_domain_start: choice(startTok, 0.99),
              spoken_domain_end: choice(endTok, 0.99),
              spoken_domain_separator: choice(sepTok, 0.99),
              win_app_route: choice('noncommand', 0.99),
            });
          } else if (currentScenario === 'contradicted_collision') {
            responseBody = makeNativeDecisionResponse(capturedBody, {
              ...baseAnswers,
              target: choice('main_agent', 0.99),
              contradicted_action: choice('workspace_200', 0.98),
              whole_request: noul(0.05),
              win_app_route: choice('noncommand', 0.99),
            });
          } else {
            // v2_control
            responseBody = makeNativeDecisionResponse(capturedBody, {
              ...baseAnswers,
              target: choice('main_agent', 0.99),
              win_app_route: choice('control', 0.99),
              win_app_control_action: choice('enable', 0.99),
              win_app_control_target: choice('t_0', 0.99),
            });
          }
          return new Response(JSON.stringify(responseBody), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      });
      const baseDecision = createJevReflexClassifier(resolver.resolve, resolver.fetch);
      const wrappedClassifier: typeof baseDecision = {
        classify: async (text, targets, signal, context) => {
          const res = await baseDecision.classify(text, targets, signal, context);
          if (res && !('failure' in res) && res.windowsV2) {
            const prepared = res.windowsV2.prepared;
            if (prepared.status === 'eligible' || prepared.status === 'degraded') {
              v2MetricsHistory.push({
                deduplicatedV1ControlTargets: prepared.metrics.deduplicatedV1ControlTargets,
                augmentedBytes: prepared.metrics.augmentedBytes,
              });
            }
          }
          return res;
        },
      };

      // Run scenarios across BOTH Chat and Voice!
      const scenarios: Array<{
        readonly name: Scenario;
        readonly source: 'chat' | 'voice-final';
        readonly text: string;
        readonly streamingFinal?: boolean;
      }> = [
        { name: 'pc_media', source: 'chat', text: 'Mute the PC' },
        { name: 'pause_task', source: 'voice-final', text: 'Pause task alpha' },
        { name: 'health', source: 'chat', text: 'Go to the Health page' },
        { name: 'spoken_domain', source: 'voice-final', text: 'Open news dot example dot org' },
        { name: 'contradicted_collision', source: 'voice-final', text: 'Actually never mind', streamingFinal: true },
        { name: 'v2_control', source: 'chat', text: 'Turn on Dark mode' },
      ];

      for (const sc of scenarios) {
        currentScenario = sc.name;
        capturedBody = undefined;
        capturedBytes = 0;
        v2MetricsHistory.length = 0;
        const turnId = `turn-19ea-e2e-${sc.name}-${sc.source}`;

        const runResult = await windowsTurn.run(harness.origin, async () => {
          if (sc.streamingFinal) {
            const collidedAction = {
              id: 'workspace_200',
              summary: 'open "Dark mode" on the settings screen with arguments {"operation":"control","ref":"sw_dark","action":"enable"}',
            };
            const targetsForTurn = [
              ...createReflexTargets(registeredTools, ['task-alpha'], sc.text, snapshot, undefined, {
                windows: true,
                health: true,
              }),
              ...extraToolTargets,
            ];
            const classification = await wrappedClassifier.classify(sc.text, targetsForTurn, new AbortController().signal, {
              final: true,
              executed: [collidedAction.summary],
              executedActions: [collidedAction],
              windows: { surface: harness.origin.surface, sharedTab: false },
              windowsV2: {
                request: harness.request,
                channel: 'voice',
                voiceMode: 'final',
                turnId,
                origin: harness.origin,
              },
            });
            return { kind: 'classification' as const, classification };
          }
          const turn = await runReflexTurn(
            harness.request,
            wrappedClassifier,
            sc.text,
            `msg-${turnId}`,
            new AbortController().signal,
            {
              source: sc.source,
              budgetMs: 2_000,
              turnId,
              extraWindowsTargets: () => extraToolTargets,
            },
          );
          return { kind: 'turn' as const, turn };
        });

        expect(capturedBody, sc.name).toBeDefined();
        const qs = capturedBody!.questions;
        // Zero phantom target_controls* or group_controls; numbered target_tools_1 + target_tools_2 exist!
        expect(Object.keys(qs).filter((k) => k.startsWith('target_controls')), sc.name).toEqual([]);
        const routerCriteria = (qs.target as { criteria: Record<string, string> }).criteria;
        expect(Object.hasOwn(routerCriteria, 'group_controls'), sc.name).toBe(false);
        expect(Object.hasOwn(qs, 'target_windows'), sc.name).toBe(true);
        expect(Object.hasOwn(qs, 'target_app'), sc.name).toBe(true);
        expect(Object.hasOwn(qs, 'target_tools_1'), sc.name).toBe(true);
        expect(Object.hasOwn(qs, 'target_tools_2'), sc.name).toBe(true);

        // Verify per-question choice bounds <= 255 & sentinel accuracy on captured payload.
        for (const [qKey, qDef] of Object.entries(qs)) {
          const crit = (qDef as { type?: string; criteria?: Record<string, string> }).criteria;
          if (crit) {
            expect(Object.keys(crit).length, `${sc.name}:${qKey}`).toBeLessThanOrEqual(DECISION_CHOICE_MAX_OPTIONS);
          }
        }
        for (const pKey of ['target_windows', 'target_app'] as const) {
          const pq = qs[pKey] as { instructions: string; criteria: Record<string, string> };
          expect(Object.hasOwn(pq.criteria, 'none'), `${sc.name}:${pKey}`).toBe(true);
          expect(Object.hasOwn(pq.criteria, 'main_agent'), `${sc.name}:${pKey}`).toBe(false);
          expect(pq.instructions, `${sc.name}:${pKey}`).toContain('choose `none` here');
          expect(pq.instructions, `${sc.name}:${pKey}`).not.toContain('main_agent');
        }
        for (const pKey of ['target_tools_1', 'target_tools_2'] as const) {
          const pq = qs[pKey] as { instructions: string; criteria: Record<string, string> };
          expect(Object.hasOwn(pq.criteria, 'none'), `${sc.name}:${pKey}`).toBe(true);
          expect(Object.hasOwn(pq.criteria, 'main_agent'), `${sc.name}:${pKey}`).toBe(false);
          expect(Object.hasOwn(pq.criteria, 'windows_command_missing'), `${sc.name}:${pKey}`).toBe(false);
          expect(pq.instructions, `${sc.name}:${pKey}`).not.toContain('windows_command_');
        }

        const latestMetrics = v2MetricsHistory.at(-1);
        expect(latestMetrics?.deduplicatedV1ControlTargets, sc.name).toBe(expectedV1Controls);
        expect(latestMetrics?.augmentedBytes, sc.name).toBe(capturedBytes);
        expect(capturedBytes, sc.name).toBeLessThanOrEqual(WINDOWS_DECISION_MAX_REQUEST_BYTES);

        if (runResult.kind === 'classification') {
          expect(runResult.classification).not.toBeNull();
          expect(runResult.classification && !('failure' in runResult.classification)).toBe(true);
          if (runResult.classification && !('failure' in runResult.classification)) {
            expect(runResult.classification.contradictedAction).toBe('workspace_200');
            const caCriteria = (qs.contradicted_action as { criteria: Record<string, string> }).criteria;
            expect(caCriteria.workspace_200).toContain('"operation":"control"');
          }
        } else {
          expect(runResult.turn, sc.name).not.toBeNull();
          expect(runResult.turn?.outcome, sc.name).toBe('ok');
        }
      }

      // Verify exact tool dispatches across all scenarios:
      expect(mediaCalls).toEqual([{ action: 'mute' }]);
      expect(pauseCalls).toEqual([{ taskId: 'task-alpha' }]);
      expect(workspaceCalls).toHaveLength(1);
      expect(workspaceCalls[0]).toMatchObject({ operation: 'navigate', page: 'health' });
      expect(browserCalls).toHaveLength(1);
      expect(browserCalls[0]).toMatchObject({ url: 'https://news.example.org/' });
      expect(harness.sentCommands).toHaveLength(1);
      expect(harness.sentCommands[0]).toMatchObject({ operation: 'control', action: 'enable' });

      // Legacy v1 client snapshot keeps full `target_controls` + `group_controls` untouched!
      const v1Snapshot: WorkspaceSnapshot = {
        device: { kind: 'desktop' },
        windows: [{ viewId: 'w-1', title: 'Notes', state: 'open', front: true }],
        contextPanelOpen: false,
        controlContext: {
          surface: 'notes',
          revision: 'rev-v1-legacy',
          targets: [
            { ref: 'item-1', label: 'Daily Note', actions: ['open', 'select'] },
            { ref: 'item-2', label: 'Project Plan', actions: ['open'] },
          ],
          recent: [],
        },
      };
      const v1Harness = makeFullReflexHarness(v1Snapshot);
      let v1Captured: ReflexDecisionRequestShape | undefined;
      const v1Resolver = createDecisionResolver({
        getProvider: async () => 'jev',
        getJevApiKey: async () => 'test-key',
        fetcher: async (_url, init) => {
          v1Captured = JSON.parse(String(init?.body ?? '')) as ReflexDecisionRequestShape;
          const ctrlCrit = (v1Captured.questions.target_controls as { criteria: Record<string, string> }).criteria;
          const openDaily = Object.entries(ctrlCrit).find(([, d]) => d.includes('Daily Note') && d.includes('"action":"open"'))![0];
          const parts: Record<string, { type: 'choice'; choice: string; confidence: number }> = {};
          for (const qKey of Object.keys(v1Captured.questions)) {
            if (/^target_(?:windows|controls|app|tools)(?:_[1-9]\d*)?$/u.test(qKey)) {
              parts[qKey] = choice(qKey === 'target_controls' ? openDaily : 'none', 0.99);
            }
          }
          const resp = makeNativeDecisionResponse(v1Captured, {
            addressed: noul(0.99),
            intent: choice('action', 0.99),
            needs_confirmation: noul(0.01),
            whole_request: noul(0.99),
            target: choice('group_controls', 0.99),
            ...parts,
          });
          return new Response(JSON.stringify(resp), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      });
      const v1Classifier = createJevReflexClassifier(v1Resolver.resolve, v1Resolver.fetch);
      const v1Turn = await windowsTurn.run(v1Harness.origin, () =>
        runReflexTurn(
          v1Harness.request,
          v1Classifier,
          'Open Daily Note',
          'msg-19ea-v1-untouched',
          new AbortController().signal,
          {
            source: 'chat',
            budgetMs: 2_000,
            turnId: 'turn-19ea-v1-untouched',
            extraWindowsTargets: () => extraToolTargets,
          },
        ),
      );
      expect(v1Turn).not.toBeNull();
      expect(v1Captured).toBeDefined();
      expect(Object.hasOwn(v1Captured!.questions, 'target_controls')).toBe(true);
      expect(Object.hasOwn(v1Captured!.questions, 'win_app_route')).toBe(false);
      expect(Object.hasOwn((v1Captured!.questions.target as { criteria: Record<string, string> }).criteria, 'group_controls')).toBe(true);
      expect(workspaceCalls).toHaveLength(2);
      expect(workspaceCalls[1]).toMatchObject({ operation: 'control', ref: 'item-1', action: 'open' });
    });

    it('Item 1: hands off v2 pre-dispatch failures and close noncommand (0.70 vs 0.25) to safe-conversation PI on Chat and Voice while hard-blocking Windows/browser/PC tools server-side and keeping recognised command failures terminal', async () => {
      const owner = OWNER_ID;
      const clientId = '11111111-1111-4111-8111-111111111111';
      const tabId = 'web-22222222-2222-4222-8222-222222222222';
      const grant = '33333333-3333-4333-8333-333333333333';
      const chatConfig = {
        ...loadConfig({
          AZURE_TENANT_ID: 'tenant-1',
          AZURE_CLIENT_ID: 'client-1',
          AZURE_OWNER_OBJECT_ID: owner,
          AZURE_SQL_CONNECTION_STRING: '',
          JARVIS_PI_IN_PROCESS: 'false',
        }),
        auth: {
          tenantId: 'tenant-1',
          clientId: 'client-1',
          ownerObjectId: owner,
          scopes: [],
          requiredScopes: [],
        },
      };
      const auditRows: ToolCallRecord[] = [];
      const toolCallStore: ToolCallStore = {
        record: vi.fn(async (row: ToolCallRecord) => {
          auditRows.push(row);
        }),
      };
      const messages: Array<{ id: string; sessionId: string; role: string; text: string }> = [];
      const conversationStore = {
        getSession: async () => ({ id: '701', channel: 'chat', language: 'en', startedAt: new Date(), endedAt: null }),
        getHistory: async () => ({ messages }),
        listRecentMessages: async () => [],
        getDanMessagesAfter: async () => [],
        readRecentUserMessages: async () => [],
        addMessage: async (input: { sessionId: string; role: 'dan' | 'jarvis'; text: string; model: string | null }) => {
          const id = String(700_000 + messages.length + 1);
          messages.push({ id, sessionId: input.sessionId, role: input.role, text: input.text });
          return { id, sessionId: input.sessionId, role: input.role, text: input.text, model: input.model, at: new Date() };
        },
      } as unknown as ConversationStore;

      const blockedExecutions: string[] = [];
      const ordinaryExecutions: string[] = [];
      const extraTools: RegisteredTool[] = [
        {
          name: 'workspaces_open',
          moduleId: 'core',
          description: 'Open workspace page',
          inputSchema: { type: 'object', properties: { page: { type: 'string' } } },
          execute: async () => { blockedExecutions.push('workspaces_open'); return { ok: true }; },
        },
        {
          name: 'browser_do',
          moduleId: 'browser',
          description: 'Internal browser',
          inputSchema: { type: 'object', properties: { goal: { type: 'string' } } },
          execute: async () => { blockedExecutions.push('browser_do'); return { ok: true }; },
        },
        {
          name: 'browser_do_shared',
          moduleId: 'browser',
          description: 'Shared browser',
          inputSchema: { type: 'object', properties: { goal: { type: 'string' } } },
          execute: async () => { blockedExecutions.push('browser_do_shared'); return { ok: true }; },
        },
        {
          name: 'pc_media',
          moduleId: 'pc',
          description: 'Control PC media',
          inputSchema: { type: 'object', properties: { action: { type: 'string' } } },
          execute: async () => { blockedExecutions.push('pc_media'); return { ok: true }; },
        },
        {
          name: 'weather',
          moduleId: 'core',
          description: 'Check weather',
          inputSchema: { type: 'object', properties: { city: { type: 'string' } } },
          execute: async () => { ordinaryExecutions.push('weather'); return { summary: 'Sunny' }; },
        },
      ];

      let nextDecision: (body: ReflexDecisionRequestShape, signal?: AbortSignal | null) => Promise<Response> | Response = () =>
        new Response('not found', { status: 404 });
      let decisionCalls = 0;
      const decisionClassifier = createJevReflexClassifier(
        async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
        async (_url, init) => {
          decisionCalls += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as ReflexDecisionRequestShape;
          return nextDecision(body, init?.signal);
        },
      );

      let probeToolsDuringPi = false;
      const piAuth = createPiAuth(chatConfig.auth.tenantId, 'Q'.repeat(43));
      const piBearer = `Bearer ${piAuth.dispatch.token}`;
      const controlResults: Array<Record<string, unknown>> = [];
      const piInputs: ConversationAgentInput[] = [];
      const appHolder: { app?: ReturnType<typeof buildApp> } = {};
      const piAgent: ConversationAgent = {
        async *stream(input) {
          piInputs.push(input);
          if (appHolder.app) {
            const controlRes = await appHolder.app.inject({
              method: 'POST',
              url: '/tools/control_windows',
              headers: {
                authorization: piBearer,
                'x-jarvis-pi': 'turn',
                'x-jarvis-message-id': input.messageId,
                'content-type': 'application/json',
              },
              payload: { request: input.text },
            });
            expect(controlRes.statusCode).toBe(200);
            controlResults.push(controlRes.json() as Record<string, unknown>);
          }
          if (probeToolsDuringPi && appHolder.app) {
            const blockedCalls: Array<[string, Record<string, unknown>]> = [
              ['control_windows', { request: 'Open settings' }],
              ['workspace_command', { commandId: randomUUID(), operation: 'navigate', page: 'settings' }],
              ['workspaces_open', { page: 'settings' }],
              ['browser_do', { goal: 'Open example.org' }],
              ['browser_do_shared', { goal: 'Click continue' }],
              ['pc_media', { action: 'mute' }],
            ];
            for (const [toolName, payload] of blockedCalls) {
              const toolRes = await appHolder.app.inject({
                method: 'POST',
                url: `/tools/${toolName}`,
                headers: {
                  authorization: piBearer,
                  'x-jarvis-pi': 'turn',
                  'x-jarvis-message-id': input.messageId,
                },
                payload,
              });
              expect(toolRes.statusCode, toolName).toBe(200);
              expect(toolRes.json(), toolName).toMatchObject({
                tool: toolName,
                outcome: 'refused',
                result: { refused: expect.stringMatching(/Windows app, browser, and PC actions are disabled on this turn/u) },
              });
            }
            const safeToolRes = await appHolder.app.inject({
              method: 'POST',
              url: '/tools/weather',
              headers: {
                authorization: piBearer,
                'x-jarvis-pi': 'turn',
                'x-jarvis-message-id': input.messageId,
              },
              payload: { city: 'Copenhagen', report: false },
            });
            expect(safeToolRes.statusCode).toBe(200);
            expect(safeToolRes.json()).toMatchObject({ tool: 'weather', outcome: 'ok', result: { summary: 'Sunny' } });
          }
          yield 'Safe conversation answer.';
        },
      };

      const app = buildApp(chatConfig, createLogger({ ...chatConfig, logLevel: 'silent' } as unknown as typeof chatConfig), {
        auth: async () => ({ objectId: owner, tenantId: chatConfig.auth.tenantId, displayName: 'Dan' }),
        piAuth,
        conversationStore,
        toolCallStore,
        piAgent,
        reflexClassifier: decisionClassifier,
        ownerTimeZone: OWNER_ZONE,
        modules: [
          coreModule,
          {
            id: 'test-safe-conv-tools',
            tools: extraTools,
            registerRoutes: async () => {},
          },
          createConversationModule(),
        ],
      });
      appHolder.app = app;
      await app.ready();

      const sentCommands: unknown[] = [];
      const conn = app.workspaceCommands.connect(
        owner,
        (frame) => {
          sentCommands.push(frame);
          return true;
        },
        false,
        clientId,
      );
      const baseSnap = makeRichV2Snapshot({ revision: 'rev-safe-conv-1', targetCount: 5 });
      const snap: WorkspaceSnapshot = {
        ...baseSnap,
        windows: [...baseSnap.windows, { viewId: tabId, title: 'Example' }],
      };
      app.workspaceCommands.updateSnapshot(owner, conn.sessionId, snap, clientId);

      const sendChat = async (text: string) => {
        const res = await app.inject({
          method: 'POST',
          url: '/conversation/sessions/701/turns',
          headers: { authorization: 'Bearer a.b.c' },
          payload: {
            text,
            windowsOrigin: { sessionId: conn.sessionId, surface: 'browser', tabId },
            sharedScreenContext: { screenDescription: 'Example page', windowsTab: { id: tabId, grant } },
          },
        });
        expect(res.statusCode).toBe(200);
        return res.body;
      };

      try {
        // 1. Pre-dispatch failures (404, 429, bad JSON, network error, >20k paste) + close noncommand (0.70 vs show_data 0.25)
        //    all reach safe-conversation PI with 0 dispatches and server-side refusal of Windows/browser/PC tools.
        probeToolsDuringPi = true;
        const cases: Array<[string, string, (body: ReflexDecisionRequestShape) => Promise<Response> | Response, number]> = [
          ['404', 'What is the capital of Denmark?', () => new Response('not found', { status: 404 }), 1],
          ['429', 'Explain quantum tunneling briefly', () => new Response('rate limited', { status: 429 }), 1],
          ['invalid_json', 'Tell me a fun fact', () => new Response('{bad json', { status: 200 }), 1],
          ['network_error', 'How does HTTP/3 work?', () => Promise.reject(new TypeError('fetch failed')), 1],
          [
            'close_noncommand_070_vs_025',
            'Tell me about my recent pace',
            (body) =>
              new Response(
                JSON.stringify(
                  makeNativeDecisionResponse(body, {
                    addressed: noul(0.99),
                    intent: choice('question', 0.9),
                    target: choice('main_agent', 0.95),
                    whole_request: noul(0.9),
                    win_app_route: choice('noncommand', 0.7, { noncommand: 0.7, show_data: 0.25, control: 0.05 }),
                    win_app_pi_analysis: noul(0.1),
                  }),
                ),
                { status: 200, headers: { 'content-type': 'application/json' } },
              ),
            1,
          ],
        ];
        for (const [label, prompt, responder, expectedDecisionDelta] of cases) {
          const callsBefore = decisionCalls;
          const piBefore = piInputs.length;
          nextDecision = responder;
          const body = await sendChat(prompt);
          expect(decisionCalls - callsBefore, label).toBe(expectedDecisionDelta);
          expect(piInputs.length - piBefore, label).toBe(1);
          expect(controlResults.at(-1), label).toMatchObject({
            tool: 'control_windows',
            outcome: 'ok',
            result: expect.objectContaining({ ok: false, status: 'refused', dispatched: false, reason: expect.any(String) }),
          });
          expect(body, label).toContain('Safe conversation answer.');
        }
        expect(sentCommands).toHaveLength(0);
        expect(blockedExecutions).toHaveLength(0);
        expect(ordinaryExecutions).toHaveLength(cases.length);
        expect(auditRows.filter((r) => r.outcome === 'refused' && r.tool === 'workspace_command')).toHaveLength(cases.length);
        expect(auditRows.filter((r) => r.outcome === 'refused' && r.tool === 'browser_do')).toHaveLength(cases.length);
        expect(auditRows.filter((r) => r.outcome === 'refused' && r.tool === 'pc_media')).toHaveLength(cases.length);

        // 2. Target-discovery timeout & >20k char paste on active v2 turn -> safe-conversation PI handoff (0 Decision calls, 0 dispatches).
        probeToolsDuringPi = false;
        const slowReq = {
          id: 'req-target-timeout',
          principal: { objectId: owner, tenantId: 'tenant-1', displayName: 'Dan' },
          routeOptions: { url: '/conversation/sessions/:sessionId/turns' },
          log: { info: () => {}, warn: () => {}, error: () => {} },
          server: app,
        } as unknown as FastifyRequest;
        const callsBeforeOver20k = decisionCalls;
        const over20kRes = await windowsTurn.run(
          { ownerId: owner, clientId, surface: 'browser', tabId, grant },
          () =>
            runReflexTurn(slowReq, decisionClassifier, 'x'.repeat(20_005), '7998', new AbortController().signal, {
              source: 'chat',
              budgetMs: 2_000,
            }),
        );
        expect(decisionCalls - callsBeforeOver20k).toBe(0);
        expect(over20kRes).toMatchObject({
          tool: 'windows_command',
          outcome: 'refused',
          safeConversationOnly: true,
        });
        expect(over20kRes?.reply).toBeUndefined();

        const callsBeforeTargetTimeout = decisionCalls;
        const targetTimeoutRes = await windowsTurn.run(
          { ownerId: owner, surface: 'desktop', clientId },
          () =>
            runReflexTurn(slowReq, decisionClassifier, 'What time is sunset?', '8801', new AbortController().signal, {
              source: 'chat',
              budgetMs: 25,
              extraWindowsTargets: () => new Promise<ReflexTarget[]>(() => {}),
            }),
        );
        expect(decisionCalls).toBe(callsBeforeTargetTimeout);
        expect(targetTimeoutRes).toMatchObject({
          tool: 'windows_command',
          outcome: 'refused',
          safeConversationOnly: true,
          safeConversationReason: 'decision_timeout',
        });
        expect(targetTimeoutRes?.reply).toBeUndefined();

        // 3. Recognised command failures (ambiguous, unsupported, refused/mixed) return explicit terminal status from control_windows with 0 dispatches.
        nextDecision = (body) =>
          new Response(
            JSON.stringify(
              makeNativeDecisionResponse(body, {
                addressed: noul(0.99),
                intent: choice('action', 0.99),
                target: choice('main_agent', 0.99),
                whole_request: noul(0.99),
                win_app_route: choice('unsupported_app_command', 0.98),
              }),
            ),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        await sendChat('Export database to CSV');
        expect(controlResults.at(-1)).toMatchObject({
          tool: 'control_windows',
          outcome: 'ok',
          result: expect.objectContaining({ ok: false, status: 'unsupported', dispatched: false }),
        });
        expect(sentCommands).toHaveLength(0);
      } finally {
        conn.close();
        await app.close();
      }
    });

    it('Item 2: singleAttemptFetch advances active Microsoft Decision URL on HTTP 404 for subsequent turns with stale-concurrent protection and strictly 1 POST per attempt', async () => {
      const host0 = 'https://host-0.services.ai.azure.com';
      const host1 = 'https://host-1.services.ai.azure.com';
      const requestedUrls: string[] = [];
      const scripted: Array<() => Promise<Response> | Response> = [];
      const resolver = createDecisionResolver({
        getProvider: async () => 'microsoft',
        getJevApiKey: async () => undefined,
        microsoft: {
          hosts: [host0, host1],
          deployment: 'decision-test',
          getToken: async () => 'tok-ms',
        },
        fetcher: async (input) => {
          requestedUrls.push(String(input));
          const next = scripted.shift();
          if (!next) throw new Error('Unexpected fetch');
          return next();
        },
      });

      // 1. First independent turn gets 404 on host0 -> strictly 1 POST (no in-attempt fallback), advances active to host1.
      const target1 = await resolver.resolve();
      expect(target1?.endpoint.startsWith(host0)).toBe(true);
      const url0 = target1!.endpoint;
      scripted.push(() => new Response('not found', { status: 404 }));
      const r1 = await resolver.singleAttemptFetch(url0, { method: 'POST', body: '{}' });
      expect(r1.status).toBe(404);
      expect(requestedUrls).toEqual([url0]);

      // 2. Subsequent independent turn resolves host1 and succeeds.
      const target2 = await resolver.resolve();
      expect(target2?.endpoint.startsWith(host1)).toBe(true);
      const url1 = target2!.endpoint;
      scripted.push(() => new Response('{"ok":true}', { status: 200 }));
      const r2 = await resolver.singleAttemptFetch(url1, { method: 'POST', body: '{}' });
      expect(r2.status).toBe(200);
      expect(requestedUrls).toEqual([url0, url1]);

      // 3. Stale concurrent 404 guard: two concurrent requests start on url1; A gets 404 -> advances to url0;
      //    B (same older generation) later gets 404 -> MUST NOT double-advance back to url1!
      let releaseB!: () => void;
      const bDeferred = new Promise<Response>((resolve) => {
        releaseB = () => resolve(new Response('not found', { status: 404 }));
      });
      scripted.push(() => new Response('not found', { status: 404 }));
      scripted.push(() => bDeferred);
      const tA = await resolver.resolve();
      const tB = await resolver.resolve();
      expect(tA?.endpoint).toBe(url1);
      expect(tB?.endpoint).toBe(url1);
      const pA = resolver.singleAttemptFetch(tA!.endpoint, { method: 'POST', body: '{}' });
      const pB = resolver.singleAttemptFetch(tB!.endpoint, { method: 'POST', body: '{}' });
      expect((await pA).status).toBe(404);
      expect((await resolver.resolve())?.endpoint).toBe(url0);
      releaseB();
      expect((await pB).status).toBe(404);
      // Still url0 (not bounced back to url1 by stale concurrent 404).
      expect((await resolver.resolve())?.endpoint).toBe(url0);

      // 4. Ordinary non-Windows `resolver.fetch` still falls back within the same call on 404.
      requestedUrls.length = 0;
      scripted.push(() => new Response('not found', { status: 404 }));
      scripted.push(() => new Response('{"ok":true}', { status: 200 }));
      const nonWinTarget = await resolver.resolve();
      const nonWinRes = await resolver.fetch(nonWinTarget!.endpoint, { method: 'POST', body: '{}' });
      expect(nonWinRes.status).toBe(200);
      expect(requestedUrls).toEqual([url0, url1]);
    });
  });
});
