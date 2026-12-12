import { isNowSseEvent } from '@jarvis/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import type { AppleMapsServer } from '../core/apple-maps-server.js';
import { deviceOnlyRefusal, nonPhoneDeviceOnlyRefusal, nonPhoneServerUnavailableRefusal } from '../core/apple-maps.js';
import { bindPhoneTurn, releasePhoneTurn } from '../core/phone-origin.js';
import { bindWindowsTurn, releaseWindowsTurn } from '../core/windows-origin.js';
import { createPiAuth } from '../auth/pi-credential.js';
import { loadConfig } from '../config.js';
import { coreModule } from '../core/index.js';
import { createConversationModule } from '../core/conversation.js';
import type { ConversationStore } from '../core/conversation-store.js';
import { createPiRoutes } from './routes.js';
import { createPiTurnRegistry } from './turns.js';

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const secret = 'A'.repeat(43);
const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

function setup(channel: 'chat' | 'voice' = 'chat', appleMapsServer?: AppleMapsServer) {
  const registry = createPiTurnRegistry();
  const auth = createPiAuth(config.auth.tenantId, secret);
  const saveVoiceWindow = vi.fn<NonNullable<ConversationStore['saveVoiceWindow']>>().mockResolvedValue(false);
  const store = { saveVoiceWindow, getMessageSessionId: async () => '7', getSession: async () => ({ channel }) } as unknown as ConversationStore;
  const app = buildApp(config, undefined, {
    modules: [coreModule, createConversationModule(),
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
          ? { ...searchReceipt, matches: 'ordinal' in command ? 1 : searchReceipt.matches, spoken: channel === 'voice' } : undefined;
        queueMicrotask(() => {
          void post('/now/workspace/commands/' + command.commandId + '/ack', { sessionId: phone.sessionId, applied: true, mapReceipt });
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
    expect(result).toMatchObject({ outcome: 'ok', result: { source: 'iphone', matches: 2, nearbyRadiusMeters: 10_000, spoken: channel === 'voice' } });
    expect(commands[0]).toMatchObject({ ...query, commandId: expect.any(String), operation: 'apple-maps', target: 'phone',
      ...(channel === 'voice' ? { speakResult: true } : {}) });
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
    expect(selected).toMatchObject({ outcome: 'ok', result: { matches: 1, spoken: channel === 'voice' } });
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
      queueMicrotask(() => { void post('/now/workspace/commands/' + data.command.commandId + '/ack', { sessionId: phone.sessionId, applied: true, mapReceipt: { matches: 1 } }); });
      return true;
    });
    await post('/now/workspace/state', { sessionId: phone.sessionId, windows: [], contextPanelOpen: false, device: { kind: 'phone', appleMaps: true } });
    const grant = registry.open({ ownerObjectId: owner, sessionId: '7', messageId: '42', signal: new AbortController().signal });
    await tool('find_tools', { turn: grant.turn, query: 'apple maps' });
    const lookup = { query: 'Invented Office', origin: 'Invented Hotel' };

    const fromPhone = await tool('call_tool', { turn: grant.turn, name: 'apple_maps', arguments: lookup });
    expect(fromPhone).toMatchObject({ outcome: 'ok', result: { source: 'iphone', matches: 1, cardDisplay: 'attached' } });
    expect(commands[0]).toMatchObject({ ...lookup, operation: 'apple-maps', target: 'phone' });
    expect(app.chatBlocks.take('7')).toMatchObject([{ type: 'view', data: { view: { renderer: 'map' } } }]);
    expect(server.route).not.toHaveBeenCalled();

    bindWindowsTurn('42', { clientId: '00000000-0000-4000-8000-000000000001', ownerId: owner, surface: 'desktop' });
    try {
      const fromWindows = await tool('call_tool', { turn: grant.turn, name: 'apple_maps', arguments: lookup });
      expect(fromWindows).toMatchObject({ outcome: 'ok', result: { source: 'server', route, mapsUrl } });
      // A Windows turn asking for current location or nearby ranking must refuse cleanly and never open Maps on the phone.
      const windowsNearby = await tool('call_tool', { turn: grant.turn, name: 'apple_maps', arguments: { query: 'Invented Bakery', nearby: 'name' } });
      expect(windowsNearby).toMatchObject({ outcome: 'refused', result: { refused: nonPhoneDeviceOnlyRefusal } });
      const windowsHere = await tool('call_tool', { turn: grant.turn, name: 'apple_maps', arguments: { query: 'Invented Office' } });
      expect(windowsHere).toMatchObject({ outcome: 'refused', result: { refused: nonPhoneDeviceOnlyRefusal } });
    } finally { releaseWindowsTurn('42'); }
    expect(commands).toHaveLength(1);
  });

  it('routes Voice Maps to the iPhone for phone Voice and to the server (never the iPhone) for Windows Voice', async () => {
    const server = { route: vi.fn<AppleMapsServer['route']>().mockResolvedValue({ route, mapsUrl }), search: vi.fn<AppleMapsServer['search']>() };
    const { app, registry, tool } = setup('voice', server);
    const owner = config.auth.ownerObjectId;
    const commands: Json[] = [];
    const post = (url: string, payload: Record<string, unknown>) => app.inject({
      method: 'POST', url, headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json' }, payload,
    });
    const phone = app.workspaceCommands.connect(owner, (event, data) => {
      if (!isNowSseEvent({ event, data }) || event !== 'workspace-command') return true;
      commands.push(data.command);
      queueMicrotask(() => {
        void post('/now/workspace/commands/' + data.command.commandId + '/ack', {
          sessionId: phone.sessionId, applied: true,
          ...(data.command.operation === 'apple-maps' ? { mapReceipt: { matches: 1, spoken: true } } : {}),
        });
      });
      return true;
    });
    await post('/now/workspace/state', { sessionId: phone.sessionId, windows: [], contextPanelOpen: false, device: { kind: 'phone', appleMaps: true } });
    const grant = registry.open({
      ownerObjectId: owner, sessionId: '7', messageId: '42',
      activation: { id: 'act-voice', type: 'voice', source: null, slotKey: null },
      signal: new AbortController().signal,
    });
    await tool('find_tools', { turn: grant.turn, query: 'apple maps' });
    const lookup = { query: 'Invented Office', origin: 'Invented Hotel' };

    const phoneVoice = await tool('call_tool', { turn: grant.turn, name: 'apple_maps', arguments: lookup });
    expect(phoneVoice).toMatchObject({ outcome: 'ok', result: { source: 'iphone', matches: 1, spoken: true } });
    expect(commands[0]).toMatchObject({ ...lookup, operation: 'apple-maps', target: 'phone', speakResult: true });
    const commandsAfterPhoneVoice = commands.length;

    bindWindowsTurn('42', { clientId: '00000000-0000-4000-8000-000000000001', ownerId: owner, surface: 'desktop' });
    try {
      const windowsVoice = await tool('call_tool', { turn: grant.turn, name: 'apple_maps', arguments: lookup });
      expect(windowsVoice).toMatchObject({ outcome: 'ok', result: { source: 'server', route, mapsUrl } });
      const windowsVoiceHere = await tool('call_tool', { turn: grant.turn, name: 'apple_maps', arguments: { query: 'Invented Office' } });
      expect(windowsVoiceHere).toMatchObject({ outcome: 'refused', result: { refused: nonPhoneDeviceOnlyRefusal } });
    } finally { releaseWindowsTurn('42'); }
    expect(commands).toHaveLength(commandsAfterPhoneVoice);
  });

  it('pins a Chat turn with phoneOrigin to that iPhone and falls back to the server instead of another phone when it disconnects', async () => {
    const server = { route: vi.fn<AppleMapsServer['route']>().mockResolvedValue({ route, mapsUrl }), search: vi.fn<AppleMapsServer['search']>() };
    const { app, registry, tool } = setup('chat', server);
    const owner = config.auth.ownerObjectId;
    const phoneACommands: Json[] = [];
    const phoneBCommands: Json[] = [];
    const post = (url: string, payload: Record<string, unknown>) => app.inject({
      method: 'POST', url, headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json' }, payload,
    });
    const connectPhone = (bucket: Json[]) => {
      const handle = app.workspaceCommands.connect(owner, (event, data) => {
        if (!isNowSseEvent({ event, data }) || event !== 'workspace-command') return true;
        bucket.push(data.command);
        queueMicrotask(() => { void post('/now/workspace/commands/' + data.command.commandId + '/ack', { sessionId: handle.sessionId, applied: true, mapReceipt: { matches: 1 } }); });
        return true;
      });
      return handle;
    };
    const phoneA = connectPhone(phoneACommands);
    await post('/now/workspace/state', { sessionId: phoneA.sessionId, windows: [], contextPanelOpen: false, device: { kind: 'phone', appleMaps: true } });
    const phoneB = connectPhone(phoneBCommands);
    await post('/now/workspace/state', { sessionId: phoneB.sessionId, windows: [], contextPanelOpen: false, device: { kind: 'phone', appleMaps: true } });

    const grant = registry.open({ ownerObjectId: owner, sessionId: '7', messageId: '42', signal: new AbortController().signal });
    await tool('find_tools', { turn: grant.turn, query: 'apple maps' });
    const lookup = { query: 'Invented Office', origin: 'Invented Hotel' };

    bindPhoneTurn('42', { ownerId: owner, sessionId: phoneA.sessionId });
    try {
      const pinned = await tool('call_tool', { turn: grant.turn, name: 'apple_maps', arguments: lookup });
      expect(pinned).toMatchObject({ outcome: 'ok', result: { source: 'iphone', matches: 1, cardDisplay: 'attached' } });
      expect(phoneACommands).toHaveLength(1);
      expect(phoneBCommands).toHaveLength(0);

      phoneA.close();
      const afterDisconnect = await tool('call_tool', { turn: grant.turn, name: 'apple_maps', arguments: lookup });
      expect(afterDisconnect).toMatchObject({ outcome: 'ok', result: { source: 'server', route, mapsUrl } });
      const hereAfterDisconnect = await tool('call_tool', { turn: grant.turn, name: 'apple_maps', arguments: { query: 'Invented Office' } });
      expect(hereAfterDisconnect).toMatchObject({ outcome: 'refused', result: { refused: deviceOnlyRefusal } });
      expect(phoneBCommands).toHaveLength(0);
    } finally { releasePhoneTurn('42'); }
  });

  it("keeps today's iPhone-only refusal without a server key, while refusing Windows turns instead of touching a connected iPhone", async () => {
    const { app, registry, tool } = setup('chat');
    const owner = config.auth.ownerObjectId;
    const grant = registry.open({ ownerObjectId: owner, sessionId: '7', messageId: '42', signal: new AbortController().signal });
    await tool('find_tools', { turn: grant.turn, query: 'apple maps' });
    const called = await tool('call_tool', { turn: grant.turn, name: 'apple_maps', arguments: { query: 'Invented Office', origin: 'Invented Hotel' } });
    expect(called).toMatchObject({ outcome: 'refused', result: { refused: 'No phone workspace is connected. Connected devices: none.' } });

    const commands: Json[] = [];
    const phone = app.workspaceCommands.connect(owner, (event, data) => {
      if (isNowSseEvent({ event, data }) && event === 'workspace-command') commands.push(data.command);
      return true;
    });
    await app.inject({
      method: 'POST', url: '/now/workspace/state',
      headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json' },
      payload: { sessionId: phone.sessionId, windows: [], contextPanelOpen: false, device: { kind: 'phone', appleMaps: true } },
    });
    bindWindowsTurn('42', { clientId: '00000000-0000-4000-8000-000000000001', ownerId: owner, surface: 'desktop' });
    try {
      const fromWindows = await tool('call_tool', { turn: grant.turn, name: 'apple_maps', arguments: { query: 'Invented Office', origin: 'Invented Hotel' } });
      expect(fromWindows).toMatchObject({ outcome: 'refused', result: { refused: nonPhoneServerUnavailableRefusal } });
    } finally { releaseWindowsTurn('42'); }
    expect(commands).toHaveLength(0);
  });
});
