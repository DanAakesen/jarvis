import { afterAll, describe, expect, it } from 'vitest';
import { healthQuerySources } from '@jarvis/contracts';
import { loadConfig } from '../config.js';
import { deviceOnlyRefusal } from '../core/apple-maps.js';
import type { AppleMapsServer } from '../core/apple-maps-server.js';
import { createBrowserAgent, createBrowserAgentModule } from '../core/browser-agent.js';
import { DesktopPcChannel } from '../core/desktop-pc.js';
import { createFakeDrive, driveIds, mailIds as driveMailIds } from '../google/drive-fake.testkit.js';
import { createGoogleDriveModule } from '../google/drive-tools.js';
import { travelLegIds } from '../google/tools.js';
import { createPcModule } from '../pc/pc-tools.js';
import { FakePc, snapshotIdFor } from '../pi/conformance/groups/pc-fake.testkit.js';
import {
  createFakeBrowserPlanner, createFakePcActPlanner, createFakeVisionModel, createFakeVisionUsage, ensureWorkspaceTab, fakeBrowserTextModel,
  fakePcActVisionModel,
} from '../pi/conformance/groups/pc-stubs.testkit.js';
import { dayKey } from '../proactive/time.js';
import { createVisionWatchModule, VisionWatchService } from '../vision/watch.js';
import {
  createOwnerInteractionsFake, seededJobIds, type createBackgroundJobFake, type createContainerAppScalerFake,
  type createCredentialStatusFake, type createSettingsFake,
} from '../pi/conformance/groups/core-stubs.testkit.js';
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
import type { ConformanceContext } from '../pi/conformance/types.testkit.js';
import type { MemoryConversationStore } from './parity-memory-store.testkit.js';
import type { McpRecord } from './parity-foundry.testkit.js';
import { liveTurn, voiceTurn } from './parity-turns.testkit.js';
import {
  closeParityWorlds, createParityWorld, parityOwner, sleep, type LiveCall, type ParityWorld, type VoiceCall, type WorldOptions,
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

/** The conformance context the fakes expect, answered from this world's stored messages. */
function contextOver(store: MemoryConversationStore): ConformanceContext {
  return {
    config, owner: parityOwner, down: new Set<string>(),
    get ownerMessage() {
      const message = store.messages.filter(candidate => candidate.role === 'dan').at(-1);
      return { id: message?.id ?? '0', text: message?.text ?? '', sessionId: message?.sessionId ?? '0' };
    },
  };
}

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

/** Dan's own project work: the production Factory tools over in-memory stores and the fake GitHub. */
function projectWork(): Domain {
  // The GitHub stand-in passes other hosts to the fetch it replaces; the world's loopback fakes need the real one.
  globalThis.fetch = (input, init) => nativeFetch(input, init);
  const group = factoryGroup({ config, owner: parityOwner, down: new Set<string>(), ownerMessage: { id: '0', text: '', sessionId: '0' } });
  const fetchGitHub = globalThis.fetch;
  const { taskStore, taskController } = group.appOptions as unknown as {
    readonly taskStore: ReturnType<typeof createFakeTaskStore>;
    readonly taskController: ReturnType<typeof createFakeTaskController>;
  };
  const github = async (path: string) => (await fetchGitHub(`https://api.github.com/repos/DanAakesen/jarvis${path}`, {
    headers: { authorization: 'Bearer fixture' },
  })).json() as Promise<Result[]>;
  const openIssues = async () => (await github('/issues?state=all&per_page=100'))
    .map(issue => ({ number: issue.number, title: issue.title, state: issue.state, comments: issue.comments }));
  const tasks = async () => (await taskStore.list({ limit: 100, offset: 0 }))
    .map(task => ({ id: task.id, state: task.state, title: task.title, issueNumber: task.issueNumber }));
  const taskState = async (id: string) => (await taskStore.get(id, 1, 0))!.state;
  return {
    options: { modules: () => group.modules, appOptions: group.appOptions },
    writes: () => [],
    state: async () => ({ issues: await openIssues(), tasks: await tasks(), steered: [...taskController.steered] }),
    close: () => { group.close?.(); globalThis.fetch = nativeFetch; },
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
    ],
  };
}

/** Settings, status, usage, jobs and page navigation: the production core tools over the core group's in-memory stores. */
function settingsAndStatus(): Domain {
  const group = coreGroup({ config, owner: parityOwner, down: new Set<string>(), ownerMessage: { id: '0', text: '', sessionId: '0' } });
  // The world registers core and conversation itself, and the iPhone below replaces the group's browser tab and iPhone.
  const [core, , ...extra] = group.modules;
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
      modules: () => [{ id: 'parity-core-ready', tools: [], registerRoutes: async () => {}, registerServices: core!.registerServices }, ...extra],
      // Sleeping is refused while tasks are active; this task store has none.
      appOptions: { ...appOptions, taskStore: { withNoActiveTasks: async (write: () => Promise<unknown>) => ({ kind: 'idle', value: await write() }) } } as Domain['options']['appOptions'],
    },
    writes: () => [],
    state: async () => ({
      settings: await settings(),
      jobs: (await backgroundJobStore.list(parityOwner)).map(job => `${job.title}:${job.status}`),
      replicas: await containerAppScaler.getMinimumReplicas(),
      credentials: (await credentialStatusStore.list(parityOwner)).map(({ name, status }) => ({ name, status })),
      renewals: credentialStatusStore.renewals.length,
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
          expect(JSON.stringify(await settings())).toContain('gpt-6-luna');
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
    ],
  };
}

const phoneMaps: Readonly<Record<Surface, number>> = { chat: 1, voice: 2, live: 2 };
// Only how the card reached the screen differs: attached to a typed reply, or opened on the phone for a spoken one.
const phoneKeys = ['cardDisplay', 'presentation'];
const timedEvent = (start: string, end: string, extra: Record<string, unknown>) =>
  ({ status: 'confirmed', start: { dateTime: start }, end: { dateTime: end }, ...extra });

/** The iPhone as Jarvis sees it: it acknowledges each command and uploads a lookup's card before the tool reads it. */
async function connectPhone(world: ParityWorld, commands: Result[]) {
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
    const found = command.operation === 'apple-maps' ? places(command) : undefined;
    queueMicrotask(async () => {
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
  return { ...domain, connect: world => connectPhone(world, commands), external: () => commands };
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
  readonly end: () => Promise<void>;
}

async function speaker(surface: Surface, world: ParityWorld): Promise<Speaker> {
  if (surface === 'chat') {
    return {
      async say(text) {
        const turn = await world.chat.turn(text);
        expect(turn.status).toBe(200);
        const messageId = latestDan(world).id;
        return async () => { await world.chat.reattach(turn.sessionId, messageId); };
      },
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
    end: () => call.end(),
  };
}

const latestDan = (world: ParityWorld) => world.store.messages.filter(message => message.role === 'dan').at(-1)!;

const calls = (action: Action): readonly Call[] => [action, ...(action.then ?? [])];
const handlerRuns = (action: Action): readonly string[] => [...calls(action).map(call => call.tool), ...(action.inner ?? [])];
const refusedOn = (call: Call, surface: Surface) => call.refused === true || (call.refused?.includes(surface) ?? false);

const savedId = (number: number) => `5eed0000-0000-4000-8000-${String(number).padStart(12, '0')}`;

/** Pins, saved windows and Folio, plus the quick lookups Dan asks for in passing: the production workspace group's tools. */
function savedThings(): Domain {
  const group = workspaceGroup({ config, owner: parityOwner, down: new Set<string>(), ownerMessage: { id: '0', text: '', sessionId: '0' } });
  const commands: Result[] = [];
  let app!: ParityWorld['app'];
  const items = async () => (await app.inject({ method: 'GET', url: '/workspaces', headers: { authorization: 'Bearer a.b.c' } })).json() as Result;
  const opened = () => commands.filter(command => command.operation === 'create' || command.operation === 'update');
  const read = { read: true } as const;
  return {
    options: { modules: () => group.modules, appOptions: group.appOptions },
    writes: () => [],
    state: items,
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
        verify: result => { expect(result.forecast).toHaveLength(2); },
      },
      {
        tool: 'search_web', said: 'search the web for the library opening hours', ...read, args: { query: 'opening hours of Aarhus public library' },
        verify: result => { expect(result.results).toHaveLength(2); },
      },
    ],
  };
}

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
function pcControl(): Domain {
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
    options: {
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
  const changes = () => fake.calls.filter(call => call.method !== 'GET').map(call => `${call.method} ${call.path}`);
  return {
    options: {
      modules: () => [createGoogleDriveModule(fake.client, { maxFileBytes: 5 * 1024 * 1024, maxPdfPages: 20, dailyDownloadBytes: 50 * 1024 * 1024 })],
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
      const redeliver = await voice.say(action.said, index + 1);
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
  ] as const)('%s run once and end the same way', { timeout: 600_000 }, async (_name, build) => {
    const outcomes: Said[][] = [];
    for (const surface of surfaces) outcomes.push(await perform(surface, build));
    const [chat, ...others] = outcomes as [Said[], Said[], Said[]];
    for (const [other, said] of others.entries()) {
      for (const [index, expected] of chat.entries()) expect.soft(said[index], `${surfaces[other + 1]} differs from chat at ${expected.tool}`).toEqual(expected);
    }
  });
});
