import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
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

interface Action {
  readonly tool: string;
  readonly said: string;
  readonly args: Record<string, unknown> | (() => Record<string, unknown>);
  /** A read leaves state alone; anything else must change it (Google actions are checked by their writes instead). */
  readonly read?: true;
  /** Google requests that change something. */
  readonly writes?: number;
  /** Fields that differ by design between Chat and speech: `verify` pins both values, the cross-surface comparison skips them. */
  readonly channelKeys?: readonly string[];
  readonly verify: (result: Result, surface: Surface) => void | Promise<void>;
}

interface Domain {
  readonly options: WorldOptions;
  readonly writes: () => readonly string[];
  /** What the domain's stores hold, to compare before and after each action and between surfaces. */
  readonly state: () => Promise<unknown>;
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

function google(actions: (fake: ReturnType<typeof createFakeGoogle>) => readonly Action[]): Domain {
  const fake = createFakeGoogle({ seed: googleSeed(), down: new Set<string>(), now: () => NOW, timeZone: TIME_ZONE, owner: OWNER });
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
    // Only Chat shares the turn's Maps lookups (docs/architecture.md), so only Chat is told to add a matching drive.
    channelKeys: ['detail'],
    verify: (result, surface) => {
      expect(fake.event(eventIds.review)).toMatchObject({ summary: 'Quarterly review (room 4)', location: 'Room 4, Aarhus' });
      expect(result.detail).toMatch(surface === 'chat' ? /^Place saved\. Use any matching drive/u : /^The event was updated in Google Calendar\.$/u);
    },
  },
  {
    tool: 'calendar_delete_event', said: 'delete the old subscription call from my calendar', writes: 1,
    args: { eventId: eventIds.oldCall },
    verify: () => { expect(fake.event(eventIds.oldCall)).toBeUndefined(); },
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
    tool: 'mail_delete_draft', said: 'delete my meeting notes draft', writes: 1, args: { draftId: draftIds.notes },
    verify: () => { expect(fake.drafts().map(draft => draft.draftId)).not.toContain(draftIds.notes); },
  },
  {
    tool: 'mail_list_drafts', said: 'show my email drafts', read: true, writes: 0, args: {},
    verify: result => { expect(result.drafts.length).toBeGreaterThanOrEqual(2); },
  },
]);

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
        args: () => ({ operation: 'create', task: 'Call the dentist', fireAt: hours(2) }),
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

/** Ids, hashes and clock readings differ between worlds; what Dan asked for must not. */
const normalize = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null, (_key, entry: unknown) => entry instanceof Map ? [...entry] : typeof entry === 'bigint' ? String(entry) : entry)
  .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?\.\d+Z/gu, '<time>')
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

const script = (action: Action, record: (tools: readonly McpRecord[]) => void) => ({
  steps: [
    { mcp: { tool: 'find_tools' as const, args: { query: action.tool.replaceAll('_', ' ') } } },
    { mcp: { tool: 'call_tool' as const, args: () => ({ name: action.tool, arguments: typeof action.args === 'function' ? action.args() : action.args }) } },
    { say: (tools: readonly McpRecord[]) => { record(tools); return String(tools.at(-1)!.outcome.body?.confirmation ?? 'Done.'); } },
  ],
});

async function perform(surface: Surface, build: () => Domain): Promise<Said[]> {
  const domain = build();
  const runs: string[] = [];
  const world = await createParityWorld({ ...domain.options, onToolRun: tool => { runs.push(tool); }, ...(surface === 'live' ? { live: true } : {}) });
  try {
    const voice = await speaker(surface, world);
    const said: Said[] = [];
    for (const [index, action] of domain.actions.entries()) {
      const where = `${surface} turn ${index + 1} (${action.tool})`;
      const before = normalize(await domain.state());
      const writesBefore = domain.writes().length;
      const ledgerBefore = world.store.toolCalls.length;
      const runsBefore = runs.length;
      let tools: readonly McpRecord[] = [];
      world.foundry.enqueue(script(action, seen => { tools = [...seen]; }));
      const redeliver = await voice.say(action.said, index + 1);
      const outcome = tools.at(-1)?.outcome;
      expect.soft(outcome?.isError, `${where} tool error ${JSON.stringify(outcome?.body)}`).toBe(false);
      const result = (outcome?.body?.result ?? {}) as Result;

      const check = async (when: string) => {
        expect(runs.slice(runsBefore), `${where} handler runs ${when}`).toEqual([action.tool]);
        expect(world.store.toolCalls.slice(ledgerBefore).map(entry => `${entry.messageId}:${entry.tool}:${entry.outcome}`), `${where} ledger ${when}`)
          .toEqual([`${latestDan(world).id}:${action.tool}:ok`]);
        if (action.writes !== undefined) expect(domain.writes().slice(writesBefore), `${where} Google writes ${when}`).toHaveLength(action.writes);
      };
      await check('after the request');
      await action.verify(result, surface);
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
      said.push({ tool: action.tool, result: without(normalize(result), keys), state: without(after, keys), writes: domain.writes().slice(writesBefore) });
    }
    // A late second PI turn, handler run or write would show by now.
    await sleep(1_000);
    expect(world.foundry.requests.filter(request => request.kind === 'turn'), `${surface} PI turns`).toHaveLength(domain.actions.length);
    expect(runs, `${surface} handler runs in total`).toEqual(domain.actions.map(action => action.tool));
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
  ] as const)('%s run once and end the same way', { timeout: 600_000 }, async (_name, build) => {
    const outcomes: Said[][] = [];
    for (const surface of surfaces) outcomes.push(await perform(surface, build));
    const [chat, ...others] = outcomes as [Said[], Said[], Said[]];
    for (const [other, said] of others.entries()) {
      for (const [index, expected] of chat.entries()) expect.soft(said[index], `${surfaces[other + 1]} differs from chat at ${expected.tool}`).toEqual(expected);
    }
  });
});
