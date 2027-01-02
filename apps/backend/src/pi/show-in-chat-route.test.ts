import { isChatBlock, isNowSseEvent, recoveryCopy } from '@jarvis/contracts';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { closeParityWorlds, createParityWorld, type ParityWorld } from '../voice/parity-world.testkit.js';
import type { McpRecord } from '../voice/parity-foundry.testkit.js';
import { partialNote } from '../core/list-readout.js';
import { buildApp } from '../app.js';
import type { AppleMapsServer } from '../core/apple-maps-server.js';
import { deviceOnlyRefusal } from '../core/apple-maps.js';
import { bindWindowsTurn, releaseWindowsTurn } from '../core/windows-origin.js';
import { bindPhoneTurn, releasePhoneTurn } from '../core/phone-origin.js';
import { createPiAuth } from '../auth/pi-credential.js';
import { loadConfig } from '../config.js';
import { coreModule } from '../core/index.js';
import { createConversationModule } from '../core/conversation.js';
import type { ConversationStore } from '../core/conversation-store.js';
import { createPiRoutes } from './routes.js';
import { createPiTurnRegistry } from './turns.js';
import { recoveryWords } from './tool-telling.js';
import { createGoogleModule, travelLegIds } from '../google/tools.js';
import { GoogleApiError } from '../google/api-client.js';
import { createFakeGoogle } from './conformance/groups/google-fake.testkit.js';
import { NOW, TIME_ZONE, googleSeed } from './conformance/groups/google-seed.testkit.js';
import { createOpenMeteoStub } from './conformance/groups/workspace-services.testkit.js';
import { InMemoryHtmlArtifacts, InMemoryWorkspaceItems } from './conformance/groups/workspace-stores.testkit.js';
import { createWeatherModule } from '../core/weather.js';
import { createHtmlViewModule } from '../core/html-view.js';
import type { WorkspaceHtmlArtifactStore } from '../database/workspace-html-artifact-store.js';
import type { BackendModule } from '../modules.js';

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const secret = 'A'.repeat(43);
const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

function setup(channel: 'chat' | 'voice' = 'chat', appleMapsServer?: AppleMapsServer, calendar?: ReturnType<typeof createGoogleModule>,
  extra: BackendModule[] = [], documents = new InMemoryHtmlArtifacts()) {
  const registry = createPiTurnRegistry();
  const auth = createPiAuth(config.auth.tenantId, secret);
  const saveVoiceWindow = vi.fn<NonNullable<ConversationStore['saveVoiceWindow']>>().mockResolvedValue(false);
  const store = { saveVoiceWindow, getMessageSessionId: async () => '7', getSession: async () => ({ channel }),
    getHistory: async () => ({ messages: ['42', '43'].map(id => ({ id, sessionId: '7', role: 'dan', text: 'At the Invented Hall.', at: NOW })) }),
  } as unknown as ConversationStore;
  const app = buildApp(config, undefined, {
    modules: [coreModule, createConversationModule(), ...(calendar ? [calendar] : []), ...extra,
      { id: 'pi', tools: [], registerRoutes: createPiRoutes({ gateway: { stream: async function* () {} } as never, registry, auth, monthlyCapDkk: 250 }) }],
    auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' }),
    conversationStore: store,
    workspaceHtmlArtifacts: documents,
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
  return { app, registry, tool, saveVoiceWindow, documents };
}

function voiceScreen({ app, saveVoiceWindow }: ReturnType<typeof setup>, kind: 'desktop' | 'phone',
  firstAttempt?: 'sent_refused' | 'not_sent' | 'uncertain') {
  const ownerId = config.auth.ownerObjectId;
  const clientId = kind === 'desktop' ? '00000000-0000-4000-8000-000000000001' : undefined;
  const ownerSessionId = 'fixture-phone-session';
  const frames: Json[] = [];
  saveVoiceWindow.mockResolvedValue(true);
  const screen = app.workspaceCommands.connect(ownerId, (event, data) => {
    if (event !== 'workspace-command') return true;
    if (!isNowSseEvent({ event, data })) return false;
    frames.push(data);
    const failure = frames.length === 1 ? firstAttempt : undefined;
    if (failure === 'not_sent') return false;
    if (failure === 'uncertain') queueMicrotask(() => screen.close());
    else queueMicrotask(() => app.workspaceCommands.acknowledge(ownerId, screen.sessionId, data.command.commandId,
      !failure, undefined, failure ? 'refused' : undefined));
    return true;
  }, false, clientId, undefined, ownerSessionId, true);
  app.workspaceCommands.updateSnapshot(ownerId, screen.sessionId, { windows: [], contextPanelOpen: false, device: { kind } }, clientId);
  if (clientId) bindWindowsTurn('42', { clientId, ownerId, surface: 'desktop' });
  else bindPhoneTurn('42', { ownerId, ownerSessionId });
  return { frames, close: () => { screen.close(); releaseWindowsTurn('42'); releasePhoneTurn('42'); } };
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
    const queued = app.chatBlocks.take('7');
    expect(queued).toHaveLength(1);
    if (block === chart) expect(queued[0]).toMatchObject(chart);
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

  it('does not present a chart with no readings, or change a real zero next to a missing reading', async () => {
    const { app, registry, tool } = setup();
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: new AbortController().signal });
    await tool('find_tools', { turn: grant.turn, query: 'show in chat' });
    const show = (y: number | null) => tool('call_tool', { turn: grant.turn, name: 'show_in_chat', arguments: {
      ...chart, source: { ...chart.source, status: 'partial' },
      data: { xLabel: 'Hour', panels: [{ ...chart.data.panels[0], series: [
        { name: 'Temperature', points: [{ x: '10:00', y: null }, { x: '11:00', y }] },
      ] }] },
    } });
    expect(await show(null)).toMatchObject({ outcome: 'refused' });
    expect(app.chatBlocks.take('7')).toEqual([]);
    expect(await show(0)).toMatchObject({ outcome: 'ok' });
    expect(app.chatBlocks.take('7')).toMatchObject([{ data: { panels: [{ series: [
      { points: [{ y: null }, { y: 0 }] },
    ] }] } }]);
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
    const grant = (messageId: string) => {
      const { turn } = registry.open({ ownerObjectId: owner, sessionId: '7', messageId, signal: new AbortController().signal });
      return async (name: string, args: Json) => {
        await tool('find_tools', { turn, query: name });
        return tool('call_tool', { turn, name, arguments: args });
      };
    };
    const call = grant('42');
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
    return { app, call, grant, lookups };
  }
  function calendar(events: Json[], covering: Json[] = [], wrap?: (client: ReturnType<typeof createFakeGoogle>['client']) => ReturnType<typeof createFakeGoogle>['client']) {
    const seed = googleSeed();
    seed.events = events as typeof seed.events;
    const google = createFakeGoogle({ seed, down: new Set(), now: () => NOW, timeZone: TIME_ZONE,
      owner: { name: 'Owner', email: 'owner@example.test' } });
    const client = covering.length ? { ...google.client, calendarProviders: [{ discover: async () => ({ state: 'connected' as const, calendars: () => [{
      key: 'other:personal', exact: async () => covering[0], range: async () => ({ events: covering, incomplete: false, truncated: false }),
    }] }) }] } : google.client;
    return { google, module: createGoogleModule(wrap ? wrap(client) : client, { timeZone: TIME_ZONE, now: () => NOW }) };
  }

  // The place is saved; the second write is what may be missing or unknown, and History and live activity must say so.
  it.each([
    ['may have been written', 'uncertain'], ['was rejected', 'forbidden'],
  ] as const)('keeps a saved place apart from a travel block that %s', async (_case, kind) => {
    let travelWrites = 0;
    let readsFail = kind === 'uncertain';
    const { google, module } = calendar([{ id: 'visit', summary: 'Visit', status: 'confirmed', start: { dateTime: arriveBy },
      end: { dateTime: '2026-11-24T11:00:00+01:00' } }], [], client => ({ ...client, request: async (service, path, options) => {
      const travelId = travelLegIds('visit').there;
      if (options?.method === 'POST' && (options.body as Json | undefined)?.id === travelId) {
        travelWrites += 1;
        if (kind === 'forbidden') throw new GoogleApiError('forbidden', 403);
        await client.request(service, path, options);
        throw new GoogleApiError('uncertain', 503);
      }
      // The lost response is followed by an unreadable check, once.
      if (readsFail && travelWrites && path.endsWith('/' + travelId)) {
        readsFail = false;
        throw new GoogleApiError('unavailable', 503);
      }
      return client.request(service, path, options);
    } }));
    const { app, call } = await chatWithPhone(module, () => [{ name: 'Invented Hall', address: 'Example Way 3', travelSeconds: 600 }]);
    const record = vi.spyOn(app.toolCallStore!, 'record');
    const finished: Json[] = [];
    app.jarvisActivityHub.subscribe(event => { if (event.type === 'tool-call-finished') finished.push(event); });
    await call('apple_maps', { query: 'Invented Hall', arriveBy });

    const update = await call('calendar_update_event', { eventId: 'visit', location: 'Invented Hall' });

    const uncertain = kind === 'uncertain';
    expect(update).toMatchObject({ outcome: 'ok', result: { status: 'completed', eventId: 'visit', travel: { status: uncertain ? 'unverified' : 'failed' } } });
    expect(update.confirmation).toMatch(uncertain
      ? /^I changed the event "Visit" on your calendar.*"Invented Hall", but I couldn't confirm the travel block, so check the calendar/u
      : /^I changed the event "Visit" on your calendar.*"Invented Hall", but no travel block was added\.$/u);
    expect(google.event('visit')?.location).toBe('Invented Hall');
    const flags = { status: 'partial', ...(uncertain ? { outcomeUnknown: true } : {}) };
    expect(finished.at(-1)).toMatchObject({ toolName: 'calendar_update_event', outcome: 'ok', ...flags });
    if (!uncertain) expect(finished.at(-1)).not.toHaveProperty('outcomeUnknown');
    expect(record.mock.calls.at(-1)![0]).toMatchObject({ tool: 'calendar_update_event', outcome: 'ok',
      result: { redacted: true, ...flags } });
    // The saved event keeps its own Open event binding.
    expect(app.nativeResults!.finalizeChatReply({ app, ownerId: config.auth.ownerObjectId, turnId: '42', blocks: [] }).nativeResults)
      .toMatchObject([{ kind: 'calendar', events: [{ eventId: 'visit', calendarId: 'primary' }] }]);

    if (uncertain) {
      // The follow-up reads the calendar first, finds the block and leaves it as the only one.
      expect(await call('calendar_add_travel_buffer', { toEventId: 'visit', from: 'Home', to: 'Invented Hall',
        summary: 'Drive to Invented Hall (estimate)', startDateTime: '2026-11-24T08:50:00.000Z', endDateTime: '2026-11-24T09:00:00.000Z' }))
        .toMatchObject({ outcome: 'ok', result: { status: 'completed', changed: false } });
      expect(travelWrites).toBe(1);
      expect(google.findEvents('Drive to Invented Hall (estimate)')).toHaveLength(1);
    }
  });

  // One journey, whichever ends a later request names: the block written first is found, never written again.
  it.each([
    ['both ends after an unconfirmed drive to the appointment', {}, { fromEventId: 'office', toEventId: 'visit', from: 'Office' }],
    ['the appointment alone after an unconfirmed drive between both', { fromEventId: 'office', from: 'Office', summary: 'Drive from Office to Invented Hall' }, { toEventId: 'visit' }],
  ] as const)('adds no second drive for a later request naming %s', async (_case, first, later) => {
    const office = { id: 'office', summary: 'Office day', start: { dateTime: '2026-11-24T08:00:00+01:00' }, end: { dateTime: '2026-11-24T09:30:00+01:00' } };
    // An ordinary plan over the same time never stands in for travel (#3020).
    const lunch = { id: 'plan', summary: 'Planning the Invented Hall trip', start: { dateTime: '2026-11-24T09:00:00+01:00' }, end: { dateTime: arriveBy } };
    const posted: string[] = [];
    let unreadable: string | undefined;
    const { google, module } = calendar([office, lunch, { id: 'visit', summary: 'Visit', status: 'confirmed', location: 'Invented Hall',
      start: { dateTime: arriveBy }, end: { dateTime: '2026-11-24T11:00:00+01:00' } }], [], client => ({ ...client,
      request: async (service, path, options) => {
        if (options?.method === 'POST') {
          await client.request(service, path, options);
          posted.push(String((options.body as Json).id));
          if (posted.length > 1) return client.request(service, '/calendars/primary/events/' + posted.at(-1), {});
          unreadable = posted[0];
          throw new GoogleApiError('uncertain', 503);
        }
        if (unreadable && path.endsWith('/' + unreadable)) { unreadable = undefined; throw new GoogleApiError('unavailable', 503); }
        return client.request(service, path, options);
      } }));
    const { grant } = await chatWithPhone(module, () => []);
    const leg = { to: 'Invented Hall', summary: 'Drive to Invented Hall (estimate)',
      startDateTime: '2026-11-24T08:45:00.000Z', endDateTime: '2026-11-24T09:00:00.000Z' };
    const call = grant('42');
    expect(await call('calendar_add_travel_buffer', { toEventId: 'visit', ...leg, ...first }))
      .toMatchObject({ outcome: 'error', result: { outcomeUnknown: true } });

    const retry = grant('43');
    const again = { ...leg, ...later, summary: 'Drive from the office', startDateTime: '2026-11-24T08:40:00.000Z' };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(await retry('calendar_add_travel_buffer', again)).toMatchObject({ outcome: 'ok', result: { status: 'completed', changed: false, eventId: posted[0] } });
    }
    expect(posted).toHaveLength(1);
    google.assertServed();
  });

  // Another destination, or another time, is another journey.
  it.each([
    ['leaving the first appointment for somewhere else', { fromEventId: 'office', from: 'Office', to: 'Invented Gym', summary: 'Drive to Invented Gym' },
      { startDateTime: '2026-11-24T08:45:00.000Z', endDateTime: '2026-11-24T09:00:00.000Z' }],
    ['arriving at the appointment hours earlier', { toEventId: 'visit', to: 'Invented Hall', summary: 'Early drive to Invented Hall' },
      { startDateTime: '2026-11-24T05:00:00.000Z', endDateTime: '2026-11-24T05:15:00.000Z' }],
  ] as const)('still adds the drive between two appointments beside a block %s', async (_case, other, time) => {
    const { google, module } = calendar([
      { id: 'office', summary: 'Office day', start: { dateTime: '2026-11-24T08:00:00+01:00' }, end: { dateTime: '2026-11-24T09:30:00+01:00' } },
      { id: 'visit', summary: 'Visit', status: 'confirmed', location: 'Invented Hall', start: { dateTime: arriveBy },
        end: { dateTime: '2026-11-24T11:00:00+01:00' } }]);
    const { call } = await chatWithPhone(module, () => []);
    const first = await call('calendar_add_travel_buffer', { ...other, ...time });
    const pair = await call('calendar_add_travel_buffer', { fromEventId: 'office', toEventId: 'visit', from: 'Office', to: 'Invented Hall',
      summary: 'Office to Invented Hall', startDateTime: '2026-11-24T08:45:00.000Z', endDateTime: '2026-11-24T09:00:00.000Z' });
    expect(pair).toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
    expect(pair.result.changed).toBeUndefined();
    expect(pair.result.eventId).not.toBe(first.result.eventId);
    google.assertServed();
  });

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
  it.each([['chat', 'en'], ['chat', 'da'], ['voice', 'en'], ['voice', 'da']] as const)(
    'carries the calendar period into a %s follow-up forecast on the current turn only (%s)', async (channel, language) => {
    const artifacts = new InMemoryHtmlArtifacts();
    const openMeteo = createOpenMeteoStub();
    const weather = createWeatherModule(artifacts, openMeteo.fetch, new InMemoryWorkspaceItems(artifacts));
    const google = createFakeGoogle({ seed: googleSeed(), down: new Set(), now: () => NOW, timeZone: TIME_ZONE,
      owner: { name: 'Owner', email: 'owner@example.test' } });
    const suite = setup(channel, undefined,
      createGoogleModule(google.client, { timeZone: TIME_ZONE, now: () => NOW }), [weather]);
    const { app, registry, tool } = suite;
    const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    const open = (messageId: string) => registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId,
      signal: new AbortController().signal, activation: { id: 'a1', type: channel, source: null, slotKey: null, stateRevision: 1 } });

    const calendarTurn = open('41');
    await tool('find_tools', { turn: calendarTurn.turn, query: 'calendar list events' });
    expect(await tool('call_tool', { turn: calendarTurn.turn, name: 'calendar_list_events', arguments: { start: day(-2), end: day(18) } }))
      .toMatchObject({ outcome: 'ok' });
    registry.close(calendarTurn.turn);

    const followUp = open('42');
    followUp.language = language;
    const found = await tool('find_tools', { turn: followUp.turn, query: 'weather forecast' });
    expect(found.result.turn).toBe(followUp.turn);
    // Three weeks that start before today and end past the provider's horizon.
    const args = { location: 'Aarhus', startDate: day(-2), days: 21, report: false, present: 'visual' };
    const stale = await tool('call_tool', { turn: calendarTurn.turn, name: 'weather', arguments: args });
    expect(stale).toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining('not a connection') } });
    expect(JSON.stringify(stale)).not.toContain(followUp.turn);
    expect(openMeteo.requests).toEqual([]);

    const forecast = await tool('call_tool', { turn: found.result.turn, name: 'weather', arguments: args });
    const offsets = Array.from({ length: 21 }, (_, index) => index - 2);
    const covered = offsets.filter(offset => offset >= 0 && offset < 16);
    expect(openMeteo.requests.at(-1)!.searchParams.get('forecast_days')).toBe('16');
    expect(forecast.result.forecast.map((item: Json) => item.date)).toEqual(covered.map(day));
    expect(forecast.result.unavailableDates).toEqual([-2, -1, 16, 17, 18].map(day));
    const blocks = app.chatBlocks.take('7') as Json[];
    if (channel === 'voice') {
      expect(blocks).toEqual([]);
      const screen = voiceScreen(suite, 'desktop');
      try {
        await tool('find_tools', { turn: followUp.turn, query: 'workspace_command' });
        const shown = await tool('call_tool', { turn: followUp.turn, name: 'workspace_command', arguments: {
          commandId: 'weeks', viewId: 'period', operation: 'create', view: forecast.result.workspaceView,
        } });
        expect(shown.outcome).toBe('ok');
        const [frame] = screen.frames;
        const { html } = await suite.documents.read(frame!.command.view.data.artifactId, config.auth.ownerObjectId, new AbortController().signal);
        expect(html.match(/<tr><th scope=row>/gu)).toHaveLength(21);
        expect(html.match(language === 'da' ? /<td>Mangler/gu : /<td>Missing/gu)).toHaveLength(15);
        expect(html).toContain(language === 'da' ? 'Ingen komplet prognose for' : 'No complete forecast for');
        expect(suite.saveVoiceWindow.mock.calls[0]![3].summary).toContain(language === 'da' ? '5 mangler' : '5 missing');
      } finally { screen.close(); }
      return;
    }
    expect(blocks).toMatchObject([{ type: 'chart', title: language === 'da' ? 'Vejret i Aarhus' : 'Weather in Aarhus',
      source: { status: 'partial', reason: expect.stringMatching(/^(No complete forecast for|Ingen komplet prognose for) [^,–]+ – [^,–]+, [^,–]+ – [^,–]+\.$/u) } }]);
    expect(isChatBlock(blocks[0])).toBe(true);
    const highs = blocks[0]!.data.panels[0].series[0].points as Json[];
    expect(highs.map(point => point.y === null)).toEqual(offsets.map(offset => !covered.includes(offset)));
    expect(new Set(highs.map(point => point.x)).size).toBe(21);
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

  it.each(['chat', 'voice'] as const)('leaves a data-only %s request quiet, shows valid temperatures without rain and skips an empty forecast', async channel => {
    const provider = createOpenMeteoStub();
    let empty = false;
    const fetcher = (async (url: URL) => {
      const body = await (await provider.fetch(url)).json() as Json;
      if (body.daily) {
        body.daily.precipitation_probability_max.fill(null);
        body.daily.temperature_2m_max.fill(empty ? null : 0);
        body.daily.temperature_2m_min.fill(empty ? null : -3);
      }
      return Response.json(body);
    }) as unknown as typeof fetch;
    const suite = setup(channel, undefined, undefined, [createWeatherModule(new InMemoryHtmlArtifacts(), fetcher)]);
    const { registry, tool, app, documents } = suite;
    const create = vi.spyOn(documents, 'create');
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, messageId: '42', sessionId: '7', signal: new AbortController().signal,
      activation: { id: 'a1', type: channel, source: null, slotKey: null, stateRevision: 1 } });
    grant.language = 'en';
    const { turn } = grant;
    const screen = voiceScreen(suite, 'phone');
    try {
      await tool('find_tools', { turn, query: 'weather' });
      const read = (visual: boolean) => tool('call_tool', { turn, name: 'weather', arguments: {
        location: 'Aarhus', days: 7, report: false, language: 'da', ...(visual ? { present: 'visual' } : {}),
      } });
      await read(false);
      expect(app.chatBlocks.take('7')).toEqual([]);
      expect(screen.frames).toEqual([]);
      expect(create).not.toHaveBeenCalled();
      empty = true;
      const none = await read(true);
      expect(none.result).not.toHaveProperty('workspaceView');
      expect(none.result.confirmation).toContain('no chart was added');
      expect(app.chatBlocks.take('7')).toEqual([]);
      expect(screen.frames).toEqual([]);
      expect(create).not.toHaveBeenCalled();
      empty = false;
      const partial = await read(true);
      if (channel === 'chat') {
        const [block] = app.chatBlocks.take('7');
        expect(block).toMatchObject({ title: 'Vejret i Aarhus', summary: expect.stringContaining('Chance for regn mangler'),
          data: { panels: [{ unit: '°C' }] } });
        expect(block?.summary).toContain('Højeste 0 °C');
      } else {
        await tool('find_tools', { turn, query: 'workspace_command' });
        await tool('call_tool', { turn, name: 'workspace_command', arguments: {
          commandId: 'partial', operation: 'create', viewId: 'partial', view: partial.result.workspaceView,
        } });
        const { html } = await documents.read(screen.frames[0]!.command.view.data.artifactId,
          config.auth.ownerObjectId, new AbortController().signal);
        expect(html).toContain('Højeste 0 °C');
        expect(html).toContain('Chance for regn mangler');
        expect(html.match(/<section>/gu)).toHaveLength(1);
      }
    } finally { screen.close(); }
  });

  async function forecastTurn() {
    const suite = setup('voice', undefined, undefined, [createWeatherModule(new InMemoryHtmlArtifacts(), createOpenMeteoStub().fetch)]);
    const { registry, tool, saveVoiceWindow, documents } = suite;
    const create = vi.spyOn(documents, 'create');
    const { turn } = registry.open({ ownerObjectId: config.auth.ownerObjectId, messageId: '42', sessionId: '7',
      signal: new AbortController().signal, activation: { id: 'a1', type: 'voice', source: null, slotKey: null, stateRevision: 1 } });
    await tool('find_tools', { turn, query: 'workspace_command' });
    const command = (args: Json) => tool('call_tool', { turn, name: 'workspace_command', arguments: args });
    const readForecast = async () => {
      await tool('find_tools', { turn, query: 'weather' });
      const read = await tool('call_tool', { turn, name: 'weather',
        arguments: { location: 'Berlin', days: 7, hourly: true, report: false } });
      return (id: string, target?: string, viewId = `window-${id}`) => command({ operation: 'create', view: read.result.workspaceView,
        commandId: id, viewId, target });
    };
    return { suite, create, saveVoiceWindow, command, readForecast };
  }

  it('lets a fresh forecast command recover from a command ID used for Notes', async () => {
    const { suite, create, saveVoiceWindow, command, readForecast } = await forecastTurn();
    const screen = voiceScreen(suite, 'phone');
    try {
      expect(await command({ operation: 'navigate', page: 'notes', commandId: 'show-weather' })).toMatchObject({ outcome: 'ok' });
      const show = await readForecast();
      const collision = await show('show-weather');
      expect(collision).toMatchObject({ outcome: 'refused', result: {
        refused: expect.stringContaining('already used'), dispatched: false, dispatchState: 'not_sent',
      } });
      expect(screen.frames).toHaveLength(1);
      expect(saveVoiceWindow).not.toHaveBeenCalled();
      expect(await show('fresh-id-1')).toMatchObject({ outcome: 'ok' });
      expect(await show('fresh-id-2')).toMatchObject({ outcome: 'ok', result: { reusedViewId: 'window-fresh-id-1' } });
      expect(screen.frames.map(frame => frame.command.commandId)).toEqual(['show-weather', 'fresh-id-1']);
      expect(screen.frames[1]!.command).toMatchObject({ operation: 'create', viewId: 'window-fresh-id-1' });
      expect(create).toHaveBeenCalledOnce();
      expect(saveVoiceWindow).toHaveBeenCalledOnce();
    } finally { screen.close(); }
  });

  it.each(['sent_refused', 'not_sent', 'uncertain'] as const)(
    'only releases the forecast command for a definite failed delivery (%s)', async failure => {
      const { suite, create, saveVoiceWindow, readForecast } = await forecastTurn();
      let screen = voiceScreen(suite, 'phone', failure);
      try {
        const show = await readForecast();
        expect(await show('original')).toMatchObject({ result: { dispatchState: failure } });
        expect(saveVoiceWindow).not.toHaveBeenCalled();
        const firstView = screen.frames[0]!.command.view;
        if (failure === 'uncertain') {
          expect(await show('offline')).toMatchObject({ outcome: 'refused' });
          screen.close();
          screen = voiceScreen(suite, 'phone');
          expect(await show('corrected')).toMatchObject({ result: { dispatchState: 'uncertain', outcomeUnknown: true } });
          expect(await show('explicit', 'phone')).toMatchObject({ result: { dispatchState: 'uncertain' } });
          releasePhoneTurn('42');
          expect(await show('unbound', 'phone')).toMatchObject({ outcome: 'refused' });
          expect(await show('repeat')).toMatchObject({ outcome: 'refused' });
          expect(screen.frames).toHaveLength(0);
          expect(saveVoiceWindow).not.toHaveBeenCalled();
        } else {
          expect(await show('corrected')).toMatchObject({ outcome: 'ok' });
          expect(await show('repeat')).toMatchObject({ outcome: 'ok', result: { reusedViewId: 'window-corrected' } });
          expect(screen.frames).toHaveLength(2);
          expect(screen.frames[1]!.command).toMatchObject({ commandId: 'corrected', viewId: 'window-corrected', view: firstView });
          expect(saveVoiceWindow).toHaveBeenCalledOnce();
          expect(saveVoiceWindow.mock.calls[0]![3]).toMatchObject({ id: screen.frames[1]!.delivery.id, artifactVersion: 1 });
        }
        expect(create).toHaveBeenCalledOnce();
      } finally { screen.close(); }
    });

  it.each([
    ['phone', 'sent_refused'], ['phone', 'not_sent'], ['desktop', 'sent_refused'], ['desktop', 'not_sent'],
  ] as const)('recovers on %s after %s and a same-ID retry naming the originating device', async (kind, failure) => {
    const { suite, create, saveVoiceWindow, readForecast } = await forecastTurn();
    const screen = voiceScreen(suite, kind, failure);
    try {
      const show = await readForecast();
      expect(await show('w', undefined, 'w')).toMatchObject({ result: { dispatchState: failure } });
      expect(await show('w', kind, 'w')).toMatchObject({ outcome: 'refused', result: { dispatched: false, dispatchState: 'not_sent' } });
      expect(screen.frames).toHaveLength(1);
      expect(saveVoiceWindow).not.toHaveBeenCalled();

      const corrected = failure === 'sent_refused' ? kind : undefined;
      expect(await show('fresh', corrected)).toMatchObject({ outcome: 'ok' });
      const reused = { outcome: 'ok', result: { reusedViewId: 'window-fresh' } };
      expect(await show('w', kind, 'w')).toMatchObject(reused);
      expect(await show('repeat', corrected ? undefined : kind)).toMatchObject(reused);
      expect(screen.frames.map(frame => frame.command.commandId)).toEqual(['w', 'fresh']);
      expect(screen.frames[1]!.command).toMatchObject({ viewId: 'window-fresh', view: screen.frames[0]!.command.view });
      expect(create).toHaveBeenCalledOnce();
      expect(saveVoiceWindow).toHaveBeenCalledOnce();
      expect(saveVoiceWindow.mock.calls[0]![3]).toMatchObject({ id: screen.frames[1]!.delivery.id, artifactVersion: 1 });
    } finally { screen.close(); }
  });

  it.each([['phone', 'desktop'], ['desktop', 'phone']] as const)(
    'deduplicates an unconfirmed forecast on the originating %s while allowing an explicit %s or all devices', async (kind, otherKind) => {
      const { suite, create, saveVoiceWindow, readForecast } = await forecastTurn();
      let screen = voiceScreen(suite, kind, 'uncertain');
      try {
        const show = await readForecast();
        expect(await show('original')).toMatchObject({ result: { dispatchState: 'uncertain' } });
        screen.close();
        screen = voiceScreen(suite, kind);
        expect(await show('original', kind)).toMatchObject({ result: { dispatchState: 'uncertain', outcomeUnknown: true } });
        expect(await show('repeat', 'active')).toMatchObject({ result: { dispatchState: 'uncertain' } });
        expect(screen.frames).toHaveLength(0);
        expect(create).toHaveBeenCalledOnce();
        expect(saveVoiceWindow).not.toHaveBeenCalled();

        const other = voiceScreen(suite, otherKind);
        if (otherKind === 'phone') releasePhoneTurn('42');
        else releaseWindowsTurn('42');
        try {
          expect(await show('other', otherKind)).toMatchObject({ outcome: 'ok' });
          expect(await show('both', 'all')).toMatchObject({ outcome: 'ok' });
          expect(other.frames.map(frame => frame.command.commandId)).toEqual(['other', 'both']);
          expect(screen.frames.map(frame => frame.command.commandId)).toEqual(['both']);
        } finally { other.close(); }
      } finally { screen.close(); }
    });

  it('keeps an explicit device separate from an unbound active forecast', async () => {
    const { suite, readForecast } = await forecastTurn();
    const phone = voiceScreen(suite, 'phone');
    const desktop = voiceScreen(suite, 'desktop');
    releasePhoneTurn('42');
    releaseWindowsTurn('42');
    try {
      const show = await readForecast();
      expect(await show('active')).toMatchObject({ outcome: 'ok' });
      expect(await show('other', phone.frames.length ? 'desktop' : 'phone')).toMatchObject({ outcome: 'ok' });
      expect(phone.frames).toHaveLength(1);
      expect(desktop.frames).toHaveLength(1);
    } finally { phone.close(); desktop.close(); }
  });

  it.each([['phone', 'da', true], ['desktop', 'en', false]] as const)(
    'keeps one %s forecast after the %s read through workspace_command, a retry and History', async (kind, language, explicit) => {
      const provider = createOpenMeteoStub();
      const fetcher = (async (url: URL) => {
        const body = await (await provider.fetch(url)).json() as Json;
        if (body.hourly) {
          // A real zero, independent gaps, and one timestamp absent from the source entirely.
          body.hourly.temperature_2m.splice(0, 4, 0, null, -2, 4);
          body.hourly.precipitation_probability.splice(0, 4, 0, 35, null, 80);
          body.hourly.precipitation_probability[167] = 74;
          for (const column of Object.values(body.hourly as Record<string, unknown[]>)) column.splice(4, 1);
        }
        return Response.json(body);
      }) as unknown as typeof fetch;
      const documents = new InMemoryHtmlArtifacts();
      const suite = setup('voice', undefined, undefined, [
        createWeatherModule(documents, fetcher), createHtmlViewModule(documents as unknown as WorkspaceHtmlArtifactStore),
      ], documents);
      const { registry, tool, saveVoiceWindow } = suite;
      const screen = voiceScreen(suite, kind);
      const ownerObjectId = config.auth.ownerObjectId;
      const open = (messageId: string) => registry.open({ ownerObjectId, messageId, sessionId: '7', signal: new AbortController().signal,
        activation: { id: 'a1', type: 'voice', source: null, slotKey: null, stateRevision: 1 } });
      const grant = open('42');
      const { turn } = grant;
      const create = vi.spyOn(documents, 'create');
      try {
        await tool('find_tools', { turn, query: language === 'da' ? 'vejr' : 'weather' });
        const args = { location: 'Berlin', days: 7, hourly: true, report: false, language, ...(explicit ? { present: 'visual' } : {}) };
        const read = await tool('call_tool', { turn, name: 'weather', arguments: args });
        const view = read.result.workspaceView;
        expect(read.result.hourly.temperatureC.slice(0, 6)).toEqual([0, null, -2, 4, null, 10]);
        expect(view).toMatchObject({ renderer: 'chart', source: { status: 'partial' }, data: { forecastId: expect.any(String) } });
        expect(create).not.toHaveBeenCalled();
        expect(screen.frames).toEqual([]);
        expect(saveVoiceWindow).not.toHaveBeenCalled();
        expect(grant.receipts.some(receipt => receipt.visual)).toBe(false);
        await tool('find_tools', { turn, query: 'workspace_command' });
        const show = (turn: string, id: string, target?: string) => tool('call_tool', { turn, name: 'workspace_command',
          arguments: { view, operation: 'create', viewId: id, commandId: id, target } });
        expect(await show(turn, 'week', kind)).toMatchObject({ outcome: 'ok' });
        expect(await show(turn, 'repeat')).toMatchObject({ outcome: 'ok', result: { reusedViewId: 'week' } });
        expect(create).toHaveBeenCalledOnce();
        expect(screen.frames).toHaveLength(1);
        const [{ command, delivery }] = screen.frames as [Json];
        expect(command.view).toMatchObject({ renderer: 'html-app', source: { status: 'partial' } });
        expect(saveVoiceWindow).toHaveBeenCalledOnce();
        const saved = saveVoiceWindow.mock.calls[0]![3];
        expect(isChatBlock(saved)).toBe(true);
        expect(saved).toMatchObject({ type: 'voice-window', id: delivery.id, artifactVersion: 1, data: { view: command.view },
          source: { status: 'partial' }, summary: expect.stringContaining(language === 'da' ? '2 mangler' : '2 missing') });
        const { html } = await documents.readVersion(command.view.data.artifactId, ownerObjectId, new AbortController().signal, 1);
        expect(html.match(/<tr><th scope=row>/gu)).toHaveLength(168);
        expect(html).toContain('00:00</th><td>0<td>0</tr>');
        expect(html).toContain(language === 'da' ? 'Temperatur (°C)' : 'Temperature (°C)');
        expect(html).toContain(language === 'da' ? 'Chance for regn (%)' : 'Chance of rain (%)');
        const missing = language === 'da' ? 'Mangler' : 'Missing';
        expect(html).toContain(`01:00</th><td>${missing}<td>35</tr>`);
        expect(html).toContain(`02:00</th><td>-2<td>${missing}</tr>`);
        expect(html).toContain(`04:00</th><td>${missing}<td>${missing}</tr>`);
        expect(html).toContain('<td>74</tr></tbody>');
        expect(html).toContain('class="dots"');
        expect(html.match(/class="line" d="([^"]+)"/u)?.[1]?.match(/M/gu)).toHaveLength(2);
        registry.close(turn);
        const next = open('43');
        await tool('find_tools', { turn: next.turn, query: 'workspace_command' });
        expect(await show(next.turn, 'stale')).toMatchObject({ outcome: 'refused' });
        expect(create).toHaveBeenCalledOnce();
        await tool('find_tools', { turn: next.turn, query: 'weather' });
        const other = await tool('call_tool', { turn: next.turn, name: 'weather', arguments: {
          ...args, location: 'Aarhus', days: 3, hourly: false,
        } });
        expect(other.result.workspaceView.data.forecastId).not.toBe(view.data.forecastId);
        const fresh = await tool('call_tool', { turn: next.turn, name: 'workspace_command', arguments: {
          view: other.result.workspaceView, operation: 'create', viewId: 'other', commandId: 'other',
        } });
        expect(fresh.outcome).toBe('ok');
        expect(saveVoiceWindow.mock.calls[1]![3].title).toContain('Aarhus');
        const artifactId = command.view.data.artifactId;
        await documents.update(artifactId, ownerObjectId, '<html><body>New version</body></html>', new AbortController().signal);
        await tool('find_tools', { turn: next.turn, query: 'read_html_view' });
        const reopened = await tool('call_tool', { turn: next.turn, name: 'read_html_view',
          arguments: { artifactId, version: saved.artifactVersion } });
        expect(reopened.outcome).toBe('ok');
        expect(reopened.result.truncated).toBeUndefined();
        expect(reopened.result.title).toContain('Berlin');
        expect(reopened.result.version).toBe(1);
        expect(JSON.stringify(reopened.result).length).toBeLessThanOrEqual(24_000);
        expect(reopened.result.html === html).toBe(true);
      } finally { screen.close(); }
    });

  it.each(['en', 'da'] as const)('keeps numeric charts native and preserves gaps and accessible data for %s workspace plots', async language => {
    const suite = setup('voice');
    const { registry, tool, documents } = suite;
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, messageId: '42', sessionId: '7', signal: new AbortController().signal,
      activation: { id: 'a1', type: 'voice', source: null, slotKey: null, stateRevision: 1 } });
    const { turn } = grant;
    grant.language = language;
    const screen = voiceScreen(suite, 'phone');
    try {
      await tool('find_tools', { turn, query: 'workspace_command' });
      const show = (id: string, readings: unknown[]) => tool('call_tool', { turn, name: 'workspace_command',
        arguments: { commandId: id, operation: 'create', viewId: id, view: { version: 1, title: 'Air temperature',
          renderer: 'chart', source: { id: 'now', status: 'complete' }, data: { kind: 'line', series: [
            { name: '<test> °C', points: readings.map((y, x) => ({ x: `0${x % 3}:00`, y })) },
          ] } } } });
      expect(await show('absent', [null, null])).toMatchObject({ outcome: 'refused' });
      expect(await show('invalid', [false, 0])).toMatchObject({ outcome: 'refused' });
      expect(screen.frames).toEqual([]);
      expect(await show('numeric', [0, -2])).toMatchObject({ outcome: 'ok' });
      expect(screen.frames[0]!.command.view.renderer).toBe('chart');
      expect(await show('gap', [0, 2, null, -2.5, 5])).toMatchObject({ outcome: 'ok' });
      const { view } = screen.frames[1]!.command;
      expect(view.renderer).toBe('html-app');
      const { html } = await documents.read(view.data.artifactId, config.auth.ownerObjectId, new AbortController().signal);
      expect(html).toContain('&lt;test&gt; °C');
      expect(html).not.toContain('<test>');
      expect(html.match(/class="line" d="([^"]+)"/u)?.[1]?.match(/M/gu)).toHaveLength(2);
      expect(html).toContain(language === 'da' ? '02:00</th><td>Mangler</tr>' : '02:00</th><td>Missing</tr>');
      expect(html).toContain('00:00</th><td>0</tr>');
      expect(html).toContain(language === 'da' ? '00:00</th><td>-2,5</tr>' : '00:00</th><td>-2.5</tr>');
      expect(html).toContain(language === 'da' ? 'Nogle målinger mangler.' : 'Some readings are missing.');
      expect(html).toContain(language === 'da' ? 'Punkt</th>' : 'Point</th>');
      expect(html).toContain(language === 'da' ? 'Vis data' : 'View data');
      expect(suite.saveVoiceWindow.mock.calls[1]![3].summary).toBe(language === 'da'
        ? '<test> °C -2,5 – 5 (1 mangler).' : '<test> °C -2.5 – 5 (1 missing).');
    } finally { screen.close(); }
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
        // Naming results is typed Chat only: a Voice answer reads as before.
        expect(first).not.toHaveProperty('resultRef');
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

  it('keeps a failed forecast visual when the retry drew none', async () => {
    const provider = createOpenMeteoStub();
    const empty = (async (url: URL) => {
      const body = await (await provider.fetch(url)).json() as Json;
      for (const values of Object.values((body.daily ?? {}) as Record<string, unknown[]>)) if (typeof values[0] === 'number') values.fill(null);
      return Response.json(body);
    }) as unknown as typeof fetch;
    const { registry, tool } = setup('chat', undefined, undefined, [createWeatherModule(new InMemoryHtmlArtifacts(), empty)]);
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: new AbortController().signal });
    await tool('find_tools', { turn: grant.turn, query: 'weather' });
    const args = { location: 'Aarhus', days: 3, present: 'visual' };
    await tool('call_tool', { turn: grant.turn, name: 'weather', arguments: args });
    const retried = await tool('call_tool', { turn: grant.turn, name: 'weather', arguments: { ...args, report: false } });
    expect(retried.result.confirmation).toContain('no chart was added');
    expect(grant.receipts.map(receipt => [receipt.failed === true, receipt.superseded === true])).toEqual([[true, false], [false, false]]);
  });

  it('keeps the forecast after a retry only once across tools, without suppressing a different chart or location', async () => {
    const artifacts = new InMemoryHtmlArtifacts();
    const weather = createWeatherModule(artifacts, createOpenMeteoStub().fetch);
    const { app, registry, tool } = setup('chat', undefined, undefined, [weather]);
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: new AbortController().signal });
    const turn = grant.turn;
    await tool('find_tools', { turn, query: 'weather' });
    const args = { location: 'Berlin', days: 7, present: 'visual' };
    expect(await tool('call_tool', { turn, name: 'weather', arguments: args })).toMatchObject({ outcome: 'refused' });
    expect(app.chatBlocks.take('7')).toEqual([]);
    const read = (location: string) => tool('call_tool', { turn, name: 'weather', arguments: { ...args, report: false, location } });
    const add = vi.spyOn(app.chatBlocks, 'add');
    await read('Berlin');
    const original = add.mock.calls[0]?.[1];
    if (original?.type !== 'chart') throw new Error('Expected the forecast chart');
    const { title, version, type, data, source, summary } = original;
    await tool('find_tools', { turn, query: 'show in chat' });
    const repeated = await tool('call_tool', { turn, name: 'show_in_chat', arguments: { title, version, type, data, source, summary } });
    expect(repeated).toMatchObject({ outcome: 'ok', result: { blockId: original.id } });
    await tool('call_tool', { turn, name: 'show_in_chat', arguments: chart });
    await read('Aarhus');
    expect(app.chatBlocks.takeFor('7', '42').blocks.map(block => block.title)).toEqual([title, chart.title, 'Weather in Aarhus']);
  });
});

// The real Chat route, PI gateway, tool door and History; only Foundry is scripted. Dan asks to see it and wants no added words.
describe('a show-me in typed Chat ends on the visual alone', () => {
  afterAll(closeParityWorlds);

  const find = (query: string) => ({ mcp: { tool: 'find_tools' as const, args: { query } } });
  /** The name the last read's answer gave, as a model copies it into `shows`. */
  const lastRef = (tools: readonly McpRecord[]) => [...tools].reverse().find(tool => tool.outcome.body?.resultRef)!.outcome.body!.resultRef as string;
  const call = (name: string, args: Record<string, unknown>, shows: boolean | string[] = false) => [find(name), { mcp: { tool: 'call_tool' as const,
    args: shows ? (tools: readonly McpRecord[]) => ({ name, arguments: args, shows: shows === true ? [lastRef(tools)] : shows })
      : { name, arguments: args } } }];
  const draw = (block: Record<string, unknown>, shows: boolean | string[] = false) =>
    call('show_in_chat', { version: 1, source: { label: 'Jarvis' }, ...block }, shows);
  const viewOf = (title: string, renderer: string, data: unknown) => ({
    type: 'view', title, summary: title, data: { view: { version: 1, title, renderer, source: { id: 'now', status: 'complete' }, data } },
  });
  const chartOf = (title: string, unit: string, kind: 'bar' | 'line', points: Array<[string, number]>) => ({
    type: 'chart', title, summary: title,
    data: { xLabel: 'When', panels: [{ title, unit, kind, series: [{ name: title, points: points.map(([x, y]) => ({ x, y })) }] }] },
  });
  const tasks = call('vault_search', { kind: 'tasks', state: 'open' });
  const lifts = call('gym_lifts', { operation: 'list', limit: 100 });

  async function ask(world: ParityWorld, text: string, steps: ReadonlyArray<Record<string, unknown>>, failWith?: string) {
    world.foundry.enqueue({ steps: steps as never, ...(failWith ? { failWith } : {}) });
    const turn = await world.chat.turn(text);
    expect(turn.events.filter(event => event.name === 'error')).toEqual([]);
    const done = turn.events.find(event => event.name === 'done')!.data as { id: string; text: string; blocks?: Array<{ title: string; type: string }> };
    // Every stream event a client puts on screen as words, before and beside the stored reply.
    const live = turn.events.filter(event => ['delta', 'acknowledgment', 'commentary', 'progress'].includes(event.name))
      .map(event => [event.name, event.data.text]);
    return { id: done.id, sessionId: turn.sessionId, text: done.text, blocks: (done.blocks ?? []).map(block => `${block.type}:${block.title}`), live };
  }

  /** What History reopens: every reply must match what was first shown, words included. */
  async function expectReopened(world: ParityWorld, answers: ReadonlyArray<Awaited<ReturnType<typeof ask>>>) {
    const history = await world.app.inject({ method: 'GET', url: `/conversation/history?sessionId=${answers[0]!.sessionId}`, headers: { authorization: 'Bearer a.b.c' } });
    const reopened = (history.json().messages as Array<{ id: string; role: string; text: string; blocks?: Array<{ title: string; type: string }> }>)
      .filter(message => message.role === 'jarvis').sort((a, b) => Number(a.id) - Number(b.id));
    expect(reopened.map(message => [message.id, message.text, (message.blocks ?? []).map(block => `${block.type}:${block.title}`)]))
      .toEqual(answers.map(answer => [answer.id, answer.text, answer.blocks]));
  }

  const taskList = (title: string, shows = false) => draw(viewOf(title, 'list', { items: [{ title: 'Pay rent' }] }), shows);
  const liftChart = (shows = false) => draw(chartOf('Løft', 'kg', 'line', [['16/11', 100], ['17/11', 120]]), shows);
  const brokenChart = (shows = false) => draw({ type: 'chart', title: 'Løft', summary: 'Løft', data: { xLabel: 'When', panels: [] } }, shows);

  it('shows English and Danish requests, follow-ups and a composed window without words, and reopens them unchanged', async () => {
    const world = await createParityWorld();
    world.daily.vault.files.set('Personal/Budget.md', { content: '# Budget\n\nOctober 12000 DKK. November 9800 DKK.\n', sha: 'budget' });
    const answers = [
      await ask(world, 'Vis mig mine åbne opgaver', [...tasks, ...taskList('Åbne opgaver', true)]),
      await ask(world, 'Show me how October and November spending compare', [
        ...call('vault_read', { path: 'Personal/Budget.md' }),
        ...draw(chartOf('Spending', 'DKK', 'bar', [['October', 12_000], ['November', 9_800]]), true)]),
      await ask(world, 'Vis det som en tabel i stedet', draw(viewOf('Forbrug', 'table', { columns: ['Måned', 'DKK'], rows: [['Oktober', 12_000], ['November', 9_800]] }))),
      await ask(world, 'Vis mig udviklingen i mine løft', [...lifts, ...liftChart(true)]),
      await ask(world, 'Show me where the Jarvis work stands', [...call('get_work_status', { query: 'Jarvis work' }),
        ...call('workspace_command', { commandId: 'work-1', operation: 'create', viewId: 'work-1', view: { version: 1, title: 'Jarvis work', renderer: 'timeline',
          source: { id: 'now', status: 'complete' }, data: { events: [{ title: 'Change merged', label: 'done' }, { title: 'Deploy', label: 'pending' }] } } }, true)]),
    ];
    expect(answers.map(answer => [answer.live, answer.text, answer.blocks])).toEqual([
      [[], '', ['view:Åbne opgaver']], [[], '', ['chart:Spending']], [[], '', ['view:Forbrug']], [[], '', ['chart:Løft']], [[], '', ['view:Jarvis work']],
    ]);
    await expectReopened(world, answers);
  }, 60_000);

  it('says what a visual does not cover: another request, a failed one, missing data or a cut-off turn', async () => {
    const world = await createParityWorld({
      google: async (_api, path) => path.includes('calendarList') ? { items: [{ id: 'fixture.owner@gmail.com', primary: true, accessRole: 'owner' }] }
        : path.includes('/events') ? { items: ['Dentist', 'Lunch with Maja'].map((summary, at) => ({ id: `e${at}`, summary,
          start: { dateTime: `2026-11-22T0${at + 8}:00:00+01:00` }, end: { dateTime: `2026-11-22T0${at + 8}:30:00+01:00` } })) } : {},
    });
    world.daily.vault.files.set('Personal/Personal tasks.md', { content: '# Personal tasks\n\n- [ ] Pay rent\n- [ ] Call Anna\n', sha: 'two' });

    const distinct = await ask(world, 'What are my open tasks, and show me my lifting trend', [...tasks, ...lifts, ...liftChart(true)]);
    expect(distinct.blocks).toEqual(['chart:Løft']);
    expect(distinct.text).toContain('Pay rent');
    // The named read is on screen, so only the other one is told.
    expect(distinct.text).not.toContain('Deadlift');

    const unrelated = await ask(world, 'Vis mig mine løft og mine opgaver', [...lifts, ...brokenChart(true), ...tasks, ...taskList('Åbne opgaver', true)]);
    expect(unrelated.blocks).toEqual(['view:Åbne opgaver']);
    expect(unrelated.text).toContain('Deadlift');
    expect(unrelated.text).toContain(recoveryCopy.generic.da);

    const firstOnly = await ask(world, 'Show me my first open task', [...call('vault_search', { kind: 'tasks', state: 'open', k: 1 }),
      ...taskList('First task', true)]);
    expect(firstOnly.blocks).toEqual(['view:First task']);
    expect(firstOnly.text).toContain(partialNote.en);

    const cutOff = await ask(world, 'Vis mig min kalender den 22. november', call('calendar_list_events',
      { start: '2026-11-22', end: '2026-11-23', maxResults: 1, present: 'visual' }));
    expect(cutOff.blocks).toHaveLength(1);
    expect(cutOff.text).toContain('More events exist than are shown.');

    const partial = await ask(world, 'Show me my morning temperatures', draw({ ...chartOf('Temperature', '°C', 'line', [['08:00', 5]]),
      source: { label: 'Open-Meteo', status: 'partial', reason: 'No readings after 08:00.' } }));
    expect(partial.blocks).toEqual(['chart:Temperature']);
    expect(partial.text).toContain('No readings after 08:00.');

    const interrupted = await ask(world, 'Show me my tasks and tell me which one is first', [...tasks, ...taskList('Open tasks', true)], 'server_error');
    expect(interrupted.blocks).toEqual(['view:Open tasks']);
    expect(interrupted.text).toContain(recoveryCopy.replyNotWritten.en);

    await expectReopened(world, [distinct, unrelated, firstOnly, cutOff, partial, interrupted]);
  }, 60_000);

  it('keeps a failed visual in the words unless the same one is redrawn, and ignores a name given before its read', async () => {
    const world = await createParityWorld();
    const points: Array<[string, number]> = [['16/11', 100], ['17/11', 120]];
    const broken = (title: string, unit: string) => draw(chartOf(title, unit, 'line', []), true);
    const chart = (title: string, unit: string) => draw(chartOf(title, unit, 'line', points), true);
    const table = (title: string, rows: unknown[] = [['Squat', 100]]) => viewOf(title, 'table', { columns: ['Løft', 'kg'], rows });
    const budget = (rows: number[][], columns = ['Income', 'Expenses']) => viewOf('Budget', 'table', { columns, rows });
    /** Holds its data but no text alternative, so it is refused. */
    const unfinished = (block: Record<string, unknown>) => draw({ ...block, summary: '' }, true);
    const lift = (series: Record<string, number>) => ({ type: 'chart', title: 'Løft', summary: 'Løft', data: { xLabel: 'When',
      panels: [{ title: 'Løft', unit: 'kg', kind: 'line', series: Object.entries(series).map(([name, y]) => ({ name, points: [{ x: '17/11', y }] })) }] } });
    // One read, two requests: the drawn one never stands for the failed one.
    const cases: ReadonlyArray<readonly [string, ReturnType<typeof draw>, ReturnType<typeof draw>, string]> = [
      ['Show me a budget trend and the monthly totals', broken('Budget trend', 'DKK'), draw(table('Monthly totals'), true), recoveryCopy.generic.en],
      ['Vis mig mine løft som graf og tabel', broken('Løft', 'kg'), draw(table('Løft'), true), recoveryCopy.generic.da],
      ['Show me my weight and my reps', broken('Reps', 'reps'), chart('Weight', 'kg'), recoveryCopy.generic.en],
      ['Vis mig mine løft i kilo og gentagelser', broken('Løft', 'reps'), chart('Løft', 'kg'), recoveryCopy.generic.da],
      // Same title, results, form and unit: only what each one holds tells them apart.
      ['Show me the deadlift and the squat', unfinished(lift({ Deadlift: 120 })), draw(lift({ Squat: 100 }), true), recoveryCopy.generic.en],
      ['Vis mig mit nye og mit gamle løft', unfinished(lift({ Squat: 200 })), draw(lift({ Squat: 100 }), true), recoveryCopy.generic.da],
      ['Show me both lifts', unfinished(lift({ Squat: 120, Deadlift: 100 })), draw(lift({ Squat: 100, Deadlift: 120 }), true), recoveryCopy.generic.en],
      ['Vis mig mine løft som tabeller', unfinished(table('Løft', [['Deadlift', 120]])), draw(table('Løft'), true), recoveryCopy.generic.da],
      // A row, a header row and a repeated row mean what their order and count say.
      ['Show me the budget both ways', unfinished(budget([[80, 20]])), draw(budget([[20, 80]]), true), recoveryCopy.generic.en],
      ['Vis mig budgettet med byttede kolonner', unfinished(budget([[80, 20]], ['Expenses', 'Income'])), draw(budget([[80, 20]]), true), recoveryCopy.generic.da],
      ['Show me both budget rows', unfinished(budget([[80, 20], [80, 20]])), draw(budget([[80, 20]]), true), recoveryCopy.generic.en],
    ];
    const answers = [];
    for (const [text, failed, drawn, words] of cases) {
      const answer = await ask(world, text, [...lifts, ...failed, ...drawn]);
      expect(answer.blocks, text).toHaveLength(1);
      expect.soft(answer.text, text).toContain(words);
      answers.push(answer);
    }

    // A guessed or early name covers nothing: the chart says r2 before the tasks are read as r2.
    const early = await ask(world, 'Show me a plan and my open tasks', [...draw(chartOf('Plan', 'kg', 'line', points), ['r2', 'r9']), ...tasks]);
    expect(early.blocks).toEqual(['chart:Plan']);
    expect(early.text).toContain('Pay rent');
    await expectReopened(world, [...answers, early]);
  }, 60_000);

  it('stays silent live and in History after a proven correction, and keeps the words of mixed and ordinary turns', async () => {
    const world = await createParityWorld();
    const block = chartOf('Løft', 'kg', 'line', [['16/11', 100], ['17/11', 120]]);
    const noKind = structuredClone(block);
    delete (noKind.data.panels[0] as { kind?: string }).kind;

    const redrawn = await ask(world, 'Prøv igen og vis mine løft',
      [...lifts, ...draw({ ...block, summary: '' }, true), ...liftChart(true), ...liftChart(true)]);
    expect([redrawn.live, redrawn.text, redrawn.blocks]).toEqual([[], '', ['chart:Løft']]);

    const repaired = await ask(world, 'Show me my lifts again', [...lifts, ...draw(noKind, true), ...liftChart(true)]);
    expect([repaired.live, repaired.text, repaired.blocks]).toEqual([[], '', ['chart:Løft']]);

    const budget = viewOf('Budget', 'table', { columns: ['Income', 'Expenses'], rows: [[80, 20], [80, 20]] });
    const retried = await ask(world, 'Show me the budget', [...lifts, ...draw({ ...budget, summary: '' }, true), ...draw(budget, true)]);
    expect([retried.live, retried.text, retried.blocks]).toEqual([[], '', ['view:Budget']]);

    // The server strips no words: keeping quiet around tools is the model's part. A note it writes anyway streams, unstored.
    const narrated = await ask(world, 'Show me my tasks', [{ say: 'I will check your tasks.' }, ...tasks, ...taskList('Open tasks', true)]);
    expect(narrated.live).toContainEqual(['acknowledgment', 'I will check your tasks.']);
    expect(narrated.text).toBe('');

    const mixed = await ask(world, 'Show me my tasks and tell me which one is first', [...tasks, ...taskList('Open tasks', true), { say: 'Pay rent is first.' }]);
    expect([mixed.text, mixed.blocks]).toEqual(['Pay rent is first.', ['view:Open tasks']]);

    const ordinary = await ask(world, 'What do I need to do today?', [{ say: 'Checking your tasks.' }, ...tasks, { say: 'Pay rent.' }]);
    expect(ordinary.live).toContainEqual(['acknowledgment', 'Checking your tasks.']);
    expect([ordinary.text, ordinary.blocks]).toEqual(['Pay rent.', []]);
    await expectReopened(world, [redrawn, repaired, retried, narrated, mixed, ordinary]);
  }, 60_000);
});
