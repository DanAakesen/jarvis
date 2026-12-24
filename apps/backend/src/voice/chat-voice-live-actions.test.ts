import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { deviceOnlyRefusal } from '../core/apple-maps.js';
import type { AppleMapsServer } from '../core/apple-maps-server.js';
import { travelLegIds } from '../google/tools.js';
import { createOwnerInteractionsFake } from '../pi/conformance/groups/core-stubs.testkit.js';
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
  /** A refused call still counts as one run with one ledger row. */
  readonly refused?: true;
}

interface Action extends Call {
  readonly said: string;
  /** More calls PI makes in the same turn, after the first. */
  readonly then?: readonly Call[];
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

function notes(): Domain {
  let fixtures!: NotesFixtures;
  return {
    options: {
      modules: store => (fixtures = createNotesFixtures(contextOver(store))).modules,
      ownerInteractions: createOwnerInteractionsFake(parityOwner),
    },
    writes: () => [],
    state: async () => ({
      files: [...fixtures.vault.files].sort(([left], [right]) => left.localeCompare(right)),
      memory: [...fixtures.memory.records],
      reminders: fixtures.reminders.snapshot(),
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
    ],
  };
  // Every health turn compares the meal log, and each meal records whether it was typed or spoken.
  return { ...domain, actions: domain.actions.map(action => ({ ...action, channelKeys: ['capture_method'] })) };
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
        .toEqual(calls(action).map(call => call.refused ? 'refused' : 'ok'));
      const results = outcomes.map(outcome => (outcome.body?.result ?? {}) as Result);

      const check = async (when: string) => {
        expect(runs.slice(runsBefore), `${where} handler runs ${when}`).toEqual(calls(action).map(call => call.tool));
        expect(world.store.toolCalls.slice(ledgerBefore).map(entry => `${entry.messageId}:${entry.tool}:${entry.outcome}`), `${where} ledger ${when}`)
          .toEqual(calls(action).map(call => `${latestDan(world).id}:${call.tool}:${call.refused ? 'refused' : 'ok'}`));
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
      said.push({ tool: action.said, result: without(normalize(results), keys), state: without(after, keys),
        writes: typeof action.writes === 'object' ? [] : domain.writes().slice(writesBefore) });
      await action.after?.();
    }
    // A late second PI turn, handler run or write would show by now.
    await sleep(1_000);
    expect(world.foundry.requests.filter(request => request.kind === 'turn'), `${surface} PI turns`).toHaveLength(actions.length);
    expect(runs, `${surface} handler runs in total`).toEqual(actions.flatMap(action => calls(action).map(call => call.tool)));
    await voice.end();
    return said;
  } finally {
    await world.close();
  }
}

afterAll(closeParityWorlds);

describe('everyday actions through Chat, Voice and Live', () => {
  it.each([
    ['calendar changes', calendar],
    ['mail actions', mail],
    ['notes, memory, inbox and reminders', notes],
    ['food and workout logging', health],
    ['Maps and drives with the iPhone', mapsOnIphone],
    ['Maps and drives without an iPhone', mapsOnServer],
    ['drives Dan adjusted or removed', adjustedDrives],
  ] as const)('%s run once and end the same way', { timeout: 600_000 }, async (_name, build) => {
    const outcomes: Said[][] = [];
    for (const surface of surfaces) outcomes.push(await perform(surface, build));
    const [chat, ...others] = outcomes as [Said[], Said[], Said[]];
    for (const [other, said] of others.entries()) {
      for (const [index, expected] of chat.entries()) expect.soft(said[index], `${surfaces[other + 1]} differs from chat at ${expected.tool}`).toEqual(expected);
    }
  });
});
