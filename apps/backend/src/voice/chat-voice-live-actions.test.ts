import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { healthQuerySources, isNowSseEvent } from '@jarvis/contracts';
import { loadConfig } from '../config.js';
import { ownerSessionTokenPrefix } from '../auth/session/token.js';
import { deviceOnlyRefusal } from '../core/apple-maps.js';
import type { AppleMapsServer } from '../core/apple-maps-server.js';
import { createBrowserAgent, createBrowserAgentModule } from '../core/browser-agent.js';
import { DesktopPcChannel } from '../core/desktop-pc.js';
import type { foundryProjectFixture } from '../core/foundry-agents.testkit.js';
import { createOwnerInteractionService } from '../core/owner-interactions.js';
import { createMemoryWebSearchStore, createWebSearchModule } from '../core/web-search.js';
import type { BackendModule } from '../modules.js';
import type { ConfirmationStore } from '../database/confirmation-store.js';
import { createFakeDrive, driveIds, mailIds as driveMailIds } from '../google/drive-fake.testkit.js';
import { GoogleApiError } from '../google/api-client.js';
import { createGoogleDriveModule } from '../google/drive-tools.js';
import { travelLegIds } from '../google/tools.js';
import { createPcModule } from '../pc/pc-tools.js';
import { FakePc, snapshotIdFor, type ChromeTab } from '../pi/conformance/groups/pc-fake.testkit.js';
import {
  createFakeBrowserPlanner, createFakePcActPlanner, createFakeVisionModel, createFakeVisionUsage, ensureWorkspaceTab, fakeBrowserTextModel,
  fakePcActVisionModel,
} from '../pi/conformance/groups/pc-stubs.testkit.js';
import { withCalendarWriteSignal } from '../proactive/calendar-event-alerts.js';
import { dayKey, nextCopenhagenDayStart } from '../proactive/time.js';
import { createVisionWatchModule, VisionWatchService } from '../vision/watch.js';
import {
  attachmentIds, createOwnerInteractionsFake, createSettingsFake, seededJobIds, type createBackgroundJobFake, type createContainerAppScalerFake,
  type createCredentialStatusFake,
} from '../pi/conformance/groups/core-stubs.testkit.js';
import { htmlDocument } from '../pi/conformance/groups/workspace-services.testkit.js';
import type { InMemoryHtmlArtifacts } from '../pi/conformance/groups/workspace-stores.testkit.js';
import { createPiAreaTools } from '../pi/area-tools.js';
import { createStorageQueueTools } from '../pi/storage-queue-tools.js';
import { createMemoryPiStore } from '../pi/store.js';
import { createXSearchTool } from '../pi/x-search-tool.js';
import { createProactiveMessageFeedbackTool } from '../proactive/feedback-tool.js';
import { coreGroup } from '../pi/conformance/groups/core.testkit.js';
import { factoryGroup } from '../pi/conformance/groups/factory.testkit.js';
import { projectIds } from '../pi/conformance/groups/factory-seed.testkit.js';
import { workspaceGroup } from '../pi/conformance/groups/workspace.testkit.js';
import { createBrainFixture, seededWatches } from '../pi/conformance/groups/pi-brain.testkit.js';
import { ownerMessageSource } from '../pi/conformance/shared.testkit.js';
import { createPiTurnRegistry } from '../pi/turns.js';
import { createWatchTools } from '../pi/watch/tools.js';
import type { createFakeTaskController, createFakeTaskStore } from '../pi/conformance/groups/factory-stores.testkit.js';
import { createFakeGoogle } from '../pi/conformance/groups/google-fake.testkit.js';
import { NOW, OWNER, TIME_ZONE, draftIds, eventIds, googleSeed, labelIds, mailIds } from '../pi/conformance/groups/google-seed.testkit.js';
import { composeHealthModule } from '../pi/conformance/groups/health.testkit.js';
import { seededIds } from '../pi/conformance/groups/health-data.testkit.js';
import { hours, taskIdentity } from '../pi/conformance/groups/notes-cases.testkit.js';
import { createNotesFixtures, inboxIds, personalTasks, calendarDay, type NotesFixtures } from '../pi/conformance/groups/notes-fixtures.testkit.js';
import type { McpRecord } from './parity-foundry.testkit.js';
import { liveTurn, voiceTurn } from './parity-turns.testkit.js';
import {
  closeParityWorlds, contextOver, createParityWorld, parityOwner, savePressReplies, sleep, until, type LiveCall, type ParityWorld, type VoiceCall, type WorldOptions,
} from './parity-world.testkit.js';

/**
 * Everyday tools through Chat, Voice and the Live entry, with the production tool handlers over in-memory or fake-Google stores.
 * Each owner request must run exactly one handler once, leave one ledger row for its message, make exactly the expected
 * external writes, stay unchanged when the surface delivers the same request again, and end with the same result and state on all three.
 */

type Surface = 'chat' | 'voice' | 'live';
const surfaces: readonly Surface[] = ['chat', 'voice', 'live'];
type Result = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

interface Call {
  readonly tool: string;
  readonly args: Record<string, unknown> | (() => Record<string, unknown>);
  /** A refused call still counts as one run with one ledger row. A list names the surfaces that refuse it by design. */
  readonly refused?: true | readonly Surface[];
}

interface Action extends Call {
  readonly said: string;
  /** More calls PI makes in the same turn, after the first. */
  readonly then?: readonly Call[];
  /** Handlers the called tool runs itself, such as the browser task's own PC steps; they get no ledger row of their own. */
  readonly inner?: readonly string[];
  /** A read leaves state alone; anything else must change it (Google actions are checked by their writes instead). */
  readonly read?: true;
  /** Google requests that change something; per surface where the behaviour differs by design. */
  readonly writes?: number | Readonly<Record<Surface, number>>;
  /** Maps provider requests (iPhone lookups and window commands, or server lookups). */
  readonly external?: number | Readonly<Record<Surface, number>>;
  /** Fields that differ by design between Chat and speech: `verify` pins both values, the cross-surface comparison skips them. */
  readonly channelKeys?: readonly string[];
  /** This delete only asks; `deletionTurns` replaces the single turn with the question and Dan's answers. */
  readonly deletion?: Deletion;
  /** What Dan does outside the conversation while the tool waits for him, such as answering its card. */
  readonly during?: (world: ParityWorld) => Promise<void>;
  /** What Dan does outside the conversation once the turn and its redelivery are done. */
  readonly after?: () => Promise<void>;
  readonly verify: (result: Result, surface: Surface, results: readonly Result[], tools: readonly McpRecord[]) => void | Promise<void>;
}

interface Deletion {
  readonly confirmTool: 'calendar_confirm_change' | 'mail_confirm_action';
  readonly card: 'calendar_change' | 'delete';
  readonly summary: RegExp;
  /** The path of the one Google request the approval may make. */
  readonly path: string;
  readonly exists: () => boolean;
}

interface Domain {
  readonly options: WorldOptions;
  readonly writes: () => readonly string[];
  /** What the domain's stores hold, to compare before and after each action and between surfaces. */
  readonly state: () => Promise<unknown>;
  /** Attaches fakes that need the running app, such as the iPhone. */
  readonly connect?: (world: ParityWorld) => Promise<void>;
  readonly external?: () => readonly unknown[];
  readonly close?: () => void;
  readonly actions: readonly Action[];
}

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });

function google(actions: (fake: ReturnType<typeof createFakeGoogle>) => readonly Action[], seed = googleSeed()): Domain {
  const fake = createFakeGoogle({ seed, down: new Set<string>(), now: () => NOW, timeZone: TIME_ZONE, owner: OWNER });
  return {
    options: { googleFake: { client: fake.client, now: () => NOW } },
    writes: () => fake.requests().filter(request => !request.startsWith('GET ') && !request.endsWith('/token')),
    state: async () => null,
    actions: actions(fake),
  };
}

const startsAt = (event: { start?: { dateTime?: string } } | undefined) => Date.parse(event?.start?.dateTime ?? '');

const calendar = () => google(fake => [
  {
    tool: 'calendar_add_travel_buffer', said: 'add the confirmed travel time before my dentist appointment', writes: 1,
    args: { fromEventId: eventIds.dentist, summary: 'Travel to dentist', description: '18-minute route from the confirmed email.', startDateTime: '2026-11-24T13:42:00+01:00', endDateTime: '2026-11-24T14:00:00+01:00' },
    verify: () => { expect(fake.findEvents('Travel to dentist')).toHaveLength(1); },
  },
  {
    tool: 'calendar_move_event', said: 'move my dentist appointment to Monday', writes: 1,
    args: { eventId: eventIds.dentist, startDateTime: '2026-11-30T14:00:00+01:00', endDateTime: '2026-11-30T14:45:00+01:00' },
    verify: () => { expect(startsAt(fake.event(eventIds.dentist))).toBe(Date.parse('2026-11-30T14:00:00+01:00')); },
  },
  {
    tool: 'calendar_update_event', said: 'rename the quarterly review and say that it is in room 4', writes: 1,
    args: { eventId: eventIds.review, title: 'Quarterly review (room 4)', location: 'Room 4, Aarhus' },
    verify: result => {
      expect(fake.event(eventIds.review)).toMatchObject({ summary: 'Quarterly review (room 4)', location: 'Room 4, Aarhus' });
      expect(result.detail).toMatch(/^Place saved\. Use any matching drive/u);
    },
  },
  {
    tool: 'calendar_delete_event', said: 'delete the old subscription call from my calendar',
    args: { eventId: eventIds.oldCall },
    deletion: {
      confirmTool: 'calendar_confirm_change', card: 'calendar_change', summary: /^Delete .+ from Google Calendar\.$/u,
      path: `/calendars/primary/events/${eventIds.oldCall}`, exists: () => fake.event(eventIds.oldCall) !== undefined,
    },
    verify: () => {},
  },
  {
    tool: 'calendar_create_events', said: 'book both the meeting with Mette and training tomorrow', writes: 2,
    args: { events: [
      { subject: 'Meeting with Mette', startDateTime: '2026-11-24T15:00:00+01:00', endDateTime: '2026-11-24T16:00:00+01:00' },
      { subject: 'Training', startDateTime: '2026-11-24T17:30:00+01:00', endDateTime: '2026-11-24T18:30:00+01:00' },
    ] },
    verify: () => {
      expect(fake.findEvents('Meeting with Mette')).toHaveLength(1);
      expect(fake.findEvents('Training')).toHaveLength(1);
    },
  },
  {
    tool: 'calendar_today_agenda', said: 'what is on my calendar today?', read: true, writes: 0, args: {},
    verify: result => { expect(JSON.stringify(result.events)).toContain('Sync with Anna'); },
  },
  {
    tool: 'calendar_find_free_slots', said: 'when am I free for an hour today?', read: true, writes: 0,
    args: { startDateTime: '2026-11-23T08:00:00+01:00', endDateTime: '2026-11-23T18:00:00+01:00', durationMinutes: 60 },
    verify: result => { expect(result.slots.length).toBeGreaterThan(0); },
  },
]);

const mail = () => google(fake => [
  {
    tool: 'mail_send', said: 'send an email to Anna that I cannot meet tomorrow', writes: 1,
    args: { to: ['anna@example.com'], subject: 'Tomorrow', body: 'Hi Anna, I cannot meet tomorrow. Would Wednesday work? Dan' },
    verify: () => { expect(fake.sent().filter(sent => JSON.stringify(sent).includes('Would Wednesday work'))).toHaveLength(1); },
  },
  {
    tool: 'mail_draft_reply', said: 'reply to Anna that I got the invoice and will pay on Friday', writes: 1,
    args: { messageId: mailIds.invoice, replyBody: 'Thanks, I will pay it on Friday.' },
    verify: () => { expect(fake.drafts().filter(draft => draft.body.includes('will pay it on Friday'))).toHaveLength(1); },
  },
  {
    tool: 'mail_update_draft', said: 'change my draft to Anna to say I will pay by Friday and want a receipt', writes: 1,
    args: { draftId: draftIds.invoiceReply, to: ['anna@example.com'], subject: 'Re: Invoice 2026-114 for November', body: 'Hi Anna, I will pay by Friday. Please send the receipt. Dan' },
    verify: () => { expect(fake.drafts().find(draft => draft.draftId === draftIds.invoiceReply)?.body).toContain('send the receipt'); },
  },
  {
    tool: 'mail_archive', said: 'archive the club newsletter', writes: 1, args: { messageId: mailIds.archiveMe },
    verify: () => { expect(fake.message(mailIds.archiveMe)?.labelIds).not.toContain('INBOX'); },
  },
  {
    tool: 'mail_label', said: 'label the train receipt as Receipts and mark it as read', writes: 1,
    args: { messageId: mailIds.labelMe, add: ['Receipts'], remove: ['UNREAD'] },
    verify: () => { expect(fake.message(mailIds.labelMe)?.labelIds).toContain(labelIds.receipts); },
  },
  {
    tool: 'mail_delete_draft', said: 'delete my meeting notes draft', args: { draftId: draftIds.notes },
    deletion: {
      confirmTool: 'mail_confirm_action', card: 'delete', summary: /^Permanently delete the Gmail draft /u,
      path: `/users/me/drafts/${draftIds.notes}`, exists: () => fake.drafts().some(draft => draft.draftId === draftIds.notes),
    },
    verify: () => {},
  },
  {
    tool: 'mail_list_drafts', said: 'show my email drafts', read: true, writes: 0, args: {},
    verify: result => { expect(result.drafts.length).toBeGreaterThanOrEqual(2); },
  },
]);

/** One time for all three surfaces, so their reminders can be compared exactly. */
const dentistReminderAt = hours(2);

/** Dan's iPhone on screen: it acknowledges every window command and answers a location request. */
async function connectIphone(world: ParityWorld, commands: Result[], windows: readonly Result[] = []): Promise<void> {
  const phone = world.app.workspaceCommands.connect(parityOwner, (event, data) => {
    if (event !== 'workspace-command') return true;
    const { command } = data as unknown as { command: Result };
    commands.push(command);
    const location = command.operation === 'current-location'
      ? { latitude: 12.3456, longitude: 23.4567, accuracyMeters: 8, observedAt: new Date().toISOString(), streetAddress: 'Example Street 4' }
      : undefined;
    queueMicrotask(() => {
      world.app.workspaceCommands.acknowledge(parityOwner, phone.sessionId, command.commandId, true, undefined, undefined, undefined, location);
    });
    return true;
  }, false, undefined, undefined, 'session-ios-1');
  await world.app.inject({ method: 'POST', url: '/now/workspace/state', headers: { authorization: 'Bearer a.b.c' }, payload: {
    sessionId: phone.sessionId, contextPanelOpen: false, device: { kind: 'phone', preciseLocation: true }, windows,
  } });
}

function notes(): Domain {
  const commands: Result[] = [];
  let fixtures!: NotesFixtures;
  return {
    options: {
      modules: store => {
        fixtures = createNotesFixtures(contextOver(store));
        // The three findings are created together, so their order would follow random ids.
        const list = fixtures.proactive.items.list.bind(fixtures.proactive.items);
        fixtures.proactive.items.list = async (...args) => (await list(...args)).map(item => ({
          ...item,
          createdAt: new Date(Date.UTC(2026, 10, 21, 0, 0, ['Rain', 'The ', 'Dent'].indexOf(item.title.slice(0, 4)))).toISOString(),
        }));
        return fixtures.modules;
      },
      ownerInteractions: createOwnerInteractionsFake(parityOwner),
      // Finding feedback only acts on a request Dan made in the last 15 minutes.
      messageClock: () => new Date(),
    },
    writes: () => [],
    external: () => commands,
    connect: world => connectIphone(world, commands),
    state: async () => ({
      files: [...fixtures.vault.files].sort(([left], [right]) => left.localeCompare(right)),
      memory: [...fixtures.memory.records],
      reminders: fixtures.reminders.snapshot(),
      suggestions: {
        settings: await fixtures.proactive.settings.read(),
        findings: (await fixtures.proactive.items.list('all', 10, new Date())).map(({ title, state, feedback }) => ({ title, state, feedback }))
          .sort((left, right) => left.title.localeCompare(right.title)),
      },
    }),
    actions: [
      {
        tool: 'memory_remember', said: 'Remember that I drink tea at four in the afternoon',
        args: { category: 'preference', key: 'tea-time', content: 'Dan drinks tea at four in the afternoon.' },
        verify: result => { expect(result).toMatchObject({ key: 'tea-time', changed: true }); },
      },
      {
        tool: 'memory_forget', said: 'Forget that I need to service the bike', args: { memoryId: '4' },
        verify: () => { expect(fixtures.memory.records.has('4')).toBe(false); },
      },
      {
        tool: 'vault_delete', said: 'Delete my old shopping list', args: { path: 'General/Old shopping list.md' },
        verify: () => { expect(fixtures.vault.files.has('General/Old shopping list.md')).toBe(false); },
      },
      {
        tool: 'vault_task_edit', said: 'Move the quarterly report task and make it high priority',
        args: () => {
          const task = taskIdentity(fixtures, personalTasks, 'Send the quarterly report');
          return { ...task, newText: task.text, due: calendarDay(5), priority: 'high' };
        },
        verify: result => { expect(result).toMatchObject({ text: 'Send the quarterly report', dueDate: calendarDay(5), priority: 'high' }); },
      },
      {
        tool: 'inbox_capture', said: 'I should compare bike lights for the winter',
        args: { title: 'Compare bike lights for winter', note: 'Dan wants brighter lights before the dark months.' },
        verify: result => { expect(result).toMatchObject({ created: true }); },
      },
      {
        tool: 'inbox_close', said: 'Bin the garden beds idea', args: { id: inboxIds.gardenBeds, reason: 'Dan said to bin it' },
        verify: result => { expect(result).toMatchObject({ title: 'Plan the garden beds' }); },
      },
      {
        tool: 'owner_reminders', said: 'Remind me in two hours to call the dentist',
        args: { operation: 'create', task: 'Call the dentist', fireAt: dentistReminderAt },
        verify: result => { expect(result).toMatchObject({ operation: 'create', created: true }); },
      },
      {
        tool: 'memory_search', said: 'How do I take my coffee?', read: true, args: { query: 'coffee' },
        verify: result => { expect(JSON.stringify(result)).toContain('coffee black'); },
      },
      {
        tool: 'memory_correct', said: 'Actually the Jarvis backend now runs in Sweden Central',
        args: { memoryId: '2', content: 'The Jarvis backend runs on Azure Container Apps in Sweden Central.' },
        verify: () => { expect(JSON.stringify([...fixtures.memory.records.values()])).toContain('in Sweden Central'); },
      },
      {
        tool: 'memory_list', said: 'What do you remember about me?', read: true, args: {},
        verify: result => { expect(result.count).toBeGreaterThanOrEqual(3); },
      },
      {
        tool: 'inbox_items', said: 'What is in my inbox?', read: true, args: {},
        verify: result => { expect(JSON.stringify(result.items)).toContain('Compare bike lights for winter'); },
      },
      {
        tool: 'memory_history', said: 'How has that memory changed?', read: true, args: { memoryId: '3' },
        verify: result => { expect(result.versions).toHaveLength(2); },
      },
      {
        tool: 'show_knowledge', said: 'Show my reading list in the knowledge graph', read: true, args: { query: 'reading list' },
        verify: result => { expect(result.type).toBe('generated-view'); expect(fixtures.recordedGraphs.at(-1)?.query).toBe('reading list'); },
      },
      {
        tool: 'proactive_recent_items', said: 'What have you found for me?', read: true, args: { state: 'all', limit: 5 },
        verify: result => { expect(result.count).toBe(3); },
      },
      {
        tool: 'proactive_preferences', said: 'Pause your suggestions', args: { operation: 'update', paused: true },
        verify: result => { expect(result).toMatchObject({ saved: true, paused: true }); },
      },
      {
        tool: 'proactive_preferences', said: 'Are your suggestions paused?', read: true, args: { operation: 'read' },
        verify: result => { expect(JSON.stringify(result)).toContain('"paused":true'); },
      },
      {
        // The finding's id exists once the fixture is built, and Dan's words have to name it.
        tool: 'proactive_item_feedback', get said() { return `rate ${fixtures.findingIds[1]} useful`; },
        args: () => ({ itemId: fixtures.findingIds[1]!, action: 'useful' }),
        verify: result => { expect(result).toMatchObject({ saved: true, feedback: 'useful' }); },
      },
    ],
  };
}

function health(): Domain {
  let stores!: ReturnType<typeof composeHealthModule>['stores'];
  const signal = () => AbortSignal.timeout(10_000);
  const meals = async () => (await stores.nutrition.history({ limit: 100 }, signal())) as unknown as { rows: Result[] };
  const sessions = async () => (await stores.workouts.history({ limit: 50 }, signal())) as unknown;
  const captured = (result: Result, surface: Surface) => expect(result.record.capture_method).toBe(surface === 'chat' ? 'text' : 'voice');
  const domain: Domain = {
    options: {
      modules: store => {
        const composed = composeHealthModule(contextOver(store));
        stores = composed.stores;
        return [composed.module];
      },
    },
    writes: () => [],
    connect: world => connectIphone(world, []),
    state: async () => ({ meals: await meals(), sessions: await sessions() }),
    actions: [
      {
        tool: 'health_food', said: 'Log yoghurt: 200 kcal, protein 10 g, carbs 20 g', args: { operation: 'log_exact' },
        verify: (result, surface) => {
          expect(result).toMatchObject({ status: 'committed', record: { meal_name: 'yoghurt', energy_kcal: 200 } });
          captured(result, surface);
        },
      },
      {
        tool: 'health_food', said: 'Log my favourite oatmeal', args: { operation: 'log_favorite' },
        verify: (result, surface) => {
          expect(result).toMatchObject({ status: 'committed', record: { meal_name: 'Oatmeal with berries' } });
          captured(result, surface);
        },
      },
      {
        tool: 'gym_sessions', said: 'log a 45 minute running workout',
        args: { operation: 'create', values: { sessionType: 'cardio', durationMinutes: 45, note: 'Running' } },
        verify: result => { expect(result).toMatchObject({ replayed: false, entry: { sessionType: 'cardio', durationMinutes: 45 } }); },
      },
      {
        tool: 'gym_sessions', said: 'delete my football session', args: { operation: 'delete', id: seededIds.sessionToDelete },
        verify: result => { expect(result.entry.deletedAt).not.toBeNull(); },
      },
      {
        tool: 'gym_sessions', said: 'show my latest workouts', read: true, args: { operation: 'list' },
        verify: result => { expect(result.items.length).toBeGreaterThanOrEqual(4); },
      },
      {
        tool: 'health_saved_food', said: 'what is saved for my protein shake?', read: true, args: { operation: 'lookup_saved', name: 'Protein shake' },
        verify: result => { expect(result).toMatchObject({ status: 'available', source: 'favorite', intakeLogged: false }); },
      },
      {
        tool: 'health_nutrition_suggest', said: 'how much protein do I still need today?', read: true, args: {},
        verify: result => { expect(result).toMatchObject({ kcal: { state: 'ready' }, protein: { state: 'ready' } }); },
      },
      {
        tool: 'health_nutrition_history', said: 'what did I eat that weekend?', read: true,
        // Meals logged here take the message time, which the test world pins to 21 November.
        args: { operation: 'get_nutrition_history', startDate: '2026-11-21', endDate: '2026-11-22' },
        verify: result => { expect(JSON.stringify(result.meals)).toContain('yoghurt'); },
      },
      {
        tool: 'health_coach_status', said: 'how am I doing on recovery?', read: true, args: { operation: 'get_coach_status' },
        verify: result => { expect(result.health.status).toBe('available'); },
      },
      {
        tool: 'health_show', said: 'show me my sleep this week', read: true,
        args: () => ({ source: healthQuerySources.sleep, startDate: dayKey(new Date(Date.now() - 6 * 86_400_000)), endDate: dayKey(new Date()) }),
        // Chat draws the view on its reply; a call opens a window on the iPhone instead.
        channelKeys: ['operation'],
        verify: (result, surface) => {
          expect(result.view).toMatchObject({ renderer: 'table', operation: surface === 'chat' ? 'attached' : expect.stringMatching(/created|refreshed/u) });
        },
      },
      {
        tool: 'health_summary', said: 'how is my week of training going?', read: true, args: { operation: 'get_health_summary' },
        verify: result => { expect(result.status).toBe('available'); },
      },
    ],
  };
  // Every health turn compares the meal log, and each meal records whether it was typed or spoken.
  return { ...domain, actions: domain.actions.map(action => ({ ...action, channelKeys: ['capture_method', ...(action.channelKeys ?? [])] })) };
}

const nativeFetch = globalThis.fetch;

/** Destinations the project-work guard refused. Checked after each test, so a tool that swallows the error still fails it. */
const refusedFetches: string[] = [];

/** `fetch` for this test's own loopback fakes only, and never through a redirect. */
function fakesOnly(real: typeof fetch, origins: ReadonlySet<string>): typeof fetch {
  return async (input, init) => {
    const { origin } = new URL(input instanceof Request ? input.url : input);
    if (!origins.has(origin)) {
      refusedFetches.push(origin);
      throw new Error(`Unexpected destination ${origin}: only the fake GitHub and this test's loopback fakes may be fetched.`);
    }
    return real(input, { ...init, redirect: 'error' });
  };
}

/** Dan's own project work: the production Factory tools over in-memory stores and the fake GitHub. */
function projectWork(real: typeof fetch = nativeFetch): Domain {
  const previousFetch = globalThis.fetch;
  const fakes = new Set<string>();
  // The GitHub stand-in passes every other host to the fetch it replaces.
  globalThis.fetch = fakesOnly(real, fakes);
  const group = factoryGroup({ config, owner: parityOwner, down: new Set<string>(), ownerMessage: { id: '0', text: '', sessionId: '0' } });
  const fetchGitHub = globalThis.fetch;
  const { taskStore, taskController, projectStore } = group.appOptions as unknown as {
    readonly taskStore: ReturnType<typeof createFakeTaskStore>;
    readonly taskController: ReturnType<typeof createFakeTaskController>;
    readonly projectStore: ReturnType<typeof createFakeProjectStore>;
  };
  const github = async (path: string) => (await fetchGitHub(`https://api.github.com/repos/DanAakesen/jarvis${path}`, {
    headers: { authorization: 'Bearer fixture' },
  })).json() as Promise<Result[]>;
  const openIssues = async () => (await github('/issues?state=all&per_page=100'))
    .map(issue => ({ number: issue.number, title: issue.title, state: issue.state, comments: issue.comments }));
  const tasks = async () => (await taskStore.list({ limit: 100, offset: 0 }))
    .map(task => ({ id: task.id, state: task.state, title: task.title, issueNumber: task.issueNumber, agent: task.agent }));
  const taskState = async (id: string) => (await taskStore.get(id, 1, 0))!.state;
  const projects = async () => (await projectStore.list()).map(({ id, name, description }) => ({ id, name, description }));
  return {
    options: {
      modules: () => group.modules,
      appOptions: { ...group.appOptions, settingsStore: createSettingsFake(), ownerInteractions: createOwnerInteractionsFake(parityOwner) },
    },
    writes: () => [],
    state: async () => ({ issues: await openIssues(), tasks: await tasks(), projects: await projects(), steered: [...taskController.steered] }),
    connect: async world => { if (world.liveOrigin) fakes.add(world.liveOrigin); },
    close: () => { group.close?.(); globalThis.fetch = previousFetch; },
    actions: [
      {
        tool: 'list_projects', said: 'which projects do I have?', read: true, args: {},
        verify: result => { expect(result.map((project: Result) => project.name)).toEqual(expect.arrayContaining(['Jarvis', 'Garden Notes'])); },
      },
      {
        tool: 'get_release', said: 'what went into the latest release?', read: true, args: { releaseId: '11' },
        verify: result => { expect(result.release.version).toBe('2026.11.20.1'); },
      },
      {
        tool: 'list_capabilities', said: 'what do you need to create an issue?', read: true, args: { tool: 'create_issue' },
        verify: result => { expect(result.name).toBe('create_issue'); },
      },
      {
        tool: 'get_work_status', said: 'how is issue 701 going in Jarvis', read: true, args: { project: 'Jarvis', issueNumber: 701 },
        verify: result => { expect(result).toMatchObject({ verdict: 'in_progress', pullRequests: [{ number: 705 }] }); },
      },
      {
        tool: 'list_tasks', said: 'what is running right now', read: true, args: { state: 'Running' },
        verify: result => { expect(result.tasks.map((task: Result) => task.id)).toEqual(expect.arrayContaining(['101', '102', '105', '107'])); },
      },
      {
        tool: 'get_task', said: 'what is task 101 doing', read: true, args: { taskId: '101' },
        verify: result => { expect(result).toMatchObject({ state: 'Running', activity: 'Running the web tests' }); },
      },
      {
        tool: 'pr_get', said: 'show me pull request 705', read: true, args: { number: 705 },
        verify: result => { expect(JSON.stringify(result)).toContain('jarvis/p11-02'); },
      },
      {
        tool: 'list_releases', said: 'what has been released in Jarvis', read: true, args: { projectId: projectIds.jarvis },
        verify: result => { expect(result.releases).toHaveLength(1); },
      },
      {
        tool: 'get_deployment_status', said: 'is Jarvis deployed', read: true, args: { projectId: projectIds.jarvis },
        verify: result => { expect(JSON.stringify(result)).toContain('success'); },
      },
      {
        tool: 'create_issue', said: 'create an issue for a weekly workout summary in Jarvis',
        args: { title: 'Show a weekly workout summary', body: 'One line per week with sessions and total minutes.', executor: 'none' },
        verify: async (result) => {
          expect((await openIssues()).filter(issue => issue.title.includes('Show a weekly workout summary'))).toHaveLength(1);
          expect(result.url).toContain('/DanAakesen/jarvis/issues/');
        },
      },
      {
        tool: 'issue_comment', said: 'comment on issue 700 that the fix is in progress', args: { issueNumber: 700, text: 'The fix is in progress.' },
        verify: async (result) => {
          expect(result).toMatchObject({ status: 'commented', number: 700 });
          expect((await github('/issues/700/comments')).filter(comment => comment.body.includes('The fix is in progress.'))).toHaveLength(1);
        },
      },
      {
        tool: 'start_issue', said: 'start work on issue 703', args: { issue: 703 },
        verify: result => { expect(result.issue.number).toBe(703); expect(result.task.id).toMatch(/^\d+$/u); },
      },
      {
        tool: 'steer_task', said: 'tell task 107 to search titles first', args: { taskId: '107', message: 'Search titles first.' },
        verify: () => { expect(taskController.steered.filter(entry => entry.taskId === '107')).toHaveLength(1); },
      },
      {
        tool: 'pause_task', said: 'pause task 102', args: { taskId: '102' },
        verify: async () => { expect(await taskState('102')).toBe('Paused'); },
      },
      {
        tool: 'resume_task', said: 'resume task 103', args: { taskId: '103' },
        verify: async () => { expect(await taskState('103')).toBe('Running'); },
      },
      {
        tool: 'cancel_task', said: 'cancel task 105', args: { taskId: '105' },
        verify: async () => { expect(await taskState('105')).toBe('Cancelled'); },
      },
      {
        tool: 'create_task', said: 'create a coding task to add a watering schedule page to Garden Notes',
        args: { projectId: projectIds.garden, prompt: 'Add a watering schedule page to Garden Notes.' },
        verify: result => { expect(result.task.state).toBe('Ready'); },
      },
      {
        tool: 'repo_issues', said: 'are there open issues about the login?', read: true, args: { state: 'open', kind: 'issue', query: 'login' },
        verify: result => { expect(result.results.map((row: Result) => row.number)).toContain(704); },
      },
      {
        tool: 'checks_list', said: 'did the checks pass on pull request 705?', read: true, args: { number: 705 },
        verify: result => { expect(result.checks).toHaveLength(2); },
      },
      {
        tool: 'repo_overview', said: 'give me an overview of the Jarvis repository', read: true, args: {},
        verify: result => { expect(result.repository).toBe('DanAakesen/jarvis'); },
      },
      {
        tool: 'repo_list', said: 'which files are in the root?', read: true, args: { path: '.' },
        verify: result => { expect(result.entries.map((entry: Result) => entry.name)).toContain('README.md'); },
      },
      {
        tool: 'repo_read', said: 'read me the readme', read: true, args: { path: 'README.md' },
        verify: result => { expect(result.content).toContain('# Jarvis'); },
      },
      {
        tool: 'repo_search', said: 'search the code for factory', read: true, args: { query: 'factory' },
        verify: result => { expect(result.results.length).toBeGreaterThan(0); },
      },
      {
        tool: 'pr_diff', said: 'what changed in pull request 705?', read: true, args: { number: 705 },
        verify: result => { expect(result.files).toHaveLength(2); },
      },
      {
        tool: 'pr_reviews', said: 'are there review comments on 705?', read: true, args: { number: 705 },
        verify: result => { expect(result.threads.map((thread: Result) => thread.resolved)).toEqual([false, true]); },
      },
      {
        tool: 'ci_log', said: 'why did run 9001 fail?', read: true, args: { runId: 9001 },
        verify: result => { expect(result).toMatchObject({ jobs: ['backend tests'], redacted: true }); },
      },
      {
        tool: 'github_capabilities', said: 'what may you do on GitHub?', read: true, args: {},
        verify: result => { expect(result.permissions.issues).toBe('write'); },
      },
      {
        tool: 'github_read', said: 'open issue 700', read: true, args: { operation: 'issue_get', number: 700 },
        verify: result => { expect(result.title).toBe('Deploy smoke test issue'); },
      },
      {
        tool: 'github_write', said: 'close issue 716 as not planned',
        args: { operation: 'issue_update', number: 716, state: 'closed', stateReason: 'not_planned' },
        verify: async () => { expect((await openIssues()).find(issue => issue.number === 716)?.state).toBe('closed'); },
      },
      {
        tool: 'set_task_model', said: 'let Copilot take task 106', args: { taskId: '106', agent: 'copilot' },
        verify: result => { expect(result.agent).toBe('copilot'); },
      },
      {
        tool: 'retry_task', said: 'retry task 104', args: { taskId: '104' },
        verify: async () => { expect(await taskState('104')).toBe('Ready'); },
      },
      {
        tool: 'update_project', said: 'describe Garden Notes as watering notes',
        args: { projectId: projectIds.garden, description: 'Notes about watering the garden.' },
        verify: async () => {
          expect((await projects()).find(project => project.id === projectIds.garden)?.description).toBe('Notes about watering the garden.');
        },
      },
      {
        tool: 'archive_project', said: 'archive the old experiments project', args: { projectId: projectIds.old },
        verify: result => { expect(result).toMatchObject({ status: 'archived', name: 'Old Experiments' }); },
      },
      {
        tool: 'create_project', said: 'create a project for a pocket planner',
        args: { name: 'pocket-planner', description: 'A small planner that lives in my pocket.' },
        verify: async result => {
          expect(result.repository).toBe('DanAakesen/pocket-planner');
          expect((await projects()).filter(project => project.name === 'pocket-planner')).toHaveLength(1);
        },
      },
      {
        tool: 'manage_repository', said: 'add the recipe box repository as a project', args: { repository: 'DanAakesen/recipe-box' },
        verify: async () => { expect((await projects()).filter(project => project.name === 'recipe-box')).toHaveLength(1); },
      },
    ],
  };
}

/** Settings, status, usage, jobs and page navigation: the production core tools over the core group's in-memory stores. */
function settingsAndStatus(): Domain {
  const group = coreGroup({ config, owner: parityOwner, down: new Set<string>(), ownerMessage: { id: '0', text: '', sessionId: '0' } });
  // The world registers core and conversation itself, and the iPhone below replaces the group's browser tab and iPhone.
  const core = group.modules.find(module => module.id === 'core')!;
  const extra = group.modules.filter(module => module.id !== 'core' && module.id !== 'conversation');
  const appOptions: Record<string, unknown> = { ...group.appOptions };
  delete appOptions.workspaceCommands;
  delete appOptions.uiNavigation;
  const { settingsStore, backgroundJobStore, containerAppScaler, credentialStatusStore } = group.appOptions as unknown as {
    readonly settingsStore: ReturnType<typeof createSettingsFake>;
    readonly backgroundJobStore: ReturnType<typeof createBackgroundJobFake>;
    readonly containerAppScaler: ReturnType<typeof createContainerAppScalerFake>;
    readonly credentialStatusStore: ReturnType<typeof createCredentialStatusFake>;
  };
  // The fixture starts its running jobs in parallel; a fixed order keeps the three worlds comparable.
  for (const read of ['list', 'listVisible'] as const) {
    const unordered = backgroundJobStore[read]!.bind(backgroundJobStore);
    backgroundJobStore[read] = async (...args: []) => [...await unordered(...args)].sort((left, right) => left.title.localeCompare(right.title));
  }
  const commands: Result[] = [];
  const settings = async () => await settingsStore.read() as Record<string, string>;
  const { foundryAgentAdmin, modelCatalogue } = group.appOptions as unknown as {
    readonly foundryAgentAdmin: ReturnType<typeof foundryProjectFixture>['admin'];
    readonly modelCatalogue: { readonly deployments: readonly { readonly name: string }[] };
  };
  const agent = async (input: Parameters<typeof foundryAgentAdmin>[0]) => await foundryAgentAdmin(input, new AbortController().signal) as Result;
  const deploymentNames = () => modelCatalogue.deployments.map(deployment => deployment.name);
  const received = (operation: string) => commands.filter(command => command.operation === operation);
  const read = { read: true, external: 0 } as const;
  const opens = (said: string, page: string, section?: string): Action => ({
    tool: 'workspace_command', said, read: true, external: 1,
    args: { commandId: `open-${page}`, operation: 'navigate', page, ...(section ? { section } : {}) },
    verify: result => {
      expect(result).toMatchObject({ applied: true, page });
      expect(received('navigate').at(-1)).toMatchObject({ page, ...(section ? { section } : {}) });
    },
  });
  return {
    options: {
      modules: () => [{ id: 'parity-core-ready', tools: [], registerRoutes: async () => {}, registerServices: core.registerServices }, ...extra],
      // Sleeping is refused while tasks are active; this task store has none.
      appOptions: { ...appOptions, taskStore: { withNoActiveTasks: async (write: () => Promise<unknown>) => ({ kind: 'idle', value: await write() }) } } as Domain['options']['appOptions'],
    },
    writes: () => [],
    state: async () => ({
      settings: await settings(),
      chatAssignment: await group.appOptions!.piSettings!.read(),
      jobs: (await backgroundJobStore.list(parityOwner)).map(job => `${job.title}:${job.status}`),
      replicas: await containerAppScaler.getMinimumReplicas(),
      credentials: (await credentialStatusStore.list(parityOwner)).map(({ name, status }) => ({ name, status })),
      renewals: credentialStatusStore.renewals.length,
      agent: await agent({ operation: 'read', agent: 'fixture-agent' }),
      deployments: deploymentNames(),
    }),
    external: () => commands,
    connect: world => connectIphone(world, commands, [{ viewId: 'week-plan', title: 'Week plan', state: 'open', placement: 'auto', front: true, content: 'Monday: dentist at two.' }]),
    close: () => group.close?.(),
    actions: [
      {
        tool: 'get_settings', said: 'what are my settings?', ...read, args: {},
        verify: result => { expect(result.settings).toBeDefined(); expect(result.options).toBeDefined(); },
      },
      {
        tool: 'get_settings', said: 'where was my phone last?', ...read, args: { area: 'location' },
        verify: result => { expect(result).toMatchObject({ state: 'ok' }); expect(JSON.stringify(result.facts)).toContain('Aarhus'); },
      },
      {
        tool: 'update_settings', said: 'hide the work and keep answers balanced', external: 0,
        args: { settings: { presentation: { showWork: false }, personality: { responseStyle: 'balanced' } } },
        verify: async () => { expect(await settings()).toMatchObject({ 'presentation.show_work': 'false', 'personality.response_style': '"balanced"' }); },
      },
      {
        tool: 'set_jarvis_model', said: 'switch to the Luna model', external: 0, args: { model: 'gpt-6-luna' },
        verify: async result => {
          expect(result).toMatchObject({ model: 'gpt-6-luna' });
          expect(await group.appOptions!.piSettings!.read()).toMatchObject({ model: 'gpt-6-luna', reasoningEffort: 'medium' });
          expect(JSON.stringify(await settings())).not.toContain('gpt-6-luna');
        },
      },
      {
        tool: 'set_theme', said: 'use dark mode', external: 0, args: { tokens: { appearance: 'dark' } },
        verify: async result => { expect(result).toMatchObject({ updated: true }); expect(JSON.stringify(await settings())).toContain('dark'); },
      },
      {
        tool: 'update_profile', said: 'remember that short project updates help me', external: 0,
        args: { aboutMe: 'Short project updates are useful.' },
        verify: async result => {
          expect(result).toMatchObject({ updated: ['About me'] });
          expect(JSON.stringify(await settings())).toContain('Short project updates are useful.');
        },
      },
      {
        tool: 'proactive_x_watch', said: 'keep an eye on X for train closures', external: 0,
        args: { operation: 'add', kind: 'topic', interest: 'Local train service closures' },
        verify: async result => {
          expect(result).toMatchObject({ status: 'saved' });
          expect(JSON.stringify(await settings())).toContain('Local train service closures');
        },
      },
      {
        tool: 'proactive_x_watch', said: 'what do you follow for me on X?', ...read, args: { operation: 'list' },
        verify: result => { expect(JSON.stringify(result.watches)).toContain('Local train service closures'); },
      },
      {
        tool: 'get_status_summary', said: 'what is going on right now?', ...read, args: {},
        verify: result => { expect(result.summary).toContain('1 running task, 1 task needing attention, 1 release or deployment update'); },
      },
      {
        tool: 'get_system_health', said: 'is everything working?', ...read, args: {},
        verify: result => { expect(JSON.stringify(result)).toContain('"status":"ok"'); },
      },
      {
        tool: 'get_usage', said: 'what has Jarvis cost this week?', ...read, args: { period: '7d' },
        verify: result => { expect(result).toMatchObject({ period: '7d', total: expect.any(Object) }); },
      },
      {
        tool: 'list_jobs', said: 'what jobs are running?', ...read, args: {},
        verify: result => { expect(JSON.stringify(result)).toContain('Cheap flights to Lisbon'); },
      },
      {
        tool: 'get_job', said: 'did the keynote report finish?', ...read, args: { jobId: seededJobIds.done },
        verify: result => { expect(result.job).toMatchObject({ status: 'done', title: 'Ignite keynote overview' }); },
      },
      {
        tool: 'cancel_job', said: 'stop the flight search', external: 0, args: { query: 'Cheap flights' },
        verify: async result => {
          expect(result).toMatchObject({ cancelled: 'Cheap flights to Lisbon' });
          expect((await backgroundJobStore.list(parityOwner)).find(job => job.title === 'Cheap flights to Lisbon')?.status).not.toBe('running');
        },
      },
      {
        tool: 'backend_sleep', said: 'put the backend to sleep', external: 0, args: { operation: 'sleep' },
        verify: async result => {
          expect(result).toMatchObject({ status: 'requested', state: 'asleep' });
          expect(await containerAppScaler.getMinimumReplicas()).toBe(0);
        },
      },
      {
        tool: 'renew_credential', said: 'renew the Codex login', external: 0, args: { name: 'codex-login' },
        verify: () => { expect(credentialStatusStore.renewals).toHaveLength(1); },
      },
      {
        tool: 'read_backend_logs', said: 'any errors in the last quarter hour?', ...read, args: {},
        verify: result => { expect(result).toMatchObject({ status: 'ok', trust: 'untrusted_evidence' }); },
      },
      {
        tool: 'get_current_location', said: 'where am I now?', read: true, external: 1, args: {},
        verify: result => { expect(result).toMatchObject({ streetAddress: 'Example Street 4', accuracyMeters: 8 }); },
      },
      opens('open my settings for appearance', 'settings', 'appearance'),
      opens('show me the usage page', 'usage'),
      opens('go back to the home page', 'home'),
      {
        tool: 'read_window', said: 'read me what is in the week plan window', ...read, args: { viewId: 'week-plan' },
        verify: result => { expect(result).toMatchObject({ viewId: 'week-plan', untrusted: true }); expect(JSON.stringify(result)).toContain('dentist at two'); },
      },
      {
        tool: 'show_in_chat', said: 'show tomorrow as a forecast card', ...read, refused: ['voice', 'live'],
        args: group.cases.show_in_chat![0]!.arguments as Record<string, unknown>,
        // A card belongs to a typed reply; a spoken turn is told to use a window instead.
        channelKeys: ['blockId', 'refused', 'shown', 'block', 'type', 'attached', 'status', 'message', 'confirmation'],
        verify: (result, surface) => {
          if (surface === 'chat') expect(result.blockId).toEqual(expect.any(String));
          else expect(JSON.stringify(result)).toContain('workspace_command');
        },
      },
      {
        tool: 'attachment_list', said: 'which files have I shared?', ...read, args: {},
        verify: result => { expect(JSON.stringify(result)).toContain('household-budget.txt'); expect(JSON.stringify(result)).toContain('receipt.jpg'); },
      },
      {
        tool: 'attachment_read', said: 'what does my budget say about rent?', ...read, args: { id: attachmentIds.budget },
        verify: result => { expect(result.content).toContain('Rent: 9,800 DKK'); },
      },
      {
        tool: 'manage_foundry_agent', said: 'which Foundry agents do I have?', ...read, args: { operation: 'list' },
        verify: result => { expect(result.entries.map((entry: Result) => entry.name)).toEqual(['fixture-agent']); },
      },
      {
        tool: 'manage_foundry_agent', said: 'move the fixture agent to model B', external: 0,
        args: { operation: 'create_version', agent: 'fixture-agent', expectedServingVersion: '1', expectedLatestVersion: '1', model: 'model-b' },
        verify: async result => {
          expect(result).toMatchObject({ version: '2', servingVersion: '1' });
          expect((await agent({ operation: 'list_versions', agent: 'fixture-agent' })).entries).toHaveLength(2);
        },
      },
      {
        tool: 'manage_foundry_agent', said: 'serve that new version', external: 0,
        args: { operation: 'activate', agent: 'fixture-agent', expectedServingVersion: '1', version: '2' },
        verify: async () => { expect(await agent({ operation: 'read', agent: 'fixture-agent' })).toMatchObject({ servingVersion: '2', model: 'model-b' }); },
      },
      {
        tool: 'manage_model_deployment', said: 'which models are deployed?', ...read, args: { action: 'list' },
        verify: result => { expect(result.deployments.map((entry: Result) => entry.name)).toContain('text-embedding-3-large'); },
      },
      {
        tool: 'manage_model_deployment', said: 'deploy the new Luna model', external: 0,
        args: { action: 'create', model: 'gpt-6-luna', version: '2026-10-15', sku: 'GlobalStandard', capacity: 10 },
        verify: result => {
          expect(result).toMatchObject({ name: 'gpt-6-luna-2026-10-15', status: 'accepted' });
          expect(deploymentNames().filter(name => name === 'gpt-6-luna-2026-10-15')).toHaveLength(1);
        },
      },
      {
        tool: 'manage_model_deployment', said: 'delete the unused embedding deployment', external: 0,
        args: { action: 'delete', name: 'text-embedding-3-large' },
        verify: () => { expect(deploymentNames()).not.toContain('text-embedding-3-large'); },
      },
    ],
  };
}

const phoneMaps: Readonly<Record<Surface, number>> = { chat: 1, voice: 2, live: 2 };
// Only how the card reached the screen differs: attached to a typed reply, or opened on the phone for a spoken one.
const phoneKeys = ['cardDisplay', 'presentation'];
const timedEvent = (start: string, end: string, extra: Record<string, unknown>) =>
  ({ status: 'confirmed', start: { dateTime: start }, end: { dateTime: end }, ...extra });

/** The iPhone as Jarvis sees it: it acknowledges each command and uploads a lookup's card before the tool reads it. */
async function connectPhone(world: ParityWorld, commands: Result[], answer: 'applies' | 'refuses' | 'never' = 'applies') {
  const headers = { authorization: 'Bearer a.b.c' };
  const places = (command: Result) => {
    if (command.ordinal) return [{ name: 'Bike Shed South', address: 'Example Lane 2', travelSeconds: 600 }];
    if (command.query === 'Bike shop') return [
      { name: 'Bike Shed North', address: 'Example Road 9', travelSeconds: 300 },
      { name: 'Bike Shed South', address: 'Example Lane 2', travelSeconds: 600 }];
    return [{ name: String(command.query), address: 'Example Way 3', ...(command.searchOnly ? {} : { travelSeconds: 900 }) }];
  };
  // It streams under the owner session the Live call signs in with, as on Dan's iPhone.
  const phone = world.app.workspaceCommands.connect(parityOwner, (event, data) => {
    if (event !== 'workspace-command') return true;
    const { command } = data as unknown as { command: Result };
    commands.push(command);
    if (answer === 'never') return true;
    const found = command.operation === 'apple-maps' ? places(command) : undefined;
    queueMicrotask(async () => {
      if (answer === 'refuses') {
        world.app.workspaceCommands.acknowledge(parityOwner, phone.sessionId, command.commandId, false, 'Plain text is not shown as a window.', 'refused');
        return;
      }
      world.app.workspaceCommands.acknowledge(parityOwner, phone.sessionId, command.commandId, true, undefined, undefined,
        found && { matches: found.length, spoken: command.speakResult === true,
          ...(command.nearest ? { nearest: true, originSource: 'precise_iphone' as const } : {}) });
      // 'Silent Studio' is acknowledged but its card is never shared, as with an older or interrupted iPhone.
      if (found && command.query !== 'Silent Studio') await world.app.inject({ method: 'PUT', url: `/now/workspace/maps/${command.commandId}`, headers, payload: {
        sessionId: phone.sessionId, jpeg: '/9j/AAAAAAAAAAAA/9k=', expiresAt: Date.now() + 60_000,
        places: found.map(place => ({ ...place, latitude: 56, longitude: 10 })) } });
    });
    return true;
  }, false, undefined, undefined, 'session-ios-1');
  await world.app.inject({ method: 'POST', url: '/now/workspace/state', headers, payload: {
    sessionId: phone.sessionId, windows: [], contextPanelOpen: false, device: { kind: 'phone', appleMaps: true, appleMapsNearest: true } } });
  return phone;
}

function mapsOnIphone(): Domain {
  const seed = googleSeed();
  seed.events.push(
    timedEvent('2026-12-01T18:00:00+01:00', '2026-12-01T19:00:00+01:00', { id: 'padel', summary: 'Padel' }),
    timedEvent('2026-12-01T17:30:00+01:00', '2026-12-01T18:00:00+01:00', { id: 'ownerdrive', summary: 'Home to Nørre Hall' }),
    timedEvent('2026-11-30T09:00:00+01:00', '2026-11-30T10:00:00+01:00', { id: 'haircut', summary: 'Haircut' }),
    // A drive Jarvis added earlier that Dan then moved earlier.
    timedEvent('2026-11-30T08:00:00+01:00', '2026-11-30T08:30:00+01:00', { id: travelLegIds('haircut').there, summary: 'Drive to Salon Saks' }),
    timedEvent('2026-12-02T12:00:00+01:00', '2026-12-02T13:00:00+01:00', { id: 'lunch', summary: 'Lunch' }),
    timedEvent('2026-12-03T10:00:00+01:00', '2026-12-03T11:00:00+01:00', { id: 'studio', summary: 'Studio visit' }),
  );
  const commands: Result[] = [];
  const lastLookup = () => commands.filter(command => command.operation === 'apple-maps').at(-1)!;
  // The reply is the only voice: the phone is never asked to read a result over it.
  const silent = () => expect(commands.filter(command => 'speakResult' in command)).toEqual([]);
  const card = (result: Result, surface: Surface) => expect(result.cardDisplay).toBe(surface === 'chat' ? 'attached' : 'displayed');
  let lookupId = '';
  const domain = google(fake => [
    {
      tool: 'apple_maps', said: 'where is Café Norden?', read: true, writes: 0, external: phoneMaps,
      args: { query: 'Café Norden', searchOnly: true }, channelKeys: phoneKeys,
      verify: (result, surface) => {
        expect(result).toMatchObject({ source: 'iphone', matches: 1, place: { name: 'Café Norden', address: 'Example Way 3' } });
        card(result, surface);
        silent();
      },
    },
    {
      tool: 'apple_maps', said: 'how long is the drive to the dentist tomorrow at two?', read: true, writes: 0, external: phoneMaps,
      args: { query: 'Tandlæge Hansen', arriveBy: '2026-11-24T14:00:00+01:00', bufferMinutes: 5 }, channelKeys: phoneKeys,
      verify: (result, surface) => {
        expect(result).toMatchObject({ source: 'iphone', matches: 1 });
        card(result, surface);
        expect(result.route).toEqual({ ordinal: 1, mode: 'driving', durationSeconds: 900, arriveBy: '2026-11-24T14:00:00+01:00', leaveBy: '2026-11-24T12:40:00.000Z' });
      },
    },
    {
      tool: 'apple_maps', said: 'find a bike shop near Aarhus H', read: true, writes: 0, external: phoneMaps,
      args: { query: 'Bike shop', origin: 'Aarhus H', mode: 'walking' }, channelKeys: [...phoneKeys, 'lookupId'],
      verify: (result) => {
        expect(result).toMatchObject({ source: 'iphone', matches: 2, lookupId: expect.any(String) });
        lookupId = result.lookupId as string;
        expect(result.places?.map((place: Result) => place.name)).toEqual(['Bike Shed North', 'Bike Shed South']);
      },
    },
    {
      tool: 'apple_maps', said: 'take the second one', read: true, writes: 0, external: phoneMaps,
      args: () => ({ lookupId, ordinal: 2 }), channelKeys: phoneKeys,
      verify: (result, surface) => {
        expect(result).toMatchObject({ source: 'iphone', matches: 1, place: { name: 'Bike Shed South' }, route: { durationSeconds: 600 } });
        expect(lastLookup()).toMatchObject({ lookupId, ordinal: 2 });
        card(result, surface);
      },
    },
    {
      tool: 'apple_maps', said: 'lunch is at the nearest Corner Cafe', writes: 1, external: phoneMaps,
      args: { query: 'Corner Cafe', nearest: true, arriveBy: '2026-12-02T12:00:00+01:00' }, channelKeys: [...phoneKeys, 'detail'],
      then: [{ tool: 'calendar_update_event', args: { eventId: 'lunch', location: 'Corner Cafe' } }],
      // The closest match is named for the reply, and stays an answer: it never becomes a drive.
      verify: (result, _surface, results) => {
        expect(result).toMatchObject({ nearest: true, place: { name: 'Corner Cafe' }, route: { durationSeconds: 900 } });
        expect(results[1]!.travel).toBeUndefined();
        expect(fake.event(travelLegIds('lunch').there)).toBeUndefined();
        silent();
      },
    },
    {
      tool: 'apple_maps', said: 'add a drive from the dentist to the sports hall', writes: 1, external: phoneMaps,
      args: { query: 'Sports hall', origin: 'Tandlæge Hansen, Aarhus', mode: 'driving' }, channelKeys: phoneKeys,
      then: [{ tool: 'calendar_add_travel_buffer', args: { fromEventId: eventIds.dentist, from: 'Tandlæge Hansen', to: 'Sports hall',
        summary: 'Drive to Sports hall', startDateTime: '2026-11-24T14:45:00+01:00', endDateTime: '2026-11-24T15:00:00+01:00' } }],
      verify: () => { expect(fake.findEvents('Drive to Sports hall')).toHaveLength(1); },
    },
    {
      tool: 'calendar_add_travel_buffer', said: 'add the drive before padel', writes: 0, external: 0,
      args: { toEventId: 'padel', from: 'Home', to: 'Nørre Hall', summary: 'Drive to padel',
        startDateTime: '2026-12-01T17:40:00+01:00', endDateTime: '2026-12-01T18:00:00+01:00' },
      verify: result => { expect(result).toMatchObject({ changed: false, eventId: 'ownerdrive', detail: 'Travel already exists.' }); },
    },
    {
      tool: 'apple_maps', said: 'the Friday call is at the Fitness Centre', writes: 2, external: phoneMaps,
      args: { query: 'Fitness Centre', arriveBy: '2026-11-27T15:00:00+01:00' }, channelKeys: [...phoneKeys, 'detail', 'travel'],
      then: [{ tool: 'calendar_update_event', args: { eventId: eventIds.oldCall, location: 'Fitness Centre' } }],
      verify: (_result, _surface, results) => {
        expect(fake.event(eventIds.oldCall)).toMatchObject({ location: 'Fitness Centre' });
        expect(results[1]!.travel?.status).toBe('completed');
        expect(startsAt(fake.event(travelLegIds(eventIds.oldCall).there))).toBe(Date.parse('2026-11-27T13:45:00Z'));
      },
    },
    {
      tool: 'calendar_update_event', said: 'the haircut is at Salon Saks, add the drive', writes: 1, external: 0,
      args: { eventId: 'haircut', location: 'Salon Saks' }, channelKeys: ['detail', 'changed', 'changes', 'start', 'end'],
      then: [{ tool: 'calendar_add_travel_buffer', args: { toEventId: 'haircut', from: 'Home', to: 'Salon Saks', summary: 'Drive to Salon Saks',
        startDateTime: '2026-11-30T08:40:00+01:00', endDateTime: '2026-11-30T09:00:00+01:00' } }],
      // The time Dan gave the existing drive stays.
      verify: () => {
        expect(startsAt(fake.event(travelLegIds('haircut').there))).toBe(Date.parse('2026-11-30T08:00:00+01:00'));
      },
    },
    {
      tool: 'apple_maps', said: 'the studio visit is at Silent Studio', writes: 1, external: phoneMaps,
      args: { query: 'Silent Studio', arriveBy: '2026-12-03T10:00:00+01:00' }, channelKeys: [...phoneKeys, 'detail'],
      then: [{ tool: 'calendar_update_event', args: { eventId: 'studio', location: 'Silent Studio' } }],
      // The iPhone never shares the card: the wait ends, the reply is told so, and no place, time or drive is made up.
      verify: (result, surface, results) => {
        expect(result).toMatchObject({ source: 'iphone', matches: 1, details: expect.stringContaining('Do not guess them') });
        for (const key of ['place', 'places', 'route', 'routes']) expect(result).not.toHaveProperty(key);
        card(result, surface);
        expect(results[1]!.travel).toBeUndefined();
        expect(fake.event('studio')).toMatchObject({ location: 'Silent Studio' });
        expect(fake.event(travelLegIds('studio').there)).toBeUndefined();
        silent();
      },
    },
  ], seed);
  return { ...domain, options: { ...domain.options, iphoneVoice: true },
    connect: async world => { await connectPhone(world, commands); }, external: () => commands };
}

function mapsOnServer(): Domain {
  const calls: string[] = [];
  const place = { name: 'Musikhuset', address: 'Example Square 1', latitude: 56, longitude: 10, mapsUrl: 'https://maps.apple.com/place?id=1' };
  const server: AppleMapsServer = {
    search: async query => { calls.push(`search ${query}`); return [place]; },
    route: async request => {
      calls.push(`route ${request.destination}`);
      return { mapsUrl: 'https://maps.apple.com/directions?destination=x', route: {
        from: { name: request.origin }, to: { name: request.destination }, mode: request.mode ?? 'driving', distanceMeters: 8_000,
        durationSeconds: 900, ...(request.arriveBy ? { arriveBy: request.arriveBy, leaveBy: new Date(Date.parse(request.arriveBy) - 900_000).toISOString() } : {}),
      } };
    },
  };
  const domain = google(fake => [
    {
      tool: 'apple_maps', said: 'where is Musikhuset?', read: true, writes: 0, external: 1, args: { query: 'Musikhuset', searchOnly: true },
      verify: result => { expect(result).toMatchObject({ source: 'server', matches: 1, places: [{ name: 'Musikhuset' }] }); },
    },
    {
      tool: 'apple_maps', said: 'how long is the drive from home to Musikhuset?', read: true, writes: 0, external: 1,
      args: { query: 'Musikhuset', origin: 'Home', arriveBy: '2026-11-24T19:00:00+01:00' },
      verify: result => { expect(result).toMatchObject({ source: 'server', route: { durationSeconds: 900, leaveBy: '2026-11-24T17:45:00.000Z' } }); },
    },
    {
      tool: 'apple_maps', said: 'find the nearest pharmacy', read: true, writes: 0, external: 0, refused: true,
      args: { query: 'pharmacy', nearby: 'category' },
      verify: result => { expect(result.refused).toBe(deviceOnlyRefusal); },
    },
    {
      tool: 'apple_maps', said: 'the Friday call is at the Fitness Centre', writes: 2, external: 1,
      args: { query: 'Fitness Centre', origin: 'Home', arriveBy: '2026-11-27T15:00:00+01:00' }, channelKeys: ['detail', 'travel'],
      then: [{ tool: 'calendar_update_event', args: { eventId: eventIds.oldCall, location: 'Fitness Centre' } }],
      verify: (_result, _surface, results) => {
        expect(results[1]!.travel?.status).toBe('completed');
        expect(fake.event(travelLegIds(eventIds.oldCall).there)?.summary).toBe('Drive to Fitness Centre (estimate)');
      },
    },
  ]);
  return { ...domain, options: { ...domain.options, appleMapsServer: server }, external: () => calls };
}

/** Separate turns: Jarvis may move a drive it added, but never one Dan has since adjusted or removed. */
function adjustedDrives(): Domain {
  const seed = googleSeed();
  seed.events.push(
    timedEvent('2026-11-30T09:00:00+01:00', '2026-11-30T10:00:00+01:00', { id: 'haircut', summary: 'Haircut' }),
    timedEvent('2026-12-02T12:00:00+01:00', '2026-12-02T13:00:00+01:00', { id: 'lunch', summary: 'Lunch' }),
  );
  const haircutDrive = travelLegIds('haircut').there;
  const lunchDrive = travelLegIds('lunch').there;
  const drive = (event: 'haircut' | 'lunch', start: string) => ({
    toEventId: event, from: 'Home', to: event === 'haircut' ? 'Salon Saks' : 'Corner Cafe',
    summary: event === 'haircut' ? 'Drive to Salon Saks' : 'Drive to Corner Cafe',
    startDateTime: start, endDateTime: event === 'haircut' ? '2026-11-30T09:00:00+01:00' : '2026-12-02T12:00:00+01:00',
  });
  return google(fake => {
    const startOf = (id: string) => startsAt(fake.event(id));
    const at = (iso: string) => Date.parse(iso);
    /** What Dan does in his calendar app, outside Jarvis. */
    const dan = (id: string, change: Record<string, unknown>) => {
      const event = fake.event(id)!;
      Object.assign(event, change, { revision: (event.revision ?? 0) + 1 });
    };
    const added = (id: string, start: string) => (result: Result) => {
      expect(result).toMatchObject({ status: 'completed', eventId: id });
      expect(startOf(id)).toBe(at(start));
    };
    const kept = (id: string, start: string) => (result: Result) => {
      expect(result).toMatchObject({ status: 'completed', changed: false, eventId: id, detail: expect.stringContaining('calendar_update_event') });
      expect(startOf(id)).toBe(at(start));
    };
    return [
      {
        tool: 'calendar_add_travel_buffer', said: 'add the drive before my haircut', writes: 1,
        args: drive('haircut', '2026-11-30T08:40:00+01:00'),
        verify: result => {
          added(haircutDrive, '2026-11-30T08:40:00+01:00')(result);
          dan(haircutDrive, { start: { dateTime: '2026-11-30T08:20:00+01:00', timeZone: 'Europe/Copenhagen' } });
        },
      },
      {
        tool: 'calendar_add_travel_buffer', said: 'check the drive before my haircut', writes: 0,
        args: drive('haircut', '2026-11-30T08:45:00+01:00'), verify: kept(haircutDrive, '2026-11-30T08:20:00+01:00'),
      },
      {
        tool: 'calendar_update_event', said: 'leave for the haircut at a quarter past eight', writes: 1,
        args: { eventId: haircutDrive, startDateTime: '2026-11-30T08:15:00+01:00', endDateTime: '2026-11-30T09:00:00+01:00' },
        verify: (_result, _surface, _results, tools) => {
          expect(startOf(haircutDrive)).toBe(at('2026-11-30T08:15:00+01:00'));
          // The description PI is actually given names all three surfaces.
          const described = tools.flatMap(record => record.tool === 'find_tools' ? (record.outcome.body as Result).result.tools as Result[] : [])
            .filter(tool => tool.name === 'calendar_update_event').map(tool => tool.description as string);
          expect(described.length).toBeGreaterThan(0);
          for (const description of described) {
            expect(description).toContain('In Chat, Voice and Live, for a missing place first use apple_maps driving');
          }
        },
      },
      {
        tool: 'calendar_add_travel_buffer', said: 'add travel for my haircut', writes: 0,
        args: drive('haircut', '2026-11-30T08:40:00+01:00'), verify: kept(haircutDrive, '2026-11-30T08:15:00+01:00'),
      },
      {
        tool: 'calendar_add_travel_buffer', said: 'add the drive before lunch', writes: 1,
        args: drive('lunch', '2026-12-02T11:40:00+01:00'), verify: added(lunchDrive, '2026-12-02T11:40:00+01:00'),
      },
      {
        tool: 'calendar_add_travel_buffer', said: 'add the lunch drive again', writes: 0,
        args: drive('lunch', '2026-12-02T11:40:00+01:00'),
        verify: result => { expect(result).toMatchObject({ changed: false, eventId: lunchDrive }); },
      },
      {
        // Jarvis's own untouched drive may still follow a new estimate, and says what changed.
        tool: 'calendar_add_travel_buffer', said: 'traffic is worse before lunch, leave earlier', writes: 1,
        args: drive('lunch', '2026-12-02T11:30:00+01:00'),
        verify: result => {
          added(lunchDrive, '2026-12-02T11:30:00+01:00')(result);
          expect(result.changes).toEqual([expect.stringContaining('time from')]);
        },
      },
      {
        tool: 'calendar_add_travel_buffer', said: 'leave even earlier for lunch', writes: 1,
        args: drive('lunch', '2026-12-02T11:20:00+01:00'),
        verify: result => {
          added(lunchDrive, '2026-12-02T11:20:00+01:00')(result);
          dan(lunchDrive, { status: 'cancelled' });
        },
      },
      {
        tool: 'calendar_add_travel_buffer', said: 'add the lunch drive', writes: 0,
        args: drive('lunch', '2026-12-02T11:40:00+01:00'),
        verify: result => {
          expect(result).toMatchObject({ status: 'conflict', eventId: lunchDrive, detail: expect.stringContaining('Dan removed') });
          expect(fake.event(lunchDrive)).toMatchObject({ status: 'cancelled' });
        },
      },
    ];
  }, seed);
}

/** Ids, hashes and clock readings differ between worlds; what Dan asked for must not. */
const normalize = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null, (_key, entry: unknown) => entry instanceof Map ? [...entry] : typeof entry === 'bigint' ? String(entry) : entry)
  .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?\.\d+Z/gu, '<time>')
  // Capture lines and reminders also carry the wall clock, and the surfaces run in different minutes.
  .replace(/(Dan, \d{1,2} \p{L}{3,4} |"localTime":")\d{2}:\d{2}/gu, '$1<clock>')
  .replace(/("(?:startedSecondsAgo|ageMinutes)":)\d+/gu, '$1"<elapsed>"')
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<uuid>')
  .replace(/\b[0-9a-f]{40}([0-9a-f]{24})?\b/gu, '<hash>')
  .replace(/\b(?=\d*[a-f])[0-9a-f]{8}\b/gu, '<id>')
  .replace(/jarvis-message:\d+/gu, 'jarvis-message:<id>')
  .replace(/("(?:sourceMessageId|messageId|sessionId|source_message_id)":)"?\d+"?(?=[,}\]])/gu, '$1"<id>"'));

const without = (value: unknown, keys: readonly string[]): unknown => JSON.parse(JSON.stringify(value,
  (key, entry: unknown) => keys.includes(key) ? undefined : entry));

interface Said { readonly tool: string; readonly result: unknown; readonly state: unknown; readonly writes: readonly string[] }

interface Speaker {
  /** Says it and waits for the turn to finish; returns a redelivery of that same request. */
  readonly say: (text: string, turn: number) => Promise<() => Promise<void>>;
  /** What the Live model was last handed to say. Live stores no line of its own for a refused turn. */
  readonly told?: () => string;
  /** The reply text Chat streamed for its last turn. */
  readonly streamed?: () => string;
  readonly end: () => Promise<void>;
}

async function speaker(surface: Surface, world: ParityWorld): Promise<Speaker> {
  if (surface === 'chat') {
    let streamed = '';
    return {
      async say(text) {
        const turn = await world.chat.turn(text);
        expect(turn.status).toBe(200);
        streamed = turn.events.filter(event => event.name === 'delta').map(event => String(event.data.text)).join('');
        const messageId = latestDan(world).id;
        return async () => { await world.chat.reattach(turn.sessionId, messageId); };
      },
      streamed: () => streamed,
      end: async () => {},
    };
  }
  if (surface === 'voice') {
    const call: VoiceCall = await world.openVoice();
    return {
      async say(text, turn) {
        const said = call.say(text);
        await voiceTurn(world, call, turn);
        return async () => { said.replay(); await call.settle(); };
      },
      end: () => call.end(),
    };
  }
  const call: LiveCall = await world.openLive();
  return {
    async say(text, turn) {
      const delegation = call.say(text);
      await liveTurn(world, call, turn);
      return async () => { call.redeliver(delegation); };
    },
    told: () => {
      const output = call.outputs().at(-1)?.output;
      return String(output?.answer ?? output?.message ?? '');
    },
    end: () => call.end(),
  };
}

const latestDan = (world: ParityWorld) => world.store.messages.filter(message => message.role === 'dan').at(-1)!;

const calls = (action: Action): readonly Call[] => [action, ...(action.then ?? [])];
const handlerRuns = (action: Action): readonly string[] => [...calls(action).map(call => call.tool), ...(action.inner ?? [])];
const refusedOn = (call: Call, surface: Surface) => call.refused === true || (call.refused?.includes(surface) ?? false);

const savedId = (number: number) => `5eed0000-0000-4000-8000-${String(number).padStart(12, '0')}`;

/** Chat attaches a window to its reply; speech says it was opened. */
const openedOn = (surface: Surface, spoken: RegExp) => surface === 'chat' ? /attached to this chat reply/u : spoken;

/** Pins, saved windows and Folio, plus the quick lookups Dan asks for in passing: the production workspace group's tools. */
function savedThings(): Domain {
  const group = workspaceGroup({ config, owner: parityOwner, down: new Set<string>(), ownerMessage: { id: '0', text: '', sessionId: '0' } });
  const commands: Result[] = [];
  let app!: ParityWorld['app'];
  const items = async () => (await app.inject({ method: 'GET', url: '/workspaces', headers: { authorization: 'Bearer a.b.c' } })).json() as Result;
  const { workspaceHtmlArtifacts } = group.appOptions as unknown as { readonly workspaceHtmlArtifacts: InMemoryHtmlArtifacts };
  const training = async () => (await workspaceHtmlArtifacts.read(savedId(5), parityOwner, AbortSignal.timeout(1_000))) as Result;
  const opened = () => commands.filter(command => command.operation === 'create' || command.operation === 'update');
  const read = { read: true } as const;
  return {
    options: { modules: () => group.modules, appOptions: group.appOptions, iphoneVoice: true },
    writes: () => [],
    state: async () => ({ ...await items(), training: await training() }),
    external: () => commands,
    connect: async world => { app = world.app; await connectIphone(world, commands); },
    close: () => group.close?.(),
    actions: [
      {
        tool: 'pins_list', said: 'what have I pinned?', ...read, args: {},
        verify: result => { expect(result.pins.map((pin: Result) => pin.viewId)).toEqual(['usage-month', 'spending-overview', 'garden-plan-graph']); },
      },
      {
        tool: 'pin_restore', said: 'bring back my usage pin', ...read, args: { viewId: 'usage-month' },
        verify: result => {
          expect(result).toMatchObject({ viewId: 'usage-month', restored: true });
          expect(opened().at(-1)).toMatchObject({ viewId: 'usage-month' });
        },
      },
      {
        tool: 'workspaces_search', said: 'find my saved Ignite research', ...read, args: { q: 'Ignite' },
        verify: result => { expect(result.items.map((item: Result) => item.id)).toEqual([`research:${savedId(2)}`]); },
      },
      {
        tool: 'workspaces_open', said: 'open the Ignite research again', ...read, args: { query: 'Ignite research' },
        verify: result => { expect(result).toMatchObject({ kind: 'research', opened: true }); },
      },
      {
        tool: 'folio_search', said: 'which pictures have you made for me?', ...read, args: { kind: 'image' },
        verify: result => { expect(result.items.map((item: Result) => item.id)).toContain(`image:${savedId(3)}`); },
      },
      {
        tool: 'folio_open', said: 'show me the red bicycle picture', ...read, args: { id: `image:${savedId(3)}` },
        verify: result => { expect(result).toMatchObject({ kind: 'image', opened: true }); },
      },
      {
        tool: 'workspaces_manage', said: 'rename that scratch page to Old scratch', args: { action: 'rename', id: `html_app:${savedId(7)}`, title: 'Old scratch' },
        verify: async () => { expect(JSON.stringify(await items())).toContain('Old scratch'); },
      },
      {
        tool: 'folio_manage', said: 'pin the Folio scratch page', args: { action: 'pin', query: 'Folio scratch' },
        verify: result => { expect(result).toMatchObject({ id: `html_app:${savedId(6)}`, pinned: true }); },
      },
      {
        tool: 'read_html_view', said: 'what does my spending page say?', ...read, args: { artifactId: savedId(1) },
        verify: result => { expect(result.html).toContain('Groceries 3,200 kr'); },
      },
      {
        tool: 'weather', said: 'how is the weather in Aarhus?', ...read, args: { location: 'Aarhus', days: 2, report: false },
        // Speech shows a chart with workspace_command, so only its reads carry the handle for it. Reading opens nothing.
        external: 0, channelKeys: ['workspaceView'],
        verify: (result, surface) => {
          expect(result.forecast).toHaveLength(2);
          if (surface === 'chat') expect(result).not.toHaveProperty('workspaceView');
          else expect(result.workspaceView).toEqual({
            version: 1, title: 'Weather in Aarhus', renderer: 'chart',
            data: { forecastId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u) },
            source: { id: 'now', status: 'complete', updatedAt: result.issuedAt },
          });
        },
      },
      {
        tool: 'search_web', said: 'search the web for the library opening hours', ...read, args: { query: 'opening hours of Aarhus public library' },
        verify: result => { expect(result.results).toHaveLength(2); },
      },
      {
        tool: 'create_html_view', said: 'make me a little tomato harvest tracker',
        args: {
          title: 'Tomato harvest tracker', html: htmlDocument('Tomato harvest tracker', '<p>Week 1: 12 tomatoes.</p>'),
          sources: [{ title: 'Growing tomatoes', url: 'https://example.org/tomatoes' }],
        },
        channelKeys: ['confirmation'],
        verify: async (result, surface) => {
          expect(result.confirmation).toMatch(openedOn(surface, /sandboxed workspace/u));
          expect((await items()).items.filter((item: Result) => item.title === 'Tomato harvest tracker')).toHaveLength(1);
        },
      },
      {
        tool: 'update_html_view', said: 'change my training log to squats',
        args: { artifactId: savedId(5), html: htmlDocument('Weekly training log', '<p>Monday: squats 5x5.</p>') },
        channelKeys: ['confirmation'],
        verify: async (result, surface) => {
          expect(result).toMatchObject({ artifactId: savedId(5) });
          expect(result.confirmation).toMatch(openedOn(surface, /existing workspace window/u));
          expect((await training()).html).toContain('Monday: squats 5x5.');
        },
      },
      {
        tool: 'image_generation', said: 'draw me a lighthouse at sunrise', args: { prompt: 'A lighthouse on a rocky coast at sunrise' },
        channelKeys: ['confirmation'],
        verify: (result, surface) => {
          expect(result.confirmation).toMatch(openedOn(surface, /opened in the workspace/u));
          expect(result.artifactId).toEqual(expect.any(String));
        },
      },
    ],
  };
}

/** A Jarvis storage account in memory: a change to any queue or message is visible in `queues`, and every delete is logged. */
function storageAccount() {
  const queues = new Map<string, { id: string; text: string; hidden: boolean }[]>([['events', [{ id: 'queue-message-1', text: 'status', hidden: false }]]]);
  const deletions: string[] = [];
  let sent = 1;
  const messages = (queue: string) => queues.get(queue)!;
  const service = {
    listQueues: () => ({ byPage: () => ({ [Symbol.asyncIterator]: async function* () {
      yield { queueItems: [...queues.keys()].map(name => ({ name })), continuationToken: undefined };
    } }) }),
    getQueueClient: (queue: string) => ({
      getProperties: async () => ({ approximateMessagesCount: messages(queue).length }),
      createIfNotExists: async () => {
        const succeeded = !queues.has(queue);
        if (succeeded) queues.set(queue, []);
        return { succeeded };
      },
      sendMessage: async (text: string) => {
        const id = `queue-message-${++sent}`;
        messages(queue).push({ id, text, hidden: false });
        return { messageId: id };
      },
      peekMessages: async () => ({ peekedMessageItems: messages(queue).filter(message => !message.hidden)
        .map(message => ({ messageId: message.id, messageText: message.text })) }),
      receiveMessages: async () => {
        const message = messages(queue).find(candidate => !candidate.hidden);
        if (message) message.hidden = true;
        return { receivedMessageItems: message ? [{ messageId: message.id, popReceipt: `receipt-${message.id}`, messageText: message.text }] : [] };
      },
      deleteMessage: async (id: string) => {
        deletions.push(`message ${queue}/${id}`);
        queues.set(queue, messages(queue).filter(message => message.id !== id));
      },
      delete: async () => { deletions.push(`queue ${queue}`); queues.delete(queue); },
    }),
  };
  return { service, deletions, queues };
}

function confirmationRows(): ConfirmationStore {
  const rows = new Map<string, 'pending' | 'approved' | 'rejected'>();
  return {
    async createConfirmation(id) { rows.set(id, 'pending'); },
    async resolveConfirmation(id, _owner, _conversation, decision) {
      if (rows.get(id) !== 'pending') return null;
      const status = decision === 'approve' ? 'approved' : 'rejected';
      rows.set(id, status);
      return status;
    },
    async expireConfirmation(id) { return rows.delete(id); },
    async expirePendingConfirmations() { rows.clear(); },
    async cancelConfirmation(id) { rows.delete(id); },
    async consumeApproval(id) { return rows.get(id) === 'approved' && rows.delete(id); },
  };
}

/** PI's own records and tools, and the storage queues with the card Dan taps before anything in them is deleted. */
function piRecords(): Domain {
  const account = storageAccount();
  const feedback = createMemoryPiStore();
  const searches: Result[] = [];
  const read = { read: true } as const;
  const signal = () => AbortSignal.timeout(1_000);
  const rating = async () => {
    const [vote] = await feedback.proactiveMessageVotes(parityOwner, signal());
    return vote ? { messageId: vote.messageId, rating: vote.rating, text: vote.text } : null;
  };
  const queued = () => [...account.queues].map(([name, messages]) => ({ name, messages: messages.map(message => ({ ...message })) }));
  let received!: Result;

  // Dan answers the card while the tool is still waiting for him; nothing may be deleted before that.
  const taps = (decision: 'approve' | 'reject', deletedBefore: number) => async (world: ParityWorld) => {
    await vi.waitFor(() => { expect(world.app.ownerInteractions!.pendingBrowserConfirmations()).toHaveLength(1); }, { timeout: 10_000 });
    expect(account.deletions).toHaveLength(deletedBefore);
    const { id } = world.app.ownerInteractions!.pendingBrowserConfirmations()[0]!;
    const response = await world.app.inject({
      method: 'POST', url: `/now/confirmations/${id}`,
      headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json' }, payload: { decision },
    });
    expect(response.statusCode).toBe(204);
  };
  const reportsMessage = () => ({ queue: 'reports', messageId: received.messageId, popReceipt: received.popReceipt });

  return {
    options: {
      iphoneVoice: true,
      ownerInteractions: createOwnerInteractionService({ ownerObjectId: parityOwner, store: confirmationRows() }),
      modules: store => {
        const brain = createBrainFixture(contextOver(store));
        void feedback.recordMessage({
          ownerObjectId: parityOwner, runId: 'fixture-wake', sessionId: '1', messageId: '43', textHash: 'a'.repeat(64),
          text: 'The parcel is ready to collect.',
        }, new Date(), signal());
        return [{
          id: 'parity-pi-records', registerRoutes: async () => {},
          tools: [
            ...createPiAreaTools(brain.area, parityOwner),
            createXSearchTool({
              registry: createPiTurnRegistry(), now: () => new Date(),
              settings: { read: async () => ({ paused: false, sources: { x: true } }) } as never,
              search: async query => {
                searches.push({ query });
                const observedAt = '2026-11-23T09:00:00.000Z';
                return { source: 'x', state: 'ok', reason: null, observedAt,
                  facts: [{ ref: 'x:post:321', kind: 'news', label: 'X post 321', text: 'Example public release.', observedAt }] };
              },
            }),
            createProactiveMessageFeedbackTool(feedback, parityOwner),
            ...createStorageQueueTools(account.service as never),
          ],
        }];
      },
    },
    writes: () => account.deletions,
    state: async () => ({ queues: queued(), rating: await rating() }),
    external: () => searches,
    actions: [
      {
        tool: 'pi_notes_list', said: 'which things are you watching, on file?', ...read, args: { area: 'Watches', limit: 100 },
        verify: result => { expect(result.paths).toContain(`PI/Watches/${seededWatches.lookInWake}.md`); },
      },
      {
        tool: 'pi_note_read', said: 'read me the first of those records', ...read,
        args: { path: `PI/Watches/${seededWatches.lookInWake}.md`, limit: 80 },
        verify: result => { expect(result).toMatchObject({ truncated: true, content: expect.stringContaining('Keep an eye on') }); },
      },
      {
        tool: 'search_x', said: 'what is X saying about open model releases?', ...read, external: 1,
        args: { query: 'open model releases' },
        verify: result => { expect(result.posts).toMatchObject([{ url: 'https://x.com/i/status/321' }]); },
      },
      {
        tool: 'proactive_message_feedback', said: 'that parcel alert was useful', args: { messageId: '43', rating: 'useful' },
        verify: async result => {
          expect(result).toMatchObject({ saved: true, rating: 'useful' });
          expect(await rating()).toMatchObject({ messageId: '43', rating: 'useful' });
        },
      },
      {
        tool: 'azure_storage_queue_names', said: 'which storage queues are there?', ...read, args: {},
        verify: result => { expect(result.queues).toEqual(['events']); },
      },
      {
        tool: 'azure_storage_queue_properties', said: 'how many messages are in events?', ...read, args: { queue: 'events' },
        verify: result => { expect(result.approximateMessagesCount).toBe(1); },
      },
      {
        tool: 'azure_storage_queue_create', said: 'create a reports queue', args: { queue: 'reports' },
        verify: result => { expect(result.created).toBe(true); },
      },
      {
        tool: 'azure_storage_queue_send', said: 'put a weekly report note on it', args: { queue: 'reports', message: 'weekly report ready' },
        verify: () => { expect(account.queues.get('reports')).toHaveLength(1); },
      },
      {
        tool: 'azure_storage_queue_peek', said: 'peek at the reports queue', ...read, args: { queue: 'reports' },
        verify: result => { expect(result.messages).toMatchObject([{ messageText: 'weekly report ready' }]); },
      },
      {
        tool: 'azure_storage_queue_receive', said: 'receive that message', args: { queue: 'reports' },
        verify: result => {
          expect(result.messages).toMatchObject([{ messageText: 'weekly report ready' }]);
          received = result.messages[0];
        },
      },
      {
        tool: 'azure_storage_queue_delete_message', said: 'delete that message', writes: 0, refused: true,
        args: reportsMessage, during: taps('reject', 0),
        verify: result => {
          expect(JSON.stringify(result)).toContain('Dan rejected the request.');
          expect(account.queues.get('reports')).toHaveLength(1);
        },
      },
      {
        tool: 'azure_storage_queue_delete_message', said: 'no, do delete that message', writes: 1,
        args: reportsMessage, during: taps('approve', 0),
        verify: result => { expect(result).toEqual({ deleted: true }); expect(account.queues.get('reports')).toEqual([]); },
      },
      {
        tool: 'azure_storage_queue_delete', said: 'delete the reports queue', writes: 0, refused: true,
        args: { queue: 'reports' }, during: taps('reject', 1),
        verify: () => { expect(account.queues.has('reports')).toBe(true); },
      },
      {
        tool: 'azure_storage_queue_delete', said: 'yes, delete the whole reports queue', writes: 1,
        args: { queue: 'reports' }, during: taps('approve', 1),
        verify: result => { expect(result).toEqual({ deleted: true }); expect([...account.queues.keys()]).toEqual(['events']); },
      },
    ],
  };
}

/** Asking again what is waiting to be deleted: the production Calendar tools over the Google stand-in. */
const pendingDelete = () => {
  let code: unknown;
  return google(fake => [
    {
      tool: 'calendar_delete_event', said: 'delete the old subscription call', writes: 0, args: { eventId: eventIds.oldCall },
      channelKeys: ['confirmationCode', 'instruction'],
      verify: result => { code = result.confirmationCode; expect(result.status).toBe('awaiting_confirmation'); },
    },
    {
      tool: 'calendar_get_pending_change', said: 'what was it you wanted me to confirm?', read: true, writes: 0, args: {},
      channelKeys: ['confirmationCode', 'instruction'],
      verify: result => {
        expect(result).toMatchObject({
          status: 'awaiting_confirmation', confirmationCode: code, summary: expect.stringMatching(/^Delete .+ from Google Calendar\.$/u),
        });
        expect(fake.event(eventIds.oldCall)).toBeDefined();
      },
    },
  ]);
};

/** What Jarvis is watching for Dan, and finding what was said before: the production watch and conversation tools. */
function watching(): Domain {
  let brain!: ReturnType<typeof createBrainFixture>;
  let seeded = false;
  const read = { read: true } as const;
  const watch = (name: string) => brain.vault.files.get(`PI/Watches/${name}.md`);
  return {
    options: {
      modules: store => {
        const context = contextOver(store);
        brain = createBrainFixture(context);
        return [{
          id: 'pi-watches', registerRoutes: async () => {},
          // Dan's own turns never resolve a wake grant, so an empty registry is enough here.
          tools: createWatchTools({ watches: brain.watches, registry: createPiTurnRegistry(), memoryStore: ownerMessageSource(context) as never }),
        }];
      },
      // The earlier message is dated days back, so a search by date finds it and not this conversation.
      messageClock: () => (seeded ? new Date() : new Date('2026-11-10T09:00:00Z')),
    },
    writes: () => [],
    state: async () => [...brain.vault.files].filter(([path]) => path.startsWith('PI/Watches/'))
      .sort(([left], [right]) => left.localeCompare(right)),
    connect: async world => {
      const session = await world.store.createSession({ channel: 'chat', language: 'en' });
      await world.store.addMessage({ sessionId: session.id, role: 'dan', text: 'My dentist is on Harbour Street', model: null });
      seeded = true;
    },
    actions: [
      {
        tool: 'conversation_search', said: 'what did I tell you about the dentist?', ...read, args: { query: 'dentist', to: '2026-11-10' },
        verify: result => { expect(result.results.map((hit: Result) => hit.snippet)).toEqual(['My dentist is on Harbour Street']); },
      },
      {
        tool: 'watch_list', said: 'what are you watching for me?', ...read, args: {},
        verify: result => { expect(result.watches.map((item: Result) => item.title)).toEqual(expect.arrayContaining(Object.values(seededWatches))); },
      },
      {
        tool: 'watch_create', said: 'keep me updated on the release build',
        args: { title: 'Release build', text: 'Tell me when the release build is green.', nextLook: 'none' },
        verify: () => { expect(watch('Release build')).toContain('keep me updated on the release build'); },
      },
      {
        tool: 'watch_update', said: 'check the flight price every hour instead',
        args: { name: seededWatches.updateInChat, change: 'Look every hour instead.' },
        verify: () => { expect(watch(seededWatches.updateInChat)).toContain('Look every hour instead.'); },
      },
      {
        tool: 'watch_stop', said: 'stop watching the train to Aarhus',
        args: { name: seededWatches.stopInChat, reason: 'Dan said to stop.' },
        verify: result => {
          expect(result).toMatchObject({ stopped: true });
          expect(watch(seededWatches.stopInChat)).toBeUndefined();
        },
      },
    ],
  };
}

/** PC commands that only look. */
const pcReads = new Set(['active_window', 'uia_snapshot', 'window_capture', 'clipboard_read', 'browser_tabs', 'browser_snapshot']);

/** Dan's PC from his phone: the production PC, browser and watch tools against the in-process fake PC, with fake Jev and vision models. */
function pcControl(): Domain & { pc: FakePc } {
  const desktop = new DesktopPcChannel(10_000);
  const bridge = createPcModule({ desktop, pcActPlanner: createFakePcActPlanner(), pcActVisionModel: fakePcActVisionModel });
  const pc = new FakePc(desktop, { owner: parityOwner });
  pc.attach();
  const agent = createBrowserAgent(createFakeBrowserPlanner(), fakeBrowserTextModel);
  const watches: Result[] = [];
  const changes = () => pc.commands.filter(sent => !pcReads.has(sent.command));
  const sent = (command: string, args: Result = {}) => { expect(changes().at(-1)).toMatchObject({ command, arguments: args }); };
  const prompt = 'Summarise the open pull requests in this repo';
  const note = 'Meeting moved to Friday at 10:30';
  const actions: readonly Action[] = [
    { tool: 'pc_open', said: 'open Spotify on my PC', writes: 1, args: { target: 'app', value: 'Spotify' },
      verify: result => { expect(result).toMatchObject({ opened: true, app: 'Spotify' }); sent('open_app', { app: 'Spotify' }); } },
    { tool: 'pc_open', said: 'open dmi.dk on my PC', writes: 1, args: { target: 'url', value: 'https://www.dmi.dk/vejr/' },
      verify: result => { expect(result).toMatchObject({ opened: true }); sent('open_url', { url: 'https://www.dmi.dk/vejr/' }); } },
    { tool: 'pc_open', said: 'open the apps folder in the repo', writes: 1, args: { target: 'folder', value: 'jarvis/apps' },
      verify: result => { expect(result).toMatchObject({ opened: true }); sent('open_folder', { relativePath: 'jarvis\\apps' }); } },
    { tool: 'pc_act', said: 'press the Run button on my screen', writes: 1, args: { goal: 'Click the Run button' },
      verify: result => { expect(result).toMatchObject({ status: 'completed' }); sent('uia_act', { action: 'click' }); } },
    { tool: 'pc_active_window', said: 'which window is in front on my PC?', read: true, writes: 0, args: {},
      verify: result => { expect(result).toMatchObject({ title: 'Visual Studio Code' }); } },
    { tool: 'pc_media', said: 'skip to the next song on my PC', writes: 1, args: { action: 'next' },
      verify: result => { expect(result).toMatchObject({ controlled: true }); sent('media', { action: 'next' }); } },
    { tool: 'pc_clipboard_write', said: `put "${note}" on my PC clipboard`, writes: 1, args: { text: note },
      verify: () => { expect(pc.clipboard).toBe(note); } },
    { tool: 'pc_clipboard_read', said: 'read what is on my PC clipboard', read: true, writes: 0, args: {},
      verify: result => { expect(result).toMatchObject({ text: note }); } },
    { tool: 'pc_browser_tabs', said: 'which tabs do I have open in Chrome?', read: true, writes: 0, args: {},
      verify: result => { expect(result.tabs.map((tab: Result) => tab.id)).toContain('tab-101'); } },
    { tool: 'pc_browser_snapshot', said: 'what can I click on the Jarvis tab?', read: true, writes: 0, args: { tabId: 'tab-101' },
      verify: result => { expect(result).toMatchObject({ tabId: 'tab-101', title: 'Jarvis – Home' }); } },
    { tool: 'pc_browser_act', said: 'click Search on the Jarvis tab in Chrome', writes: 1,
      args: { tabId: 'tab-101', snapshotId: snapshotIdFor('tab', 'tab-101'), action: 'click', elementIndex: 2 },
      verify: result => { expect(result).toEqual({ acted: true, action: 'click' }); sent('browser_act', { tabId: 'tab-101', elementIndex: 2 }); } },
    { tool: 'browser_do', said: 'click the search button on the page in my Chrome', writes: 1,
      args: { goal: 'Click the search button on this page', surface: 'chrome' },
      inner: ['pc_browser_tabs', 'pc_browser_snapshot', 'pc_browser_act', 'pc_browser_snapshot', 'pc_browser_snapshot'],
      verify: result => { expect(result).toMatchObject({ status: 'completed' }); sent('browser_act', { action: 'click' }); } },
    // Focus Codex, type the prompt and press send.
    { tool: 'codex_prompt', said: `ask Codex to ${prompt.toLowerCase()}`, writes: 3, args: { prompt },
      verify: result => { expect(result).toMatchObject({ status: 'unverified' }); expect(pc.typed).toEqual([prompt]); } },
    { tool: 'pc_close', said: 'close Notepad on my PC', writes: 1, args: { app: 'Notepad' },
      verify: result => { expect(result).toMatchObject({ closing: true, windows: 1 }); sent('close_app', { app: 'Notepad' }); } },
    { tool: 'watch_for', said: 'watch the camera and tell me when a parcel arrives', args: { source: 'camera', what: 'a parcel arriving' },
      verify: result => {
        expect(result).toMatchObject({ instructionsSaved: true, source: 'camera', cameraFeed: 'unconfirmed' });
        expect(watches.at(-1)).toEqual({ source: 'camera', what: 'a parcel arriving', inThisConversation: true });
      } },
    { tool: 'stop_watching_for', said: 'stop watching the camera', args: { source: 'camera' },
      verify: result => {
        expect(result).toMatchObject({ stopped: 'camera' });
        expect(watches.at(-1)).toEqual({ source: 'camera', what: null, inThisConversation: true });
      } },
  ];
  return {
    pc,
    options: {
      iphoneVoice: true,
      appOptions: { browserAgent: agent },
      modules: store => {
        const service = new VisionWatchService(createFakeVisionModel(), createFakeVisionUsage().watch, store);
        const setInstruction = service.setInstruction.bind(service);
        service.setInstruction = async (sessionId, source, what, continuous) => {
          await setInstruction(sessionId, source, what, continuous);
          const current = store.messages.filter(message => message.role === 'dan').at(-1)?.sessionId;
          watches.push({ source, what, inThisConversation: sessionId === current });
        };
        return [bridge, createBrowserAgentModule(agent), createVisionWatchModule(service)];
      },
    },
    writes: () => changes().map(command => command.command),
    state: async () => ({ commands: changes(), clipboard: pc.clipboard, typed: pc.typed, tabs: pc.tabs, watches }),
    // browser_do shows its progress on the screen that asked, so the Live iPhone streams its workspace as with the app open.
    connect: async world => {
      ensureWorkspaceTab(world.app.workspaceCommands, parityOwner);
      await connectPhone(world, []);
    },
    close: () => { void bridge.pc.close(); },
    actions,
  };
}

function driveFiles(): Domain {
  const fake = createFakeDrive();
  const google = { ...withCalendarWriteSignal(fake.client, () => {}) };
  const changes = () => fake.calls.filter(call => call.method !== 'GET').map(call => `${call.method} ${call.path}`);
  return {
    options: {
      modules: () => [createGoogleDriveModule(google, { maxFileBytes: 5 * 1024 * 1024, maxPdfPages: 20, dailyDownloadBytes: 50 * 1024 * 1024 })],
    },
    writes: changes,
    state: async () => [...fake.files.values()],
    actions: [
      { tool: 'drive_search', said: 'find my insurance policy in Google Drive', read: true, writes: 0, args: { query: 'notice period' },
        verify: result => { expect(result.files.map((file: Result) => file.id)).toContain(driveIds.policy); } },
      { tool: 'drive_read', said: 'what does my insurance policy say about notice?', read: true, writes: 0, args: { fileId: driveIds.policy },
        verify: result => { expect(result).toMatchObject({ status: 'ok', more: true, nextOffset: 8000 }); } },
      // The first save makes the Jarvis folder, then uploads into it.
      { tool: 'drive_save_attachment', said: 'save the attachment from the invoice mail to Drive', writes: 2,
        args: { messageId: driveMailIds.invoice },
        verify: result => {
          expect(result).toMatchObject({ status: 'saved', fileName: 'invoice-114.pdf' });
          expect([...fake.files.values()].filter(file => file.name === 'invoice-114.pdf')).toHaveLength(1);
        } },
    ],
  };
}

const script = (action: Action, record: (tools: readonly McpRecord[]) => void) => ({
  steps: [
    ...calls(action).flatMap(call => [
      { mcp: { tool: 'find_tools' as const, args: { query: call.tool.replaceAll('_', ' ') } } },
      { mcp: { tool: 'call_tool' as const, args: () => ({ name: call.tool, arguments: typeof call.args === 'function' ? call.args() : call.args }) } },
    ]),
    { say: (tools: readonly McpRecord[]) => { record(tools); return String(tools.at(-1)!.outcome.body?.confirmation ?? 'Done.'); } },
  ],
});

/**
 * Dan is asked, says no, asks again and says yes. A typed "Yes" deletes in Chat; in Voice and Live the
 * spoken "Yes" is refused and only the Approve card deletes.
 */
function deletionTurns(
  action: Action, deletion: Deletion, surface: Surface, world: ParityWorld, writes: () => readonly string[],
): readonly Action[] {
  const spoken = surface !== 'chat';
  const cards = () => world.app.pendingGoogleActions!.pendingBrowserConfirmations();
  let code: unknown;
  let writesWhenAsked = 0;
  const untouched = () => {
    expect(writes().slice(writesWhenAsked), `${surface} ${action.tool} writes before approval`).toEqual([]);
    expect(deletion.exists()).toBe(true);
  };
  const deletedOnce = () => {
    expect(writes().slice(writesWhenAsked), `${surface} ${action.tool} writes after approval`)
      .toEqual([expect.stringMatching(new RegExp(`^DELETE \\S+${deletion.path}$`, 'u'))]);
    expect(deletion.exists()).toBe(false);
    expect(cards()).toEqual([]);
  };
  const ask: Action = {
    ...action, writes: 0, channelKeys: ['confirmationCode', 'instruction'],
    verify: result => {
      expect(result).toMatchObject({ status: 'awaiting_confirmation', summary: expect.stringMatching(deletion.summary) });
      expect(result.instruction).toMatch(spoken ? /A spoken yes does not delete/u : /exact delete question/u);
      expect(cards()).toMatchObject([{ actionKind: deletion.card, summary: result.summary }]);
      code = result.confirmationCode;
      writesWhenAsked = writes().length;
      untouched();
    },
  };
  const answer = { tool: deletion.confirmTool, args: () => ({ confirmationCode: code }) };
  const decline: Action = {
    ...answer, said: 'No', writes: 0,
    verify: result => {
      expect(result).toMatchObject({ status: 'cancelled' });
      expect(cards()).toEqual([]);
      untouched();
    },
  };
  const approve: Action = {
    ...answer, said: 'Yes', writes: { chat: 1, voice: 0, live: 0 }, ...(spoken ? { refused: true as const } : {}),
    channelKeys: ['status', 'deleted', 'detail', 'event', 'subject', 'summary', 'instruction', 'refused'],
    verify: result => {
      if (!spoken) {
        expect(result).toMatchObject({ status: 'completed', deleted: true });
        deletedOnce();
        return;
      }
      expect(result.refused).toMatch(/A spoken yes cannot delete/u);
      untouched();
      expect(cards()).toHaveLength(1);
    },
    after: async () => {
      if (!spoken) return deletedOnce();
      const { id } = cards()[0]!;
      const tap = () => world.app.inject({
        method: 'POST', url: `/now/confirmations/${id}`,
        headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json' }, payload: { decision: 'approve' },
      });
      expect((await tap()).statusCode).toBe(204);
      deletedOnce();
      expect((await tap()).statusCode).toBe(404);
      deletedOnce();
    },
  };
  return [ask, decline, ask, approve];
}

async function perform(surface: Surface, build: () => Domain): Promise<Said[]> {
  const domain = build();
  const runs: string[] = [];
  const world = await createParityWorld({ ...domain.options, onToolRun: tool => { runs.push(tool); }, ...(surface === 'live' ? { live: true } : {}) });
  try {
    await domain.connect?.(world);
    const voice = await speaker(surface, world);
    const said: Said[] = [];
    const per = (value: number | Readonly<Record<Surface, number>>) => typeof value === 'number' ? value : value[surface];
    const provider = () => domain.external?.().length ?? 0;
    const actions = domain.actions.flatMap(action => action.deletion
      ? deletionTurns(action, action.deletion, surface, world, domain.writes) : [action]);
    for (const [index, action] of actions.entries()) {
      const where = `${surface} turn ${index + 1} (${action.said})`;
      const before = normalize(await domain.state());
      const writesBefore = domain.writes().length;
      const providerBefore = provider();
      const ledgerBefore = world.store.toolCalls.length;
      const runsBefore = runs.length;
      let tools: readonly McpRecord[] = [];
      world.foundry.enqueue(script(action, seen => { tools = [...seen]; }));
      const [redeliver] = await Promise.all([voice.say(action.said, index + 1), action.during?.(world)]);
      // The script's record spans the conversation; this turn's calls are the last ones.
      const outcomes = tools.filter(record => record.tool === 'call_tool').slice(-calls(action).length).map(record => record.outcome);
      expect.soft(outcomes.map(outcome => outcome.body?.outcome), `${where} outcomes ${JSON.stringify(outcomes.map(outcome => outcome.body))}`)
        .toEqual(calls(action).map(call => refusedOn(call, surface) ? 'refused' : 'ok'));
      const results = outcomes.map(outcome => (outcome.body?.result ?? {}) as Result);

      const check = async (when: string) => {
        expect(runs.slice(runsBefore), `${where} handler runs ${when}`).toEqual(handlerRuns(action));
        expect(world.store.toolCalls.slice(ledgerBefore).map(entry => `${entry.messageId}:${entry.tool}:${entry.outcome}`), `${where} ledger ${when}`)
          .toEqual(calls(action).map(call => `${latestDan(world).id}:${call.tool}:${refusedOn(call, surface) ? 'refused' : 'ok'}`));
        if (action.writes !== undefined) expect(domain.writes().slice(writesBefore), `${where} Google writes ${when}`).toHaveLength(per(action.writes));
        if (action.external !== undefined) expect(provider() - providerBefore, `${where} Maps requests ${when}`).toBe(per(action.external));
      };
      await check('after the request');
      await action.verify(results[0]!, surface, results, tools);
      const after = normalize(await domain.state());
      if (action.writes === undefined) {
        if (action.read) expect(after, `${where} read changed state`).toEqual(before);
        else expect(after, `${where} changed nothing`).not.toEqual(before);
      }

      await redeliver();
      await sleep(250);
      await check('after redelivery');
      expect(normalize(await domain.state()), `${where} state after redelivery`).toEqual(after);
      const keys = action.channelKeys ?? [];
      said.push({ tool: String(normalize(action.said)).replace(/^"|"$/gu, ''), result: without(normalize(results), keys), state: without(after, keys),
        writes: typeof action.writes === 'object' ? [] : domain.writes().slice(writesBefore) });
      await action.after?.();
    }
    // A late second PI turn, handler run or write would show by now.
    await sleep(1_000);
    expect(world.foundry.requests.filter(request => request.kind === 'turn'), `${surface} PI turns`).toHaveLength(actions.length);
    expect(runs, `${surface} handler runs in total`).toEqual(actions.flatMap(handlerRuns));
    await voice.end();
    return said;
  } finally {
    await world.close();
    domain.close?.();
  }
}

afterAll(closeParityWorlds);

afterEach(() => {
  vi.useRealTimers();
  // Also covers a world that failed to start, which never reaches the domain's `close`.
  globalThis.fetch = nativeFetch;
  expect(refusedFetches.splice(0), 'refused fetch destinations').toEqual([]);
});

describe('the fetch guard around the fake GitHub', () => {
  it('stops an unexpected destination before the real fetch, rejects a redirect off a fake and is removed afterwards', async () => {
    const real = vi.fn(nativeFetch);
    const domain = projectWork(real);
    const redirecting = createServer((_request, response) => response.writeHead(302, { location: 'http://192.0.2.1/' }).end());
    try {
      await new Promise<void>(resolve => redirecting.listen(0, '127.0.0.1', resolve));
      const fake = `http://127.0.0.1:${(redirecting.address() as AddressInfo).port}`;

      for (const unexpected of ['https://example.org/', 'http://192.0.2.1/', fake]) {
        await expect(fetch(unexpected)).rejects.toThrow('Unexpected destination');
      }
      expect((await fetch('https://api.github.com/repos/DanAakesen/jarvis', { headers: { authorization: 'Bearer fixture' } })).ok).toBe(true);
      expect(real).not.toHaveBeenCalled();
      expect(refusedFetches.splice(0)).toEqual(['https://example.org', 'http://192.0.2.1', fake]);

      await domain.connect!({ liveOrigin: fake } as ParityWorld);
      await expect(fetch(fake, { redirect: 'follow' })).rejects.toThrow('fetch failed');
      expect(real).toHaveBeenCalledOnce();
    } finally {
      redirecting.close();
      domain.close!();
    }
    expect(globalThis.fetch).toBe(nativeFetch);
  });
});

async function history(world: ParityWorld) {
  const response = await world.app.inject({ method: 'GET', url: '/conversation/history', headers: { authorization: 'Bearer a.b.c' } });
  expect(response.statusCode).toBe(200);
  return response.json<{ messages: Array<{ id: string; text: string; role: string; replyToTurnId?: string; toolCalls: unknown[] }> }>().messages;
}

it('a cancellation that beats a slow row is applied to that row through the real tool route', { timeout: 60_000 }, async () => {
  const world = await createParityWorld({ live: true });
  const headers = { authorization: `Bearer ${ownerSessionTokenPrefix}iphone.session`, 'x-jarvis-messages': '1' };
  const broker = world.app.workspaceCommands;
  const received: Result[] = [];
  const phone = broker.connect(parityOwner, (event, data) => {
    if (event === 'workspace-command') {
      if (!isNowSseEvent({ event, data })) return false;
      const { command } = data;
      received.push(command);
      queueMicrotask(() => broker.acknowledge(parityOwner, phone.sessionId, command.commandId, true,
        undefined, undefined, undefined, undefined, undefined, 'session-ios-1'));
    }
    return true;
  }, false, undefined, undefined, 'session-ios-1');
  broker.updateSnapshot(parityOwner, phone.sessionId, { windows: [], contextPanelOpen: false, device: { kind: 'phone', messageDraft: true } });
  const writing = Promise.withResolvers<void>();
  const slow = Promise.withResolvers<void>();
  const record = world.app.toolCallStore!.record;
  world.app.toolCallStore!.record = async (row, work) => {
    if (row.tool === 'draft_message') { writing.resolve(); await slow.promise; }
    await record(row, work);
  };
  const settle = vi.fn(async (messageId: string, draftBinding: string, outcome: string) => {
    const row = world.store.toolCalls.find(call => call.messageId === messageId && (call.result as Result).draftBinding === draftBinding);
    if (!row || !['prepared', outcome].includes((row.result as Result).messageDraft as string)) return false;
    (row.result as Result).messageDraft = outcome;
    return true;
  });
  // The route reads this just before it looks for a held row, and runs on to its wait without yielding.
  const arrived = Promise.withResolvers<void>();
  Object.defineProperty(world.app.toolCallStore!, 'settleMessageDraft', { get: () => { arrived.resolve(); return settle; } });
  world.foundry.enqueue({ steps: [
    { mcp: { tool: 'find_tools', args: { query: 'draft a message' } } },
    { mcp: { tool: 'call_tool', args: { name: 'draft_message', arguments: { recipient: 'myself', body: 'Ten minutes.' } } } },
    { say: () => 'Check the draft on your iPhone.' },
  ] });
  try {
    const sessionId = await world.chat.session();
    const turn = world.app.inject({ method: 'POST', url: `/conversation/sessions/${sessionId}/turns`,
      headers, payload: { text: 'Draft a message to myself' } }).then(response => response.statusCode);
    await writing.promise;
    const { commandId, messageId } = received[0]!;
    const cancelled = world.app.inject({ method: 'POST', url: '/now/workspace/messages/receipt',
      headers, payload: { messageId, commandId, outcome: 'cancelled' } }).then(response => response.statusCode);
    await arrived.promise;
    expect(settle).not.toHaveBeenCalled();
    slow.resolve();
    expect(await cancelled).toBe(204);
    expect(await turn).toBe(200);
    await world.chat.reattach(sessionId, messageId as string);
    expect((await history(world))[0]).toMatchObject({ toolCalls: [{ itemNames: ['Messages draft cancelled.'] }] });
    expect(received).toHaveLength(1);
  } finally { await world.close(); }
});

it.each(['chat', 'live'] as const)('Messages from iPhone %s goes once to that phone, one private receipt follows to Windows', {
  timeout: 60_000,
}, async surface => {
  const world = await createParityWorld({ live: true });
  const headers = (device: string) => ({ authorization: `Bearer ${ownerSessionTokenPrefix}${device}.session`, 'x-jarvis-messages': '1' });
  const received: Result[] = [];
  const other: Result[] = [];
  const broker = world.app.workspaceCommands;
  const connect = (login: string, deliveries: Result[]) => {
    const phone = broker.connect(parityOwner, (event, data) => {
      if (event === 'workspace-command') {
        if (!isNowSseEvent({ event, data })) return false;
        const { command } = data;
        deliveries.push(command);
        queueMicrotask(() => broker.acknowledge(parityOwner, phone.sessionId, command.commandId, true,
          undefined, undefined, undefined, undefined, undefined, login));
      }
      return true;
    }, false, undefined, undefined, login);
    broker.updateSnapshot(parityOwner, phone.sessionId, { windows: [], contextPanelOpen: false, device: { kind: 'phone', messageDraft: true } });
    return (messageDraftRevision: string) => broker.updateSnapshot(parityOwner, phone.sessionId, {
      windows: [], contextPanelOpen: false, device: { kind: 'phone', messageDraft: true, messageDraftRevision },
    });
  };
  const preview = connect('session-ios-1', received);
  connect('session-ios-2', other);
  const liveSteps: unknown[] = [];
  world.app.jarvisActivityHub.subscribe(event => {
    if (event.type === 'tool-call-finished' && event.toolName === 'draft_message') liveSteps.push(event.itemNames);
  });
  const record = world.app.toolCallStore!.record;
  world.app.toolCallStore!.record = async (row, work) => {
    await record(row, work);
    // From here the phone's receipt can settle the row, so no pending step may follow.
    if (row.tool === 'draft_message') liveSteps.push('saved');
  };
  const pending = 'Passed to iPhone. Sending unconfirmed.';
  const cancelled = 'Messages draft cancelled.';
  // Dan addresses the draft to himself in both languages; only the iPhone turns that word into a number.
  const { said, args } = surface === 'chat'
    ? { said: 'Skriv en besked til mig selv om at jeg bliver ti minutter forsinket',
        args: { recipient: 'mig selv', body: 'Jeg bliver ti minutter forsinket.' } }
    : { said: 'Draft a message to myself that I’ll be ten minutes late',
        args: { recipient: 'myself', body: 'I’ll be ten minutes late.' } };
  const rule = 'For Messages, say you’re preparing a draft, never that you’re sending it. Keep ‘myself’ or ‘mig selv’ as the ' +
    'recipient for the iPhone to resolve. Report the draft status once. Only the user can tap Send in Apple’s composer.';
  let call: LiveCall | undefined;
  let answer: unknown;
  world.foundry.enqueue({ steps: [
    { mcp: { tool: 'find_tools', args: { query: said } } },
    { mcp: { tool: 'call_tool', args: { name: 'draft_message', arguments: args } } },
    { say: tools => { answer = tools.at(-1)?.outcome.body; return 'Check the draft on your iPhone.'; } },
  ] });
  try {
    if (surface === 'chat') {
      const sessionId = await world.chat.session();
      const response = await world.app.inject({ method: 'POST', url: `/conversation/sessions/${sessionId}/turns`,
        headers: headers('iphone'), payload: { text: said } });
      expect(response.statusCode).toBe(200);
      const first = world.store.messages[0]!;
      await world.chat.reattach(sessionId, first.id);
    } else {
      const live = await world.openLive();
      const delegation = live.say(said);
      await liveTurn(world, live, 1);
      live.redeliver(delegation);
      call = live;
    }
    expect(answer).toMatchObject({ outcome: 'ok', result: { status: 'pending_on_iphone', sending: 'unconfirmed', delivery: 'unconfirmed' },
      confirmation: pending });
    expect(received).toMatchObject([{ ...args, target: 'phone', operation: 'message-draft',
      messageId: world.store.messages[0]!.id, sessionId: world.store.messages[0]!.sessionId }]);
    expect(other).toEqual([]);
    const { messageId, commandId, grantId } = received[0]!;
    if (surface === 'live') expect(grantId).toBeTruthy();
    else expect(grantId).toBeUndefined();
    expect(world.store.toolCalls).toMatchObject([{ messageId, arguments: { redacted: true },
      result: { redacted: true, messageDraft: 'prepared', draftBinding: expect.any(String) } }]);
    for (const privateValue of [args.body, args.recipient, grantId, commandId].filter(Boolean)) {
      expect(JSON.stringify([world.store.toolCalls, answer])).not.toContain(privateValue);
    }
    const saved = world.store.toolCalls[0]!.result as Result;
    expect((await history(world))[0]).toMatchObject({ toolCalls: [{ itemNames: [pending] }] });
    const followUps = call ? [
      { change: { action: 'revise', body: 'I’ll be fifteen minutes late.' }, words: 'Make that fifteen minutes.',
        revision: 'c1f643a1-77a7-42c5-8066-73c5e93a96b2', status: 'revised', step: 'Messages preview changed.' },
      { change: { action: 'approve' }, words: 'Send it.', revision: '37c91121-13cc-40fe-ad08-b2caf87d7f0e',
        status: 'composer_requested', step: 'Apple’s composer requested on iPhone.' },
    ] : [
      { change: { action: 'cancel' }, words: 'Cancel that draft.', revision: 'c1f643a1-77a7-42c5-8066-73c5e93a96b2',
        status: 'cancellation_requested', step: cancelled },
    ];
    for (const [index, { change, words, revision, status }] of followUps.entries()) {
      preview(revision);
      world.foundry.enqueue({ steps: [
        { mcp: { tool: 'find_tools', args: { query: 'draft message' } } },
        { mcp: { tool: 'call_tool', args: { name: 'draft_message', arguments: { ...change, revision: 'current' } } } },
        { say: tools => { answer = tools.at(-1)?.outcome.body; return 'Check the preview.'; } },
      ] });
      if (call) {
        const delegated = call.say(words);
        await liveTurn(world, call, index + 2);
        call.redeliver(delegated);
      } else {
        const sessionId = received[0]!.sessionId as string;
        const response = await world.app.inject({ method: 'POST', url: `/conversation/sessions/${sessionId}/turns`,
          headers: headers('iphone'), payload: { text: words } });
        expect(response.statusCode).toBe(200);
        await world.chat.reattach(sessionId, world.store.messages.find(message => message.text === words)!.id);
      }
      expect(answer).toMatchObject({ outcome: 'ok', result: { status } });
      expect(received[index + 1]).toMatchObject({ ...change, revision, sessionId: received[0]!.sessionId });
      expect(received[index + 1]!.grantId).toBe(grantId);
    }
    await call?.end();
    expect(received).toHaveLength(followUps.length + 1);
    expect(other).toEqual([]);
    // Only the first call's row takes the phone's later receipt.
    expect(world.store.toolCalls.filter(row => (row.result as Result).draftBinding)).toHaveLength(1);
    // The live step says what History will say, and is out before its row can be settled.
    expect(liveSteps).toEqual([[pending], 'saved', ...followUps.flatMap(followUp => [[followUp.step], 'saved'])]);
    // Every turn PI got carries the wording once, as does each instruction field of the Live session.
    const turns = world.foundry.requests.filter(request => request.kind === 'turn');
    expect(turns.map(turn => turn.text!.split(rule).length)).toEqual([2, ...followUps.map(() => 2)]);
    if (call) {
      const session = call.session as { instructions: string; delegation: { responses: { instructions: string } } };
      expect([session.instructions, session.delegation.responses.instructions].map(text => text.split(rule).length)).toEqual([2, 2]);
    }
    // The phone is only ever asked to draft; nothing in this path can send.
    expect(received.map(command => command.operation)).toEqual(received.map(() => 'message-draft'));
    world.app.toolCallStore!.settleMessageDraft = async (id, binding, outcome) => {
      if (id !== messageId || binding !== saved.draftBinding || !['prepared', outcome].includes(saved.messageDraft)) return false;
      saved.messageDraft = outcome;
      return true;
    };
    const finish = async (device: string, outcome: string) => (await world.app.inject({
      method: 'POST', url: '/now/workspace/messages/receipt', headers: headers(device), payload: { messageId, commandId, outcome },
    })).statusCode;
    let refreshes = 0;
    world.app.nowEventHub.subscribe(event => { if (event.type === 'refresh') refreshes += 1; });
    expect(await finish('laterphone', 'cancelled')).toBe(409);
    expect(await finish('iphone', 'delivered')).toBe(400);
    expect(refreshes).toBe(0);
    expect(await finish('iphone', 'cancelled')).toBe(204);
    // Other screens read History again, so they show the phone's outcome.
    expect(refreshes).toBe(1);
    expect(await finish('iphone', 'cancelled')).toBe(204);
    expect(await finish('iphone', 'submitted')).toBe(409);
    const windows = await world.app.inject({ method: 'GET', url: '/conversation/history', headers: headers('windows') });
    expect(windows.statusCode).toBe(200);
    expect(windows.json().messages[0]).toMatchObject({ id: messageId, toolCalls: [{ itemNames: [cancelled] }] });
    for (const [index, { step }] of followUps.entries()) {
      expect(windows.json<{ messages: Array<{ id: string }> }>().messages
        .find(message => message.id === received[index + 1]!.messageId)).toMatchObject({ toolCalls: [{ itemNames: [step] }] });
    }
    expect(windows.body).not.toContain(commandId);
  } finally { await world.close(); }
});

/** The progress window only reports the task: without a screen for it the PC still does the work once and says what it saw. */
describe('browser_do asked from the iPhone, by the state of that phone\'s screen stream', () => {
  const streams = ['connected', 'off', 'refusing the window', 'never answering', 'lost as the click runs', 'no screen at all',
    'off, and the PC is closed', 'lost as the click runs, and the PC drops'] as const;
  type Stream = typeof streams[number];

  it.each(surfaces.flatMap(surface => streams.map(stream => [surface, stream] as const)))(
    '%s, stream %s', { timeout: 120_000 }, async (surface, stream: Stream) => {
      const domain = pcControl();
      const runs: string[] = [];
      let drop = () => {};
      const world = await createParityWorld({ ...domain.options, ...(surface === 'live' ? { live: true } : {}),
        onToolRun: tool => {
          runs.push(tool);
          if (tool === 'pc_browser_act' && stream.startsWith('lost')) drop();
        } });
      if (stream === 'lost as the click runs, and the PC drops') {
        // The PC clicks, then goes away before its receipt arrives.
        const pc = domain.pc as unknown as { execute(command: string, ...rest: unknown[]): unknown };
        const execute = pc.execute.bind(domain.pc);
        pc.execute = (command, ...rest) => {
          const result = execute(command, ...rest);
          if (command === 'browser_act') domain.pc.detach();
          return result;
        };
      }
      try {
        const commands = world.app.workspaceCommands;
        const onPhone: Result[] = [];
        const elsewhere: Result[] = [];
        if (stream !== 'no screen at all') {
          // Another signed-in screen, which must not receive the window of a request the iPhone made by voice.
          const other = commands.connect(parityOwner, (event, data) => {
            if (event !== 'workspace-command') return true;
            const { command } = data as unknown as { command: Result };
            elsewhere.push(command);
            queueMicrotask(() => { commands.acknowledge(parityOwner, other.sessionId, command.commandId, true); });
            return true;
          });
          const phone = await connectPhone(world, onPhone,
            stream === 'refusing the window' ? 'refuses' : stream === 'never answering' ? 'never' : 'applies');
          drop = () => phone.close();
        }
        const voice = await speaker(surface, world);
        if (stream === 'off' || stream === 'off, and the PC is closed') drop();
        if (stream === 'off, and the PC is closed') domain.pc.detach();

        const action = domain.actions.find(candidate => candidate.tool === 'browser_do')!;
        let tools: readonly McpRecord[] = [];
        world.foundry.enqueue(script(action, seen => { tools = [...seen]; }));
        const redeliver = await voice.say(action.said, 1);
        const outcome = tools.filter(record => record.tool === 'call_tool').at(-1)!.outcome.body!;
        const ran = [...runs];
        const written = [...domain.writes()];
        await redeliver();
        await sleep(250);
        expect(runs, 'redelivery runs nothing again').toEqual(ran);
        expect(domain.writes(), 'redelivery writes nothing again').toEqual(written);

        const clicks = domain.pc.commands.filter(sent => sent.command === 'browser_act');
        let saved: Record<string, unknown>;
        if (stream === 'off, and the PC is closed') {
          expect(outcome).toMatchObject({ outcome: 'refused', result: { refused: 'Jarvis is not open on the PC.' } });
          expect(clicks).toEqual([]);
          saved = { tool: 'browser_do', outcome: 'refused' };
        } else if (stream === 'lost as the click runs, and the PC drops') {
          expect(outcome).toMatchObject({ outcome: 'error', result: { outcomeUnknown: true } });
          expect(clicks).toHaveLength(1);
          expect(runs.at(-1), 'nothing is read or clicked after the lost receipt').toBe('pc_browser_act');
          saved = { tool: 'browser_do', outcome: 'error', outcomeUnknown: true };
        } else {
          expect(outcome).toMatchObject({ outcome: 'ok', result: { status: 'completed', tabId: 'tab-101' } });
          expect(clicks).toMatchObject([{ arguments: { tabId: 'tab-101', action: 'click' } }]);
          expect(runs, 'the result is still checked on the page').toEqual(['browser_do', ...action.inner!]);
          saved = { tool: 'browser_do', outcome: 'ok' };
        }
        expect((await history(world))[0]?.toolCalls).toMatchObject([saved]);

        const progress = (screen: readonly Result[]) => screen.filter(command => command.view?.title === 'Browser task');
        // Typed Chat is not tied to a device, so without the phone its new window still goes to the connected screen.
        const onOtherScreen = surface === 'chat' && stream === 'off';
        expect(progress(elsewhere).length > 0, 'window on another screen').toBe(onOtherScreen);
        if (stream === 'connected') expect(progress(onPhone).at(-1)?.view.data.content).toContain('Result: Goal independently verified');
        if (stream === 'refusing the window') expect(progress(onPhone), 'a refused window is not sent again').toHaveLength(1);
        if (stream === 'never answering') expect(progress(onPhone), 'a stalled window is not sent again').toHaveLength(1);
        await voice.end();
      } finally {
        await world.close();
        domain.close?.();
      }
    });
});

/** Chat adds the PC's account to PI's words; speech says it in their place. */
describe('a Chrome page this request may not act on', () => {
  const url = 'https://www.dmi.dk/vejr/';
  // tab-102 already shows the requested address; the fake PC names the new tab tab-104.
  const made = 'tab-104';
  const claim = 'Done, I clicked Search for you.';
  const open: Call = { tool: 'browser_do', args: { surface: 'chrome', goal: 'Search for the forecast', url } };
  const ask = (tabId?: string): Call =>
    ({ tool: 'browser_do', args: { surface: 'chrome', goal: 'Click the search button', ...(tabId ? { tabId } : {}) } });
  const direct = (tabId: string): readonly Call[] => [
    { tool: 'pc_browser_snapshot', args: { tabId } },
    { tool: 'pc_browser_act', args: { tabId, snapshotId: snapshotIdFor('tab', tabId), action: 'click', elementIndex: 2 } },
  ];

  async function run(
    surface: Surface, pc: Partial<Pick<FakePc, 'opens' | 'inputNeedsFront' | 'tabs'>>, turns: readonly (readonly Call[])[],
    onToolRun?: (tool: string, fake: FakePc) => void,
    also: { module?: BackendModule; google?: NonNullable<WorldOptions['google']>; words?: string } = {},
  ) {
    const domain = pcControl();
    const { tabs, ...switches } = pc;
    Object.assign(domain.pc, switches);
    if (tabs) domain.pc.tabs.splice(0, domain.pc.tabs.length, ...tabs);
    const { module, google: calendar, words = claim } = also;
    const world = await createParityWorld({ ...domain.options, live: surface === 'live',
      ...(module ? { modules: store => [...domain.options.modules!(store), module] } : {}),
      ...(calendar ? { google: calendar } : {}),
      ...(onToolRun ? { onToolRun: tool => { onToolRun(tool, domain.pc); } } : {}) });
    const outcomes: Result[] = [];
    const answers: string[] = [];
    try {
      await domain.connect!(world);
      const client = await speaker(surface, world);
      for (const [index, turn] of turns.entries()) {
        const action = { ...turn[0]!, said: `Do step ${index + 1} in Chrome`, then: turn.slice(1) };
        let tools: readonly McpRecord[] = [];
        world.foundry.enqueue({ steps: [...script(action, () => {}).steps.slice(0, -1),
          { say: (seen: readonly McpRecord[]) => { tools = seen; return words; } }] });
        const replay = await client.say(action.said, index + 1);
        outcomes.push(...tools.filter(record => record.tool === 'call_tool').slice(-turn.length)
          .map(record => record.outcome.body as Result));
        const sent = domain.pc.commands.length;
        await replay();
        await sleep(250);
        expect(domain.pc.commands.length, 'redelivery sends nothing').toBe(sent);
        answers.push(client.told?.() ?? world.store.messages.filter(message => message.role === 'jarvis').at(-1)!.text);
        // Chat's stream and its stored History are the same words.
        if (client.streamed) {
          expect((await history(world)).find(message => message.text === answers.at(-1))?.role).toBe('jarvis');
          expect(client.streamed()).toBe(answers.at(-1));
        }
      }
      await client.end();
    } finally {
      await world.close();
      domain.close?.();
    }
    const inputs = domain.pc.commands.filter(sent => sent.command === 'browser_act' || sent.command === 'uia_act');
    return { outcomes, answers, inputs, commands: domain.pc.commands.map(sent => sent.command) };
  }

  const said = (_surface: Surface, answer: string, account: string) => {
    expect(answer).toContain(account);
    expect(answer).not.toContain(claim);
  };

  const unverified = [
    ['redirected', 'Chrome created a tab, but I could not confirm the requested address'],
    ['behind', 'Chrome created a tab, but I could not confirm it was in front'],
    ['unconfirmed', 'Chrome\'s focused tab showed the requested address, but the open was not confirmed'],
  ] as const;

  it.each(surfaces.flatMap(surface => unverified.map(([opens, account]) => [surface, opens, account] as const)))(
    '%s: after a %s open nothing is clicked by any route', { timeout: 120_000 }, async (surface, opens, account) => {
      const { outcomes, answers, inputs, commands } = await run(surface, { opens }, [[
        open, ask(), ask(made), ask('tab-102'), ...direct(made), ...direct('tab-102'),
        { tool: 'pc_act', args: { goal: 'Click the Reload button' } },
      ]]);
      expect(inputs).toEqual([]);
      expect(commands.filter(command => command === 'open_url')).toHaveLength(1);
      expect(outcomes[0]).toMatchObject({ outcome: 'error', result: { outcomeUnknown: true } });
      expect([1, 2, 3, 5, 7].map(at => outcomes[at]!.outcome)).not.toContain('ok');
      said(surface, answers[0]!, account);
    });

  it.each(surfaces)('%s: another page Dan names, and his next message, are still served', { timeout: 120_000 }, async surface => {
    const { inputs, answers } = await run(surface, { opens: 'redirected' }, [[open, ...direct('tab-103')], [...direct(made)]]);
    expect(inputs.map(sent => sent.arguments.tabId)).toEqual(['tab-103', made]);
    said(surface, answers[0]!, 'I did not click or type on it.');
    expect(answers[1]).not.toContain('could not');
  });

  it.each(surfaces)('%s: repeating a verified open keeps what was verified', { timeout: 120_000 }, async surface => {
    const { outcomes, answers, inputs, commands } = await run(surface, {}, [[
      open, open, { tool: 'pc_open', args: { target: 'url', value: url } },
    ]]);
    expect(commands.filter(command => command === 'open_url')).toHaveLength(1);
    expect(inputs).toHaveLength(1);
    expect(outcomes.map(outcome => outcome.outcome)).toEqual(['ok', 'refused', 'refused']);
    expect(outcomes[1]!.result.refused).toBe('This request already opened and verified that page, so it was not opened again.');
    expect(answers[0]).toContain(claim);
    expect(answers[0]).not.toMatch(/not confirmed|could not|may have/iu);
  });

  const focus = (fake: FakePc, id: string) => { for (const tab of fake.tabs) tab.focused = tab.id === id; };
  const lostFront = 'That tab is no longer the one in front, so nothing was clicked or typed.';

  it.each(surfaces)('%s: a tab that loses the front before the click is left alone', { timeout: 120_000 }, async surface => {
    for (const turn of [[ask()], [...direct('tab-101')], [ask('tab-101')]]) {
      let clicking = 0;
      const { answers, inputs, outcomes } = await run(surface, {}, [[{ tool: 'pc_browser_tabs', args: {} }, ...turn]],
        (tool, fake) => { if (tool === 'pc_browser_act') { clicking += 1; focus(fake, 'tab-102'); } });
      expect(clicking, 'the task does not retry').toBe(1);
      expect(inputs).toEqual([]);
      expect(outcomes.at(-1)).toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining(lostFront) } });
      said(surface, answers[0]!, lostFront);
    }
  });

  it.each(surfaces)('%s: a PC that refuses background input is reported, without focusing or retrying', { timeout: 120_000 }, async surface => {
    const behind = () => [
      { id: 'tab-101', title: 'Jarvis – Home', url: 'https://jarvis.example.net/', focused: false,
        elements: [['button', 'Search', '']] as const },
      { id: 'tab-102', title: 'DMI', url, focused: false, elements: [['button', 'Search', '']] as const },
    ];
    const refused = 'The element or page changed, or Chrome was not in front, so nothing was clicked or typed there.';
    const { answers, inputs, commands, outcomes } = await run(surface, { inputNeedsFront: true, tabs: behind() }, [[ask('tab-101')]]);
    expect(inputs).toHaveLength(1);
    expect(commands).not.toContain('focus_window');
    expect(outcomes[0]).toMatchObject({ outcome: 'refused', result: { refused } });
    said(surface, answers[0]!, refused);
  });

  // Changes what happens as the first page input reaches the PC, or what it answers.
  const onFirstInput = (input: (send: () => Result, tab: ChromeTab) => Result) => {
    let wrapped = false;
    return (_tool: string, fake: FakePc) => {
      if (wrapped) return;
      wrapped = true;
      const pc = fake as unknown as { execute(command: string, args: Result, controlIdentity?: boolean): Result };
      const execute = pc.execute.bind(fake);
      let done = false;
      pc.execute = (command, args, controlIdentity) => {
        const send = () => execute(command, args, controlIdentity);
        if (command !== 'browser_act' || done) return send();
        done = true;
        return input(send, fake.tabs.find(tab => tab.id === args.tabId)!);
      };
    };
  };
  const tabOf = (fake: FakePc, id: string) => fake.tabs.find(tab => tab.id === id)!;
  const landing = new URL('landing', url).href;
  const visit: Call = { tool: 'browser_do', args: { surface: 'chrome', goal: 'Open dmi.dk/vejr', url } };
  const openedOnly = 'Opened dmi.dk in Chrome; nothing was clicked or typed there.';
  const pageLeft = 'The tab no longer shows the page this request opened';

  it.each(surfaces)('%s: a redirected page that comes back and moves again is not clicked on a retry', { timeout: 120_000 }, async surface => {
    let asked = 0;
    const moving = onFirstInput((send, tab) => {
      // The page moves on as the click arrives, so the PC refuses it as stale.
      Object.assign(tab, { url: landing, focused: false });
      try { return send(); } finally { tab.focused = true; }
    });
    const { inputs, outcomes } = await run(surface, { opens: 'redirected', inputNeedsFront: true },
      [[open, ask(made), ask(made)]], (tool, fake) => {
        if (tool !== 'browser_do' || ++asked !== 2) return;
        tabOf(fake, made).url = url;
        moving(tool, fake);
      });
    expect(inputs).toHaveLength(1);
    expect(outcomes[1]).toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining('was not in front') } });
    expect(outcomes[2]).toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining('is not verified') } });
  });

  it.each(surfaces)('%s: a verified page that moved to another port is left alone', { timeout: 120_000 }, async surface => {
    let asked = 0;
    const { inputs, outcomes, answers } = await run(surface, {}, [[visit, ask(made)]], (tool, fake) => {
      if (tool === 'browser_do' && ++asked === 2) tabOf(fake, made).url = 'https://www.dmi.dk:444/vejr/';
    });
    expect(inputs).toEqual([]);
    expect(outcomes[1]).toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining(pageLeft) } });
    said(surface, answers[0]!, pageLeft);
  });

  it.each(['http://www.dmi.dk/vejr/', 'https://dmi.dk/vejr/', 'https://www.dmi.dk/vejr/?day=2', 'https://www.dmi.dk/vejr'])(
    'the address a verified open asked for is matched exactly, so %s is refused', { timeout: 120_000 }, async moved => {
      let asked = 0;
      const { inputs } = await run('chat', {}, [[visit, ask(made)]], (tool, fake) => {
        if (tool === 'browser_do' && ++asked === 2) tabOf(fake, made).url = moved;
      });
      expect(inputs).toEqual([]);
    });

  it.each(surfaces)('%s: a click that led nowhere does not carry over to a later page', { timeout: 120_000 }, async surface => {
    let asked = 0;
    const { inputs, outcomes, answers } = await run(surface, {}, [[open, ask(made)]], (tool, fake) => {
      if (tool === 'browser_do' && ++asked === 2) tabOf(fake, made).url = 'https://other.example/';
    });
    expect(inputs).toHaveLength(1);
    expect(outcomes[1]).toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining(pageLeft) } });
    said(surface, answers[0]!, pageLeft);
    said(surface, answers[0]!, 'Chrome confirmed the click on dmi.dk.');
  });

  it.each(surfaces)('%s: a scroll does not carry over to another page', { timeout: 120_000 }, async surface => {
    const scroll: Call = { tool: 'pc_browser_act', args: { tabId: made, snapshotId: snapshotIdFor('tab', made),
      action: 'scroll', elementIndex: 0, direction: 'down' } };
    let asked = 0;
    const { inputs } = await run(surface, {}, [[visit, direct(made)[0]!, scroll, ask(made)]], (tool, fake) => {
      if (tool === 'browser_do' && ++asked === 2) tabOf(fake, made).url = 'https://other.example/';
    });
    expect(inputs.map(sent => sent.arguments.action)).toEqual(['scroll']);
  });

  // Extension 1.1.3 makes the tab and then fails, so the PC names no tab. GitHub stays in front throughout.
  const gitHubStaysInFront = (change?: (fake: FakePc) => void) => {
    let wrapped = false;
    return (_tool: string, fake: FakePc) => {
      if (wrapped) return;
      wrapped = true;
      focus(fake, 'tab-103');
      const pc = fake as unknown as { execute(command: string, args: Result, controlIdentity?: boolean): Result };
      const execute = pc.execute.bind(fake);
      pc.execute = (command, args, controlIdentity) => {
        try {
          return execute(command, args, controlIdentity);
        } finally {
          if (command === 'open_url') { focus(fake, 'tab-103'); change?.(fake); }
        }
      };
    };
  };
  const tabList: Call = { tool: 'pc_browser_tabs', args: {} };

  it.each(surfaces)('%s: a tab read before a failed open, still the same, can be used', { timeout: 120_000 }, async surface => {
    for (const before of [tabList, direct('tab-103')[0]!]) {
      const { inputs } = await run(surface, { opens: 'unconfirmed' }, [[before, open, ...direct('tab-103')]], gitHubStaysInFront());
      expect(inputs.map(sent => sent.arguments.tabId)).toEqual(['tab-103']);
    }
  });

  it.each(surfaces)('%s: a tab that may be the failed open\'s is left alone', { timeout: 120_000 }, async surface => {
    // A new tab missing from the earlier list, and a listed tab that no longer shows what it did.
    const cases = [
      { call: made, change: (fake: FakePc) => { Object.assign(tabOf(fake, made), { url: 'https://elsewhere.example/', focused: false }); } },
      { call: 'tab-103', change: (fake: FakePc) => { tabOf(fake, 'tab-103').url = 'https://elsewhere.example/'; } },
    ];
    for (const { call, change } of cases) {
      const { inputs } = await run(surface, { opens: 'unconfirmed' }, [[tabList, open, ...direct(call)]], gitHubStaysInFront(change));
      expect(inputs).toEqual([]);
    }
  });

  it.each(surfaces)('%s: the page its own click led to can still be used', { timeout: 120_000 }, async surface => {
    const { inputs, outcomes, answers } = await run(surface, {}, [[open, ask(made)]], onFirstInput((send, tab) => {
      const receipt = send();
      tab.url = landing;
      return receipt;
    }));
    expect(inputs).toHaveLength(2);
    expect(outcomes[1]).toMatchObject({ outcome: 'ok' });
    expect(answers[0]).toContain(claim);
  });

  it.each(surfaces)('%s: a receipt for another action leaves the click unconfirmed and sends no more', { timeout: 120_000 }, async surface => {
    const { inputs, answers } = await run(surface, {},
      [[ask(), ask(), ...direct('tab-101'), { tool: 'pc_act', args: { goal: 'Click the Reload button' } }]],
      onFirstInput(send => ({ ...send(), action: 'wait' })));
    expect(inputs).toHaveLength(1);
    said(surface, answers[0]!, 'Jarvis may have clicked on jarvis.example.net; Chrome did not confirm it.');
  });

  it.each(surfaces)('%s: an open with nothing else done is never reported as a click', { timeout: 120_000 }, async surface => {
    const direct_ = { tool: 'pc_open', args: { target: 'url', value: url } };
    for (const turn of [[visit, visit, direct_], [direct_, direct_], [tabList, visit, visit]]) {
      const { inputs, answers, commands } = await run(surface, {}, [turn]);
      expect(inputs).toEqual([]);
      expect(commands.filter(command => command === 'open_url')).toHaveLength(1);
      said(surface, answers[0]!, openedOnly);
    }
  });

  it.each(surfaces)('%s: what another tool found is kept beside the open', { timeout: 120_000 }, async surface => {
    for (const found of ['pc_clipboard_read', 'pc_active_window']) {
      const { answers, outcomes } = await run(surface, {}, [[visit, { tool: found, args: {} }]]);
      expect(outcomes[1], found).toMatchObject({ outcome: 'ok' });
      expect(answers[0]).toContain(claim);
      expect(answers[0]).toContain(openedOnly);
    }
  });

  // The PC answers that one command with its general failure.
  const failing = (command: string) => (tool: string, fake: FakePc) => { fake.mode = tool === command ? 'failing' : 'healthy'; };
  const activeWindow: Call = { tool: 'pc_active_window', args: {} };

  it.each(surfaces)('%s: a failed check brings back no claimed click', { timeout: 120_000 }, async surface => {
    for (const [pc, turn, account] of [
      [{ opens: 'unconfirmed' }, [activeWindow, open], 'When I checked, Chrome\'s focused tab showed the requested address'],
      [{}, [activeWindow, visit, visit], openedOnly],
    ] as const) {
      const { outcomes, inputs, answers } = await run(surface, pc, [turn], failing('pc_active_window'));
      expect(outcomes[0]).toMatchObject({ outcome: 'error' });
      expect(inputs).toEqual([]);
      said(surface, answers[0]!, account);
      expect(answers[0]).not.toContain('could not complete');
    }
  });

  it.each(surfaces)('%s: another action that failed is told with the open, not a claimed click', { timeout: 120_000 }, async surface => {
    const { outcomes, answers } = await run(surface, {}, [[{ tool: 'pc_close', args: { app: 'paint' } }, visit]]);
    expect(outcomes[0]).toMatchObject({ outcome: 'refused' });
    said(surface, answers[0]!, openedOnly);
    expect(answers[0]).toContain('No open window of that app was found; nothing was closed.');
  });

  it.each(surfaces)('%s: each outcome is said beside an open the PC could not confirm', { timeout: 120_000 }, async surface => {
    let asked = 0;
    const other: Call = { tool: 'browser_do', args: { surface: 'chrome', goal: 'Click the search button', url: 'https://example.org/find' } };
    const { inputs, answers } = await run(surface, { opens: 'unconfirmed' }, [[open, other, ...direct('tab-103')]],
      (tool, fake) => { if (tool === 'browser_do' && ++asked === 2) fake.opens = 'front'; });
    expect(inputs.map(sent => sent.arguments.tabId)).toEqual(['tab-105', 'tab-103']);
    said(surface, answers[0]!, 'dmi.dk: When I checked');
    said(surface, answers[0]!, 'Chrome confirmed the click on example.org.');
    expect(answers[0]).toContain('Chrome confirmed the click on github.com.');
    expect(answers[0]).not.toContain('Nothing was clicked or typed and');
  });

  // A web search answers normally even when its provider fails, with the status `unavailable`.
  const webSearch = (answers: boolean) => createWebSearchModule({
    provider: { search: async () => {
      if (!answers) throw new Error('provider down');
      return { hits: [{ title: 'DMI', url: 'https://www.dmi.dk/', snippet: 'Rain in Aarhus' }], credits: 1 };
    } },
    store: createMemoryWebSearchStore(), monthlyCreditCap: 10,
  });
  const search: Call = { tool: 'search_web', args: { query: 'weather in Aarhus' } };

  it.each(surfaces)('%s: a search that found nothing brings back no claimed click', { timeout: 120_000 }, async surface => {
    const { outcomes, inputs, answers, commands } = await run(surface, { opens: 'unconfirmed' }, [[search, open]],
      undefined, { module: webSearch(false) });
    expect(outcomes[0]).toMatchObject({ outcome: 'ok', result: { status: 'unavailable' } });
    expect(commands.filter(command => command === 'open_url')).toHaveLength(1);
    expect(inputs).toEqual([]);
    said(surface, answers[0]!, 'When I checked, Chrome\'s focused tab showed the requested address');
    expect(answers[0]).not.toContain('Nothing was searched');
  });

  it.each(surfaces)('%s: a search that found something is kept beside the open', { timeout: 120_000 }, async surface => {
    const found = 'DMI says rain in Aarhus today.';
    const { outcomes, answers } = await run(surface, { opens: 'unconfirmed' }, [[search, open]],
      undefined, { module: webSearch(true), words: found });
    expect(outcomes[0]).toMatchObject({ outcome: 'ok', result: { status: 'ok' } });
    expect(answers[0]).toMatch(new RegExp(`^${found}\\n\\nWhen I checked`, 'u'));
  });

  // Google answers each event read with the given event under the id asked for, and refuses every write.
  const googleCalendar = (event?: Record<string, unknown>): NonNullable<WorldOptions['google']> => async (_api, path, method) => {
    if (method !== 'GET') throw new GoogleApiError('forbidden');
    const id = /\/events\/([^/?]+)(?:\?|$)/u.exec(path)?.[1];
    return event && id ? { ...event, id: decodeURIComponent(id) } : { items: [] };
  };

  it.each(surfaces)('%s: travel Dan removed is told in the calendar\'s own words', { timeout: 120_000 }, async surface => {
    const travel: Call = { tool: 'calendar_add_travel_buffer', args: { legKey: 'dentist', summary: 'Travel to dentist',
      startDateTime: '2026-11-24T13:42:00+01:00', endDateTime: '2026-11-24T14:00:00+01:00' } };
    const { outcomes, answers } = await run(surface, {}, [[travel, visit]], undefined,
      { google: googleCalendar({ id: 'removed', status: 'cancelled', summary: 'Travel to dentist' }) });
    expect(outcomes[0]).toMatchObject({ outcome: 'ok', result: { status: 'conflict', detail: expect.stringContaining('say nothing') } });
    said(surface, answers[0]!, openedOnly);
    expect(answers[0]).toContain('The calendar change was not made because of a conflict. Nothing was changed.');
    expect(answers[0]).not.toMatch(/say nothing|Leave it removed/u);
  });

  it.each(surfaces)('%s: a batch where nothing was booked keeps which bookings were tried, once', { timeout: 120_000 }, async surface => {
    const batch: Call = { tool: 'calendar_create_events', args: { events: [
      { subject: 'Meeting with Mette', startDateTime: '2026-11-24T15:00:00+01:00', endDateTime: '2026-11-24T16:00:00+01:00' },
      { subject: 'Training', startDateTime: '2026-11-24T17:30:00+01:00', endDateTime: '2026-11-24T18:30:00+01:00' },
    ] } };
    const { outcomes, answers } = await run(surface, {}, [[batch, visit]], undefined, { google: googleCalendar() });
    expect(outcomes[0]).toMatchObject({ outcome: 'error', result: { status: 'partial', items: [
      { summary: expect.stringContaining('Meeting with Mette'), status: 'failed' },
      { summary: expect.stringContaining('Training'), status: 'not_attempted' },
    ] } });
    // The server writes an incomplete batch out item by item; each booking and count is said once, beside the open.
    said(surface, answers[0]!, openedOnly);
    for (const tally of [/events confirmed/gu, /\b1 failed\b/gu, /\b1 not attempted\b/gu]) {
      expect(answers[0]!.match(tally), tally.source).toHaveLength(1);
    }
    expect(answers[0]).toContain('1 failed (Meeting with Mette). 1 not attempted (Training).');
  });

  it('leaves the front tab alone when a failed open may have made it, whatever it shows', { timeout: 120_000 }, async () => {
    const { inputs } = await run('chat', { opens: 'unconfirmed' }, [[open, ...direct(made)]], (tool, fake) => {
      if (tool === 'pc_browser_snapshot') tabOf(fake, made).url = 'https://elsewhere.example/';
    });
    expect(inputs).toEqual([]);
  });
});

describe('action receipts in History', () => {

  it.each(surfaces)('keeps a background Chrome open unverified in %s through replay', async surface => {
    const domain = pcControl();
    const world = await createParityWorld({
      ...domain.options, live: surface === 'live',
      onToolRun: tool => {
        if (tool === 'pc_browser_tabs') domain.pc.tabs.forEach(tab => { tab.focused = false; });
      },
    });
    try {
      await domain.connect!(world);
      const client = await speaker(surface, world);
      const action = { ...domain.actions.find(a => a.tool === 'browser_do')!,
        said: 'Search in Chrome for the forecast', args: { surface: 'chrome', goal: 'Search for the forecast', url: 'https://www.dmi.dk/vejr/' } };
      let tools: readonly McpRecord[] = [];
      world.foundry.enqueue(script(action, seen => { tools = seen; }));
      const replay = await client.say(action.said, 1);
      expect(tools.at(-1)?.outcome.body).toMatchObject({ outcome: 'error',
        result: { outcomeUnknown: true, error: expect.stringContaining('Chrome created a tab') } });
      await replay();
      await client.end();
      expect(domain.writes()).toEqual(['open_url']);
      expect((await history(world))[0]?.toolCalls).toMatchObject([{ tool: 'browser_do', outcome: 'error', outcomeUnknown: true }]);
      expect(world.store.toolCalls.map(call => call.result)).toEqual([{ redacted: true, outcomeUnknown: true }]);
    } finally {
      await world.close();
      domain.close?.();
    }
  });

  it.each(surfaces)('keeps an unconfirmed %s send private and distinct from a definite failure through replay', async surface => {
    const action = mail().actions[0]!;
    const world = await createParityWorld({
      live: surface === 'live', iphoneVoice: surface === 'voice',
      google: async () => { throw new GoogleApiError('uncertain'); },
    });
    try {
      world.foundry.enqueue(script(action, () => {}));
      const client = await speaker(surface, world);
      const replay = await client.say(action.said, 1);
      const saved = await history(world);
      expect(saved[0]?.toolCalls).toEqual([{
        id: expect.any(String), tool: action.tool, outcome: 'error', taskId: null, outcomeUnknown: true,
      }]);
      await replay();
      await client.end();
      expect(await history(world)).toEqual(saved);
      expect(world.googleCalls).toHaveLength(1);
      expect(world.store.toolCalls.map(call => call.result)).toEqual([{ redacted: true, outcomeUnknown: true }]);
    } finally { await world.close(); }
  });

  it.each(['spoken', 'typed', 'cancelled'] as const)('keeps a confirmed %s send without a transcript on its own request', async mode => {
    const domain = mail();
    const world = await createParityWorld({
      ...domain.options, iphoneVoice: true, firstReplyWithoutTranscript: mode === 'cancelled' ? 'cancelled' : 'completed',
    });
    try {
      const action = domain.actions[0]!;
      world.foundry.enqueue(script(action, () => {}), { steps: [{ say: 'Four.' }] });
      const voice = await world.openVoice({ scope: 'iphone' });
      if (mode === 'typed') voice.type(action.said);
      else voice.say(action.said);
      await until(() => voice.commentary().length > 0, 'the confirmed result to reach Realtime');
      await voice.settle();
      const stopped = await history(world);
      expect(stopped).toMatchObject([{ role: 'dan', toolCalls: [{ tool: 'mail_send', outcome: 'ok' }] }]);
      voice.say('What is two plus two?');
      await until(() => world.store.messages.some(row => row.text === 'Four.'), 'the next spoken answer');
      await voice.end();
      const saved = await history(world);
      expect(saved).toEqual([
        stopped[0], expect.objectContaining({ role: 'dan', toolCalls: [] }),
        expect.objectContaining({ role: 'jarvis', text: 'Four.', replyToTurnId: saved[1]!.id, toolCalls: [] }),
      ]);
      expect(domain.writes()).toHaveLength(1);
    } finally { await world.close(); }
  });

  it('links only the completed spoken answer to its persisted input, never a preamble', async () => {
    const domain = mail();
    const world = await createParityWorld({ ...domain.options, iphoneVoice: true });
    try {
      const action = domain.actions[0]!;
      world.foundry.enqueue(script(action, () => {}));
      const voice = await world.openVoice({ scope: 'iphone' });
      voice.say(action.said, { preamble: 'Checking.' });
      await voiceTurn(world, voice, 1);
      await voice.end();
      const saved = await history(world);
      expect(saved).toMatchObject([
        { role: 'dan', toolCalls: [{ tool: 'mail_send', outcome: 'ok' }] },
        { role: 'jarvis', text: 'Checking.' },
        { role: 'jarvis', replyToTurnId: saved[0]!.id },
      ]);
      expect(saved[1]?.replyToTurnId).toBeUndefined();
      expect(domain.writes()).toHaveLength(1);
    } finally { await world.close(); }
  });

  it.each(surfaces)('keeps a lost %s Calendar batch acknowledgement unconfirmed after replay', async surface => {
    const action = calendar().actions.find(action => action.tool === 'calendar_create_events')!;
    let effects = 0;
    const world = await createParityWorld({
      live: surface === 'live', iphoneVoice: surface === 'voice',
      google: async (_api, _path, method) => {
        if (method === 'GET') return { items: [] };
        effects++;
        throw new GoogleApiError('uncertain');
      },
    });
    try {
      world.foundry.enqueue(script(action, () => {}));
      const client = await speaker(surface, world);
      const replay = await client.say(action.said, 1);
      await replay();
      await client.end();
      const outcome = world.foundry.mcp.find(record => record.tool === 'call_tool')?.outcome.body?.outcome;
      expect((await history(world))[0]?.toolCalls).toEqual([{
        id: expect.any(String), tool: action.tool, outcome, taskId: null, outcomeUnknown: true,
      }]);
      expect(effects).toBe(1);
    } finally { await world.close(); }
  });

  it.each(['single', 'mixed', 'complete', 'rejected', 'known-partial', 'lost-first', 'lost-second'] as const)('reports the %s Calendar result without exposing event details', async scenario => {
    const batch = calendar().actions.find(action => action.tool === 'calendar_create_events')!;
    const first = (batch.args as { events: Record<string, unknown>[] }).events[0]!;
    const action = scenario === 'single' ? { ...batch, tool: 'calendar_create_event', said: 'Book my meeting with Mette tomorrow', args: first } : batch;
    let writes = 0;
    const world = await createParityWorld({
      google: async (_api, _path, method) => {
        if (method === 'GET') return { items: [] };
        writes++;
        if (scenario === 'lost-first' || (scenario === 'lost-second' && writes === 2)) throw new GoogleApiError('uncertain');
        if (scenario === 'rejected' || (scenario === 'known-partial' && writes === 2)) throw new GoogleApiError('forbidden');
        return scenario === 'single' || (scenario === 'mixed' && writes === 2) ? {} : { id: 'event-' + writes };
      },
    });
    try {
      const { steps } = script(action, () => {});
      world.foundry.enqueue({ steps: [...steps.slice(0, 2), ...steps] });
      await world.chat.turn(action.said);
      const saved = await history(world);
      const details = scenario === 'mixed' || scenario === 'lost-second' ? { status: 'partial', outcomeUnknown: true }
        : scenario === 'known-partial' ? { status: 'partial' }
        : scenario === 'single' || scenario === 'lost-first' ? { outcomeUnknown: true } : scenario === 'rejected' ? { status: 'not_completed' } : {};
      const outcome = scenario === 'complete' ? 'ok' : 'error';
      const calls = world.foundry.mcp.filter(record => record.tool === 'call_tool');
      expect(calls.map(call => call.outcome.body?.outcome)).toEqual([outcome, outcome]);
      // A known rejection before any effect releases the ledger claim. Only a
      // second explicit tool invocation can try it again, and it fails again here.
      if (scenario === 'rejected') expect(calls[1]?.outcome.body?.result).not.toHaveProperty('replayed');
      else expect(calls[1]?.outcome.body?.result).toMatchObject({ replayed: true });
      const receipt = { id: expect.any(String), tool: action.tool, outcome, taskId: null, ...details };
      expect(saved[0]?.toolCalls).toEqual([receipt, receipt]);
      expect(world.store.toolCalls.map(call => call.result)).toEqual([0, 1].map(() => ({ redacted: true, ...details })));
      const finished = world.activity.filter(event => event.type === 'tool-call-finished');
      expect(finished).toHaveLength(2);
      for (const event of finished) {
        expect(event).toMatchObject({ toolName: action.tool, outcome, ...details });
        expect(event.outcomeUnknown).toBe('outcomeUnknown' in details ? true : undefined);
        expect(event.status).toBe('status' in details ? details.status : undefined);
      }
      expect(writes).toBe(['single', 'lost-first'].includes(scenario) ? 1 : 2);
    } finally { await world.close(); }
  });

  it('keeps a confirmed send on the stopped request when the next question gets its own answer', async () => {
    const domain = mail();
    const action = domain.actions[0]!;
    const world = await createParityWorld(domain.options);
    try {
      world.foundry.enqueue({ steps: [...script(action, () => {}).steps.slice(0, 2), { hold: 'after-send' }] });
      const turn = await world.chat.start(action.said);
      await world.foundry.reached('after-send');
      const id = latestDan(world).id;
      expect(await world.chat.cancel(turn.sessionId, id)).toBe(200);
      await turn.ended;
      await world.chat.reattach(turn.sessionId, id);
      const stopped = await history(world);
      expect(stopped).toMatchObject([{ id, role: 'dan', toolCalls: [{ tool: action.tool, outcome: 'ok' }] }]);
      world.foundry.enqueue({ steps: [{ say: 'Four.' }] });
      await world.chat.turn('What is two plus two?');
      expect(await history(world)).toEqual([
        stopped[0], expect.objectContaining({ role: 'dan', toolCalls: [] }),
        expect.objectContaining({ role: 'jarvis', text: 'Four.', replyToTurnId: latestDan(world).id, toolCalls: [] }),
      ]);
      expect(domain.writes()).toHaveLength(1);
    } finally { await world.close(); }
  });
});

describe('week against goal when the model gives no answer', () => {
  const summary = { name: 'health_summary', arguments: { operation: 'get_health_summary' } };
  const goal = { name: 'health_query', arguments: { source: 'daily.health.training-targets' } };
  const question = 'How many workouts have I logged this week compared with my training goals?';
  const runTools = (order: (typeof summary | typeof goal)[]) => order.flatMap(args => [
    { mcp: { tool: 'find_tools' as const, args: { query: args.name } } },
    { mcp: { tool: 'call_tool' as const, args } },
  ]);
  const checkSummary = (world: ParityWorld, text: string) => {
    const week = (world.foundry.mcp.find(m => m.args.name === 'health_summary')!.outcome.body!.result as Result).thisWeek;
    expect(text).toContain(week.allSessions ? `I found ${week.allSessions} training session` : 'I found no training sessions');
    expect(text).toContain(`Towards your weekly goals: ${week.gymSessions} gym session`);
    expect(text).toContain(`and ${week.runs} run`);
    expect(text).toContain('3 gym sessions a week, 2 runs a week');
    expect(text).toContain("I couldn't finish writing the reply.");
  };

  for (const scope of ['windows', 'iphone'] as const) {
    for (const mode of ['spoken', 'typed'] as const) {
      it.each([false, true])(`Live ${scope} ${mode} keeps an incomplete reply with failed provider outcome (goal first %s)`, async reverse => {
        const runs: string[] = [];
        const world = await createParityWorld({
          live: true, modules: store => [composeHealthModule(contextOver(store)).module],
          onToolRun: name => { runs.push(name); },
        });
        try {
          savePressReplies(world);
          const live = await world.openLive(scope);
          const { device } = live;
          const order = reverse ? [goal, summary] : [summary, goal];
          world.foundry.enqueue({ steps: runTools(order) });
          if (mode === 'spoken') {
            const delegation = live.say(question);
            await liveTurn(world, live, 1);
            live.redeliver(delegation);
          } else {
            await device.waitFor(() => device.typed.view().ready, 'typing enabled');
            device.sendTyped(question);
          }
          await device.waitFor(() => device.of('jarvis.live.work.finished').length === 1, 'lookup ended');
          await live.end();
          expect(runs).toEqual(order.map(t => t.name));
          const { messages } = await world.store.getHistory({ limit: 10 });
          expect(messages).toHaveLength(2);
          expect(messages[0]).toMatchObject({ role: 'dan', text: question });
          expect(messages[1]).toMatchObject({ role: 'jarvis', replyToTurnId: messages[0]!.id, sessionId: live.sessionId });
          checkSummary(world, messages[1]!.text);
          expect(world.piStore.turns.filter(t => t.kind === 'chat')).toEqual([expect.objectContaining({ outcome: 'failed' })]);
          expect(device.of('jarvis.live.work.finished').map(event => event.outcome)).toEqual(['answered']);
          expect(device.of('jarvis.voice.reply.unavailable')).toEqual([]);
          if (mode === 'spoken') {
            expect(live.outputs()[0]!.output).toMatchObject({ ok: false, outcome: 'failed', answer: messages[1]!.text });
            expect(live.outputs()[0]!.output).not.toHaveProperty('retainedResult');
          }
        } finally { await world.close(); }
      }, 90_000);
    }
  }

  it.each(['chat', 'voice'] as const)('keeps sessions and targets in either order on %s, once', async surface => {
    const runs: string[] = [];
    const world = await createParityWorld({
      modules: store => [composeHealthModule(contextOver(store)).module],
      onToolRun: name => { runs.push(name); },
    });
    try {
      const device = await speaker(surface, world);
      const orders = [[summary, goal], [goal, summary], [summary, goal]];
      for (const [i, order] of orders.entries()) {
        const normal = 'Your training comparison is ready.';
        world.foundry.enqueue({ steps: [
          ...runTools(order),
          ...(i === 2 ? [{ say: normal }] : []),
        ] });
        const replay = await device.say(question, i + 1);
        await replay();
        expect(runs).toEqual(orders.slice(0, i + 1).flat().map(t => t.name));
        const answers = world.store.messages.filter(m => m.role === 'jarvis');
        expect(answers).toHaveLength(i + 1);
        const text = answers[i]!.text;
        if (i === 2) expect(text).toBe(normal);
        else checkSummary(world, text);
      }
      await device.end();
    } finally { await world.close(); }
  }, 120_000);
});

describe('everyday actions through Chat, Voice and Live', () => {
  it.each([
    ['calendar changes', calendar],
    ['mail actions', mail],
    ['notes, memory, inbox and reminders', notes],
    ['food and workout logging', health],
    ['Jarvis project work', projectWork],
    ['settings, status, usage and navigation', settingsAndStatus],
    ['pins, saved windows and quick lookups', savedThings],
    ['watches and earlier conversations', watching],
    ['Maps and drives with the iPhone', mapsOnIphone],
    ['Maps and drives without an iPhone', mapsOnServer],
    ['drives Dan adjusted or removed', adjustedDrives],
    ['the PC from the phone', pcControl],
    ['Google Drive', driveFiles],
    ['PI records, search and storage queues', piRecords],
    ['a delete still waiting for its answer', pendingDelete],
  ] as const)('%s run once and end the same way', { timeout: 600_000 }, async (_name, build) => {
    // Seeded and newly written notes carry the day, so a midnight between surfaces would read as a difference between them.
    // Each surface starts at the same instant, well before Copenhagen midnight. Only the date is faked and it keeps moving,
    // so waits, timers and sockets behave as usual.
    const start = Math.min(Date.now(), nextCopenhagenDayStart(new Date()).getTime() - 30 * 60_000);
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    const outcomes: Said[][] = [];
    for (const surface of surfaces) {
      vi.setSystemTime(start);
      outcomes.push(await perform(surface, build));
    }
    const [chat, ...others] = outcomes as [Said[], Said[], Said[]];
    for (const [other, said] of others.entries()) {
      for (const [index, expected] of chat.entries()) expect.soft(said[index], `${surfaces[other + 1]} differs from chat at ${expected.tool}`).toEqual(expected);
    }
  });
});
