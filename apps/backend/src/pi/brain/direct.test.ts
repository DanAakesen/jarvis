import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../app.js';
import { createPiAuth } from '../../auth/pi-credential.js';
import { loadConfig } from '../../config.js';
import { coreModule } from '../../core/index.js';
import type { ModelCatalogue } from '../../core/model-catalog.js';
import type { SettingsStore } from '../../core/settings.js';
import type { JarvisTool } from '../../core/tool-registry.js';
import type { PiActionReceiptStore } from '../../database/pi-action-receipts.js';
import { createMemoryEventQueueStore } from '../../proactive/events/event-queue.js';
import { createPriorityService } from '../../proactive/events/priority/service.js';
import { createMemoryProactiveStore } from '../../proactive/store.js';
import { createPiActivationService } from '../activation.js';
import { createPiArea } from '../area.js';
import { PI_BACKGROUND_MODEL_KEY } from '../background-settings.js';
import { createPiGateway, type PiBrainSelection, type PiGateway } from '../gateway.js';
import { createPiRoutes } from '../routes.js';
import { createMemoryPiSituationStore, createPiSituationService } from '../situation.js';
import { createMemoryPiStore } from '../store.js';
import { createPiTurnRegistry } from '../turns.js';
import { memoryActionReceipts, memoryConversations, memoryVault } from './brain.testkit.js';
import { createBrainComms } from './comms.js';
import { composePiBrain, type PiBrainComposition } from './composition.js';
import { createDecisionLog } from './decision-log.js';
import { createDirectBrain, servedSelectedModel } from './direct.js';
import type { PiDoorFactory } from './door.js';
import { brainHealth } from './health.js';
import { BRAIN_ROUTE_KEY, type BrainRoutePin } from './route.js';
import { MIN_WAKE_GAP_MS, createBrain } from './runner.js';

// The model is scripted; the gateway, activation, tool door and tool dispatch are the real ones.
const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const owner = config.auth.ownerObjectId;
const project = 'https://fixture.services.ai.azure.com/api/projects/jarvis';
const terra: PiBrainSelection = { model: 'gpt-6.1-terra', underlyingModel: 'gpt-6.1-terra', effort: 'low' };
const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

interface Body {
  readonly model: string;
  readonly instructions: string;
  readonly input: Array<Record<string, unknown>>;
  readonly tools: Array<{ name: string; parameters: { properties?: Record<string, unknown> } }>;
}
type Reply = (body: Body) => Response | Promise<Response>;

const call = (name: string, args: unknown, callId: string = randomUUID()) =>
  ({ type: 'function_call', call_id: callId, name, arguments: JSON.stringify(args) });
const say = (text: string) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const answered = (output: unknown[], extra: Record<string, unknown> = {}): Response => Response.json({
  id: 'resp_1', status: 'completed', model: 'gpt-6.1-terra-2026-06-01', output,
  usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 100 }, ...extra,
});
const outputs = (body: Body) => body.input.filter((item) => item.type === 'function_call_output').map((item) => String(item.output));

async function setup(replies: Reply[] = [], options: {
  selection?: PiBrainSelection | undefined; transport?: boolean; fallback?: Reply; token?: () => Promise<string>;
  now?: () => Date; actionReceipts?: PiActionReceiptStore;
  /** Takes the transport and its tool door from the backend composition instead. */
  compose?: (fetcher: typeof fetch, turns: ReturnType<typeof createMemoryPiStore>) => PiBrainComposition;
} = {}) {
  const selection = 'selection' in options ? options.selection : terra;
  const now = options.now ?? (() => new Date('2026-11-16T10:00:00Z'));
  const registry = createPiTurnRegistry();
  const auth = createPiAuth(config.auth.tenantId, 'A'.repeat(43));
  const proactive = createMemoryProactiveStore(owner);
  const situation = createPiSituationService({ owner, proactive, now, store: createMemoryPiSituationStore(), sources: [] });
  const store = createMemoryPiStore(now);
  const ran: string[] = [];
  const probes: JarvisTool[] = ['list_projects', 'create_issue'].map((name) => ({
    name, description: `Probe ${name}. Keyword: probe.`,
    ...(name === 'create_issue' ? { receipt: { intent: () => 'create a probe issue', changed: () => 'I created a probe issue.' } } : {}),
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    execute: async (_input, request) => { ran.push(`${name}:${String(request.headers['x-jarvis-message-id'])}`); return { ok: true }; },
  }));
  const sent: Array<{ url: string; body: Body }> = [];
  const modelFetch = vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as Body;
    sent.push({ url, body });
    const next = replies.shift() ?? options.fallback;
    if (!next) throw new Error('unexpected model request');
    return next(body);
  });
  const composed = options.compose?.(modelFetch as unknown as typeof fetch, store);
  let door: PiDoorFactory | undefined;
  const directBrain = composed?.directBrain ?? createDirectBrain({
    projectEndpoint: project, selection: () => selection, door: () => door,
    getToken: options.token ?? (async () => 'token'),
    instructions: async () => ({ instructions: 'PI rules', skills: [
      { name: 'jarvis-brain', description: 'Wake rules', instructions: 'BRAIN SKILL' },
      { name: 'health-coach', description: 'Health coaching', instructions: 'HEALTH SKILL' },
    ] }),
    fetcher: modelFetch as unknown as typeof fetch,
  });
  // Any request on Chat's side (a conversation or the managed agent) fails the wake and is visible here.
  const chatFetch = vi.fn(async () => { throw new Error('Chat must not be used'); });
  const usage: Array<Record<string, unknown>> = [];
  const logs: Array<[string, Record<string, unknown>]> = [];
  const runtime = vi.fn();
  const gateway: PiGateway = createPiGateway({
    owner, now, registry, activations: createPiActivationService({ registry, situation }),
    projectEndpoint: project, agentName: 'jarvis-pi', monthlyCapDkk: 20, timeZone: 'Europe/Copenhagen', store,
    context: async () => 'Soul', getToken: async () => 'token', fetcher: chatFetch as unknown as typeof fetch,
    recordUsage: async (record) => { usage.push({ ...record }); }, log: (event, fields) => { logs.push([event, fields]); },
    onRuntimeTurn: runtime, ...(options.transport === false ? {} : { directBrain }),
  });
  const app = buildApp(config, undefined, {
    modules: [coreModule, { id: 'probe', tools: probes, registerRoutes: async () => {} }, {
      id: 'pi', tools: [],
      registerRoutes: createPiRoutes({
        gateway, registry, auth, monthlyCapDkk: 20, situation, actionReceipts: options.actionReceipts,
        onDoor: composed?.onDoor ?? ((factory) => { door = factory; }),
      }),
    }],
    auth: async () => ({ objectId: owner, tenantId: config.auth.tenantId, displayName: 'Owner' }),
    toolCallStore: { record: async () => {} },
    piAuth: auth,
  });
  apps.push(app);
  await app.ready();
  const wake = (extra: Partial<Parameters<PiGateway['runBrain']>[0]> = {}) => gateway.runBrain(
    { runId: randomUUID(), body: 'WAKE: a meeting moved', route: 'direct', ...extra }, new AbortController().signal,
  );
  const brainLog = () => logs.find(([event]) => event === 'pi.brain_run')?.[1];
  return { gateway, registry, proactive, store, ran, sent, modelFetch, chatFetch, usage, runtime, wake, brainLog };
}

describe('the direct background route', () => {
  it('runs a wake on PI’s own deployment through the tool door, with no agent, conversation or Chat model', async () => {
    const t = await setup([
      () => answered([call('find_tools', { query: 'probe' })]),
      () => answered([call('call_tool', { name: 'list_projects', arguments: {} })]),
      () => answered([say('Nothing needs you.')]),
    ]);
    const result = await t.wake({ runId: 'run-direct' });
    expect(result).toMatchObject({ ok: true, outcome: 'ok', text: 'Nothing needs you.', costStatus: 'verified', rounds: 3 });
    expect(t.ran).toHaveLength(1);
    expect(t.chatFetch).not.toHaveBeenCalled();
    expect(t.sent.map((request) => request.url)).toEqual(Array(3).fill(`${project}/openai/v1/responses`));
    const [first, second, third] = t.sent.map((request) => request.body);
    expect(first).toMatchObject({
      model: 'gpt-6.1-terra', store: false, reasoning: { effort: 'low' }, include: ['reasoning.encrypted_content'],
    });
    expect(first!.instructions).toContain('PI rules');
    expect(first!.instructions).toContain('BRAIN SKILL');
    expect(first!.instructions).not.toContain('HEALTH SKILL');
    expect(first!.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(['find_tools', 'call_tool', 'load_skill']));
    for (const tool of first!.tools) expect(tool.parameters.properties).not.toHaveProperty('turn');
    expect(JSON.stringify(first!.input)).toContain('WAKE: a meeting moved');
    expect(outputs(second!)[0]).toContain('list_projects');
    expect(outputs(third!)[1]).toContain('"outcome":"ok"');
    expect(t.store.turns).toMatchObject([{ kind: 'brain', model: 'gpt-6.1-terra', inputTokens: 3000, outputTokens: 300, outcome: 'ok' }]);
    expect(t.usage).toMatchObject([{ model: 'gpt-6.1-terra', inputTokens: 3000, outputTokens: 300, eventId: 'pi:brain:run-direct' }]);
    expect(t.brainLog()).toMatchObject({
      outcome: 'ok', configuredModel: 'gpt-6.1-terra', servedModel: 'gpt-6.1-terra-2026-06-01', mcpRequests: 2, mcpCompleted: 2,
    });
    expect(t.runtime).not.toHaveBeenCalled();
  });

  it('keeps every door check: a model-written turn, a switched-off source and a lost claim change nothing', async () => {
    const chatTurn = { value: '' };
    const t = await setup([
      () => answered([call('call_tool', { turn: chatTurn.value, name: 'list_projects', arguments: {} })]),
      () => answered([call('find_tools', { turn: chatTurn.value, query: 'probe' })]),
      () => answered([call('call_tool', { turn: chatTurn.value, name: 'create_issue', arguments: {} })]),
      () => answered([say('Done.')]),
    ]);
    const chat = t.registry.open({ ownerObjectId: owner, sessionId: '7', messageId: '41', signal: new AbortController().signal });
    chatTurn.value = chat.turn;
    await t.proactive.settings.patch({ sources: { factory: false } });
    const result = await t.wake({ holdsLease: async () => false });
    expect(result.ok).toBe(true);
    expect(t.ran).toEqual([]);
    const [refused, found, lost] = outputs(t.sent[3]!.body);
    expect(refused).toContain('disabled in Proactive settings');
    expect(found).toContain('create_issue');
    expect(lost).toContain('no longer holds its work');
    expect(chat.results).toEqual([]);
    expect([...chat.discovered]).toEqual([]);
  });

  it('loads other skills only when asked and refuses tools it was never given', async () => {
    const t = await setup([
      () => answered([call('load_skill', { name: 'health-coach' }), call('delete_everything', {}), call('call_tool', 'not-an-object')]),
      () => answered([say('Noted.')]),
    ]);
    expect((await t.wake()).ok).toBe(true);
    expect(outputs(t.sent[1]!.body)).toEqual([
      'HEALTH SKILL', 'Unknown tool. Nothing was done.', 'The arguments were not a JSON object, so nothing was done.',
    ]);
    expect(t.ran).toEqual([]);
  });

  it.each([
    ['a server error', () => new Response('busy', { status: 500 }), undefined, true],
    ['a rejected request', () => new Response('bad', { status: 400 }), undefined, false],
    ['an unreachable project', () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }); }, 'connect_failed', false],
    ['a body that is not JSON', () => new Response('<html>', { status: 200 }), 'malformed_response', true],
    ['an unfinished answer', () => answered([say('Half')], { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }),
      'max_output_tokens', true],
    ['an empty answer', () => answered([]), 'empty_response', true],
    ['a refusal', () => answered([{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }]), 'refused', true],
  ] as const)('reports %s as a failed assessment, never a quiet one', async (_name, reply, detail, billed) => {
    const t = await setup([reply]);
    const result = await t.wake();
    expect(result).toMatchObject({ ok: false, outcome: 'failed', text: '' });
    if (detail) expect(result.error?.detail).toBe(detail);
    expect(t.sent).toHaveLength(1);
    expect(t.chatFetch).not.toHaveBeenCalled();
    const [turn] = t.store.turns;
    expect(turn).toMatchObject({ outcome: 'failed', model: 'gpt-6.1-terra' });
    // Unknown usage is charged as an estimate; a request that never reached the model costs nothing.
    if (billed) expect(turn!.inputTokens).toBeGreaterThan(0);
    else expect(turn).toMatchObject({ inputTokens: 0, costDkk: 0 });
    expect(t.runtime).not.toHaveBeenCalled();
  });

  it.each([
    ['no transport is configured', { transport: false }, 'direct_transport_not_configured'],
    ['PI has no model', { selection: undefined }, 'direct_model_not_configured'],
    ['the model has no verified price', { selection: { model: 'mystery', underlyingModel: 'mystery-1', effort: 'low' } },
      'unverified_model_pricing'],
    ['no token can be had', { token: async () => { throw new Error('denied'); } }, 'token_unavailable'],
  ] as const)('starts nothing when %s, and never borrows Chat', async (_name, options, detail) => {
    const t = await setup([], options);
    const result = await t.wake();
    expect(result).toMatchObject({ ok: false, outcome: 'failed' });
    expect(result.error?.detail).toBe(detail);
    expect(t.modelFetch).not.toHaveBeenCalled();
    expect(t.chatFetch).not.toHaveBeenCalled();
    expect(t.usage).toEqual([]);
    expect(t.runtime).not.toHaveBeenCalled();
  });

  it('runs nothing from another model’s answer, and names that model in the log', async () => {
    const t = await setup([() => answered([call('find_tools', { query: 'probe' })], { model: 'gpt-6.1-sol-2026-06-01' })]);
    expect((await t.wake()).error?.detail).toBe('served_model_mismatch');
    expect(t.brainLog()).toMatchObject({ mcpRequests: 0, servedModel: 'gpt-6.1-sol-2026-06-01', errorDetail: 'served_model_mismatch' });
    expect(t.store.turns).toMatchObject([{ outcome: 'failed', inputTokens: 1000, outputTokens: 100 }]);
  });

  it('accepts the requested deployment or the model it is mapped to, dated or not, and nothing else', () => {
    const alias: PiBrainSelection = { model: 'pi-background', underlyingModel: 'gpt-6.1-terra', effort: 'low' };
    for (const served of ['pi-background', 'gpt-6.1-terra', 'GPT-6.1-Terra-2026-06-01']) {
      expect(servedSelectedModel(alias, served)).toBe(true);
    }
    for (const served of ['gpt-6.1-sol', 'gpt-6.1-terra-mini-2026-06-01', 'gpt-6.1', undefined]) {
      expect(servedSelectedModel(alias, served)).toBe(false);
    }
    expect(servedSelectedModel({ model: 'pi-background', effort: 'low' }, 'pi-background')).toBe(false);
  });

  it('prices and names PI’s model only, and reports none without a selection', async () => {
    expect((await setup()).gateway.brainPricingModel?.()).toBe('gpt-6.1-terra');
    expect((await setup([], { selection: undefined })).gateway.brainPricingModel?.()).toBeNull();
    expect((await setup([], { transport: false })).gateway.brainPricingModel?.()).toBeNull();
  });

  it('stops a model that keeps calling tools, and stops at the allowance between requests', async () => {
    const looping = await setup([], { fallback: () => answered([call('find_tools', { query: 'probe' })]) });
    const limited = await looping.wake();
    expect(limited.error?.detail).toBe('client_tool_round_limit');
    expect(looping.sent).toHaveLength(24);

    const capped = await setup([() => answered([call('find_tools', { query: 'probe' })])]);
    const authorize = vi.fn(async () => false);
    const stopped = await capped.wake({ authorizeContinuation: authorize });
    expect(stopped.error?.code).toBe('pi_budget_exhausted');
    expect(capped.sent).toHaveLength(1);
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: 1000, outputTokens: 100 }));
  });
});

function settingsInMemory(): SettingsStore {
  const values = new Map<string, string>();
  return {
    read: async () => ({}),
    write: async () => {},
    readInternal: async (key) => values.get(key),
    compareAndWriteInternal: async (key, expected, value, guards = []) => {
      if (values.get(key) !== expected || guards.some((guard) => values.get(guard.key) !== guard.expected)) return { ok: false };
      values.set(key, value);
      return { ok: true };
    },
  };
}

const catalogue: ModelCatalogue = {
  source: 'arm',
  deployments: [{
    name: 'gpt-6.1-terra', model: 'gpt-6.1-terra', version: '1', sku: 'GlobalStandard', capacity: 10,
    capabilities: ['chat', 'responses'], reasoningEfforts: ['low', 'medium'],
  }],
};
const definition = JSON.parse(readFileSync(new URL('../../../../../agents/pi/definition.json', import.meta.url), 'utf8')) as {
  skills: string[];
};

async function storeRoute(store: SettingsStore, pin: BrainRoutePin) {
  await store.compareAndWriteInternal!(BRAIN_ROUTE_KEY, await store.readInternal!(BRAIN_ROUTE_KEY), JSON.stringify(pin));
}

describe('composing the background route', () => {
  it('builds and reads nothing for the direct route in a build that only runs legacy', async () => {
    const settingsStore = settingsInMemory();
    await storeRoute(settingsStore, { route: 'direct', epoch: 1 });
    const getToken = vi.fn(async () => 'token');
    const readServingInstructions = vi.fn();
    const fetcher = vi.fn();
    const readCatalogue = vi.fn(async () => catalogue);
    const composed = composePiBrain({
      supported: ['legacy'], settingsStore, modelCatalogue: { read: readCatalogue }, projectEndpoint: project,
      getToken, piSettings: { readServingInstructions }, fetcher: fetcher as unknown as typeof fetch,
    });
    expect([composed.background, composed.directBrain, composed.onDoor, composed.priority])
      .toEqual([undefined, undefined, undefined, undefined]);
    await expect(composed.route.claimable()).resolves.toEqual({ blocked: 'route_unsupported' });
    const work = vi.fn(async () => 'done');
    expect(composed.legacyModelWork(work, 'deferred')).toBe(work);
    for (const source of [getToken, readServingInstructions, fetcher, readCatalogue]) expect(source).not.toHaveBeenCalled();
  });

  it('reads PI’s saved deployment on each direct claim and keeps other models’ judgment off that route', async () => {
    const settingsStore = settingsInMemory();
    const composed = composePiBrain({
      supported: ['legacy', 'direct'], settingsStore, modelCatalogue: { read: async () => catalogue }, projectEndpoint: project,
      getToken: async () => 'token', piSettings: { readServingInstructions: vi.fn() },
    });
    const work = vi.fn(async () => 'done');
    const held = composed.legacyModelWork(work, 'deferred');
    await composed.route.claimable();
    expect(composed.priority!.model()).toBeUndefined();
    await expect(held()).resolves.toBe('done');

    await storeRoute(settingsStore, { route: 'direct', epoch: 1 });
    await settingsStore.compareAndWriteInternal!(
      PI_BACKGROUND_MODEL_KEY, undefined, JSON.stringify({ model: 'gpt-6.1-terra', reasoningEffort: 'medium' }),
    );
    await expect(composed.route.claimable()).resolves.toEqual({ pin: { route: 'direct', epoch: 1 } });
    expect(composed.priority!.model()).toBe('gpt-6.1-terra');
    await expect(held()).resolves.toBe('deferred');
    expect(work).toHaveBeenCalledTimes(1);
  });
});

describe('the whole dormant path, from a queued change to Dan', () => {
  const signal = () => new AbortController().signal;
  const scored: Reply = () => answered([say(JSON.stringify({ scores: [{ ref: 0, score: 85, reasons: ['policy_match'] }] }))]);

  async function dormantPath(replies: Reply[]) {
    const clock = { t: new Date('2026-11-16T10:00:00Z') };
    const now = () => clock.t;
    const settingsStore = settingsInMemory();
    await storeRoute(settingsStore, { route: 'direct', epoch: 1 });
    const receipts = memoryActionReceipts(owner, now);
    const recordAction = vi.spyOn(receipts, 'record');
    const conversations = memoryConversations({ receipts });
    const serving = vi.fn(async () => ({ version: '7', instructions: 'PI rules', skills: definition.skills }));
    let composed: PiBrainComposition | undefined;
    const t = await setup(replies, {
      now, actionReceipts: receipts,
      compose: (fetcher, turns) => composed = composePiBrain({
        supported: ['legacy', 'direct'], settingsStore, modelCatalogue: { read: async () => catalogue }, turns,
        projectEndpoint: project, getToken: async () => 'token', piSettings: { readServingInstructions: serving }, fetcher,
      }),
    });
    const background = composed!.background!;
    await background.update(
      { model: 'gpt-6.1-terra', reasoningEffort: 'low', expectedVersion: (await background.read()).version },
      { route: 'direct', epoch: 1 },
    );
    await t.store.writeBrainSwitch(owner, true, now(), signal());
    const queue = createMemoryEventQueueStore();
    const comms = createBrainComms({ conversations: conversations.store, ownerObjectId: owner, push: () => {}, announce: () => {}, now });
    const legacyScore = vi.fn(async () => { throw new Error('the legacy scorer must not run'); });
    const vault = memoryVault();
    const brainLines: Array<Record<string, unknown>> = [];
    const logLine = (data: Record<string, unknown>, message: string) => { if (message === 'pi.brain') brainLines.push(data); };
    // A new runner over the same stores stands in for a restarted process: it reads the queue again on start.
    const start = async () => {
      const brain = createBrain({
        queue, gateway: t.gateway, proactive: t.proactive, piStore: t.store, comms, actionReceipts: receipts, owner, now,
        timeZone: 'Europe/Copenhagen', decisionLog: createDecisionLog({ area: createPiArea({ vault }) }),
        logger: { info: logLine, warn: logLine }, route: composed!.route,
        priority: createPriorityService({
          queue, policies: t.proactive.priorities, spend: t.proactive.spend, scorer: { worstCaseDkk: () => 0, score: legacyScore },
          pi: composed!.priority,
        }),
      });
      await brain.start();
      return brain;
    };
    const enqueue = () => queue.enqueue(
      { source: 'calendar', kind: 'calendar.changed', dedupeKey: 'calendar:1', summary: 'Design review moved', occurredAt: now() }, now(),
    );
    await enqueue();
    await enqueue();
    const advance = (ms: number) => { clock.t = new Date(clock.t.getTime() + ms); };
    const toDan = () => conversations.messages.filter((message) => message.role === 'jarvis').map((message) => message.text);
    return {
      ...t, now, queue, start, advance, legacyScore, toDan, serving, recordAction, conversations, vault, brainLines, background,
      moveRoute: (pin: BrainRoutePin) => storeRoute(settingsStore, pin),
    };
  }

  it('screens with PI’s saved model, changes through the tool door and tells Dan once in his existing Chat', async () => {
    const t = await dormantPath([
      scored,
      () => answered([call('find_tools', { query: 'probe' })]),
      () => answered([call('call_tool', { name: 'create_issue', arguments: {} })]),
      () => answered([say('{"log":"Raised an issue for the moved review."}')]),
    ]);
    await expect((await t.start()).tick(signal())).resolves.toMatchObject({ outcome: 'done', claimed: 1 });
    expect(t.sent.map((request) => request.body.model)).toEqual(Array(4).fill('gpt-6.1-terra'));
    expect(t.sent[0]!.body.input).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'system' })]));
    const { instructions } = t.sent[1]!.body;
    expect(instructions).toContain('PI rules');
    expect(instructions).toContain('## Skill: jarvis-brain');
    for (const name of definition.skills.filter((skill) => skill !== 'jarvis-brain')) expect(instructions).toContain(`- ${name}: `);
    expect(t.ran).toHaveLength(1);
    expect(t.toDan()).toEqual([expect.stringContaining('I created a probe issue.')]);
    expect(t.chatFetch).not.toHaveBeenCalled();
    expect(t.legacyScore).not.toHaveBeenCalled();

    // One run ties the judgment to its action receipt, the message, its push and the decision log.
    const runId = String(t.usage[0]!.eventId).replace('pi:brain:', '');
    expect(t.recordAction).toHaveBeenCalledWith(expect.objectContaining({ runId, tool: 'create_issue' }));
    const [receipt] = [...t.conversations.proactiveReceipts.values()];
    expect(receipt).toMatchObject({ runId, actionReceipt: true });
    expect(t.conversations.addMessageInputs).toEqual([expect.objectContaining({
      text: receipt!.text, replyNotification: expect.objectContaining({ ownerObjectId: owner }),
    })]);
    expect([...t.vault.files.keys()]).toContainEqual(expect.stringContaining(runId));

    t.advance(MIN_WAKE_GAP_MS);
    await (await t.start()).tick(signal());
    expect(t.sent).toHaveLength(4);
    expect(t.ran).toHaveLength(1);
    expect(t.toDan()).toHaveLength(1);
  });

  it('acts on nothing once the route has moved while the model answered, and leaves the change waiting', async () => {
    let moveRoute = async () => {};
    const t = await dormantPath([
      scored,
      () => answered([call('find_tools', { query: 'probe' })]),
      async () => {
        await moveRoute();
        return answered([call('call_tool', { name: 'create_issue', arguments: {} })]);
      },
      () => answered([say('Raised it.')]),
    ]);
    moveRoute = () => t.moveRoute({ route: 'legacy', epoch: 2 });
    await (await t.start()).tick(signal());
    expect(outputs(t.sent[3]!.body).at(-1)).toContain('no longer holds its work');
    expect(t.ran).toEqual([]);
    expect(t.recordAction).not.toHaveBeenCalled();
    expect(t.toDan()).toEqual([]);
    expect(await t.queue.explain({ limit: 10 })).toEqual([expect.objectContaining({ processedAt: null })]);
    expect(t.brainLines).toContainEqual(expect.objectContaining({ reason: 'route_changed' }));
  });

  it('starts no direct request when the served version names a skill this build does not ship', async () => {
    const t = await dormantPath([]);
    t.serving.mockResolvedValue({ version: '8', instructions: 'PI rules', skills: ['../definition'] });
    expect((await t.wake()).error?.detail).toBe('instructions_unavailable');
    expect(t.sent).toEqual([]);
  });

  it('runs nothing from an answer that refuses and calls tools, and keeps the change waiting', async () => {
    const refusal = { type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'no' }] };
    const t = await dormantPath([
      scored,
      () => answered([refusal, call('find_tools', { query: 'probe' }), call('call_tool', { name: 'create_issue', arguments: {} })]),
    ]);
    await expect((await t.start()).tick(signal())).resolves.toMatchObject({ outcome: 'failed', claimed: 1 });
    expect(t.sent).toHaveLength(2);
    expect(t.ran).toEqual([]);
    expect(t.brainLog()).toMatchObject({ mcpRequests: 0, errorDetail: 'refused' });
    expect(t.usage).toMatchObject([{ model: 'gpt-6.1-terra', inputTokens: 1000, outputTokens: 100 }]);
    expect(t.store.turns).toMatchObject([{ outcome: 'failed', inputTokens: 1000, outputTokens: 100 }]);
    expect(t.store.turns[0]!.costDkk).toBeGreaterThan(0);
    expect(await t.queue.explain({ limit: 10 })).toEqual([expect.objectContaining({ processedAt: null })]);
    expect(t.toDan()).toEqual([]);
    expect(brainHealth(await t.store.recentTurns(10, ['brain'], signal()), terra, true))
      .toMatchObject({ status: 'degraded', reason: 'failures' });
  });

  it('keeps a change it could not assess and judges it after a restart, without asking Chat', async () => {
    const quiet: Reply = (body) => {
      const id = /- ([\da-f-]{36}) \|/u.exec(JSON.stringify(body.input))![1]!;
      return answered([say(JSON.stringify({ quiet: { [id]: 'unchanged' } }))]);
    };
    const t = await dormantPath([scored, () => new Response('busy', { status: 503 }), quiet]);
    await expect((await t.start()).tick(signal())).resolves.toMatchObject({ outcome: 'failed', claimed: 1 });
    expect(await t.queue.explain({ limit: 10 })).toEqual([expect.objectContaining({ processedAt: null })]);
    expect((await t.background.read()).health).toMatchObject({ status: 'degraded', reason: 'failures' });

    t.advance(Math.max((await t.queue.nextDueAt())!.getTime() - t.now().getTime(), MIN_WAKE_GAP_MS));
    await expect((await t.start()).tick(signal())).resolves.toMatchObject({ outcome: 'done', claimed: 1 });
    expect((await t.background.read()).health).toMatchObject({ status: 'ok' });
    expect(await t.queue.explain({ limit: 10 })).toEqual([expect.objectContaining({
      processedAt: expect.any(Date), outcome: 'background_outreach:quiet:unchanged',
    })]);
    expect(t.sent).toHaveLength(3);
    expect(t.toDan()).toEqual([]);
    expect(t.chatFetch).not.toHaveBeenCalled();
    // One deduplicated change, two admitted assessments, of which only the second is a retry.
    expect(t.store.turns.map((turn) => turn.outcome)).toEqual(['failed', 'ok']);
    expect(t.brainLines.map(({ reason, events, retried }) => ({ reason, events, retried }))).toEqual([
      { reason: 'pi_unavailable', events: 1, retried: undefined }, { reason: 'done', events: 1, retried: 1 },
    ]);
  });
});

