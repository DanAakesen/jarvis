import { createHash, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { recoveryCopy } from '@jarvis/contracts';
import { buildApp } from '../app.js';
import { createPiAuth } from '../auth/pi-credential.js';
import { loadConfig } from '../config.js';
import { createBrowserAgent, createBrowserAgentModule } from '../core/browser-agent.js';
import type { ConversationStore } from '../core/conversation-store.js';
import type { PiActionReceiptStore } from '../database/pi-action-receipts.js';
import { coreModule } from '../core/index.js';
import { listReadout } from '../core/list-readout.js';
import { createMemoryWebSearchStore, createWebSearchModule } from '../core/web-search.js';
import { paidLookupWorstCaseDkk, webSearchCreditDkk } from '../core/paid-lookup.js';
import { createMemoryGroceryStore } from '../groceries/groceries.testkit.js';
import { groceryKeyHash, linkGroceryList } from '../groceries/state.js';
import { createGroceryTool } from '../groceries/tool.js';
import { createApprovalInterpreter } from '../core/approval-interpreter.js';
import { ToolFailure, ToolRefusal, type JarvisTool } from '../core/tool-registry.js';
import { about, type ToolReceipt } from '../core/tool-receipt.js';
import { bindWindowsTurn, releaseWindowsTurn } from '../core/windows-origin.js';
import { createLogger } from '../logging.js';
import { createGoogleModule } from '../google/tools.js';
import { repositoryTools } from '../factory/repository-tools.js';
import { createVaultModule } from '../vault/index.js';
import { observedWriteOutcome, requestIdentity } from './mcp.js';
import { recoveryWords } from './tool-telling.js';
import { createPiRoutes } from './routes.js';
import { createPiTurnRegistry } from './turns.js';
import { InMemoryHtmlArtifacts } from './conformance/groups/workspace-stores.testkit.js';
import { createRemoteMcpBridge, type RemoteMcpBridge } from './remote-mcp.js';
import type { PiSituationService } from './situation.js';
import { brainOnlyTools } from './brain/policy.js';
import { memoryActionReceipts } from './brain/brain.testkit.js';
import { createBrainTools } from './brain/tools.js';
import { createSituationTools } from './situation-tools.js';
import { createWatchTools } from './watch/tools.js';
import { createPiAreaTools } from './area-tools.js';

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const secret = 'A'.repeat(43);
const ownerToken = 'owner.token.fixture';
const deployToken = 'deploy.token.fixture';
const bearer = (value: string) => `${['Bear', 'er'].join('')} ${value}`;
const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

const probe: JarvisTool = {
  name: 'probe_echo',
  description: 'Echo the text and the owner message the call was attributed to. Keyword: probe.',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
  execute: async (input, request) => ({
    echoed: (input as { text: string }).text,
    messageId: request.headers['x-jarvis-message-id'],
    asAgent: request.agentPrincipal !== null,
  }),
};

function setup(
  bridges: RemoteMcpBridge[] = [],
  options: { tools?: JarvisTool[]; situation?: PiSituationService; smokeBudgetExhausted?: boolean; rawLog?: boolean; auditDown?: boolean; conversationStore?: ConversationStore; approvalInterpreter?: ReturnType<typeof createApprovalInterpreter>; actionReceipts?: Pick<PiActionReceiptStore, 'record' | 'settle' | 'discard' | 'touch' | 'earlierAttempt'> } = {},
) {
  const registry = createPiTurnRegistry();
  const auth = createPiAuth(config.auth.tenantId, secret);
  const recorded: Array<{ messageId: string; tool: string }> = [];
  // The real logger, so the lines the tests read are exactly what would be exported. `rawLog` skips the allow-list to show
  // what the door itself hands to the logger.
  const written: string[] = [];
  const sink = new Writable({ write(chunk: Buffer, _encoding, done) { written.push(chunk.toString()); done(); } });
  const logger = options.rawLog === true ? pino({ level: 'info' }, sink) : createLogger(config, undefined, sink);
  const app = buildApp(config, logger, {
    modules: [coreModule, { id: 'probe', tools: [probe, ...(options.tools ?? [])], registerRoutes: async () => {} },
      { id: 'pi', tools: [], registerRoutes: createPiRoutes({
        gateway: {
          stream: async function* () {},
          status: async () => ({ enabled: options.smokeBudgetExhausted !== true }),
        } as never,
        registry,
        auth,
        monthlyCapDkk: 250,
        bridges,
        ...(options.situation ? { situation: options.situation } : {}),
        ...(options.actionReceipts ? { actionReceipts: options.actionReceipts } : {}),
      }) }],
    auth: async (token) => {
      if (token === deployToken) return { kind: 'jarvis-deploy', objectId: config.auth.deployObjectId, tenantId: config.auth.tenantId };
      if (token !== ownerToken) throw new Error('rejected');
      return { objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' };
    },
    toolCallStore: { record: async (call) => {
      if (options.auditDown === true) throw new Error('audit store is down');
      recorded.push({ messageId: call.messageId, tool: call.tool });
    } },
    ...(options.conversationStore ? { conversationStore: options.conversationStore } : {}),
    ...(options.approvalInterpreter ? { approvalInterpreter: options.approvalInterpreter } : {}),
    piAuth: auth,
  });
  apps.push(app);
  let id = 0;
  /** `requestId` replays an earlier JSON-RPC id; without it each request gets the next number. */
  async function rpc(token: string | undefined, method: string, params: Record<string, unknown> = {}, url = '/pi/mcp', requestId?: number | string) {
    const sent = requestId ?? (id += 1);
    const response = await app.inject({
      method: 'POST', url, remoteAddress: '10.0.0.9',
      headers: {
        'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18',
        ...(token ? { authorization: bearer(token) } : {}),
      },
      payload: { jsonrpc: '2.0', id: sent, method, params },
    });
    const body = response.body.includes('data:')
      ? response.body.split('\n').find((line) => line.startsWith('data:'))!.slice(5) : response.body;
    return { status: response.statusCode, json: body ? JSON.parse(body) as Json : undefined };
  }
  const tool = async (name: string, args: Record<string, unknown>, extra: { id?: number | string; meta?: Record<string, unknown> } = {}) => {
    const result = await rpc(`jp.${secret}`, 'tools/call', { name, arguments: args, ...(extra.meta ? { _meta: extra.meta } : {}) }, '/pi/mcp', extra.id);
    const text = result.json?.result?.content?.[0]?.text as string | undefined;
    const body = text?.startsWith('{') ? JSON.parse(text) as Json : undefined;
    return { isError: result.json?.result?.isError === true, body, text, status: result.status, raw: result.json };
  };
  /** The `pi.mcp_tool` lines the door wrote, as exported; `logged` is everything the app wrote. */
  const ledger = () => written.map((line) => JSON.parse(line) as Json).filter((line) => line.msg === 'pi.mcp_tool');
  return { app, registry, rpc, tool, recorded, ledger, logged: () => written.join('') };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
const initialize = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } };
const live = () => new AbortController().signal;

describe('PI MCP server', () => {
  it.each([
    ['read', 'preParsing'], ['action', 'preParsing'], ['read', 'preHandler'], ['action', 'preHandler'],
  ] as const)('closes the inner %s request once if the turn expires in %s', async (effect, phase) => {
    const deadline = new AbortController();
    const execute = vi.fn(async () => ({ done: true }));
    const name = 'probe_pending';
    const { app, registry, tool, recorded } = setup([], {
      tools: [{ ...probe, name, execution: { defaultEffect: effect }, execute }],
    });
    const responses: number[] = [];
    app.addHook('preParsing', async (request, reply, payload) => {
      if (request.url === `/tools/${name}`) {
        reply.raw.on('finish', () => responses.push(reply.statusCode));
        if (phase === 'preParsing') deadline.abort(new DOMException('Turn expired', 'TimeoutError'));
      }
      return payload;
    });
    app.addHook('preHandler', async request => {
      if (request.url === `/tools/${name}` && phase === 'preHandler') deadline.abort();
    });
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: deadline.signal });
    grant.discovered.add(name);
    const result = await tool('call_tool', { turn: grant.turn, name, arguments: { text: 'test' } });
    expect(deadline.signal.aborted).toBe(true);
    expect(result).toMatchObject({ status: 200, isError: true, body: { outcome: 'error' } });
    expect(execute).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(responses).toEqual([408]);
    expect(grant.writeOutcomes).toEqual([{ tool: name, effect, outcome: 'error', changed: false }]);
    expect(grant.receipts).toEqual([]);
  });

  it('checks Stop again when confirmation returns to a queued phone write', async () => {
    const stop = new AbortController();
    const execute = vi.fn(async () => ({ saved: true }));
    const name = 'probe_phone';
    const { app, registry, tool } = setup([], { tools: [{ ...probe, name, execution: { defaultEffect: 'action' }, execute }] });
    const confirm = vi.fn(async () => { stop.abort(); });
    app.phoneSessionStore = { isActive: async () => true } as never;
    app.ownerInteractions = { requestConfirmation: confirm } as never;
    const responses: number[] = [];
    // Exercise the phone wrapper on the same in-process route, with the turn signal supplied by the door.
    app.addHook('preHandler', async (request, reply) => {
      if (request.url !== `/tools/${name}`) return;
      request.headers['x-jarvis-phone-session-id'] = '8';
      reply.raw.on('finish', () => responses.push(reply.statusCode));
    });
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: stop.signal });
    grant.discovered.add(name);
    const result = await tool('call_tool', { turn: grant.turn, name, arguments: { text: 'test' } });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
    expect(responses).toEqual([200]);
    expect(result).toMatchObject({ status: 200, isError: false, body: { outcome: 'refused', result: { refused: 'Turn ended before dispatch' } } });
    expect(grant.writeOutcomes).toEqual([{ tool: name, effect: 'action', outcome: 'refused', changed: false }]);
  });

  it.each(['confirmed', 'uncertain'] as const)('keeps a %s write outcome if Stop follows dispatch', async outcome => {
    const stop = new AbortController();
    const name = 'probe_save';
    const execute = vi.fn(async () => {
      stop.abort();
      if (outcome === 'uncertain') throw new ToolFailure('No acknowledgement.', { outcomeUnknown: true });
      return { saved: true };
    });
    const { registry, tool, recorded } = setup([], { tools: [{
      ...probe, name, execution: { defaultEffect: 'action' }, execute,
      receipt: { intent: () => 'save the note', changed: result => result.saved ? 'I saved the note.' : undefined },
    }] });
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: stop.signal });
    grant.discovered.add(name);
    const result = await tool('call_tool', { turn: grant.turn, name, arguments: { text: 'test' } });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(recorded).toHaveLength(1);
    expect(result.status).toBe(200);
    if (outcome === 'confirmed') {
      expect(result.body).toMatchObject({ outcome: 'ok', result: { saved: true } });
      expect(grant.writeOutcomes).toEqual([{ tool: name, effect: 'action', outcome: 'ok', changed: true }]);
      expect(grant.receipts).toMatchObject([{ action: true, confirmation: 'I saved the note.' }]);
    } else {
      expect(result.body).toMatchObject({ outcome: 'error', result: { outcomeUnknown: true } });
      expect(grant.writeOutcomes).toEqual([{ tool: name, effect: 'action', outcome: 'error', changed: false, outcomeUnknown: true }]);
      expect(grant.receipts).toMatchObject([{ action: true, unresolved: expect.anything() }]);
    }
  });

  it.each([['pc_probe', true], ['probe_pending', false]] as const)(
    'keeps in-flight turn cancellation scoped to screen controls (%s)', async (name, cancelled) => {
      const deadline = new AbortController();
      const execute = vi.fn<JarvisTool['execute']>(async (_input, _request, signal) => {
        deadline.abort();
        return { cancelled: signal.aborted };
      });
      const { registry, tool } = setup([], { tools: [{ ...probe, name, execution: { defaultEffect: 'read' }, execute }] });
      const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: deadline.signal });
      grant.discovered.add(name);
      const result = await tool('call_tool', { turn: grant.turn, name, arguments: { text: 'test' } });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(result.body).toMatchObject({ outcome: 'ok', result: { cancelled } });
    });

  it('discovers the SQL PI note reader in interactive turns and wakes', async () => {
    const area = { list: async () => [], read: async () => null };
    const { registry, tool } = setup([], {
      tools: createPiAreaTools(area as never, config.auth.ownerObjectId),
    });
    const chat = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: live() });
    const wake = registry.open({
      ownerObjectId: config.auth.ownerObjectId, sessionId: '', messageId: '', signal: live(),
      brain: { runId: '00000000-0000-4000-8000-000000000033', sent: [], wrote: [], looked: [] },
    });
    const discovered = async (turn: string, name: string) => {
      const { result } = (await tool('find_tools', { turn, query: name })).body!;
      return [...result.tools, ...result.otherMatches].some((entry: { name: string }) => entry.name === name);
    };

    for (const name of ['pi_notes_list', 'pi_note_read']) {
      expect(await discovered(chat.turn, name)).toBe(true);
      expect(await discovered(wake.turn, name)).toBe(true);
    }
  });

  it('opens only to the static PI credential, and only on its own route', async () => {
    const { rpc, app } = setup();
    expect((await rpc(undefined, 'initialize', initialize)).status).toBe(401);
    expect((await rpc(`jp.${'B'.repeat(43)}`, 'initialize', initialize)).status).toBe(401);
    expect((await rpc(`jp.${secret}`, 'initialize', initialize)).json?.result?.serverInfo?.name).toBe('jarvis');
    const elsewhere = await app.inject({ method: 'GET', url: '/tools', headers: { authorization: bearer(`jp.${secret}`) } });
    expect(elsewhere.statusCode).toBe(403);
  });

  it('keeps the two MCP names available to existing conversations even with weather, calendar and reminders registered', async () => {
    const tools = ['weather', 'calendar_list_events', 'owner_reminders'].map(name => ({ ...probe, name }));
    const { rpc } = setup([], { tools });
    const names = ((await rpc(`jp.${secret}`, 'tools/list')).json?.result?.tools as Array<{ name: string }>).map((tool) => tool.name).sort();
    expect(names).toEqual(['call_tool', 'find_tools']);
  });

  it('accepts direct or discovered web search on live Chat and Voice turns and still checks the wake source', async () => {
    const search = vi.fn(async () => ({ hits: [], credits: 1 }));
    const web = createWebSearchModule({ provider: { search }, store: createMemoryWebSearchStore(), monthlyCreditCap: 10 });
    const { registry, tool } = setup([], { tools: [...web.tools] });
    const base = { ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: live() };
    const activation = { id: randomUUID(), slotKey: null, stateRevision: 0, stateHash: null,
      policyRevision: 'a'.repeat(64), staleSources: 0, disabledSources: [] };
    const call = (turn: string) => tool('call_tool', { turn, name: 'search_web', arguments: { query: 'library hours' } });
    for (const grant of [registry.open(base), registry.open({ ...base, activation: { ...activation, type: 'voice', source: 'voice' } })]) {
      expect((await call(grant.turn)).body?.outcome).toBe('ok');
      const found = await tool('find_tools', { turn: grant.turn, query: 'search_web' });
      expect(found.body?.result.tools[0].name).toBe('search_web');
      expect((await call(grant.turn)).body?.outcome).toBe('ok');
      registry.close(grant.turn);
      expect((await call(grant.turn)).body?.outcome).toBe('refused');
    }
    const wake = registry.open({ ...base, brain: { runId: randomUUID(), sent: [], wrote: [], looked: [] },
      activation: { ...activation, type: 'event', source: 'timer', disabledSources: ['news'] } });
    expect((await call(wake.turn)).body?.outcome).toBe('refused');
    const allowed = registry.open({ ...base, brain: { runId: randomUUID(), sent: [], wrote: [], looked: [] },
      activation: { ...activation, type: 'event', source: 'timer' } });
    const args = { query: 'library hours', news: true, recent: 'week', language: 'en' };
    const result = await tool('call_tool', { turn: allowed.turn, name: 'search_web', arguments: args });
    expect(result.body?.outcome).toBe('ok');
    expect(search).toHaveBeenCalledTimes(5);
    expect(search).toHaveBeenLastCalledWith(expect.objectContaining(args), expect.any(AbortSignal));
  });

  it('meters a hosted Home check’s web lookup over the HTTP door and leaves other turns unmetered', async () => {
    const search = vi.fn(async () => ({ hits: [{ title: 'Guide', url: 'https://example.org/guide', snippet: 'Open now.' }], credits: 1 }));
    const web = createWebSearchModule({ provider: { search }, store: createMemoryWebSearchStore(), monthlyCreditCap: 10 });
    const { registry, tool } = setup([], { tools: [...web.tools] });
    const seen: unknown[] = [];
    let allow = true;
    const found = vi.fn();
    const hold = vi.fn(async (worst: number) => allow ? {
      sent: () => seen.push('sent'), charged: (dkk: number) => seen.push(dkk), finished: () => seen.push('finished'),
    } : (seen.push(['refused', worst]), undefined));
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '', messageId: '', signal: live(),
      brain: { runId: randomUUID(), sent: [], wrote: [], looked: [], home: { hold, found } } });
    const call = (query: string) => tool('call_tool', { turn: grant.turn, name: 'search_web', arguments: { query } });
    expect((await call('library hours')).body?.outcome).toBe('ok');
    expect(hold).toHaveBeenCalledWith(paidLookupWorstCaseDkk.search_web);
    expect(seen).toEqual(['sent', webSearchCreditDkk, 'finished']);
    expect(found).toHaveBeenCalledWith('search_web', expect.objectContaining({ results: [expect.objectContaining({
      evidence: expect.objectContaining({ ref: expect.stringMatching(/^web-source:/u) }) })] }));
    // Private terms are refused before anything is sent, so the hold is only released.
    seen.length = 0;
    expect((await call('mail from a@example.org')).body?.outcome).toBe('refused');
    expect(seen).toEqual(['finished']);
    allow = false;
    seen.length = 0;
    expect((await call('library hours')).body?.result.refused).toContain('cannot cover another web or X lookup');
    expect(seen).toEqual([['refused', paidLookupWorstCaseDkk.search_web]]);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('lets a grocery turn edit the shared list while a Home check only reads it, without reaching the iPhone', async () => {
    const { store } = createMemoryGroceryStore(config.auth.ownerObjectId);
    // Synced long ago, so an ordinary read wakes the phone for a fresh copy.
    await store.apply(record => linkGroceryList(record, { linkId: randomUUID(), previousLinkId: null, name: 'Groceries',
      items: [{ id: randomUUID(), title: 'Milk', completed: false, revision: 'r0' }] }, groceryKeyHash('fixture'), '2026-01-01T00:00:00.000Z'));
    const wake = vi.fn();
    const { registry, tool } = setup([], { tools: [createGroceryTool(store, wake)] });
    const open = (extra: object) => registry.open({
      ownerObjectId: config.auth.ownerObjectId, sessionId: '', messageId: '', signal: live(), ...extra });
    const home = open({ brain: { runId: randomUUID(), sent: [], wrote: [], looked: [], home: { hold: vi.fn(), found: vi.fn() } } });
    const chat = open({ sessionId: '7', messageId: '41' });
    const grocery = async (turn: string, args: object) =>
      (await tool('call_tool', { turn, name: 'grocery_list', arguments: args })).body;
    for (const grant of [home, chat]) await tool('find_tools', { turn: grant.turn, query: 'grocery_list' });

    expect((await grocery(home.turn, { operation: 'add', titles: ['Eggs'] }))?.result.refused).toContain('A Home check only reads');
    expect(await grocery(home.turn, { operation: 'read' })).toMatchObject({ outcome: 'ok', result: { items: [{ title: 'Milk' }] } });
    expect((await store.read()).changes).toEqual([]);
    expect(wake).not.toHaveBeenCalled();

    expect((await grocery(chat.turn, { operation: 'read' }))?.outcome).toBe('ok');
    expect(wake).toHaveBeenCalledTimes(1);
    expect(await grocery(chat.turn, { operation: 'add', titles: ['Eggs'] })).toMatchObject({ outcome: 'ok', result: { queued: true } });
    expect((await store.read()).changes).toMatchObject([{ kind: 'add', title: 'Eggs', status: 'pending' }]);
    expect(wake).toHaveBeenCalledTimes(2);
  });

  it('calls calendar through the existing door with a discovered tool and a live turn', async () => {
    const calendar: JarvisTool = { ...probe, name: 'calendar_list_events', execution: { defaultEffect: 'read' } };
    const { registry, tool, recorded, ledger } = setup([], { tools: [calendar] });
    const grant = registry.open({
      ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: live(),
      activation: {
        id: '00000000-0000-4000-8000-000000000001', type: 'voice', source: 'voice', slotKey: null,
        stateRevision: 0, stateHash: null, policyRevision: 'a'.repeat(64), staleSources: 0, disabledSources: [],
      },
    });
    const args = { text: 'hej' };
    const payload = { name: calendar.name, arguments: args };
    const missing = await tool('call_tool', payload);
    expect(missing.isError).toBe(true);
    expect(recorded).toEqual([]);
    const forged = await tool('call_tool', { ...payload, turn: `jt-${'a'.repeat(22)}` });
    expect(forged.body).toMatchObject({ outcome: 'refused' });
    const request = { ...payload, turn: grant.turn };
    expect((await tool('call_tool', request)).body).toMatchObject({ outcome: 'refused' });
    const found = await tool('find_tools', { turn: grant.turn, query: calendar.name });
    expect(found.body?.result.tools[0].name).toBe(calendar.name);
    expect((await tool('call_tool', request)).body).toMatchObject({
      tool: calendar.name, outcome: 'ok', result: { echoed: 'hej', messageId: '42', asAgent: true },
    });
    registry.close(grant.turn);
    const closed = await tool('call_tool', request);
    expect(closed.body).toMatchObject({ outcome: 'refused' });
    expect(recorded).toEqual([{ messageId: '42', tool: calendar.name }]);
    expect(ledger().map(({ tool, outcome, channel, provider }) => [tool, outcome, channel, provider])).toEqual([
      [calendar.name, 'refused', undefined, 'local'],
      [calendar.name, 'refused', 'voice', 'local'],
      ['find_tools', 'ok', 'voice', 'local'],
      [calendar.name, 'ok', 'voice', 'local'],
      [calendar.name, 'refused', undefined, 'local'],
    ]);
  });

  it('saves CarPlay visuals in Chat, including after disconnect, and confirms only a successful save', async () => {
    const repoSearch: JarvisTool = {
      ...probe, name: 'repo_search',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
      execute: async () => ({ repository: 'owner/test', results: [{ path: 'example.ts', line: 1, snippet: 'const x = 1;' }] }),
    };
    const { app, registry, tool } = setup([], { tools: [repoSearch] });
    const owner = config.auth.ownerObjectId;
    const grant = registry.open({ ownerObjectId: owner, sessionId: '7', messageId: '42', signal: live(),
      activation: { id: '00000000-0000-4000-8000-000000000001', type: 'voice', source: 'carplay', slotKey: null,
        stateRevision: 0, stateHash: null, policyRevision: 'a'.repeat(64), staleSources: 0, disabledSources: [] } });
    const saveVoiceWindow = vi.fn<NonNullable<ConversationStore['saveVoiceWindow']>>().mockResolvedValue(true);
    Object.defineProperty(app, 'conversationStore', { configurable: true, value: { saveVoiceWindow } });
    const broker = app.workspaceCommands;
    const phoneSend = vi.fn(() => true);
    const phone = broker.connect(owner, phoneSend);
    const desktopSend = vi.fn(() => true);
    const desktop = broker.connect(owner, (event, data) => {
      if (event === 'workspace-command') {
        desktopSend();
        queueMicrotask(() => broker.acknowledge(owner, desktop.sessionId, data.command.commandId, true));
      }
      return true;
    });
    const snapshot = { windows: [], contextPanelOpen: false };
    broker.updateSnapshot(owner, phone.sessionId, { ...snapshot, device: { kind: 'phone' } });
    broker.updateSnapshot(owner, desktop.sessionId, { ...snapshot, device: { kind: 'desktop' } });
    await tool('find_tools', { turn: grant.turn, query: 'workspace_command' });
    const create = (commandId: string, target: 'active' | 'all' = 'active') => tool('call_tool', { turn: grant.turn, name: 'workspace_command', arguments: {
      commandId, operation: 'create', target, viewId: 'weather', view: {
        version: 1, title: 'Forecast', renderer: 'chart', source: { id: 'now', status: 'complete' },
        data: { kind: 'bar', series: [{ name: 'Rain chance (%)', points: [{ x: '12:00', y: 80 }] }] },
      },
    } });
    saveVoiceWindow.mockResolvedValueOnce(false);
    expect((await create('weather-1')).body).toMatchObject({ outcome: 'error' });
    expect((await create('weather-2')).body).toMatchObject({
      outcome: 'ok', result: { type: 'generated-view', confirmation: 'Visual saved in Chat.' },
    });
    expect(phoneSend).not.toHaveBeenCalled();
    expect(desktopSend).not.toHaveBeenCalled();
    expect((await create('broadcast', 'all')).body).toMatchObject({ outcome: 'ok', result: {
      confirmation: 'Visual saved in Chat. A desktop workspace also confirmed display.',
    } });
    expect(desktopSend).toHaveBeenCalledTimes(1);
    expect(phoneSend).not.toHaveBeenCalled();
    desktop.close();
    expect((await create('without-desktop', 'all')).body).toMatchObject({ outcome: 'ok', result: {
      confirmation: 'Visual saved in Chat. Display on a desktop was not confirmed.',
    } });
    expect(phoneSend).not.toHaveBeenCalled();
    phone.close();
    expect((await create('weather-3')).body).toMatchObject({ outcome: 'ok' });
    expect(saveVoiceWindow).toHaveBeenCalledTimes(5);
    const [ownerId, turnId, key, block] = vi.mocked(saveVoiceWindow).mock.calls.at(-1)!;
    expect([ownerId, turnId, block]).toMatchObject([owner, '42', { type: 'voice-window', data: { view: { title: 'Forecast' } } }]);
    expect(key).toBe(vi.mocked(saveVoiceWindow).mock.calls[1]?.[2]);
    await tool('find_tools', { turn: grant.turn, query: 'repo_search' });
    const automatic = await tool('call_tool', { turn: grant.turn, name: 'repo_search', arguments: { query: 'example' } });
    expect(automatic.body).toMatchObject({ outcome: 'ok' });
    await vi.waitFor(() => expect(saveVoiceWindow).toHaveBeenCalledTimes(6));
    expect(saveVoiceWindow.mock.calls[5]![2]).not.toBe(key);
  });

  it('shows "the weather for today" on the phone as an hourly chart of the weather result, and refuses prose with nothing shown', async () => {
    // The weather tool's data-only answer (report false, hourly true), with one missing hour as the provider reports it.
    const hourly = {
      times: ['2026-12-13T08:00', '2026-12-13T09:00', '2026-12-13T10:00', '2026-12-13T11:00'],
      temperatureC: [2.4, 3.1, null, 4.6],
      precipitationProbabilityPercent: [10, 20, 35, null],
    };
    const weather: JarvisTool = {
      name: 'weather', description: 'Weather forecast fixture. Keyword: weather.',
      inputSchema: { type: 'object', properties: { report: { type: 'boolean' }, hourly: { type: 'boolean' } }, additionalProperties: false },
      execute: async () => ({ location: { name: 'Copenhagen' }, hourly, confirmation: 'Forecast returned. No workspace report was opened.' }),
    };
    const { app, registry, tool } = setup([], { tools: [weather] });
    const documents = new InMemoryHtmlArtifacts();
    Object.defineProperty(app, 'workspaceHtmlArtifacts', { configurable: true, value: documents });
    const owner = config.auth.ownerObjectId;
    const grant = registry.open({ ownerObjectId: owner, sessionId: '7', messageId: '42', signal: live(),
      activation: { id: '00000000-0000-4000-8000-000000000003', type: 'voice', source: 'voice', slotKey: null,
        stateRevision: 0, stateHash: null, policyRevision: 'a'.repeat(64), staleSources: 0, disabledSources: [] } });
    const saveVoiceWindow = vi.fn<NonNullable<ConversationStore['saveVoiceWindow']>>().mockResolvedValue(true);
    Object.defineProperty(app, 'conversationStore', { configurable: true, value: { saveVoiceWindow } });
    const broker = app.workspaceCommands;
    const shown: unknown[] = [];
    const phone = broker.connect(owner, (event, data) => {
      if (event === 'workspace-command') {
        shown.push(data.command);
        queueMicrotask(() => broker.acknowledge(owner, phone.sessionId, data.command.commandId, true));
      }
      return true;
    });
    broker.updateSnapshot(owner, phone.sessionId, { windows: [], contextPanelOpen: false, device: { kind: 'phone' } });

    await tool('find_tools', { turn: grant.turn, query: 'weather' });
    const forecast = await tool('call_tool', { turn: grant.turn, name: 'weather', arguments: { report: false, hourly: true } });
    expect(forecast.body).toMatchObject({ outcome: 'ok', result: { hourly } });
    await tool('find_tools', { turn: grant.turn, query: 'workspace_command' });
    const show = (commandId: string, view: Record<string, unknown>) => tool('call_tool', { turn: grant.turn, name: 'workspace_command',
      arguments: { commandId, operation: 'create', viewId: 'weather-today', view: { version: 1, source: { id: 'now', status: 'complete' }, ...view } } });

    // The failed test: the forecast written as paragraphs in a window. Nothing reaches the phone or Chat, and PI is told to say it.
    const prose = await show('weather-prose', { title: 'Weather today', renderer: 'text',
      data: { format: 'plain', content: 'Today starts cold at about two degrees and warms to nearly five by late morning.' } });
    expect(prose.body).toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining('Nothing was shown') } });
    expect(prose.body?.result.refused).toContain('do not say anything is on screen');
    // The same summary as "label: value" lines is still a text panel, however structured it looks on a phone.
    const summary = await show('weather-summary', { title: 'Weather today', renderer: 'text',
      data: { format: 'plain', content: 'Conditions: Cloudy\nHigh: 4.6°C\nLow: 2.4°C\nRain: 35%' } });
    expect(summary.body).toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining('final for these words') } });
    expect(summary.body?.result.refused).toContain('Do not retry them in another view');
    // Updating the window or opening a context panel with the same words is refused the same way.
    const textView = { version: 1, title: 'Weather today', renderer: 'text', source: { id: 'now', status: 'complete' },
      data: { format: 'plain', content: 'Cloudy, about four degrees.' } };
    for (const args of [
      { commandId: 'weather-update', operation: 'update', viewId: 'weather-today', view: textView },
      { commandId: 'weather-panel', operation: 'context-panel', action: 'open', view: textView },
    ]) {
      expect((await tool('call_tool', { turn: grant.turn, name: 'workspace_command', arguments: args })).body)
        .toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining('Nothing was shown') } });
    }
    expect(shown).toEqual([]);
    expect(saveVoiceWindow).not.toHaveBeenCalled();

    // Send all four slots, including the missing reading. A numeric-only line would connect 09:00 to 11:00.
    const temperatures = hourly.times.map((time, index) => ({ x: time.slice(11), y: hourly.temperatureC[index] }));
    const chart = await show('weather-chart', { title: 'Copenhagen today', renderer: 'chart',
      data: { kind: 'line', series: [{ name: 'Temperature (°C)', points: temperatures }] } });
    expect(chart.body).toMatchObject({ outcome: 'ok', result: { type: 'generated-view', view: { renderer: 'html-app' } } });
    const displayed = chart.body?.result.view;
    expect(shown).toMatchObject([{ operation: 'create', viewId: 'weather-today', view: displayed }]);
    expect(saveVoiceWindow).toHaveBeenCalledTimes(1);
    expect(saveVoiceWindow.mock.calls[0]![3]).toMatchObject({ artifactVersion: 1, data: { view: displayed } });
    const { html } = await documents.readVersion(displayed.data.artifactId, owner, live(), 1);
    expect(html).toContain('10:00</th><td>Missing</tr>');
    expect(html.match(/class="line" d="([^"]+)"/u)?.[1]?.match(/M/gu)).toHaveLength(1);
    expect(html).toContain('class="dots"');
    phone.close();
  });

  it('refuses a live forecast to a background turn even if weather is enabled', async () => {
    const { registry, tool, recorded } = setup([], { tools: [{ ...probe, name: 'weather' }] });
    const grant = registry.open({
      ownerObjectId: config.auth.ownerObjectId, sessionId: '', messageId: '', signal: live(),
      brain: { runId: '00000000-0000-4000-8000-000000000002', sent: [], wrote: [], looked: [] },
    });
    const result = await tool('call_tool', { turn: grant.turn, name: 'weather', arguments: { text: 'forecast' } });
    expect(result.body).toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining('stored') } });
    expect(recorded).toEqual([]);
  });

  it.each([
    ['calendar_list_events', 'calendar'], ['watch_list', 'notes'], ['watch_look', 'notes'],
    ['watch_create', 'notes'], ['watch_update', 'notes'], ['watch_stop', 'notes'],
  ] as const)('does not let a wake bypass a disabled source by naming %s', async (name, source) => {
    const target: JarvisTool = { ...probe, name, execution: { defaultEffect: 'read' } };
    const { registry, tool, recorded } = setup([], { tools: [target] });
    const grant = registry.open({
      ownerObjectId: config.auth.ownerObjectId, sessionId: '', messageId: '', signal: live(),
      brain: { runId: '00000000-0000-4000-8000-000000000002', sent: [], wrote: [], looked: [] },
      activation: {
        id: '00000000-0000-4000-8000-000000000002', type: 'event', source: 'timer', slotKey: null,
        stateRevision: 0, stateHash: null, policyRevision: 'a'.repeat(64), staleSources: 0, disabledSources: [source],
      },
    });
    const result = await tool('call_tool', { turn: grant.turn, name, arguments: { text: 'hej' } });
    expect(result.body).toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining('disabled') } });
    expect(grant.results).toEqual([{ tool: name, outcome: 'refused' }]);
    expect(recorded).toEqual([]);
  });

  it('runs a looked-up tool through the normal route, attributed to the stored owner message and never to the model', async () => {
    const { registry, tool, recorded } = setup();
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: live() });
    const found = await tool('find_tools', { turn: grant.turn, query: 'probe echo' });
    expect(found.body?.result.tools.map((entry: { name: string }) => entry.name)).toContain('probe_echo');
    const called = await tool('call_tool', { turn: grant.turn, name: 'probe_echo', arguments: { text: 'hej' } });
    expect(called.isError).toBe(false);
    expect(called.body).toMatchObject({ tool: 'probe_echo', outcome: 'ok', result: { echoed: 'hej', messageId: '42', asAgent: true } });
    expect(recorded).toEqual([{ messageId: '42', tool: 'probe_echo' }]);
    expect(grant.results).toEqual([{ tool: 'probe_echo', outcome: 'ok' }]);
    // Smuggling an identity through the arguments is refused by the tool's own schema, as for any caller.
    const smuggled = await tool('call_tool', { turn: grant.turn, name: 'probe_echo', arguments: { text: 'x', messageId: '99' } });
    expect(smuggled.body?.outcome).toBe('refused');
    expect(grant.results.at(-1)).toEqual({ tool: 'probe_echo', outcome: 'refused' });
    expect(recorded).toHaveLength(1);
  });

  it('labels the tool activity of a spoken turn voice and that of a typed turn chat', async () => {
    const { app, registry, tool } = setup();
    const activity: Array<{ type: string; source: unknown; messageId: unknown }> = [];
    app.jarvisActivityHub.subscribe((event) => {
      if ('toolName' in event && event.toolName === 'probe_echo') activity.push({ type: event.type, source: event.source, messageId: event.messageId });
    });
    const activation = (type: 'chat' | 'voice') => ({
      id: '00000000-0000-4000-8000-000000000001', type, source: type, slotKey: null, stateRevision: 0, stateHash: null,
      policyRevision: 'a'.repeat(64), staleSources: 0, disabledSources: [],
    });
    for (const [messageId, type] of [['42', 'chat'], ['43', 'voice']] as const) {
      const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId, signal: live(), activation: activation(type) });
      await tool('find_tools', { turn: grant.turn, query: 'probe echo' });
      await tool('call_tool', { turn: grant.turn, name: 'probe_echo', arguments: { text: 'hej' } });
    }
    expect(activity).toEqual([
      { type: 'tool-call-started', source: 'chat', messageId: '42' }, { type: 'tool-call-finished', source: 'chat', messageId: '42' },
      { type: 'tool-call-started', source: 'voice', messageId: '43' }, { type: 'tool-call-finished', source: 'voice', messageId: '43' },
    ]);
  });

  it('counts a tool request when it enters the server, before the tool has returned', async () => {
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const slow: JarvisTool = {
      name: 'probe_slow', description: 'A slow probe. Keyword: slowprobe.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => { entered(); await new Promise<void>((resolve) => { release = resolve; }); return { ok: true }; },
    };
    const { registry, tool } = setup([], { tools: [slow] });
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: live() });
    // What the voice orb is told: each request while it runs, paired by an opaque id.
    const runs: Array<[string, string]> = [];
    grant.onToolRun = (state, id) => runs.push([state, id]);
    expect(grant.requests.count).toBe(0);
    await tool('find_tools', { turn: grant.turn, query: 'slowprobe' });
    expect(grant.requests.count).toBe(1);
    const pending = tool('call_tool', { turn: grant.turn, name: 'probe_slow', arguments: {} });
    await started;
    expect(grant.requests).toEqual({ count: 2, completed: 1 });
    expect(grant.results).toEqual([]);
    expect(runs.map(([state]) => state)).toEqual(['started', 'finished', 'started']);
    release();
    await pending;
    expect(grant.requests.completed).toBe(2);
    expect(grant.results).toEqual([{ tool: 'probe_slow', outcome: 'ok' }]);
    // A refused call is real work that ended too.
    await tool('call_tool', { turn: grant.turn, name: 'never_looked_up', arguments: {} });
    expect(runs.map(([state]) => state)).toEqual(['started', 'finished', 'started', 'finished', 'started', 'finished']);
    expect(runs[2]![1]).toBe(runs[3]![1]);
    expect(new Set(runs.map(([, id]) => id)).size).toBe(3);
  });

  it('says a remote server is still loading, or could not be reached, instead of leaving the model to call it not attached', async () => {
    let status: ReturnType<RemoteMcpBridge['status']> = { state: 'starting' };
    const azure: RemoteMcpBridge = { prefix: 'az_', label: 'Azure', status: () => status, warm: () => {}, tools: async () => [], call: async () => ({ outcome: 'ok', result: {} }) };
    const { registry, tool } = setup([azure]);
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: live() });
    const loading = await tool('find_tools', { turn: grant.turn, query: 'azure resource group' });
    expect(loading.body?.result.note).toMatch(/Azure tools are still loading.*attached, just not loaded yet/u);
    expect(grant.azure.catalogue).toBe('starting');
    status = { state: 'unreachable', reason: 'no answer within 200 seconds' };
    const down = await tool('find_tools', { turn: grant.turn, query: 'azure resource group' });
    expect(down.body?.result.note).toMatch(/Azure could not be reached \(no answer within 200 seconds\)/u);
    expect(grant.azure.catalogue).toBe('unreachable');
    status = { state: 'ready' };
    const ready = await tool('find_tools', { turn: grant.turn, query: 'azure resource group' });
    expect(ready.body?.result.note).toBeUndefined();
    expect(grant.azure.catalogue).toBe('empty');
    const undiscovered = await tool('call_tool', { turn: grant.turn, name: 'az_group_resource_list', arguments: {} });
    expect(undiscovered.body?.outcome).toBe('refused');
    expect(grant.azure).toMatchObject({ attempts: 1, undiscoveredRefusals: 1 });
    expect(grant.results).toEqual([]);
  });

  it('searches local tools without touching a stalled GitHub or Azure bridge', async () => {
    const stalled = (prefix: string, label: string): RemoteMcpBridge => ({
      prefix, label, status: () => ({ state: 'idle' }), warm: vi.fn(),
      tools: vi.fn(() => new Promise<never>(() => {})), call: async () => ({ outcome: 'ok', result: {} }),
    });
    const github = stalled('gh_', 'GitHub');
    const azure = stalled('az_', 'Azure');
    const { registry, tool } = setup([github, azure]);
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: live() });
    const found = await tool('find_tools', { turn: grant.turn, query: 'probe echo' });
    expect(found.body?.result.tools.map((entry: { name: string }) => entry.name)).toContain('probe_echo');
    expect(github.tools).not.toHaveBeenCalled();
    expect(azure.tools).not.toHaveBeenCalled();
    const nothing = await tool('find_tools', { turn: grant.turn, query: 'zzzz qqqq' });
    expect(nothing.body?.result.note).toMatch(/GitHub and Azure tools load only when the search names them/u);
  });

  it.each([
    ['github-issues', 'gh_'], ['pull-request', 'gh_'], ['pullrequest', 'gh_'], ['PR list', 'gh_'], ['my PRs', 'gh_'],
    ['list commits', 'gh_'], ['commits in jarvis', 'gh_'], ['åbne pull requests', 'gh_'],
    ['azure-resources', 'az_'], ['container-app', 'az_'], ['resource-group list', 'az_'], ['ressourcegruppe', 'az_'],
  ])('wakes the bridge a query like "%s" names, even when a local tool also matches', async (query, prefix) => {
    const make = (p: string, label: string): RemoteMcpBridge => ({
      prefix: p, label, status: () => ({ state: 'ready' }), warm: vi.fn(), tools: vi.fn(async () => []),
      call: async () => ({ outcome: 'ok', result: {} }),
    });
    const github = make('gh_', 'GitHub');
    const azure = make('az_', 'Azure');
    const { registry, tool } = setup([github, azure], { tools: [{ ...probe, name: 'probe_list', description: 'List things. Keyword: list.' }] });
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: live() });
    await tool('find_tools', { turn: grant.turn, query: `${query} list` });
    expect(github.tools).toHaveBeenCalledTimes(prefix === 'gh_' ? 1 : 0);
    expect(azure.tools).toHaveBeenCalledTimes(prefix === 'az_' ? 1 : 0);
  });

  it.each(['what is on my calendar list', 'remind me in 5 minutes list', 'hvad er i min kalender', 'påmind mig om fem minutter'])(
    'does not wake any bridge for the local query "%s"', async (query) => {
      const make = (p: string, label: string): RemoteMcpBridge => ({
        prefix: p, label, status: () => ({ state: 'idle' }), warm: vi.fn(), tools: vi.fn(async () => []),
        call: async () => ({ outcome: 'ok', result: {} }),
      });
      const github = make('gh_', 'GitHub');
      const azure = make('az_', 'Azure');
      const { registry, tool } = setup([github, azure]);
      const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: live() });
      await tool('find_tools', { turn: grant.turn, query });
      expect(github.tools).not.toHaveBeenCalled();
      expect(azure.tools).not.toHaveBeenCalled();
    });

  it('returns a local repository reader while the named GitHub catalogue is blocked', async () => {
    let finish!: (response: Response) => void;
    const blocked = new Promise<Response>(resolve => { finish = resolve; });
    const github = createRemoteMcpBridge({ prefix: 'gh_', label: 'GitHub', url: 'https://fixture.invalid/mcp',
      token: async () => 'test', fetch: async () => blocked, searchWaitMs: 100 });
    const tools = vi.spyOn(github, 'tools');
    const { registry, tool } = setup([github], { tools: repositoryTools.filter(tool => tool.name === 'repo_read') });
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: live() });
    const found = await tool('find_tools', { turn: grant.turn, query: 'read this GitHub repository file' });
    expect(found.body?.result.tools.map((match: Json) => match.name)).toContain('repo_read');
    expect(found.body?.result.note).toContain('GitHub tools are still loading');
    expect(tools).toHaveBeenCalledWith(expect.any(AbortSignal), 0);
    finish(new Response(null, { status: 503 }));
    await tool('find_tools', { turn: grant.turn, query: 'gh_get_file_contents read file' });
    expect(tools).toHaveBeenLastCalledWith(expect.any(AbortSignal), undefined);
  });

  it('gives a provider the search names one bounded wait and then says to keep going and try again shortly', async () => {
    let state: ReturnType<RemoteMcpBridge['status']> = { state: 'idle' };
    const tools = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      state = { state: 'starting' };
      return [];
    });
    const azure: RemoteMcpBridge = { prefix: 'az_', label: 'Azure', status: () => state, warm: vi.fn(), tools, call: async () => ({ outcome: 'ok', result: {} }) };
    const { registry, tool } = setup([azure]);
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: live() });
    const found = await tool('find_tools', { turn: grant.turn, query: 'ressourcer i azure' });
    expect(tools).toHaveBeenCalledTimes(1);
    expect(found.body?.result.note).toMatch(/Azure tools are still loading.*Keep going.*search again shortly/u);
    expect(grant.azure.catalogue).toBe('starting');
  });

  it('can call a tool that was only listed in otherMatches, by its exact name, without another search', async () => {
    const zebras: JarvisTool[] = Array.from({ length: 6 }, (_, index) => ({
      name: `zebra_tool_${index}`, description: 'Zebra keyword tool.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => ({ ran: index }),
    }));
    const { registry, tool } = setup([], { tools: zebras });
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: live() });
    const found = await tool('find_tools', { turn: grant.turn, query: 'zebra' });
    expect(found.body?.result.tools).toHaveLength(3);
    const others = found.body?.result.otherMatches.map((entry: { name: string }) => entry.name) as string[];
    expect(others).toEqual(['zebra_tool_3', 'zebra_tool_4', 'zebra_tool_5']);
    const called = await tool('call_tool', { turn: grant.turn, name: 'zebra_tool_5', arguments: {} });
    expect(called.body).toMatchObject({ tool: 'zebra_tool_5', outcome: 'ok', result: { ran: 5 } });
    // Only names that a search showed are callable.
    const unseen = await tool('call_tool', { turn: grant.turn, name: 'probe_echo', arguments: { text: 'x' } });
    expect(unseen.body).toMatchObject({ outcome: 'refused' });
  });

  it('reads the changed Gmail thread and primary calendar event through the regular background tool door', async () => {
    let lists = 0;
    const google = { request: async (_api: string, path: string) => {
      if (path.startsWith('/users/me/threads/thread-1?')) return { messages: [{ id: 'm1' }] };
      if (path === '/users/me/messages/m1?format=full') return { internalDate: '1750000000000',
        payload: { headers: [], mimeType: 'text/plain', body: { data: Buffer.from('The room moved to 4B.').toString('base64url') } } };
      if (path.startsWith('/users/me/calendarList?')) {
        lists++;
        return { items: [{ id: 'fixture.owner@gmail.com', primary: true, accessRole: 'owner' }] };
      }
      if (path.startsWith('/calendars/primary/events?')) return { items: [] };
      if (path === '/calendars/primary/events/evt') return { id: 'evt', status: 'cancelled' };
      throw new Error('Unexpected Google read');
    } };
    const longNote = { path: 'Loose Ends.md', sha: 'a'.repeat(40), content: 'x'.repeat(24_100) };
    const vaultRead: JarvisTool = {
      name: 'vault_read', description: 'Read one Vault note. Keyword: note.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
      execution: { defaultEffect: 'read' }, execute: async () => longNote,
    };
    const tools = [...createGoogleModule(google, { timeZone: 'Europe/Copenhagen' }).tools
      .filter(t => t.name === 'mail_search' || t.name === 'calendar_list_events'), vaultRead];
    const { registry, tool } = setup([], { tools });
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '', messageId: '', signal: live(),
      brain: { runId: '00000000-0000-4000-8000-000000000001', sent: [], wrote: [], looked: [] },
      activation: { id: '00000000-0000-4000-8000-000000000001', type: 'event', source: 'timer', slotKey: null,
        stateRevision: 0, stateHash: null, policyRevision: 'a'.repeat(64), staleSources: 0, disabledSources: [] } });
    for (const [name, args, expected] of [
      ['mail_search', { threadId: 'thread-1' }, { messages: [{ id: 'm1', body: 'The room moved to 4B.' }] }],
      ['calendar_list_events', { start: '2026-11-17', end: '2026-11-18' }, { events: [] }],
      ['calendar_list_events', { eventId: 'evt' }, { event: { id: 'evt', status: 'cancelled' } }],
    ] as const) {
      await tool('find_tools', { turn: grant.turn, query: name });
      const read = await tool('call_tool', { turn: grant.turn, name, arguments: args });
      expect(read.body).toMatchObject({ outcome: 'ok', result: expected });
    }
    expect(lists).toBe(1);
    await tool('find_tools', { turn: grant.turn, query: 'vault_read' });
    const noteRead = await tool('call_tool', { turn: grant.turn, name: 'vault_read', arguments: { path: longNote.path } });
    expect(noteRead.body).toMatchObject({ outcome: 'ok', result: {
      truncated: true, evidence: { source: 'notes', ref: expect.stringMatching(/^vault-revision:/u) },
    } });
    expect(grant.brain?.evidence).toMatchObject([
      { source: 'mail', ref: 'gmail-message:m1', origin: 'direct' },
      { source: 'calendar', ref: 'calendar-event:evt', origin: 'direct' },
      { source: 'notes', ref: expect.stringMatching(/^vault-revision:/u), origin: 'direct' },
    ]);
  }, 30_000);

  it('hides and refuses automatic mail tools when Mail is disabled', async () => {
    const mail: JarvisTool = {
      name: 'mail_search',
      description: 'Search owner mail. Keyword: inbox.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execution: { defaultEffect: 'read' },
      execute: async () => ({ found: 1 }),
    };
    const situation = {
      async read() {
        return {
          state: null, revision: 0, hash: null, policyRevision: 'a'.repeat(64),
          staleSources: [], missingSources: [], disabledSources: ['mail'], freshSources: [],
          asOf: null, updatedAt: null, lastActivation: null,
        };
      },
    } as PiSituationService;
    const { registry, tool } = setup([], { tools: [mail], situation });
    const grant = registry.open({
      ownerObjectId: config.auth.ownerObjectId, sessionId: '', messageId: '',
      brain: { runId: '00000000-0000-4000-8000-000000000001', sent: [], wrote: [], looked: [] },
      signal: live(),
      activation: {
        id: '00000000-0000-4000-8000-000000000001', type: 'event', source: 'timer', slotKey: null,
        stateRevision: 0, stateHash: null, policyRevision: 'a'.repeat(64), staleSources: 0, disabledSources: ['mail'],
      },
    });
    const found = await tool('find_tools', { turn: grant.turn, query: 'mail inbox' });
    expect(found.body?.result.tools.map((entry: { name: string }) => entry.name)).not.toContain('mail_search');
    grant.discovered.add('mail_search');
    const called = await tool('call_tool', { turn: grant.turn, name: 'mail_search', arguments: {} });
    expect(called.body).toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining('disabled') } });
  });

  it('uses the selected Health source rather than allowing Nutrition through Health', async () => {
    const health: JarvisTool = {
      name: 'health_show',
      description: 'Show retained health and nutrition records.',
      inputSchema: { type: 'object', properties: { source: { type: 'string' } }, additionalProperties: false },
      execution: { defaultEffect: 'read' },
      execute: async () => ({ shown: true }),
    };
    const situation = {
      async read() {
        return {
          state: null, revision: 0, hash: null, policyRevision: 'a'.repeat(64),
          staleSources: [], missingSources: [], disabledSources: ['nutrition'], freshSources: ['health'],
          asOf: null, updatedAt: null, lastActivation: null,
        };
      },
    } as PiSituationService;
    const { registry, tool } = setup([], { tools: [health], situation });
    const grant = registry.open({
      ownerObjectId: config.auth.ownerObjectId, sessionId: '', messageId: '',
      brain: { runId: '00000000-0000-4000-8000-000000000002', sent: [], wrote: [], looked: [] },
      signal: live(),
      activation: {
        id: '00000000-0000-4000-8000-000000000002', type: 'event', source: 'timer', slotKey: null,
        stateRevision: 0, stateHash: null, policyRevision: 'a'.repeat(64), staleSources: 0,
        disabledSources: ['nutrition'],
      },
    });
    await tool('find_tools', { turn: grant.turn, query: 'health nutrition show' });
    const blocked = await tool('call_tool', {
      turn: grant.turn,
      name: 'health_show',
      arguments: { source: 'daily.nutrition.meals' },
    });
    expect(blocked.body).toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining('disabled') } });
  });

  it('routes vault_search kind "tasks" through the todos source switch rather than notes (#2584)', async () => {
    const vaultSearch: JarvisTool = {
      name: 'vault_search',
      description: 'Search Vault notes or open tasks.',
      inputSchema: {
        type: 'object',
        properties: { kind: { type: 'string' }, state: { type: 'string' }, query: { type: 'string' } },
        additionalProperties: false,
      },
      execution: { defaultEffect: 'read' },
      execute: async () => ({ items: [{ path: 'Personal/Tasks.md', line: 5, text: 'Book dentist checkup', version: 'v1', done: false }] }),
    };
    const makeSituation = (disabledSources: string[]) => ({
      async read() {
        return {
          state: null, revision: 0, hash: null, policyRevision: 'a'.repeat(64),
          staleSources: [], missingSources: [], disabledSources, freshSources: [],
          asOf: null, updatedAt: null, lastActivation: null,
        };
      },
    } as PiSituationService);

    // Notes disabled, todos enabled -> vault_search(kind: "tasks") is allowed, note search is refused.
    const allowedSetup = setup([], { tools: [vaultSearch], situation: makeSituation(['notes']) });
    const allowGrant = allowedSetup.registry.open({
      ownerObjectId: config.auth.ownerObjectId, sessionId: '', messageId: '',
      brain: { runId: '00000000-0000-4000-8000-000000000010', sent: [], wrote: [], looked: [] },
      signal: live(),
      activation: {
        id: '00000000-0000-4000-8000-000000000010', type: 'event', source: 'timer', slotKey: null,
        stateRevision: 0, stateHash: null, policyRevision: 'a'.repeat(64), staleSources: 0,
        disabledSources: ['notes'],
      },
    });
    allowGrant.discovered.add('vault_search');
    const taskAllowed = await allowedSetup.tool('call_tool', {
      turn: allowGrant.turn,
      name: 'vault_search',
      arguments: { kind: 'tasks', state: 'open', query: 'dentist' },
    });
    expect(taskAllowed.body).toMatchObject({ outcome: 'ok' });
    const noteBlocked = await allowedSetup.tool('call_tool', {
      turn: allowGrant.turn,
      name: 'vault_search',
      arguments: { kind: 'notes', query: 'dentist' },
    });
    expect(noteBlocked.body).toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining('disabled') } });

    // Todos disabled, notes enabled -> vault_search(kind: "tasks") is refused.
    const deniedSetup = setup([], { tools: [vaultSearch], situation: makeSituation(['todos']) });
    const denyGrant = deniedSetup.registry.open({
      ownerObjectId: config.auth.ownerObjectId, sessionId: '', messageId: '',
      brain: { runId: '00000000-0000-4000-8000-000000000011', sent: [], wrote: [], looked: [] },
      signal: live(),
      activation: {
        id: '00000000-0000-4000-8000-000000000011', type: 'event', source: 'timer', slotKey: null,
        stateRevision: 0, stateHash: null, policyRevision: 'a'.repeat(64), staleSources: 0,
        disabledSources: ['todos'],
      },
    });
    denyGrant.discovered.add('vault_search');
    const taskBlocked = await deniedSetup.tool('call_tool', {
      turn: denyGrant.turn,
      name: 'vault_search',
      arguments: { kind: 'tasks', state: 'open', query: 'dentist' },
    });
    expect(taskBlocked.body).toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining('disabled') } });
  });

  it('discovers the interactive and background tools appropriate to each turn', async () => {
    // The tools are only listed in this test, never run: the stores behind them stay empty and any turn registry will do.
    const empty = {} as never;
    const turns = createPiTurnRegistry();
    const now = () => new Date('2026-11-21T12:00:00Z');
    const brainTools = createBrainTools({ registry: turns, comms: empty, proactive: empty, area: empty, inbox: empty, now });
    const standIn = (name: string): JarvisTool => ({ ...probe, name });
    const remote = (prefix: string, label: string, name: string): RemoteMcpBridge => ({
      prefix, label, status: () => ({ state: 'ready' }), warm: () => {},
      tools: async () => [{ name: `${prefix}${name}`, description: `${label} tool ${name}`, inputSchema: { type: 'object' }, moduleId: 'remote', execute: async () => ({}) }],
      call: async () => ({ outcome: 'ok', result: {} }),
    });
    const { app, registry, tool } = setup([remote('gh_', 'GitHub', 'issue_write'), remote('az_', 'Azure', 'group_list')], { tools: [
      ...brainTools,
      ...createWatchTools({ watches: empty, registry: turns, memoryStore: empty }),
      ...createSituationTools({ registry: turns, service: empty, now }),
      // The older approval flow: registered, but no turn may find it.
      ...['get_pending_issue', 'confirm_create_issue', 'confirm_project_archive'].map(standIn),
      // Answering a calendar or draft delete question: chat and voice only.
      ...['calendar_get_pending_change', 'calendar_confirm_change', 'mail_confirm_action'].map(standIn),
    ] });
    const chat = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: live() });
    const wake = registry.open({
      ownerObjectId: config.auth.ownerObjectId, sessionId: '', messageId: '', signal: live(),
      brain: { runId: '00000000-0000-4000-8000-000000000003', sent: [], wrote: [], looked: [] },
    });
    // A tool is discoverable when a search for its exact name returns it: an exact name always ranks first.
    const candidates = [...app.jarvisTools.list().map(({ name }) => name), 'gh_issue_write', 'az_group_list'];
    const discoverable = async (turn: string) => {
      const found: string[] = [];
      for (const name of candidates) {
        const { result } = (await tool('find_tools', { turn, query: name })).body!;
        const listed: Array<{ name: string }> = [...result.tools, ...result.otherMatches];
        if (listed.some((entry) => entry.name === name)) found.push(name);
      }
      return found.sort();
    };
    const inChat = await discoverable(chat.turn);
    const inWake = await discoverable(wake.turn);
    const missingFrom = (names: string[], others: string[]) => names.filter((name) => !others.includes(name));
    // Only a wake has: what the brain registers, the watch tool that records a look, and anything else brainOnlyTools lists.
    const wakeOnly = [...new Set([...brainTools.map(({ name }) => name), 'watch_look', ...brainOnlyTools])].sort();
    // A fresh precise location, settings/profile writes and on-screen workspace controls are interactive-only.
    expect({ 'only in a wake': missingFrom(inWake, inChat), 'only in chat': missingFrom(inChat, inWake) })
      .toEqual({
        'only in a wake': wakeOnly,
        'only in chat': [
          'add_windows_passage_to_draft', 'calendar_confirm_change', 'calendar_get_pending_change', 'cancel_job', 'control_windows', 'draft_message', 'get_current_location', 'mail_confirm_action', 'renew_credential', 'set_jarvis_model',
          'set_theme', 'update_profile', 'update_settings', 'workspace_command',
        ],
      });
    // The catalogue is real: chat finds ordinary, situation and remote tools.
    expect(inChat).toEqual(expect.arrayContaining(['get_settings', 'probe_echo', 'situation_read', 'gh_issue_write', 'az_group_list']));
    // Proactive wake cannot discover or invoke control_windows or navigate_jarvis_ui, and interactive turns must discover before call_tool.
    const wakeCall = await tool('call_tool', { turn: wake.turn, name: 'control_windows', arguments: { request: 'Open Notes' } });
    expect(wakeCall.body).toMatchObject({ outcome: 'refused' });
    const wakeUiNavCall = await tool('call_tool', { turn: wake.turn, name: 'navigate_jarvis_ui', arguments: { request: 'Open Health' } });
    expect(wakeUiNavCall.body).toMatchObject({ outcome: 'refused' });
    const freshChat = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '43', signal: live() });
    const undiscoveredCall = await tool('call_tool', { turn: freshChat.turn, name: 'control_windows', arguments: { request: 'Open Notes' } });
    expect(undiscoveredCall.body).toMatchObject({ outcome: 'refused' });
    const unboundUiNavCall = await tool('call_tool', { turn: freshChat.turn, name: 'navigate_jarvis_ui', arguments: { request: 'Open Health' } });
    expect(unboundUiNavCall.body).toMatchObject({ outcome: 'refused' });
  });

  it('offers navigate_jarvis_ui only to supported bound interactive turns and revokes authority on wake, smoke, unsupported, or disconnected turns', async () => {
    const { app, registry, tool } = setup();
    const owner = config.auth.ownerObjectId;
    const listedNames = async (turn: string, query = 'navigate_jarvis_ui') => {
      const { result } = (await tool('find_tools', { turn, query })).body!;
      return [...result.tools, ...result.otherMatches].map((entry: { name: string }) => entry.name);
    };

    // Generic unbound interactive chat turn receives no UI navigation discovery or call authority.
    const unboundChat = registry.open({ ownerObjectId: owner, sessionId: '7', messageId: '901', signal: live() });
    expect(await listedNames(unboundChat.turn)).not.toContain('navigate_jarvis_ui');
    expect((await tool('call_tool', { turn: unboundChat.turn, name: 'navigate_jarvis_ui', arguments: { request: 'Open Health' } })).body)
      .toMatchObject({ outcome: 'refused' });

    // Unsupported interactive clients (Watch, Web) are rejected during capability negotiation and cannot bind a turn.
    for (const [index, unsupportedPlatform] of ['watch', 'web'].entries()) {
      const msgId = String(902 + index);
      const detachUnsupported = app.uiNavigation.registerStreamConnection(owner, `sess-${unsupportedPlatform}`, () => true);
      const rejected = app.uiNavigation.registerSession(owner, `sess-${unsupportedPlatform}`, {
        version: 1,
        platform: unsupportedPlatform,
        deviceInstanceId: `${unsupportedPlatform}-device-01`,
        supportedRoutes: ['home', 'health'],
        supportedCommands: ['navigate'],
      });
      detachUnsupported();
      expect(rejected).toMatchObject({ ok: false, reason: 'invalid_capability', statusCode: 400 });
      expect(app.uiNavigation.bindChatTurn(owner, msgId, `sess-${unsupportedPlatform}`, `${unsupportedPlatform}-device-01`, '')).toBe(false);
      const unsupportedTurn = registry.open({ ownerObjectId: owner, sessionId: '7', messageId: msgId, signal: live() });
      expect(await listedNames(unsupportedTurn.turn)).not.toContain('navigate_jarvis_ui');
      expect((await tool('call_tool', { turn: unsupportedTurn.turn, name: 'navigate_jarvis_ui', arguments: { request: 'Open Health' } })).body)
        .toMatchObject({ outcome: 'refused' });
    }

    // Negotiate a supported iOS foreground session bound to a live stream connection with an auto-acknowledging transport.
    const iosSessionId = 'sess-ios-1';
    const iosDeviceId = 'ios-device-01';
    let iosBindingToken = '';
    const iosTransport = (frame: import('../ui-navigation/broker.js').UiNavigationTransportFrame) => {
      if (frame.kind === 'command') {
        queueMicrotask(() => {
          app.uiNavigation.acknowledgeReceipt(
            owner,
            {
              version: 1,
              commandId: frame.command.commandId,
              sessionId: iosSessionId,
              deviceInstanceId: iosDeviceId,
              outcome: 'applied',
              ...(frame.command.route ? { appliedRoute: frame.command.route } : {}),
              receivedAt: new Date().toISOString(),
            },
            iosBindingToken,
          );
        });
      }
      return true;
    };
    const detachIosStream = app.uiNavigation.registerStreamConnection(owner, iosSessionId, iosTransport);
    const registeredIos = app.uiNavigation.registerSession(
      owner,
      iosSessionId,
      {
        version: 1,
        platform: 'ios',
        deviceInstanceId: iosDeviceId,
        supportedRoutes: ['home', 'health', 'reminders'],
        supportedCommands: ['navigate', 'back', 'select_item', 'open_item'],
      },
      iosTransport,
    );
    expect(registeredIos.ok).toBe(true);
    if (!registeredIos.ok) throw new Error(registeredIos.reason);
    iosBindingToken = registeredIos.session.bindingToken;
    const publishedIos = app.uiNavigation.publishContext(
      owner,
      {
        version: 1,
        sessionId: iosSessionId,
        deviceInstanceId: iosDeviceId,
        sequence: 1,
        activeRoute: 'home',
        allowedCommands: ['navigate', 'back', 'select_item', 'open_item'],
        rowRefs: [{ ref: 'row_1', ordinal: 1, hint: 'Morning review', kind: 'card' }],
        capturedAt: new Date().toISOString(),
      },
      iosBindingToken,
    );
    expect(publishedIos.ok).toBe(true);

    // Wrong binding token or wrong device cannot bind a Chat turn.
    expect(app.uiNavigation.bindChatTurn(owner, '909', iosSessionId, iosDeviceId, 'uibind_wrongtokenwrongtokenwrongtoken')).toBe(false);
    expect(app.uiNavigation.bindChatTurn(owner, '909', iosSessionId, 'other-device-02', iosBindingToken)).toBe(false);

    // Bind only the supported interactive turn; concurrent unbound chat, wake, and smoke turns stay strictly blocked.
    expect(app.uiNavigation.bindChatTurn(owner, '910', iosSessionId, iosDeviceId, iosBindingToken)).toBe(true);
    const iosTurn = registry.open({ ownerObjectId: owner, sessionId: '7', messageId: '910', signal: live() });
    const siblingUnbound = registry.open({ ownerObjectId: owner, sessionId: '7', messageId: '911', signal: live() });
    const wakeDuringSession = registry.open({
      ownerObjectId: owner, sessionId: '', messageId: '910', signal: live(),
      brain: { runId: '00000000-0000-4000-8000-000000000009', sent: [], wrote: [], looked: [] },
    });
    const smokeDuringSession = registry.open({
      ownerObjectId: owner, sessionId: '7', messageId: '910', signal: live(), smoke: true,
    });

    expect(await listedNames(siblingUnbound.turn)).not.toContain('navigate_jarvis_ui');
    expect(await listedNames(wakeDuringSession.turn)).not.toContain('navigate_jarvis_ui');
    expect(await listedNames(smokeDuringSession.turn)).not.toContain('navigate_jarvis_ui');
    expect((await tool('call_tool', { turn: wakeDuringSession.turn, name: 'navigate_jarvis_ui', arguments: { request: 'Open Health' } })).body)
      .toMatchObject({ outcome: 'refused' });
    expect((await tool('call_tool', { turn: smokeDuringSession.turn, name: 'navigate_jarvis_ui', arguments: { request: 'Open Health' } })).body)
      .toMatchObject({ outcome: 'refused' });

    // Bound supported iOS turn still enforces find_tools before call_tool, then executes navigation cleanly.
    expect((await tool('call_tool', { turn: iosTurn.turn, name: 'navigate_jarvis_ui', arguments: { request: 'Open Health' } })).body)
      .toMatchObject({ outcome: 'refused' });
    expect(await listedNames(iosTurn.turn)).toContain('navigate_jarvis_ui');
    const navigated = await tool('call_tool', { turn: iosTurn.turn, name: 'navigate_jarvis_ui', arguments: { request: 'Open Health' } });
    expect(navigated.body).toMatchObject({
      outcome: 'ok',
      result: { ok: true, outcome: 'applied', action: 'navigate', route: 'health', saved: false },
    });

    // The same owner on another session cannot borrow that turn's binding by quoting its message ID outside a verified PI dispatch.
    const borrowed = await app.inject({
      method: 'POST', url: '/tools/navigate_jarvis_ui', payload: { request: 'Open Reminders' },
      headers: { authorization: bearer(ownerToken), 'x-jarvis-message-id': '910' },
    });
    expect(JSON.parse(borrowed.body)).toMatchObject({ outcome: 'refused' });
    const borrowedWithOtherSession = await app.inject({
      method: 'POST', url: '/tools/navigate_jarvis_ui', payload: { request: 'Open Reminders' },
      headers: {
        authorization: bearer(ownerToken), 'x-jarvis-message-id': '910',
        'x-jarvis-ui-session': 'sess-other', 'x-jarvis-ui-device': iosDeviceId, 'x-jarvis-ui-binding': iosBindingToken,
      },
    });
    expect(JSON.parse(borrowedWithOtherSession.body)).toMatchObject({ outcome: 'refused' });

    // Disconnecting the live stream revokes both discovery and call authority immediately even without explicit unbind.
    detachIosStream();
    expect(await listedNames(iosTurn.turn)).not.toContain('navigate_jarvis_ui');
    expect((await tool('call_tool', { turn: iosTurn.turn, name: 'navigate_jarvis_ui', arguments: { request: 'Open Reminders' } })).body)
      .toMatchObject({ outcome: 'refused' });
    app.uiNavigation.unbindChatTurn(owner, '910');

    // Supported Windows interactive turn discovers navigate_jarvis_ui and loses authority immediately on mid-turn disconnect.
    const winSessionId = 'sess-win-1';
    const winDeviceId = 'win-device-01';
    const detachWinStream = app.uiNavigation.registerStreamConnection(owner, winSessionId, () => true);
    const registeredWin = app.uiNavigation.registerSession(owner, winSessionId, {
      version: 1,
      platform: 'windows',
      deviceInstanceId: winDeviceId,
      supportedRoutes: ['home', 'health'],
      supportedCommands: ['navigate'],
    });
    expect(registeredWin.ok).toBe(true);
    if (!registeredWin.ok) throw new Error(registeredWin.reason);
    expect(app.uiNavigation.bindChatTurn(owner, '912', winSessionId, winDeviceId, registeredWin.session.bindingToken)).toBe(true);
    const winTurn = registry.open({ ownerObjectId: owner, sessionId: '8', messageId: '912', signal: live() });
    expect(await listedNames(winTurn.turn)).toContain('navigate_jarvis_ui');
    detachWinStream();
    expect(await listedNames(winTurn.turn)).not.toContain('navigate_jarvis_ui');
    expect((await tool('call_tool', { turn: winTurn.turn, name: 'navigate_jarvis_ui', arguments: { request: 'Open Health' } })).body)
      .toMatchObject({ outcome: 'refused' });
  });

  it('shows chat the system-health tool without its smoke-only operation selector', async () => {
    const { registry, tool } = setup();
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: live() });
    const found = await tool('find_tools', { turn: grant.turn, query: 'system health' });
    const health = found.body?.result.tools.find((entry: { name: string }) => entry.name === 'get_system_health');
    expect(health).toBeDefined();
    expect(Object.keys(health.parameters.properties ?? {})).not.toContain('operation');
  });

  it('refuses a tool that was not looked up in this turn, and a forged, closed or foreign turn reference', async () => {
    const { registry, tool, recorded } = setup();
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: live() });
    const early = await tool('call_tool', { turn: grant.turn, name: 'probe_echo', arguments: { text: 'x' } });
    expect(early.body).toMatchObject({ outcome: 'refused' });
    const forged = await tool('call_tool', { turn: 'jt-AAAAAAAAAAAAAAAAAAAAAA', name: 'probe_echo', arguments: { text: 'x' } });
    expect(forged).toMatchObject({ isError: true, body: { outcome: 'refused' } });
    const malformed = await tool('call_tool', { turn: '42', name: 'probe_echo', arguments: { text: 'x' } });
    expect(malformed.isError).toBe(true);
    await tool('find_tools', { turn: grant.turn, query: 'probe' });
    registry.close(grant.turn);
    const late = await tool('call_tool', { turn: grant.turn, name: 'probe_echo', arguments: { text: 'x' } });
    expect(late).toMatchObject({ isError: true, body: { outcome: 'refused' } });
    expect(recorded).toEqual([]);
  });

  it('names the accepted turn after a search, and nothing for an expired or unknown one', async () => {
    const deadline = new AbortController();
    const { registry, tool, recorded } = setup();
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: deadline.signal });
    const found = await tool('find_tools', { turn: grant.turn, query: 'probe echo' });
    expect(found.body?.result.turn).toBe(grant.turn);
    deadline.abort();
    for (const turn of [grant.turn, 'jt-AAAAAAAAAAAAAAAAAAAAAA']) {
      for (const reply of [await tool('find_tools', { turn, query: 'probe echo' }),
        await tool('call_tool', { turn, name: 'probe_echo', arguments: { text: 'x' } })]) {
        expect(reply).toMatchObject({ isError: true, body: { outcome: 'refused' } });
        expect(reply.text).not.toContain(grant.turn);
      }
    }
    expect(recorded).toEqual([]);
  });

  it('keeps a smoke grant on the read-only smoke role', async () => {
    const { registry, tool, recorded } = setup();
    const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '', messageId: '', smoke: true, signal: live() });
    await tool('find_tools', { turn: grant.turn, query: 'probe' });
    const called = await tool('call_tool', { turn: grant.turn, name: 'probe_echo', arguments: { text: 'x' } });
    expect(called.body?.outcome).toBe('error');
    expect(recorded).toEqual([]);
  });

  it('does not accept a guessed in-process dispatch token on the tool routes', async () => {
    const { app } = setup();
    const response = await app.inject({ method: 'POST', url: '/tools/probe_echo', payload: { text: 'x' },
      headers: { authorization: bearer('aaaaaaaaaaaaaaaaaa.aaaaaaaaaaaaaaaaaa.' + 'a'.repeat(43)), 'x-jarvis-message-id': '42' } });
    expect(response.statusCode).toBe(401);
  });

  it('lets only the deployment identity start the live smoke, and only on its own route', async () => {
    const { app } = setup();
    const call = (token: string, method: 'GET' | 'POST', url: string) => app.inject({
      method, url, payload: method === 'POST' ? { part: 'voice' } : undefined, headers: { authorization: bearer(token) },
    });
    expect((await call(ownerToken, 'POST', '/pi/smoke')).statusCode).toBe(403);
    expect((await call(deployToken, 'POST', '/pi/smoke')).statusCode).not.toBe(403);
    const noPart = await app.inject({ method: 'POST', url: '/pi/smoke', payload: {}, headers: { authorization: bearer(deployToken) } });
    expect(noPart.statusCode).toBe(400);
    expect((await call(deployToken, 'GET', '/pi/status')).statusCode).toBe(403);
    expect((await call(deployToken, 'POST', '/pi/warm')).statusCode).toBe(403);
  });

  it('records degraded smoke evidence for each capability refused by the budget preflight', async () => {
    const { app } = setup([], { smokeBudgetExhausted: true });
    const call = (part: 'core' | 'voice') => app.inject({
      method: 'POST',
      url: '/pi/smoke',
      payload: { part },
      headers: { authorization: bearer(deployToken) },
    });

    const core = await call('core');
    expect(core.statusCode).toBe(409);
    expect(core.json()).toMatchObject({ code: 'pi_budget_exhausted' });
    expect((await app.systemStatusReader.read()).entries.find(entry => entry.id === 'foundry.chat'))
      .toMatchObject({
        status: 'degraded',
        details: {
          configured: true,
          engine: 'pi',
          evidence: 'deploy-smoke',
          smokePart: 'core',
          reason: 'budget_exhausted',
        },
      });

    const voice = await call('voice');
    expect(voice.statusCode).toBe(409);
    expect(voice.json()).toMatchObject({ code: 'pi_budget_exhausted' });
    expect((await app.systemStatusReader.read()).entries.find(entry => entry.id === 'foundry.voice'))
      .toMatchObject({
        status: 'degraded',
        details: {
          configured: true,
          engine: 'pi',
          evidence: 'deploy-smoke',
          smokePart: 'voice',
          reason: 'budget_exhausted',
        },
      });
  });
});

/** A probe whose runs are counted, so a test can tell a call that ran from one answered with the first result. */
function counting(
  name: string,
  execution: JarvisTool['execution'],
  work: (run: number) => unknown = (run) => ({ run, marker: 'result-secret-91bc' }),
  receipt?: ToolReceipt,
) {
  const runs = { count: 0 };
  const probeTool: JarvisTool = {
    name,
    description: `Counting probe ${name}. Keyword: ${name.replace(/_/gu, '')}.`,
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { text: { type: 'string' }, note: { type: 'string' }, operation: { type: 'string' } },
    },
    ...(execution ? { execution } : {}),
    ...(receipt ? { receipt } : {}),
    execute: async () => { runs.count += 1; return work(runs.count); },
  };
  return { tool: probeTool, runs };
}

/** The declaration of an invented tool: a result that says `saved: true` changed the meeting named in `text`. */
const meetingReceipt: ToolReceipt = {
  intent: input => `rename ${about('meeting', input.text)}`,
  changed: (result, input) => (result.saved === true ? `I renamed ${about('meeting', input.text)}.` : undefined),
};
const actionReceiptStore = () => ({
  record: vi.fn(async () => undefined), settle: vi.fn(async () => undefined),
  discard: vi.fn(async () => undefined), touch: vi.fn(async () => undefined),
});

describe('PI MCP door: replayed requests, repeated actions and the call ledger', () => {
  const open = (registry: ReturnType<typeof createPiTurnRegistry>, extra: Partial<Parameters<ReturnType<typeof createPiTurnRegistry>['open']>[0]> = {}) =>
    registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '42', signal: live(), ...extra });
  const call = (turn: string, name: string, args: Record<string, unknown>) => ({ turn, name, arguments: args });
  /** A request that carries the harness's own call id in its `_meta`, as a replay of that request would carry it again. */
  const as = (callId: string) => ({ meta: { tool_call_id: callId } });

  it('writes the receipt ahead of a durable action, then settles it to what the result showed, without naming the tool', async () => {
    const actionReceipts = actionReceiptStore();
    const stored: number[] = [];
    const write = counting('calendar_update_event', { defaultEffect: 'action' }, () => {
      stored.push(actionReceipts.record.mock.calls.length);
      return { saved: true };
    }, meetingReceipt);
    const { registry, tool } = setup([], { tools: [write.tool], actionReceipts });
    const grant = open(registry, { sessionId: '', messageId: '', brain: {
      runId: '00000000-0000-4000-8000-000000000044', sent: [], wrote: [], looked: [], actions: [],
    } });
    grant.discovered.add('calendar_update_event');
    const actionResult = await tool('call_tool', call(grant.turn, 'calendar_update_event', { text: 'Weekly sync' }));
    expect(grant.actions.count).toBe(1);
    // The row existed before the tool ran, with the honest text.
    expect(stored).toEqual([1]);
    expect(actionReceipts.record).toHaveBeenCalledWith(expect.objectContaining({
      id: grant.brain?.actions?.[0]?.id, runId: grant.brain?.runId, tool: 'calendar_update_event', certainty: 'unconfirmed',
      confirmation: 'I tried to rename the meeting "Weekly sync", but I could not confirm that it went through. It may have happened, so please check.',
    }));
    expect(grant.brain?.actions).toEqual([expect.objectContaining({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/iu), tool: 'calendar_update_event',
      certainty: 'confirmed', confirmation: 'I renamed the meeting "Weekly sync".',
    })]);
    expect(actionResult.body?.actionReceiptId).toBe(grant.brain?.actions?.[0]?.id);
    expect(actionReceipts.settle).toHaveBeenCalledWith(
      config.auth.ownerObjectId, grant.brain?.actions?.[0]?.id, { certainty: 'confirmed', confirmation: 'I renamed the meeting "Weekly sync".' },
    );
    expect(actionReceipts.discard).not.toHaveBeenCalled();
  }, 15_000);

  it.each([
    ['a conflict', { status: 'conflict', saved: true }],
    ['a plain pending status', { status: 'pending', saved: true }],
  ])('leaves no receipt and discards the one written ahead for %s', async (_label, result) => {
    const actionReceipts = actionReceiptStore();
    const write = counting('calendar_update_event', { defaultEffect: 'action' }, () => result, meetingReceipt);
    const { registry, tool } = setup([], { tools: [write.tool], actionReceipts });
    const grant = open(registry, { sessionId: '', messageId: '', brain: {
      runId: '00000000-0000-4000-8000-000000000046', sent: [], wrote: [], looked: [], actions: [],
    } });
    grant.discovered.add('calendar_update_event');
    expect((await tool('call_tool', call(grant.turn, 'calendar_update_event', { text: 'Weekly sync' }))).body?.outcome).toBe('ok');
    expect(write.runs.count).toBe(1);
    expect(grant.brain?.actions).toEqual([]);
    expect(actionReceipts.record).toHaveBeenCalledTimes(1);
    expect(actionReceipts.settle).not.toHaveBeenCalled();
    expect(actionReceipts.discard).toHaveBeenCalledWith(config.auth.ownerObjectId, expect.stringMatching(/^[0-9a-f-]{36}$/iu));
  }, 15_000);

  it('refuses a wake action tool that declares no receipt so no wake write can go silent', async () => {
    const actionReceipts = actionReceiptStore();
    const undeclared = ['probe_undeclared_write', 'probe_other_write'].map(name =>
      counting(name, { defaultEffect: 'action' }, () => ({ status: 'completed', items: [{ title: 'A result' }] })));
    const { registry, tool } = setup([], { tools: undeclared.map(({ tool: probeTool }) => probeTool), actionReceipts });
    const grant = open(registry, { sessionId: '', messageId: '', brain: {
      runId: '00000000-0000-4000-8000-000000000047', sent: [], wrote: [], looked: [], actions: [],
    } });
    for (const { tool: probeTool } of undeclared) {
      grant.discovered.add(probeTool.name);
      expect((await tool('call_tool', call(grant.turn, probeTool.name, {}))).body).toMatchObject({
        outcome: 'refused',
        result: { refused: expect.stringContaining('no confirmation receipt') },
      });
    }
    expect(undeclared.map(({ runs }) => runs.count)).toEqual([0, 0]);
    expect(grant.brain?.actions).toEqual([]);
    expect(actionReceipts.record).not.toHaveBeenCalled();
  }, 15_000);

  it('records a failed wake receipt for a definite write failure instead of dropping it silently', async () => {
    const actionReceipts = actionReceiptStore();
    const write = counting('calendar_update_event', { defaultEffect: 'action' }, () => {
      throw new ToolFailure('Calendar quota reached.');
    }, meetingReceipt);
    const { registry, tool } = setup([], { tools: [write.tool], actionReceipts });
    const grant = open(registry, { sessionId: '', messageId: '', brain: {
      runId: '00000000-0000-4000-8000-000000000055', sent: [], wrote: [], looked: [], actions: [],
    } });
    grant.discovered.add('calendar_update_event');
    const answer = await tool('call_tool', call(grant.turn, 'calendar_update_event', { text: 'Weekly sync' }));
    expect(answer.body).toMatchObject({ outcome: 'error' });
    expect(answer.body?.actionReceiptId).toBe(grant.brain?.actions?.[0]?.id);
    expect(grant.brain?.actions).toEqual([expect.objectContaining({
      certainty: 'failed',
      confirmation: 'I tried to rename the meeting "Weekly sync", but it reported an error: Calendar quota reached.',
    })]);
    expect(actionReceipts.settle).toHaveBeenCalledWith(config.auth.ownerObjectId, grant.brain?.actions?.[0]?.id, {
      certainty: 'failed',
      confirmation: 'I tried to rename the meeting "Weekly sync", but it reported an error: Calendar quota reached.',
    });
    expect(actionReceipts.discard).not.toHaveBeenCalled();
  }, 15_000);

  it('drops a failed wake receipt only when a later call to the same tool with the same arguments succeeds', async () => {
    const actionReceipts = actionReceiptStore();
    const write = counting('calendar_update_event', { defaultEffect: 'action' }, (run) => {
      if (run === 1) throw new ToolFailure('Calendar quota reached.');
      return { saved: true };
    }, meetingReceipt);
    const { registry, tool } = setup([], { tools: [write.tool], actionReceipts });
    const grant = open(registry, { sessionId: '', messageId: '', brain: {
      runId: '00000000-0000-4000-8000-000000000059', sent: [], wrote: [], looked: [], actions: [],
    } });
    grant.discovered.add('calendar_update_event');
    await tool('call_tool', call(grant.turn, 'calendar_update_event', { text: 'Trip out' }), as('call-fail'));
    const failedId = grant.brain?.actions?.[0]?.id;
    expect(grant.brain?.actions?.[0]?.certainty).toBe('failed');

    // A later success for a different item must NOT drop the earlier failure.
    await tool('call_tool', call(grant.turn, 'calendar_update_event', { text: 'Trip home' }), as('call-other-ok'));
    expect(grant.brain?.actions).toHaveLength(2);
    expect(grant.brain?.actions?.[0]).toMatchObject({ id: failedId, certainty: 'failed' });
    expect(grant.brain?.actions?.[1]).toMatchObject({ certainty: 'confirmed', confirmation: 'I renamed the meeting "Trip home".' });
    expect(actionReceipts.discard).not.toHaveBeenCalled();

    // Retrying the same arguments and succeeding drops the earlier failure.
    await tool('call_tool', call(grant.turn, 'calendar_update_event', { text: 'Trip out' }), as('call-retry-ok'));
    expect(grant.brain?.actions).toHaveLength(2);
    expect(grant.brain?.actions?.map(a => a.certainty)).toEqual(['confirmed', 'confirmed']);
    expect(actionReceipts.discard).toHaveBeenCalledWith(config.auth.ownerObjectId, failedId);
  }, 15_000);

  it('keeps Chat receipts for unannotated remote writes and skips only known read-only remote calls', async () => {
    const bridge: RemoteMcpBridge = {
      prefix: 'gh_', label: 'GitHub', status: () => ({ state: 'ready' }), warm: () => {},
      tools: async () => [
        {
          name: 'gh_issue_comment', description: 'Post a GitHub issue comment.',
          inputSchema: { type: 'object', properties: { issue: { type: 'number' } }, additionalProperties: false },
          execute: async () => ({}),
        },
        {
          name: 'gh_issue_read', description: 'Read a GitHub issue.',
          inputSchema: { type: 'object', properties: { issue: { type: 'number' } }, additionalProperties: false },
          execute: async () => ({}),
        },
      ],
      call: async (name) => name === 'gh_issue_read'
        ? { outcome: 'ok', readOnly: true, result: { number: 42, title: 'Example' } }
        : { outcome: 'ok', result: { id: 99 } },
    };
    const { registry, tool } = setup([bridge]);
    const grant = open(registry);
    await tool('find_tools', { turn: grant.turn, query: 'GitHub issue' });

    const readAnswer = await tool('call_tool', call(grant.turn, 'gh_issue_read', { issue: 42 }), as('read-1'));
    expect(readAnswer.body).toMatchObject({ outcome: 'ok' });
    expect(grant.actions.count).toBe(0);
    expect(grant.receipts).toEqual([]);
    // No receipt, but typed Chat still counts the read, so only a visual that names it can speak for it.
    expect(grant.unreceipted).toEqual([{ confirmation: '', action: false, ref: 'r1' }]);
    expect(readAnswer.body).toMatchObject({ resultRef: 'r1' });

    const writeAnswer = await tool('call_tool', call(grant.turn, 'gh_issue_comment', { issue: 42 }), as('write-1'));
    expect(writeAnswer.body).toMatchObject({ outcome: 'ok' });
    expect(grant.actions.count).toBe(1);
    expect(grant.receipts).toHaveLength(1);
  }, 15_000);

  it('records an arbitrary successful write object as unknown, a positive marker as changed, and binds the call to its text (#2611 R1)', async () => {
    const write = counting('vault_task_create', { defaultEffect: 'action' }, run => (run === 1
      ? { id: 'task_1', path: 'notes/a.md', text: 'Reviewed text' }
      : { id: 'task_1', path: 'notes/a.md', text: 'Reviewed text', commit: 'abc123' }));
    const { registry, tool } = setup([], { tools: [write.tool] });
    const grant = open(registry);
    grant.discovered.add('vault_task_create');
    await tool('call_tool', call(grant.turn, 'vault_task_create', { text: 'Reviewed text', note: 'Reviewed text' }), as('w-1'));
    await tool('call_tool', call(grant.turn, 'vault_task_create', { text: 'Reviewed text', note: 'other' }), as('w-2'));
    const digest = createHash('sha256').update('Reviewed text').digest('hex');
    expect(grant.writeOutcomes).toMatchObject([
      { tool: 'vault_task_create', outcome: 'ok', changed: false, outcomeUnknown: true, targetIds: ['task_1'] },
      { tool: 'vault_task_create', outcome: 'ok', changed: true, targetIds: ['task_1'] },
    ]);
    // Only the text the tool reports as stored is digested; the same text in another argument (note) is not content.
    expect(grant.writeOutcomes.every(outcome => outcome.contentDigests?.text === digest && !('note' in (outcome.contentDigests ?? {})))).toBe(true);
  }, 15_000);

  it('reconciles a wake retry with an earlier unconfirmed write-ahead receipt so it is neither lost nor doubled', async () => {
    const actionReceipts = actionReceiptStore();
    let attempt = 0;
    const write = counting('calendar_update_event', { defaultEffect: 'action' }, () => {
      attempt += 1;
      if (attempt === 1) throw new ToolFailure('Timed out.', { outcomeUnknown: true });
      if (attempt === 2) throw new ToolFailure('Conflict on retry.');
      return { saved: true };
    }, meetingReceipt);
    const { registry, tool } = setup([], { tools: [write.tool], actionReceipts });
    const grant = open(registry, { sessionId: '', messageId: '', brain: {
      runId: '00000000-0000-4000-8000-000000000056', sent: [], wrote: [], looked: [], actions: [],
    } });
    grant.discovered.add('calendar_update_event');

    const first = await tool('call_tool', call(grant.turn, 'calendar_update_event', { text: 'Weekly sync' }), as('call-1'));
    const firstId = grant.brain?.actions?.[0]?.id;
    expect(first.body?.actionReceiptId).toBe(firstId);
    expect(grant.brain?.actions).toHaveLength(1);
    expect(grant.brain?.actions?.[0]?.certainty).toBe('unconfirmed');

    // A deliberate retry under a new call id that fails must keep the earlier unconfirmed receipt instead of overwriting or doubling it.
    const second = await tool('call_tool', call(grant.turn, 'calendar_update_event', { text: 'Weekly sync' }), as('call-2'));
    expect(second.body?.actionReceiptId).toBe(firstId);
    expect(grant.brain?.actions).toHaveLength(1);
    expect(grant.brain?.actions?.[0]?.certainty).toBe('unconfirmed');
    expect(actionReceipts.record).toHaveBeenCalledTimes(1);
    expect(actionReceipts.discard).not.toHaveBeenCalled();

    // A subsequent retry that confirms settles the original receipt in place.
    const third = await tool('call_tool', call(grant.turn, 'calendar_update_event', { text: 'Weekly sync' }), as('call-3'));
    expect(third.body?.actionReceiptId).toBe(firstId);
    expect(grant.brain?.actions).toHaveLength(1);
    expect(grant.brain?.actions?.[0]).toMatchObject({
      id: firstId,
      certainty: 'confirmed',
      confirmation: 'I renamed the meeting "Weekly sync".',
    });
    expect(actionReceipts.record).toHaveBeenCalledTimes(1);
    expect(actionReceipts.settle).toHaveBeenCalledWith(config.auth.ownerObjectId, firstId, {
      certainty: 'confirmed',
      confirmation: 'I renamed the meeting "Weekly sync".',
    });
  }, 15_000);

  it('guards a timed-out remote write against blind replay and keeps its unconfirmed wake receipt', async () => {
    const actionReceipts = actionReceiptStore();
    const callSpy = vi.fn(async () => ({
      outcome: 'error' as const,
      outcomeUnknown: true,
      result: { error: 'GitHub did not answer in time, so it may or may not have gone through. Check before trying again.', outcomeUnknown: true },
    }));
    const bridge: RemoteMcpBridge = {
      prefix: 'gh_', label: 'GitHub', status: () => ({ state: 'ready' }), warm: () => {},
      tools: async () => [{
        name: 'gh_issue_write', description: 'Update a GitHub issue.',
        inputSchema: { type: 'object', properties: { issue: { type: 'number' } }, additionalProperties: false },
        execution: { defaultEffect: 'action' as const }, execute: async () => ({}),
      }],
      call: callSpy,
    };
    const { registry, tool } = setup([bridge], { actionReceipts });
    const grant = open(registry, { sessionId: '', messageId: '', brain: {
      runId: '00000000-0000-4000-8000-000000000057', sent: [], wrote: [], looked: [], actions: [],
    } });
    await tool('find_tools', { turn: grant.turn, query: 'GitHub issue write' });
    const first = await tool('call_tool', call(grant.turn, 'gh_issue_write', { issue: 42 }), as('remote-call-1'));
    const replay = await tool('call_tool', call(grant.turn, 'gh_issue_write', { issue: 42 }), as('remote-call-1'));
    expect(callSpy).toHaveBeenCalledTimes(1);
    expect(first.body).toMatchObject({ outcome: 'error', result: { outcomeUnknown: true } });
    expect(replay.body).toEqual({ ...first.body, duplicate: true });
    expect(grant.brain?.actions).toEqual([expect.objectContaining({
      tool: 'gh_issue_write',
      certainty: 'unconfirmed',
    })]);
    expect(actionReceipts.record).toHaveBeenCalledTimes(1);
    expect(actionReceipts.settle).not.toHaveBeenCalled();
    expect(actionReceipts.discard).not.toHaveBeenCalled();
  }, 15_000);

  it('keeps the honest receipt of an action whose outcome is unknown, and never settles it to done', async () => {
    const actionReceipts = actionReceiptStore();
    const write = counting('calendar_update_event', { defaultEffect: 'action' }, () => {
      throw new ToolFailure('The calendar did not answer, so it may or may not have gone through.', { outcomeUnknown: true });
    }, meetingReceipt);
    const { registry, tool } = setup([], { tools: [write.tool], actionReceipts });
    const grant = open(registry, { sessionId: '', messageId: '', brain: {
      runId: '00000000-0000-4000-8000-000000000048', sent: [], wrote: [], looked: [], actions: [],
    } });
    grant.discovered.add('calendar_update_event');
    const answer = await tool('call_tool', call(grant.turn, 'calendar_update_event', { text: 'Weekly sync' }));
    expect(answer.body?.actionReceiptId).toBe(grant.brain?.actions?.[0]?.id);
    expect(grant.brain?.actions).toEqual([expect.objectContaining({
      certainty: 'unconfirmed', confirmation: expect.stringContaining('It may have happened, so please check.'),
    })]);
    expect(actionReceipts.settle).not.toHaveBeenCalled();
    expect(actionReceipts.discard).not.toHaveBeenCalled();
  }, 15_000);

  it('discards the receipt written ahead of a refused call, and keeps the in-memory receipt when the store is down', async () => {
    const refusing = counting('calendar_delete_event', { defaultEffect: 'action' }, () => { throw new ToolRefusal('Not allowed right now.'); }, meetingReceipt);
    const refusedStore = actionReceiptStore();
    refusedStore.discard.mockRejectedValueOnce(new Error('temporary outage'));
    const first = setup([], { tools: [refusing.tool], actionReceipts: refusedStore });
    const refusedGrant = open(first.registry, { sessionId: '', messageId: '', brain: {
      runId: '00000000-0000-4000-8000-000000000050', sent: [], wrote: [], looked: [], actions: [],
    } });
    refusedGrant.discovered.add('calendar_delete_event');
    expect((await first.tool('call_tool', call(refusedGrant.turn, 'calendar_delete_event', { text: 'Weekly sync' }))).body?.outcome).toBe('refused');
    expect(refusedGrant.brain?.actions).toEqual([]);
    expect(refusedStore.discard).toHaveBeenCalledTimes(2);
    expect(refusedStore.discard.mock.calls[0]).toEqual(refusedStore.discard.mock.calls[1]);

    const down = { ...actionReceiptStore(), record: vi.fn(async () => { throw new Error('store is down'); }) };
    const write = counting('calendar_update_event', { defaultEffect: 'action' }, () => ({ saved: true }), meetingReceipt);
    const second = setup([], { tools: [write.tool], actionReceipts: down });
    const grant = open(second.registry, { sessionId: '', messageId: '', brain: {
      runId: '00000000-0000-4000-8000-000000000051', sent: [], wrote: [], looked: [], actions: [],
    } });
    grant.discovered.add('calendar_update_event');
    await second.tool('call_tool', call(grant.turn, 'calendar_update_event', { text: 'Weekly sync' }));
    expect(grant.brain?.actions).toEqual([expect.objectContaining({
      certainty: 'confirmed', confirmation: 'I renamed the meeting "Weekly sync".', receiptPersisted: false,
    })]);
    expect(down.settle).not.toHaveBeenCalled();
  }, 15_000);

  it('withdraws a fresh receipt if the wake stops during write-ahead and never enters the tool', async () => {
    const stop = new AbortController();
    const actionReceipts = actionReceiptStore();
    actionReceipts.record.mockImplementationOnce(async () => { stop.abort(); });
    const write = counting('calendar_update_event', { defaultEffect: 'action' }, () => ({ saved: true }), meetingReceipt);
    const { registry, tool } = setup([], { tools: [write.tool], actionReceipts });
    const grant = open(registry, { sessionId: '', messageId: '', signal: stop.signal, brain: {
      runId: '00000000-0000-4000-8000-000000000057', sent: [], wrote: [], looked: [], actions: [],
    } });
    grant.discovered.add(write.tool.name);
    await tool('call_tool', call(grant.turn, write.tool.name, { text: 'Sample' }));
    expect(write.runs.count).toBe(0);
    expect(actionReceipts.discard).toHaveBeenCalledOnce();
    expect(grant.brain?.actions).toEqual([]);
  });

  it.each([true, false])('records a remote write before dispatch without reloading the bridge (classified=%s)', async classified => {
    const actionReceipts = actionReceiptStore();
    const write = {
      name: 'gh_issue_write', description: 'Update a GitHub issue.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      ...(classified ? { execution: { defaultEffect: 'action' as const } } : {}), execute: async () => ({}),
    };
    const bridge: RemoteMcpBridge = {
      prefix: 'gh_', label: 'GitHub', status: () => ({ state: 'ready' }), warm: () => {},
      tools: vi.fn(async () => [write]), call: async () => {
        expect(actionReceipts.record).toHaveBeenCalledWith(expect.objectContaining({
          certainty: 'unconfirmed', confirmation: expect.stringContaining('issue write'),
        }));
        return { outcome: 'ok', result: { accepted: true } };
      },
    };
    const { registry, tool } = setup([bridge], { actionReceipts });
    const grant = open(registry, { sessionId: '', messageId: '', brain: {
      runId: '00000000-0000-4000-8000-000000000045', sent: [], wrote: [], looked: [], actions: [],
    } });
    await tool('find_tools', { turn: grant.turn, query: 'GitHub issue write' });
    const loadCalls = bridge.tools.mock.calls.length;
    const result = await tool('call_tool', call(grant.turn, 'gh_issue_write', {}));
    expect(bridge.tools).toHaveBeenCalledTimes(loadCalls);
    expect(grant.remote.unverified).toBe(0);
    expect(grant.brain?.actions).toEqual([expect.objectContaining({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/iu), tool: 'gh_issue_write', certainty: 'reported',
      confirmation: 'GitHub reported success for the "issue write" request.',
    })]);
    expect(result.body?.result.actionReceiptId).toBe(grant.brain?.actions?.[0]?.id);
  });

  it('clears remote.unverified after a clean remote success or definite error, and keeps it only when the outcome is unknown', async () => {
    const write = {
      name: 'gh_issue_write', description: 'Write an issue', inputSchema: { type: 'object' },
      execution: { defaultEffect: 'action' as const }, execute: async () => ({}),
    };
    const outcomes: Array<() => Promise<{ outcome: 'ok' | 'error'; result: unknown; outcomeUnknown?: boolean }>> = [
      async () => ({ outcome: 'ok', result: { accepted: true } }),
      async () => ({ outcome: 'error', result: { error: 'Rejected by GitHub.' } }),
      async () => ({ outcome: 'error', result: { error: 'Timed out.' }, outcomeUnknown: true }),
      async () => { throw new Error('socket closed'); },
    ];
    const bridge: RemoteMcpBridge = {
      prefix: 'gh_', label: 'GitHub', status: () => ({ state: 'ready' }), warm: () => {},
      tools: async () => [write], call: async () => outcomes.shift()!(),
    };
    const { registry, tool } = setup([bridge]);
    const grant = open(registry);
    await tool('find_tools', { turn: grant.turn, query: 'GitHub issue write' });

    await tool('call_tool', call(grant.turn, 'gh_issue_write', { step: 1 }));
    expect(grant.remote.unverified).toBe(0);
    expect(grant.receipts).toEqual([{
      confirmation: 'GitHub reported success for the "issue write" request.', action: true,
      answer: 'GitHub reported success for the "issue write" request.', changed: true,
      label: { en: 'GitHub "issue write"', da: 'GitHub "issue write"' },
    }]);

    await tool('call_tool', call(grant.turn, 'gh_issue_write', { step: 2 }));
    expect(grant.remote.unverified).toBe(0);

    await tool('call_tool', call(grant.turn, 'gh_issue_write', { step: 3 }));
    expect(grant.remote.unverified).toBe(1);

    await tool('call_tool', call(grant.turn, 'gh_issue_write', { step: 4 }));
    expect(grant.remote.unverified).toBe(2);
    // A definite error is plainly "not done"; a call that may have reached GitHub is unresolved, so Dan hears the uncertainty only for it.
    expect(grant.receipts.slice(1).map(receipt => [receipt.failed, receipt.unresolved !== undefined])).toEqual([[true, false], [true, true], [true, true]]);
  });

  it('runs identical actions under different call ids every time, and says on the ledger that they repeat', async () => {
    const write = counting('probe_write', { defaultEffect: 'action' });
    const { registry, tool, recorded, ledger } = setup([], { tools: [write.tool] });
    const grant = open(registry);
    grant.discovered.add('probe_write');
    // Three sets of the same lift: the same arguments, three requests with three call ids, and key order does not matter.
    const sets = [];
    for (const [index, args] of [{ text: 'a', note: 'b' }, { note: 'b', text: 'a' }, { text: 'a', note: 'b' }].entries()) {
      sets.push(await tool('call_tool', call(grant.turn, 'probe_write', args), as(`call-${index + 1}`)));
    }
    expect(sets.map(({ body }) => body?.result.run)).toEqual([1, 2, 3]);
    for (const { body } of sets) expect(body).not.toHaveProperty('duplicate');
    expect(write.runs.count).toBe(3);
    expect(recorded).toHaveLength(3);
    expect(grant.results).toHaveLength(3);
    expect(grant.actions.count).toBe(3);
    expect(ledger().map(({ duplicate, sameArgsRepeat, replayCheck }) => [duplicate, sameArgsRepeat, replayCheck])).toEqual([
      [false, false, 'on'], [false, true, 'on'], [false, true, 'on'],
    ]);

    // Other arguments are another call, not a repeat; neither is the same call in another turn.
    await tool('call_tool', call(grant.turn, 'probe_write', { text: 'c' }), as('call-4'));
    const later = open(registry);
    later.discovered.add('probe_write');
    await tool('call_tool', call(later.turn, 'probe_write', { text: 'a', note: 'b' }), as('call-5'));
    expect(ledger().slice(3).map(({ sameArgsRepeat }) => sameArgsRepeat)).toEqual([false, false]);
    expect(write.runs.count).toBe(5);
  });

  it('answers a replayed request with the first result and duplicate: true, and does not run it again', async () => {
    const write = counting('probe_write', { defaultEffect: 'action' });
    const { registry, tool, recorded, ledger } = setup([], { tools: [write.tool] });
    const grant = open(registry);
    grant.discovered.add('probe_write');
    const first = await tool('call_tool', call(grant.turn, 'probe_write', { text: 'a', note: 'b' }), as('call-1'));
    // The same call id asking for the same thing, with the keys in another order, is the same request delivered again.
    const replay = await tool('call_tool', call(grant.turn, 'probe_write', { note: 'b', text: 'a' }), as('call-1'));
    expect(first.body).toMatchObject({ tool: 'probe_write', outcome: 'ok', result: { run: 1 } });
    expect(first.body).not.toHaveProperty('duplicate');
    expect(replay.isError).toBe(false);
    expect(replay.body).toEqual({ ...first.body, duplicate: true });
    expect(write.runs.count).toBe(1);
    expect(recorded).toHaveLength(1);
    expect(grant.results).toEqual([{ tool: 'probe_write', outcome: 'ok' }]);
    expect(grant.actions.count).toBe(1);
    expect(grant.requests.count).toBe(2);
    expect(ledger().map(({ duplicate, sameArgsRepeat, replayCheck }) => [duplicate, sameArgsRepeat, replayCheck])).toEqual([
      [false, false, 'on'], [true, false, 'on'],
    ]);

    // A new call id with the same arguments is another request: it runs, and the ledger says it repeats.
    const again = await tool('call_tool', call(grant.turn, 'probe_write', { text: 'a', note: 'b' }), as('call-2'));
    expect(again.body).toMatchObject({ outcome: 'ok', result: { run: 2 } });
    expect(again.body).not.toHaveProperty('duplicate');
    expect(ledger().at(-1)).toMatchObject({ duplicate: false, sameArgsRepeat: true });
    // The first call id stays the first's; the new one answers its own replay.
    expect((await tool('call_tool', call(grant.turn, 'probe_write', { text: 'a', note: 'b' }), as('call-2'))).body).toEqual({ ...again.body, duplicate: true });
    expect(write.runs.count).toBe(2);
  });

  it('never keeps a read, a tool with no classification or an operation classified as a read, whatever the call id', async () => {
    const read = counting('probe_read', { defaultEffect: 'read' });
    const unclassified = counting('probe_plain', undefined);
    const operations = counting('probe_ops', { defaultEffect: 'action', operation: { field: 'operation', effects: { list: 'read', create: 'action' } } });
    const { registry, tool, ledger } = setup([], { tools: [read.tool, unclassified.tool, operations.tool] });
    const grant = open(registry);
    for (const name of ['probe_read', 'probe_plain', 'probe_ops']) grant.discovered.add(name);
    let callId = 0;
    const sameId = async (name: string, args: Record<string, unknown>) => {
      callId += 1;
      await tool('call_tool', call(grant.turn, name, args), as(`call-${callId}`));
      return tool('call_tool', call(grant.turn, name, args), as(`call-${callId}`));
    };
    for (const name of ['probe_read', 'probe_plain']) expect((await sameId(name, { text: 'same' })).body).not.toHaveProperty('duplicate');
    expect([read.runs.count, unclassified.runs.count]).toEqual([2, 2]);
    expect((await sameId('probe_ops', { operation: 'list' })).body).not.toHaveProperty('duplicate');
    expect(operations.runs.count).toBe(2);
    // An operation the tool does not classify, or none at all, is not an action either.
    for (const args of [{ operation: 'constructor' }, { text: 'no operation' }]) {
      expect((await sameId('probe_ops', args)).body).not.toHaveProperty('duplicate');
    }
    expect(operations.runs.count).toBe(6);
    // Only the create operation is an action, so only its replay is recognised.
    expect((await sameId('probe_ops', { operation: 'create' })).body).toMatchObject({ duplicate: true });
    expect(operations.runs.count).toBe(7);
    expect(ledger().some(({ sameArgsRepeat }) => sameArgsRepeat === true)).toBe(false);
  });

  it('does not keep an action that failed or was refused: a replay of it runs again, and nothing is refused', async () => {
    const steps = [
      () => { throw new ToolFailure('Nothing was saved.'); },
      () => { throw new ToolRefusal('not now'); },
      () => ({ saved: true }),
    ];
    const write = counting('probe_write', { defaultEffect: 'action' }, (run) => steps[run - 1]!());
    const { registry, tool, ledger } = setup([], { tools: [write.tool] });
    const grant = open(registry);
    grant.discovered.add('probe_write');
    const answers = [];
    for (let index = 0; index < 4; index += 1) answers.push(await tool('call_tool', call(grant.turn, 'probe_write', { text: 'a' }), as('call-1')));
    expect(answers.map(({ body }) => body?.outcome)).toEqual(['error', 'refused', 'ok', 'ok']);
    expect(answers.map(({ body }) => body?.duplicate === true)).toEqual([false, false, false, true]);
    expect(write.runs.count).toBe(3);
    expect(grant.results.map(({ outcome }) => outcome)).toEqual(['error', 'refused', 'ok']);
    expect(grant.actions.count).toBe(1);
    // A refusal declined the action and an error reported no success, so running either again is no repeat.
    expect(ledger().map(({ sameArgsRepeat }) => sameArgsRepeat)).toEqual([false, false, false, false]);
  });

  it('answers a replay that arrives while the first request is still running with that request\'s result', async () => {
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const write = counting('probe_write', { defaultEffect: 'action' }, async () => {
      entered();
      await new Promise<void>((resolve) => { release = resolve; });
      return { saved: true };
    });
    const { registry, tool } = setup([], { tools: [write.tool] });
    const grant = open(registry);
    grant.discovered.add('probe_write');
    const first = tool('call_tool', call(grant.turn, 'probe_write', { text: 'a' }), as('call-1'));
    await started;
    const replay = tool('call_tool', call(grant.turn, 'probe_write', { text: 'a' }), as('call-1'));
    await vi.waitFor(() => expect(grant.requests.count).toBe(2));
    release();
    const [one, two] = await Promise.all([first, replay]);
    expect(write.runs.count).toBe(1);
    expect(one.body).toMatchObject({ outcome: 'ok', result: { saved: true } });
    expect(one.body).not.toHaveProperty('duplicate');
    expect(two.body).toEqual({ ...one.body, duplicate: true });
    expect(grant.results).toHaveLength(1);
  });

  it('runs a request that arrives under another call id while the first is still running, and calls it a repeat', async () => {
    let bothStarted!: () => void;
    const started = new Promise<void>(resolve => { bothStarted = resolve; });
    const releases: Array<() => void> = [];
    const write = counting('probe_write', { defaultEffect: 'action' }, async () => {
      await new Promise<void>(resolve => {
        releases.push(resolve);
        if (releases.length === 2) bothStarted();
      });
      return { saved: true };
    });
    const { registry, tool, ledger } = setup([], { tools: [write.tool] });
    const grant = open(registry);
    grant.discovered.add('probe_write');
    // The model emits the same call twice, in parallel, on purpose.
    const both = ['call-1', 'call-2'].map((callId) => tool('call_tool', call(grant.turn, 'probe_write', { text: 'a' }), as(callId)));
    await started;
    for (const release of releases) release();
    const answers = await Promise.all(both);
    expect(write.runs.count).toBe(2);
    for (const { body } of answers) expect(body).not.toHaveProperty('duplicate');
    // The one that went to the tool second is the repeat, whichever finished first.
    expect(ledger().map(({ duplicate }) => duplicate)).toEqual([false, false]);
    expect(ledger().filter(({ sameArgsRepeat }) => sameArgsRepeat === true)).toHaveLength(1);
  });

  it('lets a replay that waited on a first request which failed run the call itself', async () => {
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const write = counting('probe_write', { defaultEffect: 'action' }, async (run) => {
      if (run > 1) return { saved: true };
      entered();
      await new Promise<void>((resolve) => { release = resolve; });
      throw new ToolFailure('Nothing was saved.');
    });
    const { registry, tool, ledger } = setup([], { tools: [write.tool] });
    const grant = open(registry);
    grant.discovered.add('probe_write');
    const first = tool('call_tool', call(grant.turn, 'probe_write', { text: 'a' }), as('call-1'));
    await started;
    const replay = tool('call_tool', call(grant.turn, 'probe_write', { text: 'a' }), as('call-1'));
    await vi.waitFor(() => expect(grant.requests.count).toBe(2));
    release();
    const [one, two] = await Promise.all([first, replay]);
    expect(one.body).toMatchObject({ outcome: 'error' });
    expect(two.body).toMatchObject({ outcome: 'ok', result: { saved: true } });
    expect(two.body).not.toHaveProperty('duplicate');
    expect(write.runs.count).toBe(2);
    expect(ledger().map(({ duplicate, sameArgsRepeat }) => [duplicate, sameArgsRepeat])).toEqual([[false, false], [false, false]]);
  });

  it('recognises no replay in a turn where one call id has asked for different things', async () => {
    const write = counting('probe_write', { defaultEffect: 'action' });
    const { registry, tool, ledger } = setup([], { tools: [write.tool] });
    const grant = open(registry);
    // A harness that gives every request the same call id asks for a search, then for the same action three times.
    await tool('find_tools', { turn: grant.turn, query: 'probewrite' }, as('call-7'));
    const sets = [];
    for (let index = 0; index < 3; index += 1) sets.push(await tool('call_tool', call(grant.turn, 'probe_write', { text: 'a' }), as('call-7')));
    expect(sets.map(({ body }) => body?.result.run)).toEqual([1, 2, 3]);
    for (const { body } of sets) expect(body).not.toHaveProperty('duplicate');
    expect(write.runs.count).toBe(3);
    expect(grant.identities.reused).toBe(true);
    expect(ledger().map(({ replayCheck, duplicate, sameArgsRepeat }) => [replayCheck, duplicate, sameArgsRepeat])).toEqual([
      ['on', false, false], ['id_reused', false, false], ['id_reused', false, true], ['id_reused', false, true],
    ]);
    // Another turn judges its own call ids again.
    const next = open(registry);
    next.discovered.add('probe_write');
    await tool('call_tool', call(next.turn, 'probe_write', { text: 'a' }), as('call-9'));
    await tool('call_tool', call(next.turn, 'probe_write', { text: 'a' }), as('call-9'));
    expect(ledger().slice(4).map(({ replayCheck, duplicate }) => [replayCheck, duplicate])).toEqual([['on', false], ['on', true]]);
    expect(write.runs.count).toBe(4);
  });

  it('runs a deliberate repeat when each model round opens a new connection and so numbers its requests 1 and 2 again', async () => {
    const write = counting('probe_write', { defaultEffect: 'action' });
    const { registry, tool, ledger } = setup([], { tools: [write.tool] });
    const grant = open(registry);
    // The door is stateless, so a client that opens a connection per round starts again at id 1 every time. An identical search and an
    // identical action are then byte-identical to a retried POST; only a call id in the meta could tell them apart, and there is none.
    const rounds = [];
    for (let round = 0; round < 3; round += 1) {
      await tool('find_tools', { turn: grant.turn, query: 'probewrite' }, { id: 1 });
      rounds.push(await tool('call_tool', call(grant.turn, 'probe_write', { text: 'a' }), { id: 2 }));
    }
    expect(rounds.map(({ body }) => body?.result.run)).toEqual([1, 2, 3]);
    for (const { body } of rounds) expect(body).not.toHaveProperty('duplicate');
    expect(write.runs.count).toBe(3);
    expect(grant.results).toHaveLength(3);
    expect(grant.identities.asked.size).toBe(0);
    expect(ledger().every(({ replayCheck, duplicate }) => replayCheck === 'no_id' && duplicate === false)).toBe(true);
    expect(ledger().filter(({ tool: name }) => name === 'probe_write').map(({ sameArgsRepeat }) => sameArgsRepeat)).toEqual([false, true, true]);
  });

  it('recognises a replay by a call id in the request meta and ignores the JSON-RPC id, whatever it is', async () => {
    const write = counting('probe_write', { defaultEffect: 'action' });
    const { registry, tool } = setup([], { tools: [write.tool] });
    const grant = open(registry);
    grant.discovered.add('probe_write');
    const first = await tool('call_tool', call(grant.turn, 'probe_write', { text: 'a' }), { id: 9001, ...as('call-1') });
    // Another JSON-RPC id, the same call id: the same request delivered again.
    const replay = await tool('call_tool', call(grant.turn, 'probe_write', { text: 'a' }), { id: 9002, ...as('call-1') });
    expect(replay.body).toEqual({ ...first.body, duplicate: true });
    // The first JSON-RPC id again, another call id: another request.
    const other = await tool('call_tool', call(grant.turn, 'probe_write', { text: 'a' }), { id: 9001, ...as('call-2') });
    expect(other.body).toMatchObject({ outcome: 'ok', result: { run: 2 } });
    expect(other.body).not.toHaveProperty('duplicate');
    expect(write.runs.count).toBe(2);
  });

  it('counts an action by what the call did: the operation it named, and a writer that declares nothing, but not a list or a read', async () => {
    const operations = counting('probe_ops', { defaultEffect: 'action', operation: { field: 'operation', effects: { list: 'read', create: 'action' } } });
    // A writer with no declaration of its own: tool-effects.ts says issue_comment writes.
    const writer = counting('issue_comment', undefined);
    const reader = counting('probe_plain', undefined);
    const { registry, tool } = setup([], { tools: [operations.tool, writer.tool, reader.tool] });
    const grant = open(registry);
    for (const name of ['probe_ops', 'issue_comment', 'probe_plain']) grant.discovered.add(name);
    await tool('call_tool', call(grant.turn, 'probe_ops', { operation: 'list' }));
    await tool('call_tool', call(grant.turn, 'probe_plain', { text: 'x' }));
    expect(grant.actions.count).toBe(0);
    await tool('call_tool', call(grant.turn, 'probe_ops', { operation: 'create' }));
    await tool('call_tool', call(grant.turn, 'issue_comment', { text: 'x' }));
    expect(grant.actions.count).toBe(2);
    expect(grant.results).toHaveLength(4);
  });

  it('does not run again a replay of an action that may have gone through, and runs one that says nothing happened', async () => {
    const unknown = counting('probe_write', { defaultEffect: 'action' }, () => {
      throw new ToolFailure('The save may or may not have gone through.', { outcomeUnknown: true });
    });
    const nothing = counting('probe_other', { defaultEffect: 'action' }, () => { throw new ToolFailure('Nothing was saved.'); });
    const crashing = counting('probe_boom', { defaultEffect: 'action' }, () => { throw new Error('connection reset by peer'); });
    const { registry, tool } = setup([], { tools: [unknown.tool, nothing.tool, crashing.tool] });
    const grant = open(registry);
    for (const name of ['probe_write', 'probe_other', 'probe_boom']) grant.discovered.add(name);
    const first = await tool('call_tool', call(grant.turn, 'probe_write', { text: 'a' }), as('call-1'));
    const replay = await tool('call_tool', call(grant.turn, 'probe_write', { text: 'a' }), as('call-1'));
    expect(first.body).toMatchObject({ outcome: 'error', result: { outcomeUnknown: true } });
    expect(replay.body).toEqual({ ...first.body, duplicate: true });
    expect(unknown.runs.count).toBe(1);
    // An error nobody expected, from a tool that writes, may have done its work as well: its replay is not run again either.
    const crashed = await tool('call_tool', call(grant.turn, 'probe_boom', { text: 'a' }), as('call-4'));
    expect(crashed.body).toMatchObject({ outcome: 'error', result: { outcomeUnknown: true } });
    expect((await tool('call_tool', call(grant.turn, 'probe_boom', { text: 'a' }), as('call-4'))).body).toEqual({ ...crashed.body, duplicate: true });
    expect(crashing.runs.count).toBe(1);
    // A failure that claims nothing happened is run again, as before; and so is a deliberate new call of the first. Nothing is refused.
    await tool('call_tool', call(grant.turn, 'probe_other', { text: 'a' }), as('call-2'));
    expect((await tool('call_tool', call(grant.turn, 'probe_other', { text: 'a' }), as('call-2'))).body).not.toHaveProperty('duplicate');
    expect(nothing.runs.count).toBe(2);
    await tool('call_tool', call(grant.turn, 'probe_write', { text: 'a' }), as('call-3'));
    expect(unknown.runs.count).toBe(2);
    expect(grant.actions.count).toBe(0);
  });

  it('does not append to a note a second time when the first append could not be confirmed (the real vault_write)', async () => {
    const write = vi.fn(async () => { throw new Error('socket hang up'); });
    const vault = createVaultModule({
      client: { read: async () => null, write, tree: async () => [] } as never,
      indexStore: { supportsVectorSearch: () => false } as never,
      memoryStore: { getSourceMessage: async (messageId: string) => ({ messageId, text: 'Append “Build the pergola.” to Personal/Pergola.md.' }) } as never,
    });
    const conversations = {
      getSession: async () => ({ id: '7', channel: 'chat', language: 'en', startedAt: new Date(), endedAt: null }),
      getMessageSessionId: async () => '7',
      getHistory: async () => ({ messages: [{
        id: '42', sessionId: '7', role: 'dan', text: 'Append “Build the pergola.” to Personal/Pergola.md.', model: null, at: new Date(),
      }] }),
    } as unknown as ConversationStore;
    const { registry, tool } = setup([], {
      tools: vault.tools.filter(({ name }) => name === 'vault_write'), conversationStore: conversations,
      approvalInterpreter: createApprovalInterpreter({ model: async () => JSON.stringify({ verdict: 'approve', confidence: 1 }) }),
    });
    const grant = open(registry);
    grant.discovered.add('vault_write');
    const append = { path: 'Personal/Pergola.md', append: 'Build the pergola.', reason: 'Dan asked for it', automaticCapture: false };

    const first = await tool('call_tool', call(grant.turn, 'vault_write', append), as('call-1'));
    const replay = await tool('call_tool', call(grant.turn, 'vault_write', append), as('call-1'));

    expect(first.body).toMatchObject({ outcome: 'error', result: { outcomeUnknown: true } });
    expect(replay.body).toEqual({ ...first.body, duplicate: true });
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('does not replay browser_do after an unconfirmed internal-browser open or post-action snapshot failure', async () => {
    const owner = config.auth.ownerObjectId;
    const clientId = randomUUID();
    const tabId = 'web-' + randomUUID();
    const tabGrant = randomUUID();
    let mode: 'open_fail' | 'post_click_fail' = 'open_fail';
    const openCalls: string[] = [];
    const actCalls: string[] = [];

    const agent = createBrowserAgent(
      { decide: async () => ({ operation: 'click', targetIndex: 0, confidence: 1 }) },
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' }) },
    );
    const browserDo = createBrowserAgentModule(agent).tools.find((t) => t.name === 'browser_do')!;
    const { app, registry, tool } = setup([], { tools: [browserDo] });

    const broker = app.workspaceCommands;
    const conn = broker.connect(owner, (event, data) => {
      if (event === 'workspace-command') {
        queueMicrotask(() => broker.acknowledge(owner, conn.sessionId, data.command.commandId, true));
      }
      return true;
    }, false, clientId);
    const disconnectBrowser = broker.windowsBrowser.connect(owner, conn.sessionId, (frame) => {
      if (frame.kind === 'cancel') return true;
      queueMicrotask(() => {
        if (frame.kind === 'open') {
          openCalls.push(frame.url);
          broker.windowsBrowser.receipt(owner, conn.sessionId, frame.id, frame.tabId, false, undefined);
        } else if (frame.kind === 'inspect') {
          if (mode === 'post_click_fail' && actCalls.length > 0) {
            broker.windowsBrowser.receipt(owner, conn.sessionId, frame.id, frame.tabId, false, undefined);
          } else {
            broker.windowsBrowser.receipt(owner, conn.sessionId, frame.id, frame.tabId, true, {
              tabId: frame.tabId,
              snapshotId: randomUUID(),
              title: 'Checkout',
              url: 'https://example.org/checkout',
              elements: [{ index: 0, role: 'button', name: 'Submit', value: '' }],
            });
          }
        } else if (frame.kind === 'act') {
          actCalls.push(frame.tabId);
          broker.windowsBrowser.receipt(owner, conn.sessionId, frame.id, frame.tabId, true, { acted: true, action: 'click' });
        }
      });
      return true;
    });
    broker.updateSnapshot(owner, conn.sessionId, {
      device: { kind: 'desktop' },
      contextPanelOpen: true,
      windows: [{ viewId: tabId, title: 'Checkout' }],
    }, clientId);

    const turnGrant = open(registry);
    turnGrant.discovered.add('browser_do');
    bindWindowsTurn('42', { ownerId: owner, clientId, surface: 'browser', tabId, grant: tabGrant });
    try {
      // Case 1: unconfirmed internal open receipt -> outcomeUnknown: true, replay does NOT reopen.
      const openArgs = { goal: 'Open YouTube', url: 'https://www.youtube.com/' };
      const firstOpen = await tool('call_tool', call(turnGrant.turn, 'browser_do', openArgs), as('browser-open-1'));
      const replayOpen = await tool('call_tool', call(turnGrant.turn, 'browser_do', openArgs), as('browser-open-1'));
      expect(firstOpen.body).toMatchObject({ outcome: 'error', result: { outcomeUnknown: true } });
      expect(replayOpen.body).toEqual({ ...firstOpen.body, duplicate: true });
      expect(openCalls).toHaveLength(1);

      // Case 2: click succeeded, then verification snapshot failed -> outcomeUnknown: true, replay does NOT double-click.
      mode = 'post_click_fail';
      const clickArgs = { goal: 'Click Submit' };
      const firstClick = await tool('call_tool', call(turnGrant.turn, 'browser_do', clickArgs), as('browser-click-1'));
      const replayClick = await tool('call_tool', call(turnGrant.turn, 'browser_do', clickArgs), as('browser-click-1'));
      expect(firstClick.body).toMatchObject({ outcome: 'error', result: { outcomeUnknown: true } });
      expect(replayClick.body).toEqual({ ...firstClick.body, duplicate: true });
      expect(actCalls).toHaveLength(1);
    } finally {
      releaseWindowsTurn('42');
      disconnectBrowser();
      conn.close();
    }
  });

  it('says an action may have gone through when the route fails after the tool could have run, and not when it was rejected before', async () => {
    const write = counting('probe_write', { defaultEffect: 'action' });
    const read = counting('probe_read', { defaultEffect: 'read' });
    const { app, registry, tool } = setup([], { tools: [write.tool, read.tool] });
    let status = 500;
    app.addHook('onSend', async (request, reply, payload) => {
      if (request.url.startsWith('/tools/probe_')) void reply.code(status);
      return payload;
    });
    const grant = open(registry);
    for (const name of ['probe_write', 'probe_read']) grant.discovered.add(name);
    const lost = await tool('call_tool', call(grant.turn, 'probe_write', { text: 'a' }), as('call-1'));
    expect(lost.isError).toBe(true);
    expect(lost.body).toMatchObject({ outcome: 'error', result: { outcomeUnknown: true } });
    expect(lost.body?.result.error).toMatch(/may or may not have gone through/u);
    // The write ran once; its replay is answered with that and does not run it again.
    expect((await tool('call_tool', call(grant.turn, 'probe_write', { text: 'a' }), as('call-1'))).body).toEqual({ ...lost.body, duplicate: true });
    expect(write.runs.count).toBe(1);
    // A read cannot have changed anything; and a route that said no before the tool started changed nothing either.
    expect((await tool('call_tool', call(grant.turn, 'probe_read', { text: 'a' }))).body?.result)
      .toEqual({ error: 'The tool could not run. Nothing is confirmed as done.' });
    status = 503;
    expect((await tool('call_tool', call(grant.turn, 'probe_write', { text: 'b' }), as('call-2'))).body?.result)
      .toEqual({ error: 'The tool could not run. Nothing is confirmed as done.' });
  });

  it('reports a write as written when only its audit row was lost, and does not write it again on the replay', async () => {
    const write = counting('probe_write', { defaultEffect: 'action' });
    const { registry, tool } = setup([], { tools: [write.tool], auditDown: true });
    const grant = open(registry);
    grant.discovered.add('probe_write');
    const first = await tool('call_tool', call(grant.turn, 'probe_write', { text: 'a' }), as('call-1'));
    expect(first.isError).toBe(false);
    expect(first.body).toMatchObject({ outcome: 'ok', result: { run: 1 } });
    expect((await tool('call_tool', call(grant.turn, 'probe_write', { text: 'a' }), as('call-1'))).body).toEqual({ ...first.body, duplicate: true });
    expect(write.runs.count).toBe(1);
    expect(grant.actions.count).toBe(1);
  });

  it('finds the identity of a request in its meta only: a string call id under a key ending in call_id or callId', () => {
    expect(requestIdentity({ progressToken: 'p', toolCallId: 'abc-1' })).toBe('call:abc-1');
    expect(requestIdentity({ call_id: 'c.2:x-3' })).toBe('call:c.2:x-3');
    expect(requestIdentity({ 'x-ms-call-id': 'c4' })).toBe('call:c4');
    // A value that is not a short token, a key that is not a call id and a missing meta give no identity. The JSON-RPC id is never one.
    expect(requestIdentity({ call_id: 'not a call id!', progressToken: 'p' })).toBeUndefined();
    expect(requestIdentity({ call_id: 7 })).toBeUndefined();
    expect(requestIdentity({ callIdentifier: 'x', session: 'y' })).toBeUndefined();
    expect(requestIdentity({ progressToken: 'p' })).toBeUndefined();
    expect(requestIdentity(undefined)).toBeUndefined();
    expect(requestIdentity(null)).toBeUndefined();
  });

  it('writes one ledger line per call with its name, outcome, size, channel, provider, replay state and a hash of the turn, and no argument, result or reference', async () => {
    const write = counting('probe_write', { defaultEffect: 'action' });
    const { registry, tool, ledger, logged } = setup([], { tools: [write.tool] });
    const grant = open(registry);
    const found = await tool('find_tools', { turn: grant.turn, query: 'probewrite' });
    const first = await tool('call_tool', call(grant.turn, 'probe_write', { text: 'argument-secret-7f3a' }), as('call-1'));
    const replay = await tool('call_tool', call(grant.turn, 'probe_write', { text: 'argument-secret-7f3a' }), as('call-1'));
    const repeat = await tool('call_tool', call(grant.turn, 'probe_write', { text: 'argument-secret-7f3a' }), as('call-2'));
    const missing = await tool('call_tool', call(grant.turn, 'probe_missing', { text: 'argument-secret-7f3a' }));
    const hash = createHash('sha256').update(grant.turn).digest('hex').slice(0, 8);
    const line = (name: string, reply: { text?: string | undefined }, fields: Record<string, unknown>) => ({
      level: 30, time: expect.any(Number), service: 'jarvis-backend', msg: 'pi.mcp_tool', tool: name, elapsedMs: expect.any(Number),
      resultBytes: Buffer.byteLength(reply.text!), truncated: false, duplicate: false, sameArgsRepeat: false, replayCheck: 'no_id',
      turnHash: hash, channel: 'chat', provider: 'local', ...fields,
    });
    // A request without a call id has nothing to be recognised by; the ones that carry one list their meta key names.
    const withCallId = { replayCheck: 'on', metaKeys: ['tool_call_id'] };
    expect(ledger()).toEqual([
      line('find_tools', found, { outcome: 'ok' }),
      line('probe_write', first, { outcome: 'ok', ...withCallId }),
      line('probe_write', replay, { outcome: 'ok', duplicate: true, ...withCallId }),
      line('probe_write', repeat, { outcome: 'ok', sameArgsRepeat: true, ...withCallId }),
      line('probe_missing', missing, { outcome: 'refused' }),
    ]);
    expect(ledger().every(({ elapsedMs }) => elapsedMs >= 0)).toBe(true);
    const everything = logged();
    for (const private_ of ['argument-secret-7f3a', 'result-secret-91bc', grant.turn, 'call-1', 'call-2']) expect(everything).not.toContain(private_);
  });

  it('hands the logger nothing but the ledger fields, before the allow-list sees them', async () => {
    const write = counting('probe_write', { defaultEffect: 'action' });
    const { registry, tool, ledger, logged } = setup([], { tools: [write.tool], rawLog: true });
    const grant = open(registry);
    grant.discovered.add('probe_write');
    await tool('call_tool', call(grant.turn, 'probe_write', { text: 'argument-secret-7f3a' }));
    await tool('call_tool', call(grant.turn, 'probe_write', { text: 'argument-secret-7f3a' }), { meta: { tool_call_id: 'call-secret-3c', progressToken: 'p-secret-5d' } });
    const [plain, withMeta] = ledger();
    const base = ['level', 'time', 'pid', 'hostname', 'reqId', 'msg'];
    const fieldsOf = (line: Json | undefined) => Object.keys(line!).filter((key) => !base.includes(key)).sort();
    const ledgerFields = ['channel', 'duplicate', 'elapsedMs', 'outcome', 'provider', 'replayCheck', 'resultBytes', 'sameArgsRepeat', 'tool', 'truncated', 'turnHash'];
    expect(fieldsOf(plain)).toEqual(ledgerFields);
    // The meta key names are the only thing the door takes from the meta; the values never reach the logger.
    expect(fieldsOf(withMeta)).toEqual([...ledgerFields, 'metaKeys'].sort());
    expect(withMeta!.metaKeys).toEqual(['progressToken', 'tool_call_id']);
    for (const private_ of ['argument-secret-7f3a', 'result-secret-91bc', grant.turn, 'call-secret-3c', 'p-secret-5d']) expect(logged()).not.toContain(private_);
  });

  it('lists the names of the request meta keys on the ledger line, bounded and never their values, so the harness\'s real call-id key can be read from live lines', async () => {
    const { registry, tool, ledger, logged } = setup();
    const grant = open(registry);
    const keys = Array.from({ length: 20 }, (_, index) => `x-key-${String(index).padStart(2, '0')}`);
    await tool('find_tools', { turn: grant.turn, query: 'probe' }, { meta: { 'x-ms-call-id': 'call-secret-3c', 'bad key!': 'v-secret-1', progressToken: 'p-secret-5d' } });
    await tool('find_tools', { turn: grant.turn, query: 'probe' }, { meta: Object.fromEntries(keys.map((key) => [key, 'v-secret-2'])) });
    await tool('find_tools', { turn: grant.turn, query: 'probe' });
    const [named, many, none] = ledger();
    // Sorted; a key with a space or a symbol is dropped by the allow-list.
    expect(named!.metaKeys).toEqual(['progressToken', 'x-ms-call-id']);
    expect(many!.metaKeys).toEqual(keys.slice(0, 12));
    expect(none).not.toHaveProperty('metaKeys');
    for (const private_ of ['call-secret-3c', 'v-secret-1', 'v-secret-2', 'p-secret-5d']) expect(logged()).not.toContain(private_);
  });

  it('writes a ledger line for a forged or closed turn reference without a channel, and still refuses it as before', async () => {
    const write = counting('probe_write', { defaultEffect: 'action' });
    const { registry, tool, ledger } = setup([], { tools: [write.tool] });
    const grant = open(registry);
    grant.discovered.add('probe_write');
    const forgedTurn = 'jt-AAAAAAAAAAAAAAAAAAAAAA';
    const forged = await tool('call_tool', call(forgedTurn, 'probe_write', { text: 'x' }));
    const search = await tool('find_tools', { turn: forgedTurn, query: 'probewrite' });
    registry.close(grant.turn);
    const late = await tool('call_tool', call(grant.turn, 'probe_write', { text: 'x' }));
    for (const reply of [forged, search, late]) expect(reply).toMatchObject({ isError: true, body: { outcome: 'refused' } });
    expect(write.runs.count).toBe(0);
    expect(ledger().map(({ tool: name, outcome, channel, turnHash }) => ({ name, outcome, channel, turnHash }))).toEqual([
      { name: 'probe_write', outcome: 'refused', channel: undefined, turnHash: createHash('sha256').update(forgedTurn).digest('hex').slice(0, 8) },
      { name: 'find_tools', outcome: 'refused', channel: undefined, turnHash: createHash('sha256').update(forgedTurn).digest('hex').slice(0, 8) },
      { name: 'probe_write', outcome: 'refused', channel: undefined, turnHash: createHash('sha256').update(grant.turn).digest('hex').slice(0, 8) },
    ]);
  });

  it('names the channel of the turn: chat, voice, wake or smoke', async () => {
    const { registry, tool, ledger } = setup();
    const activation = (type: 'voice') => ({
      id: '00000000-0000-4000-8000-000000000003', type, source: type, slotKey: null, stateRevision: 0, stateHash: null,
      policyRevision: 'a'.repeat(64), staleSources: 0, disabledSources: [],
    });
    const grants = [
      ['chat', open(registry)],
      ['voice', open(registry, { activation: activation('voice') })],
      ['wake', open(registry, { sessionId: '', messageId: '', brain: { runId: '00000000-0000-4000-8000-000000000004', sent: [], wrote: [], looked: [] } })],
      ['smoke', open(registry, { sessionId: '', messageId: '', smoke: true })],
    ] as const;
    for (const [, grant] of grants) await tool('find_tools', { turn: grant.turn, query: 'probe' });
    expect(ledger().map(({ channel }) => channel)).toEqual(['chat', 'voice', 'wake', 'smoke']);
  });

  it('leaves a read at the cap unchanged and keeps the next result’s array preview valid', async () => {
    const atCap = 'x'.repeat(23_998);
    const rows = [{ text: '"'.repeat(5_000) }, { text: 'y'.repeat(15_000) }];
    const large = counting('probe_large', { defaultEffect: 'read' }, (run) => run === 1 ? atCap : rows);
    const { registry, tool, ledger } = setup([], { tools: [large.tool] });
    const grant = open(registry);
    grant.discovered.add('probe_large');
    const full = await tool('call_tool', call(grant.turn, 'probe_large', {}));
    expect(full.body?.result).toBe(atCap);
    const cut = await tool('call_tool', call(grant.turn, 'probe_large', {}));
    const result = cut.body?.result;
    expect(result).toMatchObject({
      truncated: true, totalCharacters: JSON.stringify(rows).length,
      note: 'Result shortened; narrow the query by limit, date range or path and call again.',
    });
    expect(JSON.parse(result.preview)).toEqual(rows.slice(0, 1));
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(24_000);
    expect(ledger().at(-1)).toMatchObject({
      tool: 'probe_large', outcome: 'ok', truncated: true, resultBytes: Buffer.byteLength(cut.text!),
    });
  });

  it('shortens a calendar read without splitting emoji or cutting its receipt or confirmation', async () => {
    const value = { rows: '😀"\n\\'.repeat(6_000), receipt: { id: 'receipt-42', status: 'delivered' }, confirmation: 'The read finished.' };
    const read = counting('calendar_list_events', { defaultEffect: 'read' }, () => value);
    const { registry, tool, ledger } = setup([], { tools: [read.tool] });
    const grant = open(registry);
    await tool('find_tools', { turn: grant.turn, query: 'calendar_list_events' });
    const readback = await tool('call_tool', call(grant.turn, 'calendar_list_events', {}));
    expect(readback.body).toMatchObject({
      outcome: 'ok', confirmation: 'Looked it up. Result shortened.',
      result: { truncated: true, totalCharacters: JSON.stringify(value).length, receipt: value.receipt, confirmation: value.confirmation },
    });
    const result = readback.body?.result;
    const rows: string = JSON.parse(result.preview).rows;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(value.rows.length);
    expect(rows).not.toMatch(/[\uD800-\uDFFF]/u);
    expect(value.rows.startsWith(rows)).toBe(true);
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(24_000);
    expect(ledger().at(-1)).toMatchObject({ tool: 'calendar_list_events', truncated: true });
  });

  it('keeps a cursor and status fields at the tail of an oversized object result', async () => {
    const rows = [{ text: 'a'.repeat(12_000) }, { text: 'b'.repeat(13_000) }];
    const paging = {
      next: { date: '2026-11-22', key: 'b' },
      hasMore: true,
      pageInfo: { endCursor: 'cursor-2', hasNextPage: true },
      coverage: { continuation: { rows: 'cursor-2' } },
      warning: 'These are retained records, not live data.',
      status: 'available',
    };
    const value = { rows, ...paging, truncated: false };
    const read = counting('probe_paged_read', { defaultEffect: 'read' }, () => value);
    const { registry, tool } = setup([], { tools: [read.tool] });
    const grant = open(registry);
    grant.discovered.add(read.tool.name);
    const cut = await tool('call_tool', call(grant.turn, read.tool.name, {}));
    const result = cut.body?.result;
    expect(result).toMatchObject({ ...paging, sourceTruncated: false, truncated: true, totalCharacters: JSON.stringify(value).length });
    expect(JSON.parse(result.preview)).toEqual({ rows: rows.slice(0, 1) });
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(24_000);
  });

  it('says when the first item is too large rather than returning an apparently empty array', async () => {
    const value = [{ text: 'x'.repeat(25_000) }, { text: 'second row' }];
    const read = counting('probe_large_item', { defaultEffect: 'read' }, () => value);
    const { registry, tool } = setup([], { tools: [read.tool] });
    const grant = open(registry);
    grant.discovered.add(read.tool.name);
    const cut = await tool('call_tool', call(grant.turn, read.tool.name, {}));
    expect(cut.body?.result).toMatchObject({
      preview: '', truncated: true, totalCharacters: JSON.stringify(value).length,
      note: 'Result shortened; the first array item did not fit, so narrow the query.',
    });
  });

  it('returns a large write and its receipt in full, including on replay', async () => {
    const value = { rows: 'x'.repeat(30_000), receipt: { id: 'committed-42' }, confirmation: 'The write was saved.' };
    const write = counting('probe_large_write', { defaultEffect: 'action' }, () => value);
    const { registry, tool, ledger } = setup([], { tools: [write.tool] });
    const grant = open(registry);
    grant.discovered.add(write.tool.name);
    const args = call(grant.turn, write.tool.name, {});
    const original = await tool('call_tool', args, as('call-1'));
    const replay = await tool('call_tool', args, as('call-1'));
    expect(original.body?.result).toEqual(value);
    expect(replay.body).toEqual({ ...original.body, duplicate: true });
    expect(write.runs.count).toBe(1);
    expect(ledger().map(({ truncated }) => truncated)).toEqual([false, false]);
  });

  it('records the provider of a remote tool, still runs a remote repeat each time, and writes a line when the call throws', async () => {
    const remoteCalls: string[] = [];
    let failing = false;
    const github: RemoteMcpBridge = {
      prefix: 'gh_', label: 'GitHub', status: () => ({ state: 'ready' }), warm: vi.fn(),
      tools: async () => [{
        name: 'gh_issue_read', description: 'GitHub: read an issue', inputSchema: { type: 'object' }, moduleId: 'github',
        execute: async () => { throw new Error('Remote tools run through the bridge'); },
      }],
      call: async (name) => {
        if (failing) throw new Error('bridge-secret-5d1e');
        remoteCalls.push(name);
        return { outcome: 'ok', result: { title: 'remote' } };
      },
    };
    const { registry, tool, ledger, logged } = setup([github]);
    const grant = open(registry);
    await tool('find_tools', { turn: grant.turn, query: 'github issue read' });
    expect(grant.discovered.has('gh_issue_read')).toBe(true);
    const first = await tool('call_tool', call(grant.turn, 'gh_issue_read', { issue_number: 1 }));
    const repeat = await tool('call_tool', call(grant.turn, 'gh_issue_read', { issue_number: 1 }));
    expect(remoteCalls).toEqual(['gh_issue_read', 'gh_issue_read']);
    expect(first.body).not.toHaveProperty('duplicate');
    expect(repeat.body).not.toHaveProperty('duplicate');
    failing = true;
    await tool('call_tool', call(grant.turn, 'gh_issue_read', { issue_number: 2 }));
    expect(ledger().map(({ tool: name, provider, outcome, duplicate }) => [name, provider, outcome, duplicate])).toEqual([
      ['find_tools', 'gh_', 'ok', false], ['gh_issue_read', 'gh_', 'ok', false], ['gh_issue_read', 'gh_', 'ok', false],
      ['gh_issue_read', 'gh_', 'error', false],
    ]);
    const thrown = ledger().at(-1)!;
    expect(thrown.channel).toBe('chat');
    expect(logged()).not.toContain('bridge-secret-5d1e');
  });

  it('keeps refused and definitely failed calls beside ok ones in Chat turn receipts for a broken turn', async () => {
    const okWrite: JarvisTool = {
      name: 'probe_ok_write',
      description: 'Write successfully',
      inputSchema: { type: 'object' },
      execution: { defaultEffect: 'action' },
      receipt: {
        intent: () => 'save the item',
        changed: () => 'Saved the item.',
      },
      execute: async () => ({ saved: true }),
    };
    const refusedWrite: JarvisTool = {
      name: 'probe_refused_write',
      description: 'Refuse a write',
      inputSchema: { type: 'object' },
      execution: { defaultEffect: 'action' },
      execute: async () => { throw new ToolRefusal('The target does not exist.'); },
    };
    const failedWrite: JarvisTool = {
      name: 'probe_failed_write',
      description: 'Fail a write cleanly',
      inputSchema: { type: 'object' },
      execution: { defaultEffect: 'action' },
      execute: async () => { throw new ToolFailure('The downstream service is unavailable.'); },
    };
    const uncertainWrite: JarvisTool = {
      name: 'probe_uncertain_write',
      description: 'Fail with unknown outcome',
      inputSchema: { type: 'object' },
      execution: { defaultEffect: 'action' },
      execute: async () => { throw new ToolFailure('The save may have gone through.', { outcomeUnknown: true }); },
    };
    const { registry, tool } = setup([], { tools: [okWrite, refusedWrite, failedWrite, uncertainWrite] });
    const grant = open(registry);
    for (const name of ['probe_ok_write', 'probe_refused_write', 'probe_failed_write', 'probe_uncertain_write']) {
      grant.discovered.add(name);
    }
    await tool('call_tool', call(grant.turn, 'probe_ok_write', {}), as('c-1'));
    await tool('call_tool', call(grant.turn, 'probe_refused_write', {}), as('c-2'));
    await tool('call_tool', call(grant.turn, 'probe_failed_write', {}), as('c-3'));
    await tool('call_tool', call(grant.turn, 'probe_uncertain_write', {}), as('c-4'));

    expect(grant.receipts).toEqual([
      { confirmation: 'Saved the item.', action: true, area: 'probe', answer: 'Saved the item.', changed: true },
      { confirmation: 'Not done. The target does not exist.', action: true, area: 'probe', failed: true },
      { confirmation: 'Not done. The downstream service is unavailable.', action: true, area: 'probe', failed: true },
      { confirmation: 'The save may have gone through.', action: true, area: 'probe', failed: true, unresolved: {} },
    ]);
  });

  it('counts a call whose own result reports a refused status as not done, though it answered at the transport level', async () => {
    const statusWrite: JarvisTool = {
      name: 'probe_status_write',
      description: 'Answer ok but report a refusal',
      inputSchema: { type: 'object' },
      execution: { defaultEffect: 'action' },
      execute: async () => ({ ok: false, status: 'refused', dispatched: true }),
    };
    const { registry, tool } = setup([], { tools: [statusWrite] });
    const grant = open(registry);
    grant.discovered.add('probe_status_write');
    await tool('call_tool', call(grant.turn, 'probe_status_write', {}), as('c-5'));
    expect(grant.receipts).toHaveLength(1);
    expect(grant.receipts[0]).toMatchObject({ action: true, failed: true });
    // A refusal is no completed action: the activation is not classified as having acted, so Insights stays honest.
    expect(grant.actions.count).toBe(0);
  });

  it('records the owner-facing words of a successful read on the receipt only, never in what the model or the log sees', async () => {
    const words = 'Words only the owner is told, never the model.';
    const read = counting('probe_readable', { defaultEffect: 'read' }, () => ({ events: [] }));
    const readable: JarvisTool = { ...read.tool, readout: result => ((result as { events?: unknown[] }).events?.length === 0 ? words : undefined) };
    const throwing: JarvisTool = { ...counting('probe_throwing', { defaultEffect: 'read' }).tool, readout: () => { throw new Error('boom'); } };
    const refusedRead: JarvisTool = {
      ...counting('probe_refused_read', { defaultEffect: 'read' }).tool, readout: () => words,
      execute: async () => { throw new ToolRefusal('Not allowed.'); },
    };
    const { registry, tool, logged } = setup([], { tools: [readable, throwing, refusedRead] });
    const grant = open(registry);
    for (const name of ['probe_readable', 'probe_throwing', 'probe_refused_read']) grant.discovered.add(name);
    const answered = await tool('call_tool', call(grant.turn, 'probe_readable', {}), as('r-1'));
    await tool('call_tool', call(grant.turn, 'probe_throwing', {}), as('r-2'));
    await tool('call_tool', call(grant.turn, 'probe_refused_read', {}), as('r-3'));
    expect(grant.receipts).toEqual([
      { confirmation: 'Looked it up.', action: false, area: 'probe', answer: words, ref: 'r1' },
      { confirmation: 'Looked it up.', action: false, area: 'probe', ref: 'r2' },
      { confirmation: 'Not done. Not allowed.', action: false, area: 'probe', failed: true },
    ]);
    expect(answered.text).not.toContain(words);
    expect(logged()).not.toContain(words);
  });

  it('hands the language of the turn to the readout, and English when the turn has none', async () => {
    const seen: Array<string | undefined> = [];
    const read = counting('probe_readable', { defaultEffect: 'read' }, () => ({ events: [] }));
    const readable: JarvisTool = { ...read.tool, readout: (_result, _input, language) => { seen.push(language); return 'Words.'; } };
    const { registry, tool } = setup([], { tools: [readable] });
    const danish = open(registry);
    danish.language = 'da';
    danish.discovered.add('probe_readable');
    await tool('call_tool', call(danish.turn, 'probe_readable', {}), as('l-1'));
    const unknown = open(registry);
    unknown.discovered.add('probe_readable');
    await tool('call_tool', call(unknown.turn, 'probe_readable', {}), as('l-2'));
    expect(seen).toEqual(['da', undefined]);
  });

  it('tells a tool registered tomorrow with only a declared list, beside a write and a refused read, in both languages', async () => {
    const listing = listReadout({
      items: 'rows', noun: { en: { one: 'widget', many: 'widgets' }, da: { one: 'dims', many: 'dimser' } }, describe: row => [row.label],
    });
    const lookup: JarvisTool = {
      ...counting('probe_widgets', { defaultEffect: 'read' }, () => ({ rows: [{ label: 'Blue widget', secret: 'ROW-SECRET' }, { label: 'Red\u200b' }], truncated: false })).tool,
      readout: listing,
    };
    const emptyLookup: JarvisTool = { ...counting('probe_widgets_none', { defaultEffect: 'read' }, () => ({ rows: [], truncated: true })).tool, readout: listing };
    const bareLookup = counting('probe_bare', { defaultEffect: 'read' }, () => ({ rows: [{ label: 'x' }] })).tool;
    const refusedLookup: JarvisTool = {
      ...counting('probe_refused', { defaultEffect: 'read' }).tool, readout: listing,
      execute: async () => { throw new ToolRefusal('Not allowed.'); },
    };
    const write = counting('calendar_update_event', { defaultEffect: 'action' }, () => ({ saved: true }), meetingReceipt);
    const { registry, tool } = setup([], { tools: [lookup, emptyLookup, bareLookup, refusedLookup, write.tool] });
    const grant = open(registry);
    for (const name of ['probe_widgets', 'probe_widgets_none', 'probe_bare', 'probe_refused', 'calendar_update_event']) grant.discovered.add(name);
    await tool('call_tool', call(grant.turn, 'probe_widgets', {}), as('n-1'));
    expect(grant.receipts).toHaveLength(1);
    const found = (language: 'da' | 'en') => recoveryWords({ receipts: grant.receipts, language, unverified: false, effects: false });
    expect(found('en')).toEqual({
      words: 'I found 2 widgets. Blue widget. Red.', spoken: 'I found 2 widgets. Blue widget. Red.', told: true, answered: true, readSucceeded: true,
    });
    const danish = open(registry);
    danish.language = 'da';
    danish.discovered.add('probe_widgets');
    await tool('call_tool', call(danish.turn, 'probe_widgets', {}), as('n-da'));
    expect(recoveryWords({ receipts: danish.receipts, language: 'da', unverified: false, effects: false }).words).toBe('Jeg fandt 2 dimser. Blue widget. Red.');
    await tool('call_tool', call(grant.turn, 'calendar_update_event', { text: 'Weekly sync' }), as('n-4'));
    await tool('call_tool', call(grant.turn, 'probe_widgets_none', {}), as('n-2'));
    expect(found('en').words).toContain("I couldn't see all of them, so I can't say there are no widgets.");
    await tool('call_tool', call(grant.turn, 'probe_bare', {}), as('n-3'));
    await tool('call_tool', call(grant.turn, 'probe_refused', {}), as('n-5'));
    expect(grant.receipts).toHaveLength(5);
    const mixed = found('en');
    // The write is told first and never stands for the answer. The list read before it shares its module, so it may describe a state
    // the write changed: it is still told, after a plain mark that it is from before. A read after the write is told as is, and a read
    // with nothing to tell or a refused read is said once and plainly.
    expect(mixed.words).toBe([
      'I renamed the meeting "Weekly sync".',
      "I couldn't see all of them, so I can't say there are no widgets.",
      recoveryCopy.earlier.en,
      'I found 2 widgets. Blue widget. Red.',
      recoveryCopy.replyNotWritten.en,
      `Lookup: ${recoveryCopy.generic.en}`,
    ].join(' '));
    expect(mixed).toMatchObject({ told: true, answered: false, readSucceeded: true });
    expect(grant.receipts.filter(receipt => receipt.action)).toHaveLength(1);
  });
});

describe('one effect per intended wake action', () => {
  const issueReceipt: ToolReceipt = {
    intent: input => `create ${about('issue', input.text)}`,
    changed: (result, input) => (result.saved === true ? `I created ${about('issue', input.text)}.` : undefined),
  };
  /** A door with one additive tool; wakes opened on it share the receipt store, as two processes share SQL. */
  function door(work: () => unknown = () => ({ saved: true }), receipts = memoryActionReceipts(config.auth.ownerObjectId)) {
    const write = counting('create_issue', { defaultEffect: 'action' }, work, issueReceipt);
    const { registry, tool } = setup([], { tools: [write.tool], actionReceipts: receipts });
    const wake = (sources?: string[], runId: string = randomUUID()) => {
      const grant = registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '', messageId: '', signal: live(), brain: {
        runId, sent: [], wrote: [], looked: [], actions: [], ...(sources ? { sources } : {}),
      } });
      grant.discovered.add('create_issue');
      return grant;
    };
    const create = (grant: ReturnType<typeof wake>, text: string, callId: string, extra: Record<string, unknown> = {}) =>
      tool('call_tool', { turn: grant.turn, name: 'create_issue', arguments: { text }, ...extra }, { meta: { tool_call_id: callId } });
    return { write, receipts, wake, create };
  }
  /** Sends two calls at once while the tool is busy, and releases it once every call has run or been answered. */
  async function atOnce(state: ReturnType<typeof door>, gate: PromiseWithResolvers<void>, calls: Array<() => ReturnType<ReturnType<typeof door>['create']>>) {
    let answered = 0;
    const sent = calls.map(send => send().then(answer => { answered += 1; return answer; }));
    await vi.waitFor(() => expect(state.write.runs.count + answered).toBeGreaterThanOrEqual(calls.length));
    gate.resolve();
    return (await Promise.all(sent)).map(answer => answer.body?.outcome).sort();
  }
  const busy = () => {
    const gate = Promise.withResolvers<void>();
    return { gate, state: door(() => gate.promise.then(() => ({ saved: true }))) };
  };

  it('runs two identical calls of one wake that arrive at once only once', async () => {
    const { gate, state } = busy();
    const grant = state.wake(['event-1']);
    const outcomes = await atOnce(state, gate, [() => state.create(grant, 'Fix login', 'a'), () => state.create(grant, 'Fix login', 'b')]);
    expect(state.write.runs.count).toBe(1);
    expect(outcomes).toEqual(['ok', 'refused']);
    expect(grant.brain?.actions).toHaveLength(1);
  }, 15_000);

  it('runs one create when two wakes for the same change race each other', async () => {
    const { gate, state } = busy();
    const [one, two] = [state.wake(['event-1']), state.wake(['event-1'])];
    // Both wakes look for an earlier attempt before either has recorded one, as two processes would.
    const look = state.receipts.earlierAttempt.bind(state.receipts);
    const both = Promise.withResolvers<void>();
    let looked = 0;
    vi.spyOn(state.receipts, 'earlierAttempt').mockImplementation(async (...args) => {
      const found = await look(...args);
      if (++looked === 2) both.resolve();
      await both.promise;
      return found;
    });
    const outcomes = await atOnce(state, gate, [() => state.create(one, 'Fix login', 'a'), () => state.create(two, 'Fix login', 'b')]);
    expect(state.write.runs.count).toBe(1);
    expect(outcomes).toEqual(['ok', 'refused']);
  }, 15_000);

  it('does not create the same issue twice in a later round of the wake', async () => {
    const { write, wake, create } = door();
    const grant = wake(['event-1']);
    await create(grant, 'Fix login', 'round-1');
    const again = await create(grant, 'Fix login', 'round-2');
    expect(again.body).toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining('already') } });
    expect(write.runs.count).toBe(1);
    expect(grant.brain?.actions).toHaveLength(1);
  }, 15_000);

  it('allows independent actions on one source across judgments', async () => {
    const { write, wake, create } = door();
    await create(wake(['event-1']), 'Fix login', 'a');
    expect((await create(wake(['event-1']), 'Rotate key', 'b')).body?.outcome).toBe('ok');
    expect(write.runs.count).toBe(2);
  });

  it('never sends an action whose outcome is unknown again, however it is worded', async () => {
    const { write, wake, create } = door(() => { throw new ToolFailure('No answer.', { outcomeUnknown: true }); });
    const grant = wake(['event-1']);
    await create(grant, 'Fix login', 'a');
    expect((await create(grant, 'Fix login', 'b')).body?.outcome).toBe('refused');
    expect((await create(grant, 'Sign-in is broken', 'c')).body?.outcome).toBe('refused');
    expect(write.runs.count).toBe(1);
  }, 15_000);

  it('uses the run identity for a retry without a source and permits a later independent request', async () => {
    const { write, wake, create } = door();
    const runId = randomUUID();
    await create(wake(undefined, runId), 'Fix login', 'a');
    expect((await create(wake(undefined, runId), 'Fix login', 'b')).body?.outcome).toBe('refused');
    expect((await create(wake(), 'Fix login', 'c')).body?.outcome).toBe('ok');
    expect(write.runs.count).toBe(2);
  }, 15_000);

  it('does not repeat a legacy effect on retained work, even after its notification was delivered', async () => {
    const { receipts, write, wake, create } = door();
    const source = randomUUID();
    const prior = { id: randomUUID(), runId: randomUUID(), tool: 'create_issue', certainty: 'unconfirmed' as const,
      confirmation: 'Could not verify the write.', eventRef: source };
    await receipts.record(prior);
    receipts.cover(config.auth.ownerObjectId, prior.runId, [prior.id], '41');
    expect(receipts.pending()).toEqual([]);
    const grant = wake([source, randomUUID()]);
    expect((await create(grant, 'Fix login', 'a')).body?.outcome).toBe('refused');
    expect(grant.brain!.reconciliationRequired).toEqual(new Set([source]));
    expect(write.runs.count).toBe(0);
    expect((await create(wake([randomUUID()]), 'Fix login', 'b')).body?.outcome).toBe('ok');
  });

  it('keeps possible legacy sources when no event was identified and never mistakes a version hash for an event', async () => {
    const { receipts, write, wake, create } = door();
    await receipts.record({ id: randomUUID(), runId: randomUUID(), tool: 'create_issue',
      certainty: 'unconfirmed', confirmation: 'Could not verify the write.' });
    const retained = [randomUUID(), randomUUID()];
    const grant = wake([...retained, 'a'.repeat(64)]);
    expect((await create(grant, 'Fix login', 'a')).body?.outcome).toBe('refused');
    expect(grant.brain!.reconciliationRequired).toEqual(new Set(retained));
    expect(write.runs.count).toBe(0);
  });

  it('runs the same create again for a different change', async () => {
    const { write, wake, create } = door();
    await create(wake(['event-1']), 'Fix login', 'a');
    expect((await create(wake(['event-2']), 'Fix login', 'b')).body?.outcome).toBe('ok');
    expect(write.runs.count).toBe(2);
  }, 15_000);

  it('allows a different intent without overriding exact replay in one wake', async () => {
    const { write, wake, create } = door();
    const grant = wake(['event-1']);
    await create(grant, 'Fix login for case #73', 'a');
    expect((await create(grant, 'Fix login for case #73', 'c')).body?.outcome).toBe('refused');
    expect(write.runs.count).toBe(1);
    expect((await create(grant, 'Rotate the key', 'd')).body?.outcome).toBe('ok');
    expect(write.runs.count).toBe(2);
  }, 15_000);

  it('permits twelve different creates without model annotations', async () => {
    const { write, wake, create } = door();
    const grant = wake(['event-1']);
    for (let i = 0; i < 12; i++) {
      const title = 'Case ' + i;
      const response = await create(grant, title, 'try-' + i);
      expect(response.body?.outcome).toBe('ok');
    }
    expect(write.runs.count).toBe(12);
  });

  it('lets a distinct concurrent create proceed independently', async () => {
    const { gate, state } = busy();
    const grant = state.wake(['event-1']);
    const first = state.create(grant, 'Fix login', 'a');
    await vi.waitFor(() => expect(state.write.runs.count).toBe(1));
    const other = 'Rotate the key';
    const second = state.create(grant, other, 'b');
    await vi.waitFor(() => expect(state.write.runs.count).toBe(2));
    gate.resolve();
    expect((await first).body?.outcome).toBe('ok');
    expect((await second).body?.outcome).toBe('ok');
    expect(state.write.runs.count).toBe(2);
  }, 15_000);

  it('dispatches nothing when the action cannot be reserved first', async () => {
    const receipts = memoryActionReceipts(config.auth.ownerObjectId);
    vi.spyOn(receipts, 'record').mockRejectedValue(new Error('store is down'));
    const { write, wake, create } = door(undefined, receipts);
    const grant = wake(['event-1']);
    expect((await create(grant, 'Fix login', 'a')).body?.outcome).toBe('refused');
    expect(write.runs.count).toBe(0);
    expect(grant.brain?.actions).toEqual([]);
  }, 15_000);
});

describe('what the door records for an action that only presents something', () => {
  const presenter = { name: 'probe_present', receipt: undefined };
  const view = { artifactId: 'a1', version: 1, confirmation: 'Showing it.' };
  const observe = (over: { result?: unknown; outcome?: 'ok' | 'refused' | 'error'; unknown?: boolean; shown?: boolean; tool?: typeof presenter } = {}) =>
    observedWriteOutcome(over.tool ?? presenter, 'action', over.outcome ?? 'ok', {}, 'result' in over ? over.result : view, over.unknown ?? false, over.shown);

  it('settles a successful call whose presentation the route confirmed as visible, though its result has no write marker', () => {
    expect(observe({ shown: true })).toMatchObject({ outcome: 'ok', changed: false });
    expect(observe({ shown: true })).not.toHaveProperty('outcomeUnknown');
  });

  it.each([
    ['a presentation the route did not confirm', {}],
    ['a result that reports a partial status', { result: { ...view, status: 'partial' }, shown: true }],
    ['an unverified status', { result: { ...view, status: 'unverified' }, shown: true }],
    ['an error that says the work may have happened', { outcome: 'error' as const, unknown: true, shown: true }],
  ])('stays unconfirmed for %s', (_name, over) => {
    expect(observe(over)).toMatchObject({ outcomeUnknown: true });
  });

  it('keeps a tool that declares its own receipt to that declaration, shown or not', () => {
    const declared = { name: 'probe_saved', receipt: meetingReceipt };
    expect(observe({ tool: declared, result: { saved: true }, shown: true })).toMatchObject({ changed: true });
    expect(observe({ tool: declared, result: {}, shown: true })).not.toHaveProperty('outcomeUnknown');
  });
});
