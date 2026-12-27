import { isChatBlock, isNowSseEvent } from '@jarvis/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import type { AppleMapsServer } from '../core/apple-maps-server.js';
import { deviceOnlyRefusal } from '../core/apple-maps.js';
import { bindWindowsTurn, releaseWindowsTurn } from '../core/windows-origin.js';
import { createPiAuth } from '../auth/pi-credential.js';
import { loadConfig } from '../config.js';
import { coreModule } from '../core/index.js';
import { createConversationModule } from '../core/conversation.js';
import type { ConversationStore } from '../core/conversation-store.js';
import { createPiRoutes } from './routes.js';
import { createPiTurnRegistry } from './turns.js';
import { recoveryWords } from './tool-telling.js';
import { createGoogleModule, travelLegIds } from '../google/tools.js';
import { createFakeGoogle } from './conformance/groups/google-fake.testkit.js';
import { NOW, TIME_ZONE, googleSeed } from './conformance/groups/google-seed.testkit.js';
import { createOpenMeteoStub } from './conformance/groups/workspace-services.testkit.js';
import { InMemoryHtmlArtifacts, InMemoryWorkspaceItems } from './conformance/groups/workspace-stores.testkit.js';
import { createWeatherModule } from '../core/weather.js';
import type { BackendModule } from '../modules.js';

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const secret = 'A'.repeat(43);
const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

function setup(channel: 'chat' | 'voice' = 'chat', appleMapsServer?: AppleMapsServer, calendar?: ReturnType<typeof createGoogleModule>,
  extra: BackendModule[] = []) {
  const registry = createPiTurnRegistry();
  const auth = createPiAuth(config.auth.tenantId, secret);
  const saveVoiceWindow = vi.fn<NonNullable<ConversationStore['saveVoiceWindow']>>().mockResolvedValue(false);
  const store = { saveVoiceWindow, getMessageSessionId: async () => '7', getSession: async () => ({ channel }),
    getHistory: async () => ({ messages: [{ id: '42', sessionId: '7', role: 'dan', text: 'At the Invented Hall.', at: NOW }] }),
  } as unknown as ConversationStore;
  const app = buildApp(config, undefined, {
    modules: [coreModule, createConversationModule(), ...(calendar ? [calendar] : []), ...extra,
      { id: 'pi', tools: [], registerRoutes: createPiRoutes({ gateway: { stream: async function* () {} } as never, registry, auth, monthlyCapDkk: 250 }) }],
    auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' }),
    conversationStore: store,
    toolCallStore: { record: async () => {} },
    piAuth: auth,
    ...(appleMapsServer ? { appleMapsServer } : {}),
  });
  apps.push(app);
  let id = 0;
  const tool = async (name: string, args: Record<string, unknown>) => {
    id += 1;
    const response = await app.inject({
      method: 'POST', url: '/pi/mcp', remoteAddress: '10.0.0.9',
      headers: {
        'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18',
        authorization: `Bearer jp.${secret}`,
      },
      payload: { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } },
    });
    const body = response.body.includes('data:')
      ? response.body.split('\n').find((line) => line.startsWith('data:'))!.slice(5) : response.body;
    const json = JSON.parse(body) as Json;
    const text = json.result?.content?.[0]?.text as string | undefined;
    return text?.startsWith('{') ? JSON.parse(text) as Json : json;
  };
  return { app, registry, tool, saveVoiceWindow };
}

const forecast = {
  version: 1, type: 'forecast', title: 'Copenhagen · Fri 20 Nov', source: { label: 'Open-Meteo' },
  summary: 'Friday 20 November in Copenhagen: mostly cloudy, high 9 °C, low 5 °C.',
  data: { place: 'Copenhagen', date: '2026-11-20', conditions: 'Mostly cloudy', symbol: 'cloudy', highC: 9, lowC: 5 },
};

const chart = {
  version: 1, type: 'chart', title: 'Copenhagen through Friday', source: { label: 'Open-Meteo', url: 'https://open-meteo.com/', issuedAt: '2026-11-17T08:00:00Z', status: 'complete' },
  summary: 'Temperature 5 to 9 °C; rain chance 10 to 60 %.',
  data: { xLabel: 'Hour', panels: [
    { title: 'Temperature', unit: '°C', kind: 'line', series: [{ name: 'Temperature', points: [{ x: '08:00', y: 5 }, { x: '09:00', y: 6.5 }, { x: '10:00', y: null }] }] },
    { title: 'Rain probability', unit: '%', kind: 'bar', series: [{ name: 'Rain', points: [{ x: '08:00', y: 10 }, { x: '09:00', y: 60 }] }] },
  ] },
};
const view = {
  version: 1, type: 'view', title: 'Next steps', source: { label: 'Jarvis tasks' }, summary: 'Two open tasks.',
  data: { view: { version: 1, title: 'Next steps', renderer: 'list', source: { id: 'now', status: 'complete' },
    data: { items: [{ title: 'Book transport', description: 'Due Friday' }, { title: 'Update address' }] } } },
};
const table = {
  version: 1, type: 'view', title: 'Lifts', source: { label: 'Gym log' }, summary: 'Three lifts.',
  data: { view: { version: 1, title: 'Lifts', renderer: 'table', source: { id: 'now', status: 'complete' },
    data: { columns: ['Lift', 'kg'], rows: [['Squat', 100], ['Bench', 80]] } } },
};

describe('show_in_chat through the PI door', () => {
  it.each([['chart', chart], ['list', view], ['table', table]])('accepts a %s block', async (_name, block) => {
    const { app, registry, tool } = setup();
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: new AbortController().signal });
    await tool('find_tools', { turn: grant.turn, query: 'show in chat' });
    const called = await tool('call_tool', { turn: grant.turn, name: 'show_in_chat', arguments: block });
    expect(called).toMatchObject({ tool: 'show_in_chat', outcome: 'ok' });
    expect(app.chatBlocks.take('7')).toHaveLength(1);
  });

  it('finds the tool, accepts a forecast, and queues it for the turn', async () => {
    const { app, registry, tool } = setup();
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: new AbortController().signal });
    const found = await tool('find_tools', { turn: grant.turn, query: 'show in chat' });
    expect(found.result.tools.map((entry: { name: string }) => entry.name)).toContain('show_in_chat');
    const called = await tool('call_tool', { turn: grant.turn, name: 'show_in_chat', arguments: forecast });
    expect(called).toMatchObject({ tool: 'show_in_chat', outcome: 'ok' });
    expect(app.chatBlocks.take('7')).toHaveLength(1);
  });

  it.each([['forecast', forecast], ['chart', chart], ['list', view], ['table', table]])('marks a %s block as the whole answer for the turn, so a visual-only reply is allowed', async (_name, block) => {
    const { registry, tool } = setup();
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: new AbortController().signal });
    await tool('find_tools', { turn: grant.turn, query: 'show in chat' });
    const called = await tool('call_tool', { turn: grant.turn, name: 'show_in_chat', arguments: block });
    expect(grant.receipts).toEqual([expect.objectContaining({ visual: true, action: false })]);
    expect(JSON.stringify(called.result)).toContain('The block will appear under your reply.');
    expect(JSON.stringify(called.result)).not.toContain('partial: say');
  });

  it('keeps a partial block, and a block that was refused, in words: no visual-only turn', async () => {
    const { app, registry, tool } = setup();
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: new AbortController().signal });
    await tool('find_tools', { turn: grant.turn, query: 'show in chat' });
    const partial = await tool('call_tool', { turn: grant.turn, name: 'show_in_chat', arguments: { ...chart, source: { ...chart.source, status: 'partial', reason: 'No data after 09:00.' } } });
    const refused = await tool('call_tool', { turn: grant.turn, name: 'show_in_chat', arguments: { ...forecast, type: 'unsupported' } });
    expect(refused).toMatchObject({ outcome: expect.stringMatching(/refused|error/u) });
    expect(grant.receipts.some((receipt) => receipt.visual)).toBe(false);
    expect(JSON.stringify(partial.result)).toContain('partial');
    expect(app.chatBlocks.take('7')).toHaveLength(1);
  });

  it('refuses in a voice conversation and says to use the screen', async () => {
    const { app, registry, tool } = setup('voice');
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: new AbortController().signal });
    await tool('find_tools', { turn: grant.turn, query: 'show in chat' });
    const called = await tool('call_tool', { turn: grant.turn, name: 'show_in_chat', arguments: forecast });
    expect(called).toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining('workspace_command') } });
    expect(app.chatBlocks.take('7')).toEqual([]);
  });
});

describe('Apple Maps through the shared PI door', () => {
  const arriveBy = '2026-11-24T10:00:00+01:00';
  type Place = { name: string; address: string; travelSeconds?: number };
  /** A phone that acknowledges each lookup, then uploads its card as the iPhone does, with the places for that search or choice. */
  async function chatWithPhone(calendar: ReturnType<typeof createGoogleModule>, placesFor: (command: Json) => Place[]) {
    const { app, registry, tool } = setup('chat', undefined, calendar);
    const owner = config.auth.ownerObjectId;
    const { turn } = registry.open({ ownerObjectId: owner, sessionId: '7', messageId: '42', signal: new AbortController().signal });
    const call = async (name: string, args: Json) => {
      await tool('find_tools', { turn, query: name });
      return tool('call_tool', { turn, name, arguments: args });
    };
    const headers = { authorization: 'Bearer a.b.c' };
    const lookups: string[] = [];
    const phone = app.workspaceCommands.connect(owner, (event, data) => {
      if (event !== 'workspace-command' || data.command.operation !== 'apple-maps') return true;
      const { commandId } = data.command;
      const places = placesFor(data.command);
      lookups.push(commandId);
      queueMicrotask(async () => {
        app.workspaceCommands.acknowledge(owner, phone.sessionId, commandId, true, undefined, undefined, { matches: places.length });
        await app.inject({ method: 'PUT', url: '/now/workspace/maps/' + commandId, headers,
          payload: { sessionId: phone.sessionId, jpeg: '/9j/AAAAAAAAAAAA/9k=', expiresAt: Date.now() + 60_000,
            places: places.map(place => ({ ...place, latitude: 55, longitude: 9 })) } });
      });
      return true;
    });
    await app.inject({ method: 'POST', url: '/now/workspace/state', headers, payload: { sessionId: phone.sessionId,
      windows: [], contextPanelOpen: false, device: { kind: 'phone', appleMaps: true } } });
    return { app, call, lookups };
  }
  function calendar(events: Json[], covering: Json[] = []) {
    const seed = googleSeed();
    seed.events = events as typeof seed.events;
    const google = createFakeGoogle({ seed, down: new Set(), now: () => NOW, timeZone: TIME_ZONE,
      owner: { name: 'Owner', email: 'owner@example.test' } });
    const client = covering.length ? { ...google.client, calendarProviders: [{ discover: async () => ({ state: 'connected' as const, calendars: () => [{
      key: 'other:personal', exact: async () => covering[0], range: async () => ({ events: covering, incomplete: false, truncated: false }),
    }] }) }] } : google.client;
    return { google, module: createGoogleModule(client, { timeZone: TIME_ZONE, now: () => NOW }) };
  }

  // The owner may give the place by name or by the street address the card showed (#2525).
  it.each([[true, 'Invented Hall'], [false, 'Example Way 3']])('uses the phone route only for a missing drive and keeps only that map (already there=%s, place %s)', async (covered, location) => {
    const drive = { id: 'drive', summary: 'Drive to Invented Hall', transparency: 'transparent',
      start: { dateTime: '2026-11-24T08:45:00Z' }, end: { dateTime: arriveBy } };
    const { google, module } = calendar([{ id: 'visit', summary: 'Visit', status: 'confirmed', start: { dateTime: arriveBy },
      end: { dateTime: '2026-11-24T11:00:00+01:00' } }], covered ? [drive] : []);
    const { app, call, lookups } = await chatWithPhone(module, ({ query }) => query === 'Invented Town' ? [{ name: 'Invented Town', address: '' }]
      : [{ name: 'Invented Hall', address: 'Example Way 3', travelSeconds: 600 }]);
    expect(await call('apple_maps', { query: 'Invented Town', searchOnly: true }))
      .toMatchObject({ result: { cardDisplay: 'attached', place: { name: 'Invented Town' } } });
    const route = await call('apple_maps', { query: 'Invented Hall', arriveBy, bufferMinutes: 2 });
    expect(route.result).toMatchObject({ place: { name: 'Invented Hall', address: 'Example Way 3' },
      route: { mode: 'driving', durationSeconds: 600, leaveBy: '2026-11-24T08:48:00.000Z' } });
    expect(JSON.stringify(route)).not.toMatch(/latitude|jpeg|details/);
    const update = await call('calendar_update_event', { eventId: 'visit', location });
    expect(update).toMatchObject({ result: { status: 'completed', travel: { status: 'completed' } },
      confirmation: covered ? expect.not.stringContaining('added travel') : expect.stringContaining('added travel') });
    expect(google.event('visit')?.location).toBe(location);
    if (covered) expect(google.event(travelLegIds('visit').there)).toBeUndefined();
    else expect(google.event(travelLegIds('visit').there)).toMatchObject({
      start: { dateTime: '2026-11-24T08:48:00.000Z' }, end: { dateTime: '2026-11-24T09:00:00.000Z' },
    });
    expect(app.chatBlocks.take('7')).toMatchObject([{ data: { view: { data: { lookupId: lookups[1] } } } }]);
    google.assertServed();
  });

  describe('a drive after an event to a named place', () => {
    const visit = { id: 'visit', summary: 'Visit', status: 'confirmed', location: 'Invented Hall',
      start: { dateTime: arriveBy }, end: { dateTime: '2026-11-24T11:00:00+01:00' } };
    const north = { name: 'Invented Gym North', address: 'Example Road 9', travelSeconds: 900 };
    const south = { name: 'Invented Gym South', address: 'Example Lane 2', travelSeconds: 1_500 };
    async function chat(event: Json = visit) {
      const { google, module } = calendar([event]);
      const { call } = await chatWithPhone(module, command => command.ordinal === 2 ? [south] : [north, south]);
      const leg = (to: string, startDateTime: string, endDateTime: string, summary = 'Drive to ' + to) =>
        call('calendar_add_travel_buffer', { fromEventId: 'visit', from: 'Invented Hall', to, summary, startDateTime, endDateTime });
      return { google, call, leg };
    }

    // The reported trip: the phone's matches, the owner's choice, then the one leg PI writes from the event's place after it ends.
    it('gives the phone’s places and route, and the chosen drive is added once from the event’s place, which stays', async () => {
      const { google, call, leg } = await chat();
      const search = await call('apple_maps', { query: 'Invented Gym', origin: 'Invented Hall', mode: 'driving' });
      expect(search.result).toMatchObject({ source: 'iphone', matches: 2, lookupId: expect.any(String), places: [
        { ordinal: 1, name: 'Invented Gym North', address: 'Example Road 9' }, { ordinal: 2, name: 'Invented Gym South', address: 'Example Lane 2' }],
      routes: [{ ordinal: 1, durationSeconds: 900 }, { ordinal: 2, durationSeconds: 1_500 }] });
      expect(JSON.stringify(search)).not.toMatch(/latitude|jpeg|details/);
      const chosen = await call('apple_maps', { lookupId: search.result.lookupId, ordinal: 2 });
      expect(chosen.result).toMatchObject({ matches: 1, place: { name: 'Invented Gym South', address: 'Example Lane 2' },
        route: { mode: 'driving', durationSeconds: 1_500 } });

      for (let attempt = 0; attempt < 2; attempt += 1) {
        expect(await leg('Invented Gym South', '2026-11-24T10:00:00Z', '2026-11-24T10:25:00Z'))
          .toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
      }
      expect(google.findEvents('Drive to Invented Gym South')).toHaveLength(1);
      expect(google.event(travelLegIds('visit').back)).toMatchObject({ summary: 'Drive to Invented Gym South',
        start: { dateTime: '2026-11-24T10:00:00.000Z' }, end: { dateTime: '2026-11-24T10:25:00.000Z' } });
      expect(google.event(travelLegIds('visit').there)).toBeUndefined();
      expect(google.event('visit')?.location).toBe('Invented Hall');
      google.assertServed();
    });

    // Ordinary calendar writes stay the model's: no route is required and none overrides what the owner said.
    it.each([
      ['a duration the owner gave over the route', visit, 'Drive to Invented Gym North', '2026-11-24T10:00:00Z', '2026-11-24T10:45:00Z'],
      ['an early start the owner chose', visit, 'Drive to Invented Gym North', '2026-11-24T09:50:00Z', '2026-11-24T10:05:00Z'],
      ['a walk', visit, 'Walk to Invented Gym North', '2026-11-24T10:00:00Z', '2026-11-24T10:40:00Z'],
      ['an event with no place', { ...visit, location: undefined }, 'Drive to Invented Gym North', '2026-11-24T10:00:00Z', '2026-11-24T10:20:00Z'],
    ])('writes %s as given', async (_case, event, summary, start, end) => {
      const { google, call, leg } = await chat(event);
      expect(await call('apple_maps', { query: 'Invented Gym North', origin: 'Invented Hall', mode: 'driving' })).toMatchObject({ outcome: 'ok' });
      expect(await leg('Invented Gym North', start, end, summary)).toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
      expect(google.event(travelLegIds('visit').back)).toMatchObject({ summary, start: { dateTime: new Date(start).toISOString() },
        end: { dateTime: new Date(end).toISOString() } });
      google.assertServed();
    });

    it('still moves the event when the owner moves it', async () => {
      const { google, call } = await chat();
      expect(await call('apple_maps', { query: 'Invented Gym', origin: 'Invented Hall', mode: 'driving' })).toMatchObject({ outcome: 'ok' });
      expect(await call('calendar_update_event', { eventId: 'visit', location: 'Invented Gym North' }))
        .toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
      expect(google.event('visit')?.location).toBe('Invented Gym North');
      expect(google.event(travelLegIds('visit').there)).toBeUndefined();
      google.assertServed();
    });
  });

  // The server is configured but never asked: every lookup here needs the iPhone, so the device path is unchanged.
  const unusedServer: AppleMapsServer = { route: () => { throw new Error('server called'); }, search: () => { throw new Error('server called'); } };

  it.each(['chat', 'voice'] as const)('shows the phone lookup in %s and returns only the receipt', async channel => {
    const { app, registry, tool, saveVoiceWindow } = setup(channel, unusedServer);
    const owner = config.auth.ownerObjectId;
    const activation = { id: 'a1', type: channel, source: null, slotKey: null, stateRevision: 1,
      stateHash: null, policyRevision: '1', staleSources: 0, disabledSources: [] } as const;
    const grant = registry.open({ ownerObjectId: owner, sessionId: '7', messageId: '42', signal: new AbortController().signal, activation });
    const commands: Json[] = [];
    let searchReceipt: { matches: number; nearest?: true; nearbyRadiusMeters?: number; originSource?: 'precise_iphone'; reason?: 'no_matches' } = { matches: 2, nearbyRadiusMeters: 10_000 };
    const post = (url: string, payload: Record<string, unknown>) => app.inject({
      method: 'POST', url, headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json' }, payload,
    });
    const phone = app.workspaceCommands.connect(owner, (event, data) => {
      if (!isNowSseEvent({ event, data })) return false;
      if (event === 'workspace-command') {
        const { command } = data;
        commands.push(command);
        const mapReceipt = command.operation === 'apple-maps'
          ? { ...searchReceipt, matches: 'ordinal' in command ? 1 : searchReceipt.matches, spoken: false } : undefined;
        queueMicrotask(async () => {
          await post('/now/workspace/commands/' + command.commandId + '/ack', { sessionId: phone.sessionId, applied: true, mapReceipt });
          if (!mapReceipt?.matches) return;
          await app.inject({ method: 'PUT', url: '/now/workspace/maps/' + command.commandId, headers: { authorization: 'Bearer a.b.c' },
            payload: { sessionId: phone.sessionId, jpeg: '/9j/AAAAAAAAAAAA/9k=', expiresAt: Date.now() + 60_000,
              places: Array.from({ length: mapReceipt.matches }, (_, index) => (
                { name: `North Loom ${index + 1}`, address: '', latitude: 55, longitude: 9, travelSeconds: 600 })) } });
        });
      }
      return true;
    });
    const state = await post('/now/workspace/state', {
      sessionId: phone.sessionId, windows: [], contextPanelOpen: false, device: { kind: 'phone', appleMaps: true },
    });
    expect(state.statusCode).toBe(204);
    expect((await post('/now/workspace/commands/pending/ack', {
      sessionId: phone.sessionId, applied: true, mapReceipt: { matches: 1, address: 'private provider content' },
    })).statusCode).toBe(400);
    await tool('find_tools', { turn: grant.turn, query: 'apple maps' });
    const query = { query: 'North Loom', nearby: 'name', mode: 'walking' };
    const oldClient = await tool('call_tool', { turn: grant.turn, name: 'apple_maps', arguments: query });
    expect(oldClient).toMatchObject({ outcome: 'refused' });
    expect(commands).toHaveLength(0);
    expect((await post('/now/workspace/state', {
      sessionId: phone.sessionId, windows: [], contextPanelOpen: false, device: { kind: 'phone', appleMaps: true, appleMapsNearby: true },
    })).statusCode).toBe(204);
    const result = await tool('call_tool', { turn: grant.turn, name: 'apple_maps', arguments: query });
    // The phone reads nothing out. PI gets the names and times beside the card, so the one reply can say them.
    expect(result).toMatchObject({ outcome: 'ok', result: { source: 'iphone', matches: 2, nearbyRadiusMeters: 10_000, spoken: false,
      places: [{ ordinal: 1, name: 'North Loom 1' }, { ordinal: 2, name: 'North Loom 2' }],
      routes: [{ ordinal: 1, mode: 'walking', durationSeconds: 600 }, { ordinal: 2, mode: 'walking', durationSeconds: 600 }] } });
    expect(commands[0]).toMatchObject({ ...query, commandId: expect.any(String), operation: 'apple-maps', target: 'phone' });
    expect(commands[0]).not.toHaveProperty('speakResult');
    expect(result.result.lookupId).toBe(commands[0]!.commandId);
    const expectedData = { lookupId: commands[0]!.commandId, request: query };
    const blocks = app.chatBlocks.take('7');
    if (channel === 'voice') {
      expect(result.result.cardDisplay).toBe('displayed_archive_unconfirmed');
      expect(commands[1]).toMatchObject({ operation: 'create', target: 'phone',
        viewId: 'map-' + expectedData.lookupId, view: { renderer: 'map', data: expectedData } });
      expect(blocks).toEqual([]);
    } else {
      expect(blocks).toMatchObject([{ type: 'view', data: { view: { renderer: 'map', data: expectedData } } }]);
      expect(commands).toHaveLength(1);
      await tool('find_tools', { turn: grant.turn, query: 'show in chat' });
      const replay = await tool('call_tool', { turn: grant.turn, name: 'show_in_chat', arguments:
        { ...view, data: { view: { ...view.data.view, renderer: 'map', data: expectedData } } } });
      expect(replay).toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining('apple_maps') } });
    }
    const selected = await tool('call_tool', { turn: grant.turn, name: 'apple_maps',
      arguments: { lookupId: result.result.lookupId, ordinal: 2 } });
    expect(selected).toMatchObject({ outcome: 'ok', result: { matches: 1, spoken: false,
      place: { name: 'North Loom 1' }, route: { mode: 'walking', durationSeconds: 600 } } });
    const selectedCommand = commands.find(command => command.ordinal === 2)!;
    const selectedCard = channel === 'voice' ? commands.at(-1)?.view :
      (app.chatBlocks.take('7')[0]?.data as { view?: unknown })?.view;
    expect(selectedCard).toHaveProperty('renderer', 'map');
    expect(selectedCard).toHaveProperty('data', { lookupId: selectedCommand.commandId });

    const nearestQuery = { query: 'North Loom', nearest: true };
    const unsupported = await tool('call_tool', { turn: grant.turn, name: 'apple_maps', arguments: nearestQuery });
    expect(unsupported).toMatchObject({ outcome: 'refused' });
    expect((await post('/now/workspace/state', {
      sessionId: phone.sessionId, windows: [], contextPanelOpen: false,
      device: { kind: 'phone', appleMaps: true, appleMapsNearby: true, appleMapsNearest: true },
    })).statusCode).toBe(204);
    searchReceipt = { matches: 1 };
    const unranked = await tool('call_tool', { turn: grant.turn, name: 'apple_maps', arguments: nearestQuery });
    expect(unranked).toMatchObject({ outcome: 'refused' });
    saveVoiceWindow.mockResolvedValue(true);
    searchReceipt = { matches: 1, nearest: true, originSource: 'precise_iphone' };
    const nearest = await tool('call_tool', { turn: grant.turn, name: 'apple_maps', arguments: nearestQuery });
    expect(nearest).toMatchObject({ outcome: 'ok', result: searchReceipt });
    if (channel === 'chat') {
      expect(nearest.result.cardDisplay).toBe('attached');
      expect(nearest.confirmation).toBe('Apple Maps used your precise iPhone location to find the closest match it returned. A map card is attached to this reply.');
      expect(app.chatBlocks.take('7')).toMatchObject([{ summary: 'Apple Maps used your precise iPhone location to find the closest match it returned.' }]);
    } else {
      expect(nearest.result.cardDisplay).toBe('displayed');
      expect(nearest.confirmation).toBe('Apple Maps used your precise iPhone location to find the closest match it returned. See the map on your iPhone.');
      const map = commands.at(-1)!.view;
      expect(map.data).toMatchObject({ lookupId: commands.at(-2)!.commandId, request: nearestQuery });
      expect(saveVoiceWindow).toHaveBeenLastCalledWith(owner, '42', expect.any(String),
        expect.objectContaining({ type: 'voice-window', data: { view: map } }));
    }

    searchReceipt = { matches: 0, reason: 'no_matches', nearbyRadiusMeters: 10_000 };
    const noPlaces = await tool('call_tool', { turn: grant.turn, name: 'apple_maps', arguments: { query: 'Unlisted Shop', nearby: 'name' } });
    expect(noPlaces).toMatchObject({ outcome: 'ok', result: { ...searchReceipt, presentation: 'No places to show.' } });
    expect(app.chatBlocks.take('7')).toEqual([]);

    searchReceipt = { matches: 1 };
    const unverified = await tool('call_tool', { turn: grant.turn, name: 'apple_maps', arguments: { query: 'Missing Evidence', nearby: 'name' } });
    expect(unverified).toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining('did not verify') } });
    expect(app.chatBlocks.take('7')).toEqual([]);
  });

  const route = {
    from: { name: 'Invented Hotel' }, to: { name: 'Invented Office', latitude: 55.1, longitude: 12.2 },
    mode: 'driving' as const, distanceMeters: 18_400, durationSeconds: 1_440,
  };
  const mapsUrl = 'https://maps.apple.com/directions?source=Invented+Hotel&destination=55.1%2C12.2&mode=driving';

  it('answers a route between two given places on the server when no iPhone is connected', async () => {
    const server = { route: vi.fn<AppleMapsServer['route']>().mockResolvedValue({ route, mapsUrl }), search: vi.fn<AppleMapsServer['search']>() };
    const { app, registry, tool } = setup('chat', server);
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: new AbortController().signal });
    await tool('find_tools', { turn: grant.turn, query: 'apple maps' });
    const called = await tool('call_tool', { turn: grant.turn, name: 'apple_maps', arguments: { query: 'Invented Office', origin: 'Invented Hotel' } });
    expect(called).toMatchObject({ outcome: 'ok', result: { source: 'server', matches: 1, route, mapsUrl },
      confirmation: `Apple Maps found a route: 24 min by car, 18.4 km. Open it in Apple Maps: ${mapsUrl}` });
    expect(server.route).toHaveBeenCalledWith({ origin: 'Invented Hotel', destination: 'Invented Office' }, expect.any(AbortSignal));
    expect(app.chatBlocks.take('7')).toEqual([]);

    // The words the owner gets if the model never writes its answer: Chat keeps the actionable link, a voice never reads it aloud.
    const told = (turn: typeof grant, language: 'da' | 'en') =>
      recoveryWords({ receipts: turn.receipts, language, unverified: false, effects: false });
    expect(told(grant, 'en')).toMatchObject({
      words: `Apple Maps found a route: 24 min by car, 18.4 km. Open it in Apple Maps: ${mapsUrl}`,
      spoken: 'Apple Maps found a route: 24 min by car, 18.4 km.', answered: true,
    });
    const danish = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '8', messageId: '43', signal: new AbortController().signal });
    danish.language = 'da';
    await tool('find_tools', { turn: danish.turn, query: 'apple maps' });
    await tool('call_tool', { turn: danish.turn, name: 'apple_maps', arguments: { query: 'Invented Office', origin: 'Invented Hotel' } });
    expect(told(danish, 'da')).toMatchObject({
      words: `Apple Maps fandt en rute: 24 min i bil, 18,4 km. Åbn i Apple Maps: ${mapsUrl}`,
      spoken: 'Apple Maps fandt en rute: 24 min i bil, 18,4 km.', answered: true,
    });
    expect(told(danish, 'da').spoken).not.toMatch(/https?:/u);

    const nearby = await tool('call_tool', { turn: grant.turn, name: 'apple_maps', arguments: { query: 'Invented Bakery', nearby: 'name' } });
    expect(nearby).toMatchObject({ outcome: 'refused', result: { refused: deviceOnlyRefusal } });
    const here = await tool('call_tool', { turn: grant.turn, name: 'apple_maps', arguments: { query: 'Invented Office' } });
    expect(here).toMatchObject({ outcome: 'refused', result: { refused: deviceOnlyRefusal } });
    expect(server.search).not.toHaveBeenCalled();
  });

  it('keeps the iPhone and its map card for a Chat turn without a Windows origin; a Windows turn uses the server', async () => {
    const server = { route: vi.fn<AppleMapsServer['route']>().mockResolvedValue({ route, mapsUrl }), search: vi.fn<AppleMapsServer['search']>() };
    const { app, registry, tool } = setup('chat', server);
    const owner = config.auth.ownerObjectId;
    const commands: Json[] = [];
    const post = (url: string, payload: Record<string, unknown>) => app.inject({
      method: 'POST', url, headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json' }, payload,
    });
    const phone = app.workspaceCommands.connect(owner, (event, data) => {
      if (!isNowSseEvent({ event, data }) || event !== 'workspace-command') return true;
      commands.push(data.command);
      queueMicrotask(async () => {
        await post('/now/workspace/commands/' + data.command.commandId + '/ack', { sessionId: phone.sessionId, applied: true, mapReceipt: { matches: 1 } });
        await app.inject({ method: 'PUT', url: '/now/workspace/maps/' + data.command.commandId, headers: { authorization: 'Bearer a.b.c' },
          payload: { sessionId: phone.sessionId, jpeg: '/9j/AAAAAAAAAAAA/9k=', expiresAt: Date.now() + 60_000,
            places: [{ name: 'Invented Office', address: '', latitude: 55, longitude: 9 }] } });
      });
      return true;
    });
    await post('/now/workspace/state', { sessionId: phone.sessionId, windows: [], contextPanelOpen: false, device: { kind: 'phone', appleMaps: true } });
    const grant = registry.open({ ownerObjectId: owner, sessionId: '7', messageId: '42', signal: new AbortController().signal });
    await tool('find_tools', { turn: grant.turn, query: 'apple maps' });
    const lookup = { query: 'Invented Office', origin: 'Invented Hotel' };

    const fromPhone = await tool('call_tool', { turn: grant.turn, name: 'apple_maps', arguments: lookup });
    expect(fromPhone).toMatchObject({ outcome: 'ok', result: { source: 'iphone', matches: 1, cardDisplay: 'attached' } });
    expect(fromPhone.result.route).toBeUndefined();
    expect(commands[0]).toMatchObject({ ...lookup, operation: 'apple-maps', target: 'phone' });
    expect(app.chatBlocks.take('7')).toMatchObject([{ type: 'view', data: { view: { renderer: 'map' } } }]);
    expect(server.route).not.toHaveBeenCalled();

    bindWindowsTurn('42', { clientId: '00000000-0000-4000-8000-000000000001', ownerId: owner, surface: 'desktop' });
    try {
      const fromWindows = await tool('call_tool', { turn: grant.turn, name: 'apple_maps', arguments: lookup });
      expect(fromWindows).toMatchObject({ outcome: 'ok', result: { source: 'server', route, mapsUrl } });
    } finally { releaseWindowsTurn('42'); }
    expect(commands).toHaveLength(1);
  });

  it("keeps today's iPhone-only refusal when no Apple Maps key is configured", async () => {
    const { registry, tool } = setup('chat');
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: new AbortController().signal });
    await tool('find_tools', { turn: grant.turn, query: 'apple maps' });
    const called = await tool('call_tool', { turn: grant.turn, name: 'apple_maps', arguments: { query: 'Invented Office', origin: 'Invented Hotel' } });
    expect(called).toMatchObject({ outcome: 'refused', result: { refused: 'No phone workspace is connected. Connected devices: none.' } });
  });

  // A calendar question, then a forecast for the same dates. A call with a reference that is not live (here the previous
  // turn's, as a synthetic example) runs nothing.
  it.each(['chat', 'voice'] as const)('carries the calendar period into a %s follow-up forecast on the current turn only', async (channel) => {
    const artifacts = new InMemoryHtmlArtifacts();
    const openMeteo = createOpenMeteoStub();
    const weather = createWeatherModule(artifacts, openMeteo.fetch, new InMemoryWorkspaceItems(artifacts));
    const google = createFakeGoogle({ seed: googleSeed(), down: new Set(), now: () => NOW, timeZone: TIME_ZONE,
      owner: { name: 'Owner', email: 'owner@example.test' } });
    const { app, registry, tool } = setup(channel, undefined,
      createGoogleModule(google.client, { timeZone: TIME_ZONE, now: () => NOW }), [weather]);
    const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    const open = (messageId: string) => registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId,
      signal: new AbortController().signal, activation: { id: 'a1', type: channel, source: null, slotKey: null, stateRevision: 1 } });

    const calendarTurn = open('41');
    await tool('find_tools', { turn: calendarTurn.turn, query: 'calendar list events' });
    expect(await tool('call_tool', { turn: calendarTurn.turn, name: 'calendar_list_events', arguments: { start: day(1), end: day(7) } }))
      .toMatchObject({ outcome: 'ok' });
    registry.close(calendarTurn.turn);

    const followUp = open('42');
    const found = await tool('find_tools', { turn: followUp.turn, query: 'weather forecast' });
    expect(found.result.turn).toBe(followUp.turn);
    const args = { location: 'Aarhus', startDate: day(1), days: 7, report: false, present: 'visual' };
    const stale = await tool('call_tool', { turn: calendarTurn.turn, name: 'weather', arguments: args });
    expect(stale).toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining('not a connection') } });
    expect(JSON.stringify(stale)).not.toContain(followUp.turn);
    expect(openMeteo.requests).toEqual([]);

    const forecast = await tool('call_tool', { turn: found.result.turn, name: 'weather', arguments: args });
    expect(forecast.result.forecast.map((item: Json) => item.date)).toEqual([1, 2, 3, 4, 5, 6, 7].map(day));
    expect(forecast.result).not.toHaveProperty('unavailableDates');
    const blocks = app.chatBlocks.take('7');
    if (channel === 'voice') {
      expect(blocks).toEqual([]);
      return;
    }
    expect(blocks).toMatchObject([{ type: 'chart', title: 'Weather in Aarhus' }]);
    expect((blocks[0] as Json).data.panels[0].series[0].points).toHaveLength(7);
    expect((blocks[0] as Json).source).not.toHaveProperty('status');

    // A day the forecast cannot cover is named on the chart and to the model, not replaced by another date.
    const partial = await tool('call_tool', { turn: followUp.turn, name: 'weather', arguments: { ...args, startDate: day(-1), days: 3 } });
    expect(partial.result).toMatchObject({ unavailableDates: [day(-1)],
      confirmation: expect.stringContaining(`No complete forecast for ${day(-1)}`) });
    const [gapped] = app.chatBlocks.take('7') as Json[];
    expect(gapped!.source).toMatchObject({ status: 'partial', reason: expect.stringMatching(/^No complete forecast for /u) });
    const highs = gapped!.data.panels[0].series[0].points;
    expect(highs).toHaveLength(3);
    expect(highs[0].y).toBeNull();
  });

  it('keeps absent hours empty in a dated chart, and draws none without any hour', async () => {
    const artifacts = new InMemoryHtmlArtifacts();
    const openMeteo = createOpenMeteoStub();
    let hours = 36;
    const truncated = (async (url: URL) => {
      const body = await (await openMeteo.fetch(url)).json() as Json;
      for (const values of Object.values((body.hourly ?? {}) as Record<string, unknown[]>)) values.splice(hours);
      return Response.json(body);
    }) as unknown as typeof fetch;
    const weather = createWeatherModule(artifacts, truncated, new InMemoryWorkspaceItems(artifacts));
    const { app, registry, tool } = setup('chat', undefined, undefined, [weather]);
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: new AbortController().signal,
      activation: { id: 'a1', type: 'chat', source: null, slotKey: null, stateRevision: 1 } });
    await tool('find_tools', { turn: grant.turn, query: 'weather' });
    const [today, tomorrow] = [0, 1].map(offset => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10));
    const read = () => tool('call_tool', { turn: grant.turn, name: 'weather',
      arguments: { location: 'Aarhus', startDate: today, days: 2, hourly: true, report: false, present: 'visual' } });

    const partial = await read();
    expect(partial.result.incompleteHourlyDates).toEqual([tomorrow]);
    const [chart] = app.chatBlocks.take('7') as Json[];
    expect(chart!.source.status).toBe('partial');
    const points = chart!.data.panels[0].series[0].points as Json[];
    expect(points).toHaveLength(48);
    expect(points.map(point => point.y === null)).toEqual(Array.from({ length: 48 }, (_, index) => index >= 36));

    hours = 0;
    const none = await read();
    expect(none.result).toMatchObject({ incompleteHourlyDates: [today, tomorrow],
      confirmation: expect.stringContaining('no chart was added') });
    expect(app.chatBlocks.take('7')).toEqual([]);
  });

  // Dan's Berlin request returned seven day titles. The model can now ask weather to draw the fetched values itself.
  it('draws a shown forecast as Chat charts once, and claims nothing in Voice', async () => {
    const artifacts = new InMemoryHtmlArtifacts();
    const weather = createWeatherModule(artifacts, createOpenMeteoStub().fetch, new InMemoryWorkspaceItems(artifacts));
    for (const channel of ['chat', 'voice'] as const) {
      const { app, registry, tool } = setup(channel, undefined, undefined, [weather]);
      const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: new AbortController().signal,
        activation: { id: 'a1', type: channel, source: null, slotKey: null, stateRevision: 1 } });
      await tool('find_tools', { turn: grant.turn, query: 'weather' });
      const read = () => tool('call_tool', { turn: grant.turn, name: 'weather',
        arguments: { location: 'Berlin', days: 7, report: false, present: 'visual', language: 'da' } });
      const first = await read();
      await read();
      const blocks = app.chatBlocks.take('7');
      if (channel === 'voice') {
        expect(first.result.confirmation).toContain('Nothing was shown');
        expect(blocks).toEqual([]);
        expect(grant.receipts.some(receipt => receipt.visual)).toBe(false);
        continue;
      }
      expect(blocks).toMatchObject([{ type: 'chart', title: 'Vejret i Berlin', data: { panels: [
        { unit: '°C', series: [{ name: 'Højeste' }, { name: 'Laveste' }] }, { unit: '%', kind: 'bar' }] } }]);
      expect(isChatBlock(blocks[0])).toBe(true);
      expect(grant.receipts).toMatchObject([{ visual: true, action: false }, { visual: true, action: false }]);
    }
  });
});
