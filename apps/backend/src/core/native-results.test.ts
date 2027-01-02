import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  healthQuerySources,
  isChatBlock,
  isNativeResult,
  type ChatBlock,
  type GeneratedView,
  type NativeResult,
  type NativeResultPayload,
  type WorkspaceCommand,
} from '@jarvis/contracts';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import type { GoogleApiClient } from '../google/api-client.js';
import { GoogleApiError } from '../google/api-client.js';
import { createGoogleModule } from '../google/tools.js';
import { readEvents } from '../icloud/events.js';
import { eventKey } from '../icloud/caldav.js';
import { healthShowTool } from '../health/tools/show.js';
import type { HealthQueryService } from '../health/query.js';
import type { BackendModule } from '../modules.js';
import { archiveVoiceWindow, deliverChatWindow } from './chat-blocks.js';
import { coreModule } from './index.js';
import { piDispatchObjectId } from '../auth/pi-credential.js';
import type { ConversationAgent } from './chat-agent.js';
import { createConversationModule } from './conversation.js';
import type { ConversationMessage, ConversationStore } from './conversation-store.js';
import {
  attachVerifiedCalendarIdentity,
  calendarPhoneShownNote,
  NativeResultBuffer,
  nativeResultTurn,
  readVerifiedCalendarIdentity,
  stageVerifiedCalendarEvents,
  withoutRouteNotes,
} from './native-results.js';
import { startWorkPresentation } from './work-presentation.js';
import { bindWindowsTurn, releaseWindowsTurn } from './windows-origin.js';
import { bindPhoneTurn, phoneTurn, releasePhoneTurn } from './phone-origin.js';
import { createConversationStore } from '../database/conversation-store.js';
import { createMemoryConversationStore } from '../voice/parity-memory-store.testkit.js';
import type sql from 'mssql';
import { ToolFailure } from './tool-registry.js';

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const ownerId = config.auth.ownerObjectId;
const taskIdA = 'a'.repeat(64);
const taskVersion1 = '1'.repeat(64);
const taskVersion2 = '2'.repeat(64);

const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

const forecastBlock: ChatBlock = {
  version: 1,
  id: randomUUID(),
  type: 'forecast',
  title: 'Copenhagen · Fri 20 Nov',
  source: { label: 'Open-Meteo', issuedAt: '2026-11-20T08:00:00Z' },
  summary: 'Mostly cloudy, high 9 C.',
  data: { place: 'Copenhagen', date: '2026-11-20', conditions: 'Mostly cloudy', symbol: 'cloudy', highC: 9, lowC: 5 },
};

const htmlAppView: GeneratedView = {
  version: 1,
  title: 'Custom HTML tool',
  renderer: 'html-app',
  data: { artifactId: '11111111-1111-4111-8111-111111111111' },
  source: { id: 'html_generation', status: 'complete', updatedAt: '2026-11-20T08:00:00Z' },
};

function setupChatApp(
  agentTurn: (app: ReturnType<typeof buildApp>, turnMessageId: string) => AsyncGenerator<string>,
  modules: BackendModule[] = [],
  channel: 'chat' | 'voice' = 'chat',
) {
  const messages: ConversationMessage[] = [];
  const savedVoiceWindows: Array<{
    sessionId: string;
    sourceItemId: string;
    text: string;
    block: ChatBlock;
    nativeResult?: NativeResult;
  }> = [];
  const running: { app?: ReturnType<typeof buildApp>; lastDanId?: string } = {};

  const store = {
    getSession: async (id: string) => ({ id, channel, language: 'en', startedAt: new Date(), endedAt: null }),
    getMessageSessionId: async () => '7',
    getHistory: async (input?: { before?: string; limit?: number }) => ({
      messages: (input?.before
        ? messages.filter((message) => Number(message.id) < Number(input.before)).slice(-(input.limit ?? messages.length))
        : messages).map((message) => ({
        ...message,
        channel,
        language: 'en',
        interrupted: false,
        voiceMinutes: null,
        toolCalls: [],
        attachments: [],
      })),
      nextCursor: null,
    }),
    addMessage: async (input: {
      sessionId: string;
      role: 'dan' | 'jarvis';
      text: string;
      model: string | null;
      blocks?: readonly ChatBlock[];
      nativeResults?: readonly NativeResult[];
      replyToTurnId?: string;
    }) => {
      const id = String(messages.length + 1);
      if (input.role === 'dan') running.lastDanId = id;
      const message: ConversationMessage = {
        id,
        sessionId: input.sessionId,
        role: input.role,
        text: input.text,
        model: input.model,
        at: new Date(),
        ...(input.blocks ? { blocks: input.blocks } : {}),
        ...(input.nativeResults ? { nativeResults: input.nativeResults } : {}),
        ...(input.replyToTurnId ? { replyToTurnId: input.replyToTurnId } : {}),
      };
      messages.push(message);
      return message;
    },
    saveVoiceWindow: async (
      sessionId: string,
      sourceItemId: string,
      text: string,
      block: ChatBlock,
      nativeResult?: NativeResult,
    ) => {
      savedVoiceWindows.push({
        sessionId,
        sourceItemId,
        text,
        block,
        ...(nativeResult ? { nativeResult } : {}),
      });
      return { id: String(100 + savedVoiceWindows.length), sessionId, role: 'jarvis' as const, text, model: null, at: new Date(), blocks: [block], ...(nativeResult ? { nativeResults: [nativeResult] } : {}) };
    },
    getDanMessagesAfter: async ({ after }: { after: string }) =>
      messages.filter((message) => message.role === 'dan' && Number(message.id) > Number(after)),
    getDanMessageIdBySourceItemId: async () => null,
    readRecentUserMessages: async () => [],
  } as unknown as ConversationStore;

  const agent: ConversationAgent = {
    stream: () => agentTurn(running.app!, running.lastDanId!),
  };
  const app = buildApp(config, undefined, {
    modules: [coreModule, createConversationModule(), ...modules],
    auth: async (token) => token === 'agent.b.c'
      ? { kind: 'jarvis-agent', objectId: ownerId, tenantId: config.auth.tenantId }
      : { objectId: ownerId, tenantId: config.auth.tenantId, displayName: 'Owner' },
    conversationStore: store,
    toolCallStore: { record: async () => {} },
    usageStore: {
      list: async () => ({
        entries: [{
          id: 'u1',
          source: 'chat',
          role: 'chat',
          model: 'gpt-5',
          metric: 'tokens',
          quantity: 1_000,
          costDkk: 12.34,
          costUsd: 1.82,
          verification: 'verified',
          at: '2026-12-15T08:00:00Z',
        }],
        totalEntries: '1',
      }),
    },
    piAgent: agent,
  });
  running.app = app;
  apps.push(app);

  const runTurn = async (text = 'Run test') => {
    const response = await app.inject({
      method: 'POST',
      url: '/conversation/sessions/7/turns',
      payload: { text },
      headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json' },
    });
    expect(response.statusCode).toBe(200);
    return response.body.split('\n\n').filter(Boolean).map((frame) => ({
      name: /^event: (.*)$/mu.exec(frame)![1]!,
      data: JSON.parse(/^data: (.*)$/mu.exec(frame)![1]!) as Record<string, unknown>,
    }));
  };

  return { app, runTurn, messages, savedVoiceWindows };
}

function calendarToolsModule(client: Parameters<typeof createGoogleModule>[0]): BackendModule {
  const google = createGoogleModule(client, {
    timeZone: 'Europe/Copenhagen',
    now: () => new Date('2026-12-15T07:00:00Z'),
  });
  return {
    id: 'test-google-calendar',
    registerRoutes: async () => {},
    registerServices: google.registerServices,
    tools: google.tools.filter((tool) => tool.name.startsWith('calendar_')),
  };
}

function authHeaders(turnMessageId: string, extra: Record<string, string> = {}) {
  return {
    authorization: 'Bearer agent.b.c',
    'content-type': 'application/json',
    'x-jarvis-message-id': turnMessageId,
    ...extra,
  };
}

describe('server-derived nativeResults (#2588)', () => {
  it('Chat: derives verified task nativeResults (deduping create -> complete) and preserves actionable results on visual failure', async () => {
    const taskModule: BackendModule = {
      id: 'test-tasks',
      registerRoutes: async () => {},
      tools: [
        {
          name: 'vault_task_create',
          description: 'Create fake task',
          inputSchema: { type: 'object', properties: {}, additionalProperties: true },
          execute: async () => ({
            id: taskIdA,
            version: taskVersion1,
            done: false,
            text: 'Buy milk',
            dueDate: '2026-12-15',
            path: 'Tasks.md',
          }),
        },
        {
          name: 'vault_task_complete',
          description: 'Complete fake task',
          inputSchema: { type: 'object', properties: {}, additionalProperties: true },
          execute: async () => ({
            id: taskIdA,
            version: taskVersion2,
            done: true,
            text: 'Buy milk',
            path: 'Tasks.md',
          }),
        },
        {
          name: 'broken_visual',
          description: 'Simulates a visual failure after a real write',
          inputSchema: { type: 'object', properties: {}, additionalProperties: true },
          execute: async () => {
            throw new ToolFailure('Renderer failed');
          },
        },
      ],
    };

    const { app, runTurn, messages } = setupChatApp(async function* (server, turnId) {
      await server.inject({ method: 'POST', url: '/tools/vault_task_create', payload: {}, headers: authHeaders(turnId) });
      await server.inject({ method: 'POST', url: '/tools/vault_task_complete', payload: {}, headers: authHeaders(turnId) });
      const failedVisual = await server.inject({ method: 'POST', url: '/tools/broken_visual', payload: {}, headers: authHeaders(turnId) });
      expect(failedVisual.statusCode).toBe(200);
      expect(failedVisual.json()).toMatchObject({ outcome: 'error' });
      yield 'Created and completed your task.';
    }, [taskModule]);

    const frames = await runTurn('Create and finish Buy milk');
    const doneFrame = frames.find((frame) => frame.name === 'done')!;
    const blocks = doneFrame.data.blocks as ChatBlock[];
    const nativeResults = doneFrame.data.nativeResults as NativeResult[];

    expect(blocks).toHaveLength(1);
    expect(isChatBlock(blocks[0])).toBe(true);
    expect(nativeResults).toEqual([{
      version: 1,
      blockId: blocks[0]!.id,
      kind: 'task',
      taskId: taskIdA,
      taskVersion: taskVersion2,
      done: true,
    }]);

    // History returns the exact same server-derived nativeResults on the Jarvis reply and never on Dan's turn.
    const history = await app.inject({ method: 'GET', url: '/conversation/history', headers: { authorization: 'Bearer a.b.c' } });
    expect(history.statusCode).toBe(200);
    const body = history.json() as { messages: ConversationMessage[] };
    expect(body.messages.find((m) => m.role === 'dan')?.nativeResults).toBeUndefined();
    expect(body.messages.find((m) => m.role === 'jarvis')?.nativeResults).toEqual(nativeResults);
    expect(messages.find((m) => m.role === 'jarvis')?.nativeResults).toEqual(nativeResults);
  });

  it('Chat: derives get_usage cost overview (source: usage only) without hijacking unrelated forecast/html-app/health charts', async () => {
    const { runTurn } = setupChatApp(async function* (server, turnId) {
      // Unrelated specialized blocks already on this turn must stay intact and unlinked.
      server.chatBlocks.add('7', forecastBlock);
      await deliverChatWindow(
        server,
        '7',
        { commandId: randomUUID(), operation: 'create', viewId: 'html-view-1', view: htmlAppView },
        new AbortController().signal,
      );
      await server.inject({
        method: 'POST',
        url: '/tools/get_usage',
        payload: { period: '30d' },
        headers: authHeaders(turnId),
      });
      yield 'Here is your usage overview.';
    });

    const frames = await runTurn('Show my 30 day usage');
    const doneFrame = frames.find((frame) => frame.name === 'done')!;
    const blocks = doneFrame.data.blocks as ChatBlock[];
    const nativeResults = doneFrame.data.nativeResults as NativeResult[];

    // Forecast + html-app preserved untouched, plus one clean usage block linked to cost/usage.
    expect(blocks).toHaveLength(3);
    expect(blocks[0]!.type).toBe('forecast');
    expect(blocks[1]!.type).toBe('view');
    expect('view' in blocks[1]!.data && blocks[1]!.data.view.renderer).toBe('html-app');
    expect(nativeResults).toEqual([{
      version: 1,
      blockId: blocks[2]!.id,
      kind: 'cost',
      source: 'usage',
      period: '30d',
    }]);
  });

  it('Chat: health_show binds training period for workouts only, supports stable updates, and clears on non-workout sources', async () => {
    const fakeHealthQuery = {
      query: vi.fn(async (input: { source: string; startDate?: string; endDate?: string }) => ({
        source: input.source,
        period: {
          startDate: input.startDate ?? '2026-11-01',
          endDate: input.endDate ?? '2026-11-14',
        },
        items: input.source === healthQuerySources.workouts
          ? [{
            id: 'w1',
            date: '2026-11-10',
            activity_type: 'Running',
            started_at: '2026-11-10T07:00:00Z',
            ended_at: '2026-11-10T07:40:00Z',
            duration_seconds: 2400,
            distance_meters: 7500,
            active_energy_kcal: 480,
          }]
          : [{ date: '2026-11-10', metric_name: 'step_count', value: 10_200, unit: 'count' }],
        coverage: { hasMore: false, nextCursor: null },
        freshness: { observedAt: '2026-11-15T12:00:00Z' },
      })),
    } as unknown as HealthQueryService;

    const healthModule: BackendModule = {
      id: 'test-health-show',
      registerRoutes: async () => {},
      tools: [
        healthShowTool(fakeHealthQuery),
      ],
    };

    const { runTurn } = setupChatApp(async function* (server, turnId) {
      // First call shows workouts 1..7 Nov, second call updates the SAME workouts view to 1..14 Nov.
      await server.inject({
        method: 'POST',
        url: '/tools/health_show',
        payload: { source: healthQuerySources.workouts, startDate: '2026-11-01', endDate: '2026-11-07' },
        headers: authHeaders(turnId),
      });
      await server.inject({
        method: 'POST',
        url: '/tools/health_show',
        payload: { source: healthQuerySources.workouts, startDate: '2026-11-01', endDate: '2026-11-14' },
        headers: authHeaders(turnId),
      });
      // Non-workout health source must NOT emit a training nativeResult.
      await server.inject({
        method: 'POST',
        url: '/tools/health_show',
        payload: { source: healthQuerySources.metrics, metric: 'step_count', startDate: '2026-11-01', endDate: '2026-11-14' },
        headers: authHeaders(turnId),
      });
      yield 'Updated your workouts view.';
    }, [healthModule]);

    const frames = await runTurn('Show my workouts');
    const doneFrame = frames.find((frame) => frame.name === 'done')!;
    const blocks = doneFrame.data.blocks as ChatBlock[];
    const nativeResults = doneFrame.data.nativeResults as NativeResult[];

    const workoutBlock = blocks.find((block) => block.windowId?.includes('workouts'));
    expect(workoutBlock).toBeDefined();
    expect(nativeResults).toEqual([{
      version: 1,
      blockId: workoutBlock!.id,
      kind: 'training',
      startDate: '2026-11-01',
      endDate: '2026-11-14',
    }]);
  });

  it('Calendar: verifies Google primary/secondary readOnly, iCloud eventKey, confirmed writes, deletion pruning, and leaves unknown accessRole static', async () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:icloud-uid-1',
      'SUMMARY:Family dinner',
      'DTSTART:20261215T170000Z',
      'DTEND:20261215T190000Z',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const icloudRows = readEvents(
      { file: 'dinner.ics', text: ics, etag: '"e1"' },
      { id: 'cal-family', name: 'Family', readOnly: true, href: '/cal/family/', ctag: undefined },
      'Europe/Copenhagen',
      { from: new Date('2026-12-15T00:00:00Z'), to: new Date('2026-12-16T00:00:00Z') },
      undefined,
      { matches: () => false },
    );
    expect(icloudRows).toHaveLength(1);
    expect(readVerifiedCalendarIdentity(icloudRows[0])).toEqual({
      calendarId: 'cal-family',
      eventId: eventKey('cal-family', 'dinner.ics'),
      readOnly: true,
    });

    // Real Google Calendar tools: primary read (owner -> readOnly: false), secondary read (reader -> readOnly: true),
    // confirmed create + delete, and calendar_find_free_slots (left static).
    let listForbidden = false;
    let createCalls = 0;
    const googleRequests: Array<{ method: string; path: string }> = [];
    const fakeGoogle: GoogleApiClient = {
      isConnected: () => true,
      request: async (_service, path, options) => {
        const method = options?.method ?? 'GET';
        googleRequests.push({ method, path });
        if (path.startsWith('/users/me/calendarList')) {
          if (listForbidden) throw new GoogleApiError('forbidden', 403);
          return {
            items: [
              { id: 'dan@gmail.com', primary: true, accessRole: 'owner' },
              { id: 'family@group.calendar.google.com', accessRole: 'reader', dataOwner: 'dan@gmail.com' },
            ],
          };
        }
        if (method === 'GET' && path.includes('/calendars/primary/events/ev-exact')) {
          return {
            id: 'ev-exact',
            etag: '"et-exact"',
            summary: 'Exact check',
            start: { dateTime: '2026-12-15T10:00:00Z' },
            end: { dateTime: '2026-12-15T11:00:00Z' },
          };
        }
        if (method === 'GET' && path.includes('/calendars/primary/events?')) {
          return {
            accessRole: 'owner',
            items: [{
              id: 'ev-primary',
              etag: '"et-1"',
              summary: 'Dentist',
              start: { dateTime: '2026-12-15T09:00:00Z' },
              end: { dateTime: '2026-12-15T10:00:00Z' },
            }],
          };
        }
        if (method === 'GET' && path.includes('family%40group.calendar.google.com/events?')) {
          return {
            accessRole: 'reader',
            items: [{
              id: 'ev-secondary',
              etag: '"et-2"',
              summary: 'School concert',
              start: { dateTime: '2026-12-15T15:00:00Z' },
              end: { dateTime: '2026-12-15T16:00:00Z' },
            }],
          };
        }
        if (method === 'POST' && path.startsWith('/calendars/primary/events')) {
          createCalls += 1;
          return {
            id: `ev-created-${createCalls}`,
            summary: 'Gym',
            start: { dateTime: '2026-12-15T12:00:00Z' },
            end: { dateTime: '2026-12-15T13:00:00Z' },
          };
        }
        if (method === 'GET' && path.includes('/calendars/primary/events/ev-primary')) {
          return {
            id: 'ev-primary',
            etag: '"et-1"',
            summary: 'Dentist',
            start: { dateTime: '2026-12-15T09:00:00Z' },
            end: { dateTime: '2026-12-15T10:00:00Z' },
          };
        }
        if (method === 'DELETE' && path.includes('/calendars/primary/events/ev-primary')) {
          return {};
        }
        return { items: [] };
      },
    };

    const calendarModule = calendarToolsModule(fakeGoogle);

    // Turn 1: list primary + secondary (verified readOnly), create an event and ask to delete ev-primary (only asked).
    // Turn 2: Dan says yes; list again and confirm the delete -> ev-primary pruned!
    let turnNumber = 0;
    let deleteCode = '';
    const { app, runTurn } = setupChatApp(async function* (server, turnId) {
      turnNumber += 1;
      await server.inject({
        method: 'POST',
        url: '/tools/calendar_list_events',
        payload: { start: '2026-12-15', end: '2026-12-15', present: 'visual' },
        headers: authHeaders(turnId),
      });
      if (turnNumber === 2) {
        const confirmed = await server.inject({
          method: 'POST',
          url: '/tools/calendar_confirm_change',
          payload: { confirmationCode: deleteCode },
          headers: authHeaders(turnId),
        });
        expect(confirmed.json()).toMatchObject({ outcome: 'ok', result: { status: 'completed', deleted: true } });
        yield 'Deleted.';
        return;
      }
      await server.inject({
        method: 'POST',
        url: '/tools/calendar_create_event',
        payload: {
          subject: 'Gym',
          startDateTime: '2026-12-15T13:00:00+01:00',
          endDateTime: '2026-12-15T14:00:00+01:00',
        },
        headers: authHeaders(turnId),
      });
      const asked = await server.inject({
        method: 'POST',
        url: '/tools/calendar_delete_event',
        payload: { eventId: 'ev-primary' },
        headers: authHeaders(turnId),
      });
      expect(asked.json()).toMatchObject({ outcome: 'ok', result: { status: 'awaiting_confirmation' } });
      deleteCode = asked.json().result.confirmationCode as string;
      yield 'Added Gym. Delete Dentist?';
    }, [calendarModule]);

    const frames1 = await runTurn('Check, add Gym, and cancel Dentist');
    const done1 = frames1.find((frame) => frame.name === 'done')!;
    const blocks1 = done1.data.blocks as ChatBlock[];
    const native1 = done1.data.nativeResults as NativeResult[];
    expect(createCalls).toBe(1);
    expect(googleRequests.filter((call) => call.method === 'DELETE')).toHaveLength(0);
    expect(blocks1).toHaveLength(2);
    expect((native1[0] as { events: { eventId: string }[] }).events.map((event) => event.eventId)).toEqual(['ev-primary', 'ev-secondary']);

    const frames2 = await runTurn('Yes');
    const done2 = frames2.find((frame) => frame.name === 'done')!;
    const blocks2 = done2.data.blocks as ChatBlock[];
    expect(googleRequests.filter((call) => call.method === 'DELETE')).toHaveLength(1);
    expect(blocks2).toHaveLength(1);
    expect(done2.data.nativeResults).toEqual([
      {
        version: 1,
        blockId: blocks2[0]!.id,
        kind: 'calendar-schedule',
        timeZone: 'Europe/Copenhagen',
        range: { start: '2026-12-14T23:00:00.000Z', end: '2026-12-15T23:00:00.000Z' },
        complete: true,
        events: [{
          eventId: 'ev-secondary',
          calendarId: 'family@group.calendar.google.com',
          readOnly: true,
          title: 'School concert',
          allDay: false,
          start: '2026-12-15T15:00:00.000Z',
          end: '2026-12-15T16:00:00.000Z',
        }],
      },
    ]);
    expect(native1[1]).toEqual({
      version: 1,
      blockId: blocks1[1]!.id,
      kind: 'calendar',
      events: [{ eventId: 'ev-created-1', calendarId: 'primary', readOnly: false }],
    });
    // Fallback items match exact pruned membership for each displayed block.
    expect('view' in blocks2[0]!.data && blocks2[0]!.data.view.renderer === 'list' && blocks2[0]!.data.view.data.items).toHaveLength(1);
    expect('view' in blocks1[1]!.data && blocks1[1]!.data.view.renderer === 'list' && blocks1[1]!.data.view.data.items).toHaveLength(1);

    // Next: unknown accessRole on single-event lookup (calendarList 403) + free slots -> left static (no nativeResults).
    listForbidden = true;
    const resExact = await app.inject({
      method: 'POST',
      url: '/tools/calendar_list_events',
      payload: { eventId: 'ev-exact' },
      headers: authHeaders('999'),
    });
    expect(resExact.statusCode).toBe(200);
    expect(resExact.json()).toMatchObject({ outcome: 'ok' });

    const resFree = await app.inject({
      method: 'POST',
      url: '/tools/calendar_find_free_slots',
      payload: {
        startDateTime: '2026-12-15T08:00:00+01:00',
        endDateTime: '2026-12-15T18:00:00+01:00',
        durationMinutes: 30,
      },
      headers: authHeaders('999'),
    });
    expect(resFree.statusCode).toBe(200);
    expect(app.nativeResults.finalizeChatReply({ ownerId, turnId: '999', blocks: [] }).nativeResults).toBeUndefined();
  });

  describe('a typed yes deletes only after the server’s own question', () => {
    const question = 'Confirm this delete: Delete "Dentist" (15 December 2026 at 10:00) from Google Calendar. Reply yes to delete it, or no to keep it.';

    type Server = ReturnType<typeof buildApp>;
    function chat(script: (round: number, turn: {
      server: Server; propose: () => Promise<void>; confirm: () => Promise<string>;
    }) => AsyncGenerator<string>) {
      const deletes: Array<string | undefined> = [];
      const calendar = calendarToolsModule({
        request: async (_api: string, path: string, options?: { method?: string; ifMatch?: string }) => {
          if (options?.method === 'DELETE') { deletes.push(options.ifMatch); return {}; }
          if (path.includes('/events/ev-primary')) {
            return { id: 'ev-primary', etag: '"et-1"', summary: 'Dentist',
              start: { dateTime: '2026-12-15T09:00:00Z' }, end: { dateTime: '2026-12-15T10:00:00Z' } };
          }
          return { items: [] };
        },
      });
      let round = 0;
      let code = '';
      const app = setupChatApp(async function* (server, turnId) {
        const call = async (tool: string, payload: Record<string, unknown>) => (await server.inject({
          method: 'POST', url: `/tools/${tool}`, payload, headers: authHeaders(turnId),
        })).json() as { outcome: string; result: { confirmationCode?: string; status?: string } };
        yield* script(++round, {
          server,
          propose: async () => { code = (await call('calendar_delete_event', { eventId: 'ev-primary' })).result.confirmationCode!; },
          confirm: async () => {
            const done = await call('calendar_confirm_change', { confirmationCode: code });
            return done.result.status ?? done.outcome;
          },
        });
      }, [calendar]);
      const send = async (text: string) => {
        const frames = await app.runTurn(text);
        return {
          reply: frames.find((frame) => frame.name === 'done')!.data.text as string,
          streamed: frames.filter((frame) => frame.name === 'delta').map((frame) => frame.data.text).join(''),
        };
      };
      return { send, deletes };
    }

    it.each([
      ['no question from the model', 'Okay.'],
      ['a question about another event', 'Should I delete Standup?'],
      ['an unrelated final question', 'I can remove that. Do you also want a reminder?'],
    ])('ends the reply with the exact delete question after %s', async (_name, words) => {
      const outcomes: string[] = [];
      const { send, deletes } = chat(async function* (round, { propose, confirm }) {
        if (round === 1) { await propose(); yield words; return; }
        outcomes.push(await confirm());
        yield 'Done.';
      });
      const asked = await send('Delete the dentist, and remind me about milk');
      expect(asked.reply).toBe(`${words}\n\n${question}`);
      expect(asked.streamed).toBe(asked.reply);
      expect(deletes).toEqual([]);
      await send('Yes');
      expect(outcomes).toEqual(['completed']);
      expect(deletes).toEqual(['"et-1"']);
    });

    it('refuses a yes typed before the question was shown, then takes the next one', async () => {
      const outcomes: string[] = [];
      const { send, deletes } = chat(async function* (round, { server, propose, confirm }) {
        if (round === 1) {
          await propose();
          const steer = await server.inject({ method: 'POST', url: '/conversation/sessions/7/steer',
            payload: { text: 'Yes' }, headers: { authorization: 'Bearer a.b.c' } });
          expect(steer.statusCode).toBe(202);
          yield 'One moment.';
          return;
        }
        outcomes.push(await confirm());
        yield round === 2 ? 'Not yet.' : 'Done.';
      });
      expect((await send('Delete the dentist')).reply).toBe(`Not yet.\n\n${question}`);
      expect(deletes).toEqual([]);
      await send('Yes');
      expect(outcomes).toEqual(['refused', 'completed']);
      expect(deletes).toEqual(['"et-1"']);
    });

    it('does not take a yes that was refused as busy and sent after the question', async () => {
      const outcomes: string[] = [];
      const { send, deletes } = chat(async function* (round, { server, propose, confirm }) {
        if (round === 1) {
          await propose();
          const busy = await server.inject({ method: 'POST', url: '/conversation/sessions/7/turns',
            payload: { text: 'Yes' }, headers: { authorization: 'Bearer a.b.c' } });
          expect(busy.json()).toMatchObject({ code: 'chat_turn_active' });
          yield 'One moment.';
          return;
        }
        outcomes.push(await confirm());
        yield 'Not yet.';
      });
      await send('Delete the dentist');
      await send('Yes');
      expect(outcomes).toEqual(['refused']);
      expect(deletes).toEqual([]);
    });
  });

  it('Voice: keeps live Phone Voice presentation unchanged, archives verified results on delivery failure, and blocks forged Voice window links', async () => {
    const saved: Array<{ sourceItemId: string; block: ChatBlock; nativeResult?: NativeResult }> = [];
    const commands: WorkspaceCommand[] = [];
    const nativeResults = new NativeResultBuffer();
    const fakeApp = {
      ownerObjectId: ownerId,
      nativeResults,
      jarvisActivityHub: { publish: () => {} },
      nowEventHub: { publish: () => {} },
      workspaceCommands: {
        isConnected: () => true,
        snapshot: () => undefined,
        originatingPhone: () => undefined,
        execute: async (_owner: string, command: WorkspaceCommand) => {
          commands.push(command);
          if (command.operation === 'create') throw new Error('phone disconnected mid-delivery');
        },
      },
      conversationStore: {
        getMessageSessionId: async () => '9',
        saveVoiceWindow: async (
          _owner: string,
          _turnId: string,
          sourceItemId: string,
          block: ChatBlock,
          nativeResult?: NativeResult,
        ) => {
          saved.push({ sourceItemId, block, ...(nativeResult ? { nativeResult } : {}) });
          return true;
        },
      },
    };

    // Stage a verified calendar result for turn-voice-1.
    let calendarResult: ReturnType<NativeResultBuffer['recordToolResult']>['calendarResult'];
    nativeResultTurn.run({ ownerId, turnId: 'turn-voice-1', staged: [], deletedCalendarEvents: [] }, () => {
      stageVerifiedCalendarEvents(
        [{ identity: { eventId: 'ev-v1', calendarId: 'primary', readOnly: false }, item: { title: 'Dentist' } }],
        { title: 'Calendar events', totalDisplayed: 1 },
      );
      const committed = nativeResults.recordToolResult({
        ownerId,
        turnId: 'turn-voice-1',
        toolName: 'calendar_create_event',
        toolInput: {},
        result: { status: 'completed', summary: 'Created Dentist.' },
        staged: nativeResultTurn.getStore()!.staged,
      });
      calendarResult = committed.calendarResult;
    });

    // Phone Voice: live delivery fails, yet verified calendar nativeResult STILL archives to Chat!
    startWorkPresentation(
      'calendar_create_event',
      {},
      { server: fakeApp } as unknown as FastifyRequest,
      'activity-1',
      'turn-voice-1',
      new AbortController().signal,
      'voice',
    ).finish({ status: 'completed', summary: 'Created Dentist.' }, true, calendarResult);

    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(commands.map((c) => c.operation)).toEqual(['create']);
    const calendarArchiveSourceId = saved[0]!.sourceItemId;
    expect(calendarArchiveSourceId).toMatch(/^voice-window:[0-9a-f]{64}$/u);
    expect(saved[0]!.nativeResult).toEqual({
      version: 1,
      blockId: saved[0]!.block.id,
      kind: 'calendar',
      events: [{ eventId: 'ev-v1', calendarId: 'primary', readOnly: false }],
    });

    // Unrelated/forged model Voice window in the same turn must NOT steal the calendar nativeResult!
    await archiveVoiceWindow(
      { app: fakeApp as never, turnId: 'turn-voice-1' },
      'model-random-view',
      {
        version: 1,
        title: 'Model list',
        renderer: 'list',
        data: { items: [{ title: 'Forged' }] },
        source: { id: 'now', status: 'complete', updatedAt: '2026-12-15T08:00:00Z' },
      },
    );
    expect(saved).toHaveLength(2);
    expect(saved[1]!.nativeResult).toBeUndefined();

    // Explicit health_show workouts Voice binding resolves cleanly for the exact view and clears on replacement.
    const workoutsView: GeneratedView = {
      version: 1,
      title: 'Workouts',
      renderer: 'list',
      data: { items: [{ title: 'Run 7 km' }] },
      source: { id: 'now', status: 'complete', updatedAt: '2026-12-15T08:00:00Z' },
    };
    nativeResults.bindWindow(ownerId, 'turn-voice-1', 'health-workouts-1', workoutsView, {
      kind: 'training',
      startDate: '2026-12-01',
      endDate: '2026-12-14',
    });
    await archiveVoiceWindow({ app: fakeApp as never, turnId: 'turn-voice-1' }, 'health-workouts-1', workoutsView);
    expect(saved).toHaveLength(3);
    expect(saved[2]!.nativeResult).toEqual({
      version: 1,
      blockId: saved[2]!.block.id,
      kind: 'training',
      startDate: '2026-12-01',
      endDate: '2026-12-14',
    });

    // Replacing the same Voice window ID with HTML or an unrelated view clears the explicit training binding.
    await archiveVoiceWindow({ app: fakeApp as never, turnId: 'turn-voice-1' }, 'health-workouts-1', htmlAppView);
    expect(saved).toHaveLength(4);
    expect(saved[3]!.nativeResult).toBeUndefined();
    await archiveVoiceWindow({ app: fakeApp as never, turnId: 'turn-voice-1' }, 'health-workouts-1', workoutsView);
    expect(saved).toHaveLength(5);
    expect(saved[4]!.nativeResult).toBeUndefined();

    // Same-turn calendar_delete_event replaces google-${turnId} with a static status (clearing stale nativeResult).
    const deleteCommit = nativeResults.recordToolResult({
      ownerId,
      turnId: 'turn-voice-1',
      toolName: 'calendar_delete_event',
      toolInput: {},
      result: { status: 'completed', detail: 'Deleted.' },
      deletedCalendarEvents: [{ calendarId: 'primary', eventId: 'ev-v1' }],
    });
    startWorkPresentation(
      'calendar_delete_event',
      {},
      { server: fakeApp } as unknown as FastifyRequest,
      'activity-2',
      'turn-voice-1',
      new AbortController().signal,
      'voice',
    ).finish({ status: 'completed', detail: 'Deleted.' }, true, deleteCommit.calendarResult);

    await vi.waitFor(() => expect(saved).toHaveLength(6));
    expect(saved[5]!.sourceItemId).toBe(calendarArchiveSourceId);
    expect(saved[5]!.nativeResult).toBeUndefined();
  });

  it('Security & persistence: blocks forged/cross-owner/cross-turn links, keeps metadata migration-free, and updates stable SQL MERGE rows', async () => {
    const buffer = new NativeResultBuffer();
    buffer.recordToolResult({
      ownerId: 'owner-a',
      turnId: 'turn-1',
      toolName: 'vault_task_create',
      toolInput: {},
      result: { id: taskIdA, version: taskVersion1, done: false, text: 'Secret task' },
    });

    // Cross-owner and cross-turn cannot see owner-a/turn-1.
    expect(buffer.finalizeChatReply({ ownerId: 'owner-b', turnId: 'turn-1', blocks: [] }).nativeResults).toBeUndefined();
    expect(buffer.finalizeChatReply({ ownerId: 'owner-a', turnId: 'turn-2', blocks: [] }).nativeResults).toBeUndefined();

    // Interrupted turn cleanup prevents stale leakage.
    buffer.discardTurn('owner-a', 'turn-1');
    expect(buffer.finalizeChatReply({ ownerId: 'owner-a', turnId: 'turn-1', blocks: [] }).nativeResults).toBeUndefined();

    // Plain model reply with forged JSON claims produces zero nativeResults.
    const { runTurn } = setupChatApp(async function* () {
      yield JSON.stringify({ nativeResults: [{ version: 1, blockId: randomUUID(), kind: 'task', taskId: taskIdA, taskVersion: taskVersion1, done: false }] });
    });
    const frames = await runTurn('Pretend you created a task');
    const done = frames.find((f) => f.name === 'done')!;
    expect(done.data.nativeResults).toBeUndefined();

    // Real SQL conversation store: validates nativeResults on write, rejects orphan/ineligible/user-role nativeResults,
    // reads back verified nativeResults on jarvis rows only, and updates stable MERGE rows without migrations.
    const validBlockId = randomUUID();
    const orphanBlockId = randomUUID();
    const ineligibleBlock: ChatBlock = { ...forecastBlock, id: validBlockId };
    const validViewBlock: ChatBlock = {
      version: 1,
      id: validBlockId,
      type: 'view',
      title: 'Usage overview',
      source: { label: 'Jarvis', issuedAt: '2026-12-15T10:00:00Z' },
      summary: 'Usage',
      data: {
        view: {
          version: 1,
          title: 'Usage overview',
          renderer: 'list',
          data: { items: [{ title: '123 DKK' }] },
          source: { id: 'usage', status: 'complete', updatedAt: '2026-12-15T10:00:00Z' },
        },
      },
    };
    const voiceWindowBlock: Extract<ChatBlock, { type: 'voice-window' }> = {
      version: 1,
      id: validBlockId,
      type: 'voice-window',
      title: 'Workouts',
      source: { label: 'Voice', issuedAt: '2026-12-15T10:00:00Z' },
      summary: 'Workouts',
      data: {
        view: {
          version: 1,
          title: 'Workouts',
          renderer: 'list',
          data: { items: [{ title: 'Run 7 km' }] },
          source: { id: 'now', status: 'complete', updatedAt: '2026-12-15T10:00:00Z' },
        },
      },
    };
    const goodResult: NativeResult = { version: 1, blockId: validBlockId, kind: 'cost', source: 'usage', period: '7d' };
    const orphanResult: NativeResult = { version: 1, blockId: orphanBlockId, kind: 'cost', source: 'usage', period: '30d' };
    expect(isNativeResult(goodResult)).toBe(true);

    const executedSql: Array<{ sql: string; params: Record<string, unknown> }> = [];
    const fakePool = {
      request: () => {
        const params: Record<string, unknown> = {};
        const req = {
          input(name: string, _type: unknown, value: unknown) {
            params[name] = value;
            return req;
          },
          async query(text: string) {
            executedSql.push({ sql: text, params: { ...params } });
            if (text.includes('INSERT INTO dbo.messages')) {
              return {
                recordset: [{
                  id: '42',
                  session_id: String(params.sessionId),
                  role: params.role,
                  text: params.text,
                  model: params.model,
                  at: new Date('2026-12-15T10:00:00Z'),
                  metadata: params.metadata,
                }],
              };
            }
            return { recordset: [{ saved: 1 }], rowsAffected: [1] };
          },
        };
        return req;
      },
    } as unknown as sql.ConnectionPool;

    const sqlStore = createConversationStore(fakePool);

    // Rejects orphaned blockId, ineligible block types (forecast), and nativeResults on Dan messages.
    await expect(sqlStore.addMessage({
      sessionId: '7',
      role: 'jarvis',
      text: 'Usage',
      model: 'gpt',
      blocks: [validViewBlock],
      nativeResults: [orphanResult],
    })).rejects.toThrow('Invalid native results');
    await expect(sqlStore.addMessage({
      sessionId: '7',
      role: 'jarvis',
      text: 'Forecast',
      model: 'gpt',
      blocks: [ineligibleBlock],
      nativeResults: [goodResult],
    })).rejects.toThrow('Invalid native results');
    await expect(sqlStore.addMessage({
      sessionId: '7',
      role: 'dan',
      text: 'Hi',
      model: null,
      blocks: [validViewBlock],
      nativeResults: [goodResult],
    })).rejects.toThrow('Invalid native results');

    // Persists inside existing metadata JSON column (zero schema migration) and reads back cleanly.
    const stored = await sqlStore.addMessage({
      sessionId: '7',
      role: 'jarvis',
      text: 'Usage',
      model: 'gpt',
      blocks: [validViewBlock],
      nativeResults: [goodResult],
    });
    expect(stored?.nativeResults).toEqual([goodResult]);
    expect(JSON.parse(String(executedSql[0]!.params.metadata))).toMatchObject({
      blocks: [validViewBlock],
      nativeResults: [goodResult],
    });

    // SQL MERGE keeps $.nativeResults[0].blockId aligned to preserved $.blocks[0].id and clears stale nativeResults when omitted.
    const trainingResult: NativeResult = {
      version: 1,
      blockId: validBlockId,
      kind: 'training',
      startDate: '2026-12-01',
      endDate: '2026-12-14',
    };
    await sqlStore.saveVoiceWindow!(ownerId, '101', 'voice-window:health-1', voiceWindowBlock, trainingResult);
    const mergeWithResult = executedSql[1]!;
    expect(mergeWithResult.sql).toContain("JSON_VALUE(target.metadata, '$.blocks[0].id')");
    expect(mergeWithResult.sql).toContain('$.nativeResults[0].blockId');
    expect(JSON.parse(String(mergeWithResult.params.metadata))).toMatchObject({
      blocks: [voiceWindowBlock],
      nativeResults: [trainingResult],
    });

    await sqlStore.saveVoiceWindow!(ownerId, '101', 'voice-window:health-1', voiceWindowBlock);
    const mergeCleared = executedSql[2]!;
    expect(mergeCleared.sql).toContain("WHEN JSON_QUERY(@metadata, '$.nativeResults') IS NOT NULL");
    expect(JSON.parse(String(mergeCleared.params.metadata)).nativeResults).toBeUndefined();
  });

  it('Helper invariants: attachVerifiedCalendarIdentity stays non-enumerable so JSON tool payloads remain unchanged', () => {
    const event = { id: 'ev-1', summary: 'Lunch' };
    attachVerifiedCalendarIdentity(event, { eventId: 'ev-1', calendarId: 'primary', readOnly: false });
    expect(Object.keys(event)).toEqual(['id', 'summary']);
    expect(JSON.stringify(event)).toBe('{"id":"ev-1","summary":"Lunch"}');
    expect(readVerifiedCalendarIdentity(event)).toEqual({ eventId: 'ev-1', calendarId: 'primary', readOnly: false });
    const payload: NativeResultPayload = { kind: 'training', startDate: '2026-12-01', endDate: '2026-12-07' };
    expect(payload.kind).toBe('training');
  });

  it('Deterministic identity: never attaches to wrong same-renderer model cards and clears explicit training bindings on replacement', async () => {
    const fakeHealthQuery = {
      query: vi.fn(async (input: { source: string; startDate?: string; endDate?: string }) => ({
        source: input.source,
        period: { startDate: input.startDate ?? '2026-11-01', endDate: input.endDate ?? '2026-11-07' },
        items: [{
          id: 'w1',
          date: '2026-11-05',
          activity_type: 'Running',
          started_at: '2026-11-05T07:00:00Z',
          ended_at: '2026-11-05T07:30:00Z',
          duration_seconds: 1800,
          distance_meters: 5000,
          active_energy_kcal: 320,
        }],
        coverage: { hasMore: false, nextCursor: null },
        freshness: { observedAt: '2026-11-08T12:00:00Z' },
      })),
    } as unknown as HealthQueryService;

    const testModule: BackendModule = {
      id: 'test-identity-binding',
      registerRoutes: async () => {},
      tools: [
        {
          name: 'vault_task_create',
          description: 'Create fake task A',
          inputSchema: { type: 'object', properties: {}, additionalProperties: true },
          execute: async () => ({ id: taskIdA, version: taskVersion1, done: false, text: 'Task A' }),
        },
        healthShowTool(fakeHealthQuery),
      ],
    };

    const modelTaskCardB: ChatBlock = {
      version: 1,
      id: randomUUID(),
      type: 'view',
      title: 'Task B (unrelated model card)',
      source: { label: 'Vault tasks', issuedAt: '2026-12-15T08:00:00Z' },
      summary: 'Unrelated task B',
      data: {
        view: {
          version: 1,
          title: 'Task B',
          renderer: 'task-card',
          data: { id: 'b'.repeat(64), title: 'Task B', state: 'Open' },
          source: { id: 'now', status: 'complete', updatedAt: '2026-12-15T08:00:00Z' },
        },
      },
    };
    const modelGenericList: ChatBlock = {
      version: 1,
      id: randomUUID(),
      type: 'view',
      title: 'Random list',
      source: { label: 'Calendar', issuedAt: '2026-12-15T08:00:00Z' },
      summary: 'Model list',
      data: {
        view: {
          version: 1,
          title: 'Random list',
          renderer: 'list',
          data: { items: [{ title: 'Unrelated item' }] },
          source: { id: 'now', status: 'complete', updatedAt: '2026-12-15T08:00:00Z' },
        },
      },
    };
    const modelCostDetail: ChatBlock = {
      version: 1,
      id: randomUUID(),
      type: 'view',
      title: 'Usage · Last 30 days',
      source: { label: 'Jarvis usage', issuedAt: '2026-12-15T08:00:00Z' },
      summary: 'Model detail',
      data: {
        view: {
          version: 1,
          title: 'Usage · Last 30 days',
          renderer: 'detail',
          data: { fields: [{ label: 'Note', value: 'Model authored' }] },
          source: { id: 'usage', status: 'complete', updatedAt: '2026-12-15T08:00:00Z' },
        },
      },
    };
    const modelStatus: ChatBlock = {
      version: 1,
      id: randomUUID(),
      type: 'view',
      title: 'Status',
      source: { label: 'Jarvis', issuedAt: '2026-12-15T08:00:00Z' },
      summary: 'Status',
      data: {
        view: {
          version: 1,
          title: 'Status',
          renderer: 'status',
          data: { label: 'Model status', state: 'ok' },
          source: { id: 'now', status: 'complete', updatedAt: '2026-12-15T08:00:00Z' },
        },
      },
    };

    const { runTurn } = setupChatApp(async function* (server, turnId) {
      server.chatBlocks.add('7', modelTaskCardB);
      server.chatBlocks.add('7', modelGenericList);
      server.chatBlocks.add('7', modelCostDetail);
      server.chatBlocks.add('7', modelStatus);
      await server.inject({ method: 'POST', url: '/tools/vault_task_create', payload: {}, headers: authHeaders(turnId) });
      await server.inject({ method: 'POST', url: '/tools/get_usage', payload: { period: '30d' }, headers: authHeaders(turnId) });
      await server.inject({
        method: 'POST',
        url: '/tools/health_show',
        payload: { source: healthQuerySources.workouts, startDate: '2026-11-01', endDate: '2026-11-07' },
        headers: authHeaders(turnId),
      });
      yield 'Done.';
    }, [testModule]);

    const frames = await runTurn('Create Task A, show usage and workouts');
    const done = frames.find((f) => f.name === 'done')!;
    const blocks = done.data.blocks as ChatBlock[];
    const nativeResults = done.data.nativeResults as NativeResult[];

    // None of the model-authored blocks (even matching renderer/title/source!) receives a nativeResult.
    const modelIds = new Set([modelTaskCardB.id, modelGenericList.id, modelCostDetail.id, modelStatus.id]);
    for (const entry of nativeResults) {
      expect(modelIds.has(entry.blockId)).toBe(false);
    }
    // 4 untouched model blocks + 1 proven health_show view (bound once, not duplicated) + 2 server fallbacks (task A + cost).
    expect(blocks).toHaveLength(7);
    expect(nativeResults).toHaveLength(3);
    expect(nativeResults.map((r) => r.kind).sort()).toEqual(['cost', 'task', 'training']);
    const workoutBlocks = blocks.filter((b) => b.windowId?.includes('workouts'));
    expect(workoutBlocks).toHaveLength(1);
    expect(nativeResults.find((r) => r.kind === 'training')?.blockId).toBe(workoutBlocks[0]!.id);

    // Explicit training binding MUST NOT survive replacement on the same windowId/UUID (html-app, image, or unrelated list).
    const replacementViews: GeneratedView[] = [
      htmlAppView,
      {
        version: 1,
        title: 'Generated image',
        renderer: 'image',
        data: { src: 'https://example.com/chart.png', alt: 'Chart' },
        source: { id: 'image_generation', status: 'complete', updatedAt: '2026-11-08T12:00:00Z' },
      },
      {
        version: 1,
        title: 'Unrelated list',
        renderer: 'list',
        data: { items: [{ title: 'Something else' }] },
        source: { id: 'now', status: 'complete', updatedAt: '2026-11-08T12:00:00Z' },
      },
    ];
    for (const replacement of replacementViews) {
      const replacementApp = setupChatApp(async function* (server, turnId) {
        const shown = await server.inject({
          method: 'POST',
          url: '/tools/health_show',
          payload: { source: healthQuerySources.workouts, startDate: '2026-11-01', endDate: '2026-11-07' },
          headers: authHeaders(turnId),
        });
        const shownViewId = (shown.json() as { result: { view: { viewId: string } } }).result.view.viewId;
        const targetId = replacement.renderer === 'image' ? 'image-11111111-1111-4111-8111-111111111111' : shownViewId;
        if (targetId === shownViewId) {
          await deliverChatWindow(
            server,
            '7',
            { commandId: randomUUID(), operation: 'update', viewId: shownViewId, view: replacement },
            new AbortController().signal,
          );
        } else {
          // Simulate replacing the same windowId directly with an imageArtifactId block.
          server.chatBlocks.add('7', {
            version: 1,
            id: randomUUID(),
            type: 'view',
            windowId: shownViewId,
            title: 'Image artifact',
            summary: 'Image artifact',
            source: { label: 'Jarvis', issuedAt: '2026-11-08T12:00:00Z' },
            data: { imageArtifactId: '11111111-1111-4111-8111-111111111111' },
          });
        }
        yield 'Replaced view.';
      }, [testModule]);
      const replacedFrames = await replacementApp.runTurn('Show then replace workouts view');
      const replacedDone = replacedFrames.find((f) => f.name === 'done')!;
      expect(replacedDone.data.nativeResults).toBeUndefined();
    }
  });

  it.each(['failed', 'unverified'])('preserves partial Calendar evidence after pruning and archive (%s)', async status => {
    const nativeResults = new NativeResultBuffer();
    const turnId = '401';
    const title = '2 of 3 calendar events confirmed. 1 ' + status + '.';
    const reason = status === 'unverified' ? 'Check Google Calendar before retrying.' : 'Only confirmed events are shown.';
    const identity = { eventId: 'ev-a', calendarId: 'primary', readOnly: false };
    const result = nativeResultTurn.run({ ownerId, turnId, staged: [], deletedCalendarEvents: [] }, () => {
      stageVerifiedCalendarEvents([
        { identity, item: { title: 'Training' } },
        { identity: { ...identity, eventId: 'ev-b' }, item: { title: 'Reading' } },
      ], { title, totalDisplayed: 2, incompleteReason: reason });
      return nativeResults.recordToolResult({
        ownerId, turnId, toolName: 'calendar_create_events', toolInput: {}, result: {
          status: 'partial', items: [{ status: 'completed' }, { status: 'completed' }, { status }],
        },
        staged: nativeResultTurn.getStore()!.staged,
      }).calendarResult!;
    });
    const partial = { status: 'partial', reason };
    expect(result).toMatchObject({ exactIndexAlignment: true, incompleteReason: reason, fallbackView: { title, source: partial } });
    const saveVoiceWindow = vi.fn(async () => true);
    const app = { ownerObjectId: ownerId, conversationStore: { saveVoiceWindow }, nowEventHub: { publish: () => {} } };
    await archiveVoiceWindow({ app: app as never, turnId }, 'google-401', result.fallbackView, result.payload);
    expect(saveVoiceWindow).toHaveBeenCalledWith(ownerId, turnId, expect.stringMatching(/^voice-window:/u),
      expect.objectContaining({ title, summary: 'Training, Reading', source: expect.objectContaining(partial) }),
      expect.objectContaining({ kind: 'calendar', events: result.payload.events }));
    nativeResults.recordToolResult({
      ownerId, turnId, toolName: 'calendar_delete_event', toolInput: {}, result: {},
      deletedCalendarEvents: [{ calendarId: 'primary', eventId: 'ev-b' }],
    });
    const reply = nativeResults.finalizeChatReply({ ownerId, turnId, blocks: [] });
    expect(reply.blocks).toMatchObject([{ title, source: partial, data: { view: {
      source: partial, data: { items: [{ title: 'Training' }] },
    } } }]);
    expect(reply.blocks[0]!.summary).toBe('Confirmed events include Training');
    expect(reply.nativeResults).toMatchObject([{ blockId: reply.blocks[0]!.id, events: [identity] }]);
  });

  describe('one visual per result, whoever produced it', () => {
    const taskCardFor = (id: string): ChatBlock => ({
      version: 1, id: randomUUID(), type: 'view', title: 'Task', source: { label: 'Vault tasks', issuedAt: '2026-12-15T08:00:00Z' }, summary: 'A task',
      data: { view: { version: 1, title: 'Task', renderer: 'task-card', data: { id, title: 'Task A', state: 'Open' },
        source: { id: 'now', status: 'complete', updatedAt: '2026-12-15T08:00:00Z' } } },
    });
    const modelChart: ChatBlock = {
      version: 1, id: randomUUID(), type: 'chart', title: 'Usage by day', source: { label: 'Jarvis usage', status: 'complete' }, summary: 'Usage rose.',
      data: { xLabel: 'Day', panels: [{ title: 'DKK', unit: 'DKK', kind: 'bar', series: [{ name: 'Cost', points: [{ x: 'Mon', y: 1 }, { x: 'Tue', y: 2 }] }] }] },
    };
    const taskModule: BackendModule = {
      id: 'test-visual-dedupe', registerRoutes: async () => {},
      tools: [{ name: 'vault_task_create', description: 'Create fake task A', inputSchema: { type: 'object', properties: {}, additionalProperties: true },
        execute: async () => ({ id: taskIdA, version: taskVersion1, done: false, text: 'Task A' }) }],
    };
    const createTaskAndUsageWith = (calls: (server: ReturnType<typeof buildApp>, turnId: string) => Promise<void>) => setupChatApp(async function* (server, turnId) {
      await calls(server, turnId);
      yield 'Done.';
    }, [taskModule]);
    const createTaskAndUsage = (blocks: ChatBlock[]) => createTaskAndUsageWith(async (server, turnId) => {
      for (const block of blocks) server.chatBlocks.add('7', block);
      await server.inject({ method: 'POST', url: '/tools/vault_task_create', payload: {}, headers: authHeaders(turnId) });
      await server.inject({ method: 'POST', url: '/tools/get_usage', payload: { period: '7d' }, headers: authHeaders(turnId) });
    });

    it('drops a model task card for a task Jarvis already staged, and keeps one for another task', async () => {
      const own = taskCardFor(taskIdA);
      const other = taskCardFor('b'.repeat(64));
      const frames = await createTaskAndUsage([own, other]).runTurn('Create task A and show usage');
      const blocks = frames.find((f) => f.name === 'done')!.data.blocks as ChatBlock[];
      expect(blocks.map((block) => block.id)).toContain(other.id);
      expect(blocks.map((block) => block.id)).not.toContain(own.id);
      const results = frames.find((f) => f.name === 'done')!.data.nativeResults as NativeResult[];
      expect(results.filter((result) => result.kind === 'task')).toHaveLength(1);
    });

    it('tells the turn a read\'s own visual is the answer, but never a task card that comes from a write', async () => {
      let usage: Record<string, unknown> = {};
      let created: Record<string, unknown> = {};
      await createTaskAndUsageWith(async (server, turnId) => {
        created = (await server.inject({ method: 'POST', url: '/tools/vault_task_create', payload: {}, headers: authHeaders(turnId) })).json();
        usage = (await server.inject({ method: 'POST', url: '/tools/get_usage', payload: { period: '7d' }, headers: authHeaders(turnId) })).json();
      }).runTurn('Create task A and show usage');
      expect(usage).toMatchObject({ outcome: 'ok', visual: true, confirmation: expect.stringContaining('already shows the result') });
      expect(created.visual).toBeUndefined();
      expect(String(created.confirmation)).not.toContain('already shows the result');
    });

    it('shows the chart the model drew instead of a second usage card, and the staged usage card alone when there is no chart', async () => {
      const withChart = await createTaskAndUsage([modelChart]).runTurn('Show my usage as a chart');
      const chartDone = withChart.find((f) => f.name === 'done')!.data;
      expect((chartDone.nativeResults as NativeResult[]).map((result) => result.kind)).not.toContain('cost');
      expect((chartDone.blocks as ChatBlock[]).filter((block) => block.type === 'chart')).toHaveLength(1);

      const without = await createTaskAndUsage([]).runTurn('Show my usage');
      expect((without.find((f) => f.name === 'done')!.data.nativeResults as NativeResult[]).map((result) => result.kind)).toContain('cost');
    });
    it('keeps a bespoke app next to a verified result\'s own visual, since an app is no repeat of it', async () => {
      const artifactId = randomUUID();
      const app: ChatBlock = {
        version: 1, id: randomUUID(), type: 'view', windowId: `html-${artifactId.replaceAll('-', '')}`, title: 'Cost explorer', summary: 'Cost explorer',
        source: { label: 'Jarvis', issuedAt: '2026-12-15T08:00:00Z' }, artifactVersion: 1,
        data: { view: { version: 1, title: 'Cost explorer', renderer: 'html-app', data: { artifactId },
          source: { id: 'html_generation', status: 'complete', updatedAt: '2026-12-15T08:00:00Z' } } },
      };
      const frames = await createTaskAndUsage([app]).runTurn('Show my usage as something I can explore');
      const done = frames.find((f) => f.name === 'done')!.data;
      expect((done.blocks as ChatBlock[]).map((block) => block.id)).toContain(app.id);
      expect((done.nativeResults as NativeResult[]).map((result) => result.kind)).toContain('cost');
    });
  });

  it('Calendar exact membership: separates A then B in Chat & Voice, never downgrades readOnly, and stays static on >50', async () => {
    const buffer = new NativeResultBuffer();

    // 1. Two result sets A then B in the same Chat turn stay separate with exact membership,
    //    and conflicting readOnly (true in A, false in B — and false in A, true in B) never downgrades.
    let calA: ReturnType<NativeResultBuffer['recordToolResult']>['calendarResult'];
    let calB: ReturnType<NativeResultBuffer['recordToolResult']>['calendarResult'];
    nativeResultTurn.run({ ownerId, turnId: 'turn-ab', staged: [], deletedCalendarEvents: [] }, () => {
      stageVerifiedCalendarEvents([
        { identity: { eventId: 'ev-a1', calendarId: 'primary', readOnly: true }, item: { title: 'Event A1' } },
        { identity: { eventId: 'ev-shared', calendarId: 'primary', readOnly: false }, item: { title: 'Shared' } },
      ], { title: 'Calendar A', totalDisplayed: 2 });
      calA = buffer.recordToolResult({
        ownerId,
        turnId: 'turn-ab',
        toolName: 'calendar_list_events',
        toolInput: {},
        result: { events: [] },
        staged: nativeResultTurn.getStore()!.staged,
      }).calendarResult;
    });
    nativeResultTurn.run({ ownerId, turnId: 'turn-ab', staged: [], deletedCalendarEvents: [] }, () => {
      stageVerifiedCalendarEvents([
        { identity: { eventId: 'ev-a1', calendarId: 'primary', readOnly: false }, item: { title: 'Event A1' } },
        { identity: { eventId: 'ev-shared', calendarId: 'primary', readOnly: true }, item: { title: 'Shared' } },
        { identity: { eventId: 'ev-b1', calendarId: 'primary', readOnly: false }, item: { title: 'Event B1' } },
      ], { title: 'Calendar B', totalDisplayed: 3 });
      calB = buffer.recordToolResult({
        ownerId,
        turnId: 'turn-ab',
        toolName: 'calendar_list_events',
        toolInput: {},
        result: { events: [] },
        staged: nativeResultTurn.getStore()!.staged,
      }).calendarResult;
    });

    const finalized = buffer.finalizeChatReply({ ownerId, turnId: 'turn-ab', blocks: [] });
    expect(finalized.blocks).toHaveLength(2);
    expect(finalized.nativeResults).toEqual([
      {
        version: 1,
        blockId: finalized.blocks[0]!.id,
        kind: 'calendar',
        events: [
          { eventId: 'ev-a1', calendarId: 'primary', readOnly: true },
          { eventId: 'ev-shared', calendarId: 'primary', readOnly: true },
        ],
      },
      {
        version: 1,
        blockId: finalized.blocks[1]!.id,
        kind: 'calendar',
        events: [
          { eventId: 'ev-a1', calendarId: 'primary', readOnly: true },
          { eventId: 'ev-shared', calendarId: 'primary', readOnly: true },
          { eventId: 'ev-b1', calendarId: 'primary', readOnly: false },
        ],
      },
    ]);
    // Voice: Call 1 archives A only; Call 2 archives B ONLY (never A+B!) and preserves upgraded readOnly.
    expect(calA?.payload.events).toHaveLength(2);
    expect(calB?.payload.events).toEqual([
      { eventId: 'ev-a1', calendarId: 'primary', readOnly: true },
      { eventId: 'ev-shared', calendarId: 'primary', readOnly: true },
      { eventId: 'ev-b1', calendarId: 'primary', readOnly: false },
    ]);

    // 2. >50 displayed events: left static in Chat (no silent truncation mismatch)
    let over50Result: ReturnType<NativeResultBuffer['recordToolResult']>['calendarResult'];
    nativeResultTurn.run({ ownerId, turnId: 'turn-over-50', staged: [], deletedCalendarEvents: [] }, () => {
      stageVerifiedCalendarEvents(
        Array.from({ length: 55 }, (_, i) => ({
          identity: { eventId: `ev-${i + 1}`, calendarId: 'primary', readOnly: false },
          item: { title: `Event ${i + 1}` },
        })),
        { title: 'Too many events', totalDisplayed: 55 },
      );
      over50Result = buffer.recordToolResult({
        ownerId,
        turnId: 'turn-over-50',
        toolName: 'calendar_list_events',
        toolInput: {},
        result: { events: [] },
        staged: nativeResultTurn.getStore()!.staged,
      }).calendarResult;
    });
    expect(over50Result).toBeUndefined();
    expect(buffer.finalizeChatReply({ ownerId, turnId: 'turn-over-50', blocks: [] }).nativeResults).toBeUndefined();
  });

  // The list Dan reads names an all-day entry's last day; Google keeps its exclusive end and the link keeps its identity.
  it.each([
    ['2026-12-17', '2026-12-16 (all day)'],
    ['2026-12-18', '2026-12-16 – 2026-12-17 (all day)'],
  ])('saves a created all-day entry ending %s by its last day in the Chat reply and Voice window', async (endDate, shown) => {
    const posted: unknown[] = [];
    const calendar = calendarToolsModule({
      isConnected: () => true,
      request: async (_service, _path, options) => {
        if (options?.method !== 'POST') return { items: [] };
        posted.push(options.body);
        return { id: 'ev-stay', summary: 'Conference', start: { date: '2026-12-16' }, end: { date: endDate } };
      },
    });
    const { runTurn, savedVoiceWindows } = setupChatApp(async function* (server, turnId) {
      await server.inject({ method: 'POST', url: '/tools/calendar_create_event', headers: authHeaders(turnId, { 'x-jarvis-voice-item-id': 'item-1' }),
        payload: { subject: 'Conference', startDate: '2026-12-16', endDate } });
      yield 'Added it.';
    }, [calendar]);
    const done = (await runTurn('Add the conference')).find((frame) => frame.name === 'done')!;
    const [block] = done.data.blocks as ChatBlock[];
    const link = { kind: 'calendar', events: [{ eventId: 'ev-stay', calendarId: 'primary', readOnly: false }] };
    expect(posted).toMatchObject([{ start: { date: '2026-12-16' }, end: { date: endDate } }]);
    expect(block).toMatchObject({ summary: `Conference (${shown})`, data: { view: { data: { items: [{ title: 'Conference', description: shown }] } } } });
    expect(done.data.nativeResults).toMatchObject([link]);
    await vi.waitFor(() => expect(savedVoiceWindows).toHaveLength(1));
    expect(savedVoiceWindows[0]).toMatchObject({ block: { data: { view: { data: { items: [{ description: shown }] } } } }, nativeResult: link });
  });

  describe('calendar visual for a show-me read', () => {
    const week = { start: '2026-12-14', end: '2026-12-20' };
    const googleWith = (items: unknown[], extra: Record<string, unknown> = {}): BackendModule => {
      const client: GoogleApiClient = {
        isConnected: () => true,
        request: async (_service, path) => {
          if (path.startsWith('/users/me/calendarList')) {
            return { items: [{ id: 'dan@gmail.com', primary: true, accessRole: 'owner' }] };
          }
          if (path.includes('/calendars/primary/events?')) return { accessRole: 'owner', items, ...extra };
          return { items: [] };
        },
      };
      return {
        id: 'test-week-calendar',
        registerRoutes: async () => {},
        tools: createGoogleModule(client, {
          timeZone: 'Europe/Copenhagen',
          now: () => new Date('2026-12-14T07:00:00Z'),
        }).tools.filter((tool) => tool.name.startsWith('calendar_')),
      };
    };
    const weekItems = [
      { id: 'ev-sync', etag: '"1"', summary: 'Team sync', location: 'Room 4',
        start: { dateTime: '2026-12-15T09:00:00+01:00' }, end: { dateTime: '2026-12-15T10:00:00+01:00' } },
      { id: 'ev-offsite', etag: '"2"', summary: 'Offsite',
        start: { date: '2026-12-16' }, end: { date: '2026-12-18' } },
    ];
    const modelList = (title: string, items: string[]): ChatBlock => ({
      version: 1,
      id: randomUUID(),
      type: 'view',
      title,
      source: { label: 'Jarvis', issuedAt: '2026-12-14T08:00:00Z' },
      data: {
        view: {
          version: 1,
          title,
          renderer: 'list',
          data: { items: items.map((item) => ({ title: item })) },
          source: { id: 'now', status: 'complete', updatedAt: '2026-12-14T08:00:00Z' },
        },
      },
    });

    it('Chat: attaches exactly one calendar-schedule, drops a model-authored repeat of it and keeps unrelated blocks', async () => {
      let presentation: unknown;
      const { runTurn } = setupChatApp(async function* (server, turnId) {
        const read = await server.inject({
          method: 'POST',
          url: '/tools/calendar_list_events',
          payload: { ...week, present: 'visual' },
          headers: authHeaders(turnId),
        });
        presentation = read.json().result.presentation;
        server.chatBlocks.add('7', modelList('Next week', ['Team sync', 'Offsite']));
        server.chatBlocks.add('7', modelList('Open tasks', ['Pay electricity bill']));
        yield 'Tuesday is the busy day.';
      }, [googleWith(weekItems)]);

      const done = (await runTurn('Show me my calendar for the next week.')).find((frame) => frame.name === 'done')!;
      const blocks = done.data.blocks as ChatBlock[];
      const results = done.data.nativeResults as NativeResult[];
      expect(presentation).toEqual(expect.stringContaining('attached'));
      expect(blocks.map((block) => block.title)).toEqual(['Open tasks', 'Calendar events']);
      expect(results).toEqual([{
        version: 1,
        blockId: blocks[1]!.id,
        kind: 'calendar-schedule',
        timeZone: 'Europe/Copenhagen',
        range: { start: '2026-12-13T23:00:00.000Z', end: '2026-12-20T23:00:00.000Z' },
        complete: true,
        events: [
          { eventId: 'ev-sync', calendarId: 'primary', readOnly: false, title: 'Team sync', allDay: false,
            start: '2026-12-15T08:00:00.000Z', end: '2026-12-15T09:00:00.000Z', location: 'Room 4' },
          { eventId: 'ev-offsite', calendarId: 'primary', readOnly: false, title: 'Offsite', allDay: true,
            start: '2026-12-16', end: '2026-12-18' },
        ],
      }]);
      expect(isNativeResult(results[0], blocks[1])).toBe(true);
    });

    it('Chat: plain calendar reads stay text with no block, no native result and no presentation note', async () => {
      const results: Record<string, unknown>[] = [];
      const { runTurn } = setupChatApp(async function* (server, turnId) {
        for (const [tool, payload] of [
          ['calendar_list_events', week],
          ['calendar_list_events', { eventId: 'ev-sync' }],
          ['calendar_today_agenda', {}],
          ['calendar_next_event', {}],
        ] as const) {
          const read = await server.inject({ method: 'POST', url: `/tools/${tool}`, payload, headers: authHeaders(turnId) });
          expect(read.statusCode).toBe(200);
          results.push(read.json().result);
        }
        yield 'Your next meeting is the team sync at 10:00.';
      }, [googleWith(weekItems)]);

      const done = (await runTurn('When is my next meeting?')).find((frame) => frame.name === 'done')!;
      expect(done.data.blocks ?? []).toEqual([]);
      expect(done.data.nativeResults).toBeUndefined();
      expect(results.every((result) => result.presentation === undefined)).toBe(true);
    });

    it('Chat: stages no visual without events and marks a cut-off week incomplete', async () => {
      const { runTurn: emptyTurn } = setupChatApp(async function* (server, turnId) {
        const read = await server.inject({
          method: 'POST', url: '/tools/calendar_list_events', payload: { ...week, present: 'visual' }, headers: authHeaders(turnId),
        });
        expect(read.json().result.presentation).toBeUndefined();
        yield 'Nothing is scheduled.';
      }, [googleWith([])]);
      const emptyDone = (await emptyTurn('Show my week')).find((frame) => frame.name === 'done')!;
      expect(emptyDone.data.blocks ?? []).toEqual([]);
      expect(emptyDone.data.nativeResults).toBeUndefined();

      const { runTurn: cutTurn } = setupChatApp(async function* (server, turnId) {
        await server.inject({
          method: 'POST',
          url: '/tools/calendar_list_events',
          payload: { ...week, maxResults: 1, present: 'visual' },
          headers: authHeaders(turnId),
        });
        yield 'More follows.';
      }, [googleWith(weekItems)]);
      const cutDone = (await cutTurn('Show my week')).find((frame) => frame.name === 'done')!;
      expect(cutDone.data.nativeResults).toMatchObject([{ kind: 'calendar-schedule', complete: false, events: [{ eventId: 'ev-sync' }] }]);
    });

    it('Show → open exact event → return: each schedule reference opens its own event and history still returns the one schedule', async () => {
      const items = [
        ...weekItems,
        { id: 'lesson_20261215T120000Z', etag: '"3"', summary: 'Lesson', recurringEventId: 'lesson',
          start: { dateTime: '2026-12-15T13:00:00+01:00' }, end: { dateTime: '2026-12-15T14:00:00+01:00' } },
      ];
      const client: GoogleApiClient = {
        isConnected: () => true,
        request: async (_service, path) => {
          if (path.startsWith('/users/me/calendarList')) return { items: [{ id: 'dan@gmail.com', primary: true, accessRole: 'owner' }] };
          if (path.includes('/calendars/primary/events?')) return { accessRole: 'owner', items };
          const single = items.find((item) => path.endsWith(`/calendars/primary/events/${item.id}`));
          if (single) return single;
          return { items: [] };
        },
      };
      const real = createGoogleModule(client, { timeZone: 'Europe/Copenhagen', now: () => new Date('2026-12-14T07:00:00Z') });
      const { app, runTurn } = setupChatApp(async function* (server, turnId) {
        await server.inject({
          method: 'POST', url: '/tools/calendar_list_events', payload: { ...week, present: 'visual' }, headers: authHeaders(turnId),
        });
        yield 'Tuesday is the busy day.';
      }, [{ id: 'test-week-routes', tools: real.tools.filter((tool) => tool.name.startsWith('calendar_')), registerRoutes: real.registerRoutes }]);

      const done = (await runTurn('Show me my calendar for the next week.')).find((frame) => frame.name === 'done')!;
      const results = done.data.nativeResults as Extract<NativeResult, { kind: 'calendar-schedule' }>[];
      expect(results).toHaveLength(1);
      expect(results[0]!.events.map((event) => event.eventId)).toEqual(['ev-sync', 'lesson_20261215T120000Z', 'ev-offsite']);
      expect(done.data.blocks).toHaveLength(1);

      const headers = { authorization: 'Bearer a.b.c' };
      for (const reference of results[0]!.events) {
        const detail = await app.inject({
          method: 'GET',
          url: `/calendar/events/${reference.eventId}?calendarId=${encodeURIComponent(reference.calendarId)}`,
          headers,
        });
        expect(detail.statusCode, reference.eventId).toBe(200);
        const { event } = detail.json() as { event: { id: string; subject: string; allDay: boolean; start: string; end: string } };
        // The exact event, not a lookalike: same identity, title, all-day flag and (exclusive) time span as the schedule shows.
        expect({ id: event.id, subject: event.subject, allDay: event.allDay, start: event.start, end: event.end }).toEqual({
          id: reference.eventId, subject: reference.title, allDay: reference.allDay, start: reference.start, end: reference.end,
        });
      }

      // An iCloud reference passes the detail route's schema, so it is not refused as malformed (the CalDAV read itself is not exercised).
      const iCloud = await app.inject({ method: 'GET', url: '/calendar/events/icloud_AAAAAAAAAAAAAAAA__file1?calendarId=icloud%3AAAAAAAAAAAAAAAAA', headers });
      expect(iCloud.statusCode, iCloud.body).not.toBe(400);

      // Opening events changes nothing: the reply still has the one schedule, once.
      const history = await app.inject({ method: 'GET', url: '/conversation/history', headers });
      const reply = (history.json() as { messages: ConversationMessage[] }).messages.find((message) => message.role === 'jarvis')!;
      expect(reply.nativeResults).toEqual(results);
      expect(reply.blocks).toHaveLength(1);
    });

    it('Chat: the schedule survives a reply already at the 8-block limit, and nothing else is dropped while there is room', async () => {
      const filler = (count: number) => Array.from({ length: count }, (_, index) => modelList(`Note ${index + 1}`, [`Unrelated item ${index + 1}`]));

      const full = setupChatApp(async function* (server, turnId) {
        for (const block of filler(8)) expect(server.chatBlocks.add('7', block)).toBe(true);
        await server.inject({
          method: 'POST', url: '/tools/calendar_list_events', payload: { ...week, present: 'visual' }, headers: authHeaders(turnId),
        });
        yield 'Here is the week.';
      }, [googleWith(weekItems)]);
      const fullDone = (await full.runTurn('Show me my calendar for the next week.')).find((frame) => frame.name === 'done')!;
      const fullBlocks = fullDone.data.blocks as ChatBlock[];
      const fullResults = fullDone.data.nativeResults as NativeResult[];
      expect(fullBlocks).toHaveLength(8);
      expect(fullBlocks.slice(0, 7).map((block) => block.title)).toEqual(filler(7).map((block) => block.title));
      expect(fullBlocks[7]!.title).toBe('Calendar events');
      expect(fullResults).toMatchObject([{ kind: 'calendar-schedule', blockId: fullBlocks[7]!.id }]);
      expect(fullResults.every((result, index) => isNativeResult(result, fullBlocks.find((block) => block.id === result.blockId)) && index === 0)).toBe(true);

      const room = setupChatApp(async function* (server, turnId) {
        for (const block of filler(5)) server.chatBlocks.add('7', block);
        await server.inject({
          method: 'POST', url: '/tools/calendar_list_events', payload: { ...week, present: 'visual' }, headers: authHeaders(turnId),
        });
        yield 'Here is the week.';
      }, [googleWith(weekItems)]);
      const roomDone = (await room.runTurn('Show me my calendar for the next week.')).find((frame) => frame.name === 'done')!;
      expect((roomDone.data.blocks as ChatBlock[]).map((block) => block.title)).toEqual([...filler(5).map((block) => block.title), 'Calendar events']);
    });

    describe('a partial read is never presented as the whole schedule', () => {
      const familyEvent = { id: 'ev-family', etag: '"9"', summary: 'Family dinner',
        start: { dateTime: '2026-12-14T18:00:00+01:00' }, end: { dateTime: '2026-12-14T19:00:00+01:00' } };
      const primaryEvent = { id: 'ev-primary', etag: '"8"', summary: 'Standup',
        start: { dateTime: '2026-12-14T09:00:00+01:00' }, end: { dateTime: '2026-12-14T09:30:00+01:00' } };
      // `secondary`: its events carry no verifiable role (unverified), or the whole calendar cannot be read (forbidden).
      const twoCalendars = (secondary: 'unverified' | 'forbidden', primaryRole = 'owner'): BackendModule => {
        const client: GoogleApiClient = {
          isConnected: () => true,
          request: async (_service, path) => {
            if (path.startsWith('/users/me/calendarList')) {
              return { items: [
                { id: 'dan@gmail.com', primary: true, accessRole: 'owner' },
                { id: 'family@group.calendar.google.com', accessRole: 'reader', dataOwner: 'dan@gmail.com' },
              ] };
            }
            if (path.includes('/calendars/primary/events?')) return { accessRole: primaryRole, items: [primaryEvent] };
            if (path.includes('family%40group.calendar.google.com/events?')) {
              if (secondary === 'forbidden') throw new GoogleApiError('forbidden', 403);
              return { accessRole: 'unknown-role', items: [familyEvent] };
            }
            return { items: [] };
          },
        };
        return {
          id: 'test-two-calendars',
          registerRoutes: async () => {},
          tools: createGoogleModule(client, {
            timeZone: 'Europe/Copenhagen',
            now: () => new Date('2026-12-14T07:00:00Z'),
          }).tools.filter((tool) => tool.name.startsWith('calendar_')),
        };
      };
      const reads = [['calendar_list_events', week], ['calendar_today_agenda', {}]] as const;
      const readOnce = async (module: BackendModule, tool: string, payload: Record<string, unknown>) => {
        let result: Record<string, unknown> & { events: { subject: string }[]; notInView: { subject: string }[]; presentation?: string; partial?: boolean; warning?: string } = { events: [], notInView: [] };
        const { runTurn } = setupChatApp(async function* (server, turnId) {
          const read = await server.inject({ method: 'POST', url: `/tools/${tool}`, payload, headers: authHeaders(turnId) });
          result = read.json().result;
          yield 'Here it is.';
        }, [module]);
        const done = (await runTurn('Show my week')).find((frame) => frame.name === 'done')!;
        return { result, blocks: (done.data.blocks ?? []) as ChatBlock[], nativeResults: done.data.nativeResults as NativeResult[] | undefined };
      };

      for (const [tool, base] of reads) {
        it(`${tool}: a mix of verified and unverified events attaches the verified ones as a partial view and lists the rest in text`, async () => {
          const { result, blocks, nativeResults } = await readOnce(twoCalendars('unverified'), tool, { ...base, present: 'visual' });
          expect(result.events.map((event: { subject: string }) => event.subject)).toEqual(['Standup', 'Family dinner']);
          expect(result.notInView.map((event: { subject: string }) => event.subject)).toEqual(['Family dinner']);
          expect(result.presentation).toEqual(expect.stringContaining('partial'));
          expect(result.presentation).not.toEqual(expect.stringContaining('exactly these events'));
          expect(nativeResults).toMatchObject([{ kind: 'calendar-schedule', complete: false, events: [{ eventId: 'ev-primary' }] }]);
          expect(nativeResults![0]).toMatchObject({ events: expect.not.arrayContaining([expect.objectContaining({ eventId: 'ev-family' })]) });
          const reason = '1 event is not shown because it cannot be opened reliably.';
          expect(blocks[0]!.source).toMatchObject({ status: 'partial', reason });
          expect(blocks[0]!.type === 'view' && 'view' in blocks[0]!.data && blocks[0]!.data.view.source).toMatchObject({ status: 'partial', reason });
        });

        it(`${tool}: when no event can be verified no view is attached and the model is told to answer in text`, async () => {
          const { result, blocks, nativeResults } = await readOnce(twoCalendars('unverified', 'unknown-role'), tool, { ...base, present: 'visual' });
          expect(result.events).toHaveLength(2);
          expect(result.presentation).toEqual(expect.stringContaining('No calendar view was attached'));
          expect(result.presentation).not.toEqual(expect.stringContaining('is attached below'));
          expect(blocks).toEqual([]);
          expect(nativeResults).toBeUndefined();
        });

        it(`${tool}: an unreadable calendar marks the read partial for the model, the live data and the replay`, async () => {
          const visual = await readOnce(twoCalendars('forbidden'), tool, { ...base, present: 'visual' });
          expect(visual.result).toMatchObject({ partial: true, warning: expect.stringContaining('Do not say a day or slot is free') });
          expect(visual.result.presentation).toEqual(expect.stringContaining('Some calendars could not be read'));
          expect(visual.nativeResults).toMatchObject([{ kind: 'calendar-schedule', complete: false, events: [{ eventId: 'ev-primary' }] }]);
          expect(visual.blocks[0]!.source).toMatchObject({ status: 'partial', reason: expect.stringContaining('could not be read') });

          const plain = await readOnce(twoCalendars('forbidden'), tool, base);
          expect(plain.result).toMatchObject({ partial: true, warning: expect.stringContaining('may be missing') });
          expect(plain.result.presentation).toBeUndefined();
          expect(plain.nativeResults).toBeUndefined();
        });
      }

      it('a full read with only verified events keeps the complete wording and an unmarked source', async () => {
        const { result, blocks, nativeResults } = await readOnce(googleWith(weekItems), 'calendar_list_events', { ...week, present: 'visual' });
        expect(result.presentation).toEqual(expect.stringContaining('exactly these events'));
        expect(result.notInView).toBeUndefined();
        expect(nativeResults).toMatchObject([{ complete: true }]);
        expect(blocks[0]!.source.status).toBeUndefined();
      });
    });

    it('Chat: at the 8-block limit the schedule replaces a model forecast but never a block Jarvis owns', async () => {
      const forecast = (day: number): ChatBlock => ({
        version: 1, id: randomUUID(), type: 'forecast', title: `Forecast ${day}`, summary: `Rain on day ${day}.`,
        source: { label: 'Weather', issuedAt: '2026-12-14T08:00:00Z' },
        data: { place: 'Copenhagen', date: `2026-12-${14 + day}`, conditions: 'Rain', symbol: 'rain', highC: 5, lowC: 2 },
      });
      const owned = (index: number): ChatBlock => ({ ...modelList(`Window ${index}`, [`Item ${index}`]), windowId: `window-${index}` } as ChatBlock);
      const run = async (blocks: ChatBlock[]) => {
        const { runTurn } = setupChatApp(async function* (server, turnId) {
          for (const block of blocks) expect(server.chatBlocks.add('7', block)).toBe(true);
          await server.inject({
            method: 'POST', url: '/tools/calendar_list_events', payload: { ...week, present: 'visual' }, headers: authHeaders(turnId),
          });
          yield 'Here is the week.';
        }, [googleWith(weekItems)]);
        const done = (await runTurn('Show me my calendar for the next week.')).find((frame) => frame.name === 'done')!;
        return { blocks: done.data.blocks as ChatBlock[], nativeResults: done.data.nativeResults as NativeResult[] | undefined };
      };

      const forecasts = await run(Array.from({ length: 8 }, (_, index) => forecast(index + 1)));
      expect(forecasts.blocks.map((block) => block.title)).toEqual([...Array.from({ length: 7 }, (_, index) => `Forecast ${index + 1}`), 'Calendar events']);
      expect(forecasts.nativeResults).toMatchObject([{ kind: 'calendar-schedule' }]);

      const ownedOnly = await run(Array.from({ length: 8 }, (_, index) => owned(index + 1)));
      expect(ownedOnly.blocks.map((block) => block.title)).toEqual(Array.from({ length: 8 }, (_, index) => `Window ${index + 1}`));
      expect(ownedOnly.nativeResults).toBeUndefined();
    });

    it('Chat: a streaming failure leaves no staged visual behind', async () => {
      let failedTurn = '';
      const { app, runTurn } = setupChatApp(async function* (server, turnId) {
        failedTurn = turnId;
        await server.inject({
          method: 'POST', url: '/tools/calendar_list_events', payload: { ...week, present: 'visual' }, headers: authHeaders(turnId),
        });
        yield 'Here is the';
        throw new Error('model stream dropped');
      }, [googleWith(weekItems)]);

      await runTurn('Show my week').catch(() => undefined);
      expect(failedTurn).not.toBe('');
      expect(app.nativeResults.finalizeChatReply({ ownerId, turnId: failedTurn, blocks: [] })).toEqual({ blocks: [] });
    });
  });
  it('SQL persistence hardening: rejects duplicate block UUIDs, HTML/image blocks, competing links, and oversized metadata', async () => {
    const dupId = randomUUID();
    const cleanId = randomUUID();
    const makeViewBlock = (id: string, view: GeneratedView): ChatBlock => ({
      version: 1,
      id,
      type: 'view',
      title: view.title,
      source: { label: 'Jarvis', issuedAt: '2026-12-15T10:00:00Z' },
      summary: view.title,
      data: { view },
    });
    const listView: GeneratedView = {
      version: 1,
      title: 'List',
      renderer: 'list',
      data: { items: [{ title: 'Row' }] },
      source: { id: 'now', status: 'complete', updatedAt: '2026-12-15T10:00:00Z' },
    };
    const blockDup1 = makeViewBlock(dupId, listView);
    const blockDup2 = makeViewBlock(dupId, listView);
    const blockClean = makeViewBlock(cleanId, listView);
    const blockHtml = makeViewBlock(randomUUID(), htmlAppView);
    const blockImageArtifact: ChatBlock = {
      version: 1,
      id: randomUUID(),
      type: 'view',
      title: 'Photo',
      source: { label: 'Jarvis', issuedAt: '2026-12-15T10:00:00Z' },
      summary: 'Photo',
      data: { imageArtifactId: '11111111-1111-4111-8111-111111111111' },
    };

    const historyRows = [
      {
        id: '10',
        session_id: '7',
        role: 'jarvis',
        text: 'Competing links in stored metadata',
        model: 'gpt',
        at: new Date('2026-12-15T10:00:00Z'),
        channel: 'chat',
        language: 'en',
        interrupted: false,
        voice_minutes: null,
        metadata: JSON.stringify({
          blocks: [blockDup1, blockClean],
          nativeResults: [
            { version: 1, blockId: dupId, kind: 'cost', source: 'usage', period: '7d' },
            { version: 1, blockId: dupId, kind: 'cost', source: 'usage', period: '30d' },
            { version: 1, blockId: cleanId, kind: 'cost', source: 'usage', period: '90d' },
          ],
        }),
      },
      {
        id: '11',
        session_id: '7',
        role: 'jarvis',
        text: 'Oversized metadata',
        model: 'gpt',
        at: new Date('2026-12-15T10:01:00Z'),
        channel: 'chat',
        language: 'en',
        interrupted: false,
        voice_minutes: null,
        metadata: JSON.stringify({
          blocks: [blockClean],
          nativeResults: Array.from({ length: 9 }, () => ({
            version: 1,
            blockId: cleanId,
            kind: 'cost',
            source: 'usage',
            period: '7d',
          })),
        }),
      },
    ];

    const fakePool = {
      request: () => {
        const req = {
          input() { return req; },
          async query(text: string) {
            if (text.includes('FROM dbo.messages')) {
              return { recordset: historyRows, recordsets: [historyRows, [], [], []] };
            }
            return { recordset: [{ saved: 1 }], recordsets: [[{ saved: 1 }]], rowsAffected: [1] };
          },
        };
        return req;
      },
    } as unknown as sql.ConnectionPool;

    const sqlStore = createConversationStore(fakePool);

    // Reject duplicate block UUIDs, html-app blocks, and imageArtifactId blocks on write.
    await expect(sqlStore.addMessage({
      sessionId: '7',
      role: 'jarvis',
      text: 'Dup',
      model: 'gpt',
      blocks: [blockDup1, blockDup2],
      nativeResults: [{ version: 1, blockId: dupId, kind: 'cost', source: 'usage', period: '7d' }],
    })).rejects.toThrow('Invalid native results');
    await expect(sqlStore.addMessage({
      sessionId: '7',
      role: 'jarvis',
      text: 'HTML',
      model: 'gpt',
      blocks: [blockHtml],
      nativeResults: [{ version: 1, blockId: blockHtml.id, kind: 'cost', source: 'usage', period: '7d' }],
    })).rejects.toThrow('Invalid native results');
    await expect(sqlStore.saveVoiceWindow!(
      ownerId,
      '101',
      'voice-window:img',
      { ...blockImageArtifact, type: 'voice-window' } as Extract<ChatBlock, { type: 'voice-window' }>,
      { version: 1, blockId: blockImageArtifact.id, kind: 'cost', source: 'usage', period: '7d' },
    )).rejects.toThrow('Invalid conversation window native result');

    // On read-back: competing links targeting dupId are BOTH discarded while unrelated cleanId link survives;
    // oversized >8 array is rejected completely (undefined).
    const history = await sqlStore.getHistory({ limit: 10 });
    expect(history.messages.find((m) => m.id === '10')?.nativeResults).toEqual([
      { version: 1, blockId: cleanId, kind: 'cost', source: 'usage', period: '90d' },
    ]);
    expect(history.messages.find((m) => m.id === '11')?.nativeResults).toBeUndefined();
  });

  it('PI Voice dispatch: archives non-CarPlay calendar window + link via real /tools/:name, preserves CarPlay/Chat/auth/smoke/brain, and binds voiceArchive viewId to turnId', async () => {
    const saved: Array<{ turnId: string; sourceItemId: string; block: ChatBlock; nativeResult?: NativeResult }> = [];
    const workspaceDelivered: WorkspaceCommand[] = [];
    let workspaceConnected = false;
    let phoneConnected = false;

    const googleClient: GoogleApiClient = {
      isConnected: () => true,
      request: async (_service, path) => {
        if (path.startsWith('/users/me/calendarList')) {
          return { items: [{ id: 'dan@gmail.com', summary: 'Personal', primary: true, accessRole: 'owner' }] };
        }
        if (path.includes('/calendars/primary/events?')) {
          return {
            accessRole: 'owner',
            timeZone: 'Europe/Copenhagen',
            items: [{
              id: 'ev-pi-voice',
              etag: '"et-pi-voice"',
              summary: 'PI Voice dentist',
              start: { dateTime: '2026-12-15T09:00:00+01:00' },
              end: { dateTime: '2026-12-15T10:00:00+01:00' },
            }],
          };
        }
        return { items: [] };
      },
    };

    const taskModule: BackendModule = {
      id: 'pi-voice-native-regression',
      registerRoutes: async () => {},
      tools: [
        {
          name: 'vault_task_edit',
          description: 'edit task',
          inputSchema: {
            type: 'object',
            properties: { done: { type: 'boolean' }, version: { type: 'string' } },
          },
          execute: async (input) => {
            const body = input as { done?: boolean; version?: string };
            return {
              id: taskIdA,
              version: body.version ?? taskVersion1,
              done: body.done ?? false,
              text: 'Book tyres',
            };
          },
        },
      ],
    };

    const conversationStore: ConversationStore = {
      getOrCreateSession: async () => ({ id: '9', channel: 'voice', language: 'en' }),
      getSession: async () => ({ id: '9', channel: 'voice', language: 'en' }),
      getMessageSessionId: async () => '9',
      addMessage: async () => ({
        id: '1', sessionId: '9', role: 'jarvis', text: '', model: null, at: new Date().toISOString(),
      }),
      updateMessageText: async () => {},
      getHistory: async () => ({ messages: [], hasMore: false }),
      getRecentMessages: async () => [],
      getLastAssistantModel: async () => null,
      updateSessionLanguage: async () => {},
      createSession: async () => ({ id: '9', channel: 'voice', language: 'en' }),
      saveVoiceWindow: async (_owner, turnId, sourceItemId, block, nativeResult) => {
        saved.push({ turnId, sourceItemId, block, ...(nativeResult ? { nativeResult } : {}) });
        return true;
      },
    };

    const app = buildApp(config, undefined, {
      modules: [coreModule, createGoogleModule(googleClient, { timeZone: 'Europe/Copenhagen' }), taskModule],
      conversationStore,
      toolCallStore: { record: async () => {} },
      usageStore: {
        list: async () => ({
          entries: [{
            id: 'u-voice-1',
            source: 'chat',
            role: 'chat',
            model: 'gpt-5',
            metric: 'tokens',
            quantity: 1_000,
            costDkk: 12.34,
            costUsd: 1.82,
            verification: 'verified',
            at: '2026-12-15T08:00:00Z',
          }],
          totalEntries: '1',
        }),
      },
      auth: async (token) => {
        if (token === 'spoof.agent.token') {
          return { kind: 'jarvis-agent', objectId: '00000000-0000-0000-0000-000000000099', tenantId: config.auth.tenantId };
        }
        return { kind: 'jarvis-agent', objectId: piDispatchObjectId, tenantId: config.auth.tenantId };
      },
    });
    app.workspaceCommands = {
      ...app.workspaceCommands,
      isConnected: () => workspaceConnected,
      snapshot: () => undefined,
      originatingPhone: () => (phoneConnected ? { snapshot: undefined } : undefined),
      execute: async (_owner, command) => {
        workspaceDelivered.push(command);
        return { commandId: command.commandId, status: 'applied' as const };
      },
    };
    apps.push(app);
    await app.ready();

    const piVoiceHeaders = (turnId: string, extra: Record<string, string> = {}) => ({
      authorization: 'Bearer pi.dispatch.token',
      'x-jarvis-pi': 'turn',
      'x-jarvis-pi-channel': 'voice',
      'x-jarvis-message-id': turnId,
      ...extra,
    });

    const listPayload = { start: '2026-12-15', end: '2026-12-15', present: 'visual' };

    // 1a. Real PI Voice (non-CarPlay, disconnected workspace, NO legacy voice-item or phone-session headers):
    // archives matching Voice calendar window + verified calendar native link once via presentation.finish.
    const voiceDisconnected = await app.inject({
      method: 'POST',
      url: '/tools/calendar_list_events',
      payload: listPayload,
      headers: piVoiceHeaders('401'),
    });
    expect(voiceDisconnected.statusCode).toBe(200);
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(workspaceDelivered).toHaveLength(0);
    expect(saved[0]!.turnId).toBe('401');
    expect(saved[0]!.nativeResult).toEqual({
      version: 1,
      blockId: saved[0]!.block.id,
      kind: 'calendar-schedule',
      viewId: 'google-401',
      timeZone: 'Europe/Copenhagen',
      range: { start: '2026-12-14T23:00:00.000Z', end: '2026-12-15T23:00:00.000Z' },
      complete: true,
      events: [{
        eventId: 'ev-pi-voice',
        calendarId: 'primary',
        readOnly: false,
        title: 'PI Voice dentist',
        allDay: false,
        start: '2026-12-15T08:00:00.000Z',
        end: '2026-12-15T09:00:00.000Z',
      }],
    });

    // 1b. Real PI Voice (non-CarPlay, connected workspace) from an authenticated Windows app: archives the one visual and opens
    // it once, bound to that app.
    workspaceConnected = true;
    bindWindowsTurn('402', { clientId: randomUUID(), ownerId: app.ownerObjectId, surface: 'desktop' });
    const voiceConnected = await app.inject({
      method: 'POST',
      url: '/tools/calendar_list_events',
      payload: listPayload,
      headers: piVoiceHeaders('402'),
    });
    releaseWindowsTurn('402');
    expect(voiceConnected.statusCode).toBe(200);
    await vi.waitFor(() => expect(saved).toHaveLength(2));
    expect(saved.filter((entry) => entry.turnId === '402')).toHaveLength(1);
    await vi.waitFor(() => expect(workspaceDelivered.map((command) => command.operation)).toEqual(['create', 'focus']));
    expect(workspaceDelivered.every((command) => 'target' in command && command.target === 'desktop')).toBe(true);
    expect(workspaceDelivered[0]).toMatchObject({
      viewId: 'google-402',
      view: { renderer: 'calendar-schedule', data: { viewId: 'google-402', complete: true, events: [{ eventId: 'ev-pi-voice', title: 'PI Voice dentist' }] } },
    });
    expect(saved[1]!.nativeResult).toMatchObject({
      kind: 'calendar-schedule',
      viewId: 'google-402',
      events: [{ eventId: 'ev-pi-voice', calendarId: 'primary', readOnly: false, title: 'PI Voice dentist' }],
    });

    // 1c. CarPlay PI Voice: preserves CarPlay privacy (zero live workspace delivery) while archiving once.
    const deliveredBeforeCarPlay = workspaceDelivered.length;
    const voiceCarPlay = await app.inject({
      method: 'POST',
      url: '/tools/calendar_list_events',
      payload: listPayload,
      headers: piVoiceHeaders('403', { 'x-jarvis-voice-surface': 'carplay' }),
    });
    expect(voiceCarPlay.statusCode).toBe(200);
    await vi.waitFor(() => expect(saved).toHaveLength(3));
    expect(workspaceDelivered).toHaveLength(deliveredBeforeCarPlay);
    expect(saved[2]!.turnId).toBe('403');
    expect(saved[2]!.nativeResult).toMatchObject({ kind: 'calendar-schedule' });

    // 1c2. Phone Voice with a desktop connected but no Windows origin: archived with its link, and no desktop is opened.
    const deliveredBeforePhone = workspaceDelivered.length;
    const savedBeforePhone = saved.length;
    const voicePhone = await app.inject({
      method: 'POST',
      url: '/tools/calendar_list_events',
      payload: listPayload,
      headers: piVoiceHeaders('404'),
    });
    expect(voicePhone.statusCode).toBe(200);
    await vi.waitFor(() => expect(saved).toHaveLength(savedBeforePhone + 1));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(workspaceDelivered).toHaveLength(deliveredBeforePhone);
    expect(saved[savedBeforePhone]!.nativeResult).toMatchObject({ kind: 'calendar-schedule', viewId: 'google-404' });
    saved.pop(); // keeps the later absolute counts in this test unchanged

    // 1c3. Phone Voice from a bound iPhone: the list version opens on that phone only, the archive is written once,
    // and the tool result tells the model the phone shows it (a confirmed window, so the turn counts as visual).
    // The same read with a phone connected but no bound origin (another phone is the one connected) opens nothing anywhere.
    phoneConnected = true;
    const unboundPhoneTurn = await app.inject({
      method: 'POST',
      url: '/tools/calendar_list_events',
      payload: listPayload,
      headers: piVoiceHeaders('410'),
    });
    expect(unboundPhoneTurn.statusCode).toBe(200);
    await vi.waitFor(() => expect(saved.filter((entry) => entry.turnId === '410')).toHaveLength(1));
    saved.pop();
    expect(workspaceDelivered).toHaveLength(deliveredBeforePhone);
    bindPhoneTurn('409', { ownerId: app.ownerObjectId, ownerSessionId: 'session-a' });
    const voiceSolePhone = await app.inject({
      method: 'POST',
      url: '/tools/calendar_list_events',
      payload: listPayload,
      headers: piVoiceHeaders('409'),
    });
    releasePhoneTurn('409');
    phoneConnected = false;
    expect(voiceSolePhone.statusCode).toBe(200);
    expect(voiceSolePhone.json()).toMatchObject({ visual: true, confirmation: expect.stringContaining(calendarPhoneShownNote) });
    // The note is for the model; what is left is the route's own sentence, which says nothing a screen did.
    expect(withoutRouteNotes(voiceSolePhone.json().confirmation)).not.toContain('iPhone');
    expect(workspaceDelivered.slice(deliveredBeforePhone)).toEqual([
      expect.objectContaining({ operation: 'create', viewId: 'google-409', target: 'phone', view: expect.objectContaining({ renderer: 'list' }) }),
    ]);
    await vi.waitFor(() => expect(saved.filter((entry) => entry.turnId === '409')).toHaveLength(1));
    saved.pop();
    workspaceDelivered.pop();

    // 1d. Chat turn (x-jarvis-pi: turn without voice channel): no Voice archive or live work presentation; Chat buffer gets link.
    const chatRes = await app.inject({
      method: 'POST',
      url: '/tools/calendar_list_events',
      payload: listPayload,
      headers: { authorization: 'Bearer pi.dispatch.token', 'x-jarvis-pi': 'turn', 'x-jarvis-message-id': '404' },
    });
    expect(chatRes.statusCode).toBe(200);
    expect(app.nativeResults.finalizeChatReply({ ownerId, turnId: '404', blocks: [] }).nativeResults).toEqual([
      expect.objectContaining({ kind: 'calendar-schedule', events: [expect.objectContaining({ eventId: 'ev-pi-voice', readOnly: false })] }),
    ]);

    // 1e. Smoke and brain headers stay gated (no Voice archive, no live workspace delivery, no nativeResults).
    const smokeRes = await app.inject({
      method: 'POST',
      url: '/tools/calendar_list_events',
      payload: listPayload,
      headers: piVoiceHeaders('405', { 'x-jarvis-smoke': 'true' }),
    });
    const brainRes = await app.inject({
      method: 'POST',
      url: '/tools/calendar_list_events',
      payload: listPayload,
      headers: piVoiceHeaders('406', { 'x-jarvis-brain': 'wake-run-1' }),
    });
    expect(smokeRes.statusCode).toBe(403);
    expect(brainRes.statusCode).toBe(200);
    expect(app.nativeResults.finalizeChatReply({ ownerId, turnId: '405', blocks: [] }).nativeResults).toBeUndefined();
    expect(app.nativeResults.finalizeChatReply({ ownerId, turnId: '406', blocks: [] }).nativeResults).toBeUndefined();

    // 1f. Authenticated PI binding: non-PI caller spoofing PI Voice headers is rejected with 403.
    const spoofRes = await app.inject({
      method: 'POST',
      url: '/tools/calendar_list_events',
      payload: listPayload,
      headers: {
        authorization: 'Bearer spoof.agent.token',
        'x-jarvis-pi': 'turn',
        'x-jarvis-pi-channel': 'voice',
        'x-jarvis-message-id': '407',
      },
    });
    expect(spoofRes.statusCode).toBe(403);
    expect(saved).toHaveLength(3);
    expect(workspaceDelivered).toHaveLength(deliveredBeforeCarPlay);

    // 1g. A plain read (no present) leaves no Voice window, no live view and no native result.
    const plainRes = await app.inject({
      method: 'POST',
      url: '/tools/calendar_list_events',
      payload: { start: '2026-12-15', end: '2026-12-15' },
      headers: piVoiceHeaders('408'),
    });
    expect(plainRes.statusCode).toBe(200);
    expect(plainRes.json().result.events).toHaveLength(1);
    expect(plainRes.json().result.presentation).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(saved).toHaveLength(3);
    expect(workspaceDelivered).toHaveLength(deliveredBeforeCarPlay);
    expect(app.nativeResults.finalizeChatReply({ ownerId, turnId: '408', blocks: [] }).nativeResults).toBeUndefined();

    // 2. Voice archive viewId binding: bounded opaque viewId includes turnId so two turns requesting
    //    the same usage period or changing the same task keep distinct SQL MERGE sourceItemIds, while
    //    same-turn updates to the same task still deduplicate to one sourceItemId.
    const directBuffer = new NativeResultBuffer();
    const uTurn1 = directBuffer.recordToolResult({
      ownerId,
      turnId: '501',
      toolName: 'get_usage',
      toolInput: { period: '30d' },
      result: { period: '30d', total: { dkk: 42.5, usd: 6.2, entries: 9 } },
    });
    const uTurn2 = directBuffer.recordToolResult({
      ownerId,
      turnId: '502',
      toolName: 'get_usage',
      toolInput: { period: '30d' },
      result: { period: '30d', total: { dkk: 42.5, usd: 6.2, entries: 9 } },
    });
    expect(uTurn1.voiceArchive?.viewId).toMatch(/^native-[0-9a-f]{64}$/u);
    expect(uTurn2.voiceArchive?.viewId).toMatch(/^native-[0-9a-f]{64}$/u);
    expect(uTurn1.voiceArchive?.viewId).not.toBe(uTurn2.voiceArchive?.viewId);
    expect(uTurn1.voiceArchive?.viewId).not.toContain('30d');

    await app.inject({ method: 'POST', url: '/tools/get_usage', payload: { period: '30d' }, headers: piVoiceHeaders('501') });
    await app.inject({ method: 'POST', url: '/tools/get_usage', payload: { period: '30d' }, headers: piVoiceHeaders('502') });
    await app.inject({ method: 'POST', url: '/tools/vault_task_edit', payload: { version: taskVersion1, done: false }, headers: piVoiceHeaders('501') });
    await app.inject({ method: 'POST', url: '/tools/vault_task_edit', payload: { version: taskVersion2, done: true }, headers: piVoiceHeaders('501') });
    await app.inject({ method: 'POST', url: '/tools/vault_task_edit', payload: { version: taskVersion2, done: false }, headers: piVoiceHeaders('502') });

    await vi.waitFor(() => expect(saved).toHaveLength(8));
    const usageArchives = saved.slice(3, 5);
    expect(usageArchives[0]!.turnId).toBe('501');
    expect(usageArchives[1]!.turnId).toBe('502');
    expect(usageArchives[0]!.sourceItemId).not.toBe(usageArchives[1]!.sourceItemId);
    expect(usageArchives[0]!.nativeResult).toMatchObject({ kind: 'cost', source: 'usage', period: '30d' });
    expect(usageArchives[1]!.nativeResult).toMatchObject({ kind: 'cost', source: 'usage', period: '30d' });

    const taskArchives = saved.slice(5, 8);
    // Same turn (501) updating same task twice reuses identical sourceItemId (same-turn dedup preserved).
    expect(taskArchives[0]!.turnId).toBe('501');
    expect(taskArchives[1]!.turnId).toBe('501');
    expect(taskArchives[0]!.sourceItemId).toBe(taskArchives[1]!.sourceItemId);
    expect(taskArchives[1]!.nativeResult).toMatchObject({ kind: 'task', taskId: taskIdA, taskVersion: taskVersion2, done: true });
    // Second turn (502) changing the same task gets a distinct sourceItemId so both turns retain history rows & links.
    expect(taskArchives[2]!.turnId).toBe('502');
    expect(taskArchives[2]!.sourceItemId).not.toBe(taskArchives[0]!.sourceItemId);
    expect(taskArchives[2]!.nativeResult).toMatchObject({ kind: 'task', taskId: taskIdA, taskVersion: taskVersion2, done: false });
  });

  it('Voice calendar dedup (#2563): keeps one native Calendar archive without broker race, suppresses duplicate PI agenda list, and preserves distinct views', async () => {
    const { voiceWindowTurn } = await import('./chat-blocks.js');
    const { WorkspaceCommandBroker, workspaceCommandTool } = await import('./workspace-commands.js');
    const { startWorkPresentation } = await import('./work-presentation.js');

    const ownerId = 'owner-voice-dedup';
    const broker = new WorkspaceCommandBroker();
    const dispatched: Array<{ operation: string; viewId?: string }> = [];
    let sessionId = '';
    const tab = broker.connect(ownerId, (_event, data) => {
      const command = (data as { command?: { commandId: string; operation: string; viewId?: string } }).command;
      if (command) {
        dispatched.push({ operation: command.operation, viewId: command.viewId });
        queueMicrotask(() => {
          broker.acknowledge(ownerId, sessionId, command.commandId, true);
        });
      }
      return true;
    }, false, undefined, undefined, 'session-phone');
    sessionId = tab.sessionId;
    broker.updateSnapshot(ownerId, sessionId, { windows: [], contextPanelOpen: false, device: { kind: 'phone' } });

    const saved: Array<{ turnId: string; sourceItemId: string; title: string; nativeResult?: unknown }> = [];
    const nativeResults = new NativeResultBuffer();
    const appStub = {
      ownerObjectId: ownerId,
      workspaceCommands: broker,
      nativeResults,
      jarvisActivityHub: { publish: () => {} },
      nowEventHub: { publish: () => {} },
      jarvisTools: { get: () => undefined, list: () => [] },
      conversationStore: {
        saveVoiceWindow: vi.fn(async (_owner: string, savedTurnId: string, sourceItemId: string, block: { data: { view: { title: string } } }, nativeResult?: unknown) => {
          saved.push({
            turnId: savedTurnId,
            sourceItemId,
            title: block.data.view.title,
            nativeResult,
          });
          return true;
        }),
      },
    };

    const reqStub = {
      headers: {},
      agentPrincipal: { kind: 'agent' },
      principal: { objectId: ownerId },
      server: appStub,
      log: { warn: vi.fn(), info: vi.fn() },
    } as never;

    const turnId = '601';
    const updatedAt = '2026-04-20T08:00:00.000Z';
    const calendarResult = {
      events: [
        { id: 'ev-1', subject: 'Standup', start: '2026-04-20T09:00:00Z', end: '2026-04-20T09:30:00Z' },
        { id: 'ev-2', subject: 'Design Review', start: '2026-04-20T13:00:00Z', end: '2026-04-20T14:00:00Z' },
      ],
    };
    const nativeCalendar = {
      exactIndexAlignment: true,
      payload: {
        kind: 'calendar-schedule' as const,
        timeZone: 'UTC',
        range: { start: '2026-04-20T00:00:00.000Z', end: '2026-04-21T00:00:00.000Z' },
        complete: true,
        events: [
          { eventId: 'ev-1', calendarId: 'primary', readOnly: false, title: 'Standup', allDay: false, start: '2026-04-20T09:00:00.000Z', end: '2026-04-20T09:30:00.000Z' },
          { eventId: 'ev-2', calendarId: 'primary', readOnly: false, title: 'Design Review', allDay: false, start: '2026-04-20T13:00:00.000Z', end: '2026-04-20T14:00:00.000Z' },
        ],
      },
      fallbackView: {
        version: 1 as const,
        title: 'Calendar',
        renderer: 'list' as const,
        source: { id: 'now', status: 'complete' as const, updatedAt },
        data: { items: [{ title: 'Standup' }, { title: 'Design Review' }] },
      },
    };

    await voiceWindowTurn.run({ app: appStub as never, turnId }, async () => {
      // 1. Server-owned Voice calendar presentation: the asking phone gets the text list version live, and the
      //    archive is still written exactly once, so its native event links are never clobbered.
      const pres = phoneTurn.run({ ownerId, ownerSessionId: 'session-phone' }, () => startWorkPresentation(
        'calendar_list_events',
        { from: '2026-04-20T00:00:00Z', to: '2026-04-20T23:59:59Z' },
        reqStub,
        'act-voice-601',
        turnId,
        new AbortController().signal,
        'voice',
      ));
      await expect(pres.finish(calendarResult, true, nativeCalendar)).resolves.toMatchObject({ shown: true });
      await vi.waitFor(() => expect(saved).toHaveLength(1));
      // Allow any microtasks to settle and verify no second/clobbered archive happened.
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(saved).toHaveLength(1);
      expect(dispatched).toEqual([{ operation: 'create', viewId: `google-${turnId}` }]);
      expect(saved[0]!.title).toBe('Calendar');
      expect(saved[0]!.nativeResult).toMatchObject({ kind: 'calendar-schedule', events: nativeCalendar.payload.events });

      // 2. Duplicate PI agenda list for the same events is suppressed at the producer, retaining native links.
      const dupResult = await workspaceCommandTool.execute(
        {
          commandId: '2ed79a11-b638-5283-84d6-a362ee8fc510',
          operation: 'create',
          viewId: 'today-agenda',
          view: {
            version: 1,
            title: "Today's Agenda",
            renderer: 'list',
            source: { id: 'now', status: 'complete', updatedAt },
            data: {
              items: [
                { title: '09:00 - 09:30 Standup' },
                { title: '13:00 - 14:00 Design Review' },
              ],
            },
          },
        },
        reqStub,
        new AbortController().signal,
      );
      expect(dupResult).toMatchObject({ applied: true, reusedViewId: `google-${turnId}` });
      expect(saved).toHaveLength(1);
      expect(dispatched.some((d) => d.viewId === 'today-agenda')).toBe(false);

      // 2b. Attempting to overwrite the server-owned google-${turnId} native Calendar window directly, or
      //     creating a duplicate agenda table for the same events, is also suppressed so native links stay intact.
      const beforeOverwriteCount = dispatched.filter((d) => d.viewId === `google-${turnId}`).length;
      const overwriteAttempt = await workspaceCommandTool.execute(
        {
          commandId: '2ed79a11-b638-5283-84d6-a362ee8fc512',
          operation: 'update',
          viewId: `google-${turnId}`,
          view: {
            version: 1,
            title: 'Calendar',
            renderer: 'list',
            source: { id: 'now', status: 'complete', updatedAt },
            data: { items: [{ title: 'Standup' }] },
          },
        },
        reqStub,
        new AbortController().signal,
      );
      expect(overwriteAttempt).toMatchObject({ applied: true, reusedViewId: `google-${turnId}` });
      const dupTableAttempt = await workspaceCommandTool.execute(
        {
          commandId: '2ed79a11-b638-5283-84d6-a362ee8fc513',
          operation: 'create',
          viewId: 'today-agenda-table',
          view: {
            version: 1,
            title: "Today's Schedule",
            renderer: 'table',
            source: { id: 'now', status: 'complete', updatedAt },
            data: {
              columns: ['Time', 'Event'],
              rows: [
                ['09:00', 'Standup'],
                ['13:00', 'Design Review'],
              ],
            },
          },
        },
        reqStub,
        new AbortController().signal,
      );
      expect(dupTableAttempt).toMatchObject({ applied: true, reusedViewId: `google-${turnId}` });
      expect(saved).toHaveLength(1);
      expect(dispatched.some((d) => d.viewId === 'today-agenda-table')).toBe(false);
      expect(dispatched.filter((d) => d.viewId === `google-${turnId}`)).toHaveLength(beforeOverwriteCount);

      // 3. Distinct views in the same turn (different day's events or unrelated list) are NOT collapsed.
      //    A live window in Voice is a visual Dan can see, so it is the answer; a reused calendar view is not counted again.
      const distinctTurn = { ownerId, turnId, staged: [], deletedCalendarEvents: [] } as { visual?: boolean } & Record<string, unknown>;
      const distinctResult = await nativeResultTurn.run(distinctTurn as never, () => workspaceCommandTool.execute(
        {
          commandId: '2ed79a11-b638-5283-84d6-a362ee8fc511',
          operation: 'create',
          viewId: 'open-tasks',
          view: {
            version: 1,
            title: 'Open tasks',
            renderer: 'list',
            source: { id: 'now', status: 'complete', updatedAt },
            data: {
              items: [
                { title: 'Pay electricity bill' },
                { title: 'Book dentist appointment' },
              ],
            },
          },
        },
        reqStub,
        new AbortController().signal,
      ));
      expect(distinctResult).toMatchObject({ type: 'generated-view', view: { title: 'Open tasks' } });
      expect(distinctTurn.visual).toBe(true);
      await vi.waitFor(() => expect(saved).toHaveLength(2));
      expect(saved[1]!.title).toBe('Open tasks');
      expect(saved[1]!.sourceItemId).not.toBe(saved[0]!.sourceItemId);
    });

    // 4. Empty calendar read still protects google-${turnId} from overwrite without guessing on unrelated headings/views.
    const emptyTurnId = '602';
    nativeResults.recordVoiceCalendarView(ownerId, emptyTurnId, `google-${emptyTurnId}`, []);
    expect(
      nativeResults.findDuplicateVoiceCalendarView(ownerId, emptyTurnId, `google-${emptyTurnId}`, {
        version: 1,
        title: 'Calendar',
        renderer: 'status',
        source: { id: 'now', status: 'complete' },
        data: { label: 'Nothing scheduled', state: 'ok' },
      }),
    ).toBe(`google-${emptyTurnId}`);
    expect(
      nativeResults.findDuplicateVoiceCalendarView(ownerId, emptyTurnId, 'other-empty-list', {
        version: 1,
        title: 'Tasks',
        renderer: 'list',
        source: { id: 'now', status: 'complete' },
        data: { items: [] },
      }),
    ).toBeUndefined();
  });
});

describe('History liveSpeech flag', () => {
  it('marks only stored Live speech transcript rows and never exposes a speech key', async () => {
    const key = 'f'.repeat(64);
    const row = (id: string, role: 'dan' | 'jarvis', source: string | null, extra: Record<string, unknown> = {}) => ({
      id, session_id: '7', channel: 'voice', language: 'da', role, text: `line ${id}`, model: role === 'dan' ? null : 'gpt-live-1.2',
      at: new Date('2027-01-02T12:00:00Z'), metadata: null, interrupted: false, voice_minutes: null, live_transcript: false,
      source_item_id: source, ...extra,
    });
    const rows = [
      row('1', 'dan', `live-spoken:${key}`),
      row('2', 'jarvis', `live-speech:${key}`),
      row('3', 'jarvis', `live-speech:ordinary:${key}`, { interrupted: true }),
      row('4', 'jarvis', `live-speech:unverified:1:${key}`, { live_transcript: true }),
      row('5', 'jarvis', `live-answer:${key}`, { model: 'pi', metadata: JSON.stringify({ replyToTurnId: '1' }) }),
      row('6', 'jarvis', `live-answer:${key}`, { model: 'pi', interrupted: true }),
      row('7', 'jarvis', 'item_realtime_1', { model: 'gpt-realtime-2.1' }),
      row('8', 'jarvis', null, { channel: 'chat', model: 'pi' }),
      row('9', 'jarvis', `live-speech:${key}`, { channel: 'chat' }),
      row('10', 'jarvis', 'live-speech'),
      row('11', 'jarvis', `LIVE-SPEECH:${key}`),
      row('12', 'jarvis', ` live-speech:${key}`),
      row('13', 'dan', `live-speech:${key}`),
    ];
    // The memory History the Voice tests run on marks the same rows as the SQL store.
    const memory = createMemoryConversationStore();
    const voice = await memory.createSession({ channel: 'voice', language: 'da' });
    const chat = await memory.createSession({ channel: 'chat', language: 'da' });
    for (const item of rows) {
      await memory.addMessage({ sessionId: (item.channel === 'chat' ? chat : voice).id, role: item.role, model: item.model, text: item.text,
        ...(item.source_item_id ? { sourceItemId: item.source_item_id } : {}) });
    }
    expect((await memory.getHistory({ limit: 50 })).messages.filter(message => message.liveSpeech)
      .map(message => message.text.replace(/^.* · /u, '')))
      .toEqual(['line 2', 'line 3', 'line 4']);
    const fakePool = {
      request: () => {
        const request = {
          input() { return request; },
          async query() { return { recordset: rows, recordsets: [rows, [], [], [], []] }; },
        };
        return request;
      },
    } as unknown as sql.ConnectionPool;
    const app = buildApp(config, undefined, {
      modules: [coreModule, createConversationModule()],
      auth: async () => ({ objectId: ownerId, tenantId: config.auth.tenantId, displayName: 'Owner' }),
      conversationStore: createConversationStore(fakePool),
    });
    apps.push(app);

    const history = await app.inject({ method: 'GET', url: '/conversation/history', headers: { authorization: 'Bearer a.b.c' } });

    expect(history.statusCode).toBe(200);
    const messages = history.json().messages as Array<{ id: string; liveSpeech?: boolean; provenance?: string; replyToTurnId?: string }>;
    expect(messages.filter(message => 'liveSpeech' in message).map(message => [message.id, message.liveSpeech]))
      .toEqual([['2', true], ['3', true], ['4', true]]);
    expect(messages.find(message => message.id === '4')?.provenance).toBe('live_transcript');
    expect(messages.find(message => message.id === '2')).not.toHaveProperty('replyToTurnId');
    expect(history.body).not.toMatch(/live-(speech|answer|spoken)|item_realtime|sourceItemId|source_item_id/u);
  });
});
