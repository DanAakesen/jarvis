import { deliveryCovers, workKeys, type WakeWorkStore, type WorkReference } from './work.js';
import { estimateUsageCost } from '../../proactive/budget.js';
import { createMemoryProfileReflectionCursorStore } from '../../database/profile-reflection-store.js';
import { createProactiveNudgeDelivery } from '../../inbox/proactive-hook.js';
import { createHash, randomUUID } from 'node:crypto';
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
import { createHomeBriefing, type BriefingStore } from '../../home/briefing.js';
import { createHomeGenerationStore, createHomeGenerator, createMemoryHomeBackend, nilRevision } from '../../home/generation.js';
import { createMemoryWebSearchStore, createWebSearchModule, WebSearchProviderError, type WebSearchProvider } from '../../core/web-search.js';
import { webSearchCreditDkk, xPostReadDkk } from '../../core/paid-lookup.js';
import { settlementCeiling } from '../../core/usage-pricing.js';
import { searchRecentX } from '../../proactive/sources/x.js';
import { createXSearchTool } from '../x-search-tool.js';
import { createPiHomeModel } from './home-look.js';
import { createMemoryEventQueueStore } from '../../proactive/events/event-queue.js';
import { createPriorityService } from '../../proactive/events/priority/service.js';
import { createMemoryProactiveStore } from '../../proactive/store.js';
import { createPiActivationService } from '../activation.js';
import { createPiArea } from '../area.js';
import { PI_BACKGROUND_MODEL_KEY } from '../background-settings.js';
import { createPiGateway, type PiBrainSelection, type PiGateway } from '../gateway.js';
import { conservativeUnverifiedPiCapDkk, verifiedPiWakePreflightDkk, type PiUsage } from '../pricing.js';
import { createPiRoutes } from '../routes.js';
import { createMemoryPiSituationStore, createPiSituationService } from '../situation.js';
import { createMemoryPiStore } from '../store.js';
import { createPiTurnRegistry } from '../turns.js';
import { memoryActionReceipts, memoryConversations, memoryVault, scriptedGateway } from './brain.testkit.js';
import { createBrainComms } from './comms.js';
import { composePiBrain, type PiBrainComposition } from './composition.js';
import { createDecisionLog } from './decision-log.js';
import { createDirectBrain, servedSelectedModel, slimDiscovery } from './direct.js';
import type { PiDoorFactory } from './door.js';
import { brainHealth } from './health.js';
import { holdWhileRehearsing } from './rehearsal.js';
import { BRAIN_ROUTE_KEY, createBrainRouteGate, parseBrainRoute, type BrainRoute, type BrainRoutePin } from './route.js';
import { MIN_WAKE_GAP_MS, createBrain, type BrainOptions } from './runner.js';
import { createBrainTools } from './tools.js';
import { switchBrainRoute } from './transition.js';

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
type Reply = (body: Body, signal: AbortSignal) => Response | Promise<Response>;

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
  work?: WakeWorkStore;
  beforeEffect?: () => void;
  /** Adds the PI-only wake tools, which the composed backend registers beside the gateway. */
  brainTools?: boolean;
  /** Adds the real web and X search tools, over fake providers. */
  search?: { web: WebSearchProvider; x: typeof fetch };
  /** Makes each probe's definition as long as a real tool's. */
  probeDetail?: string;
  /** More local tools beside the probes. */
  tools?: JarvisTool[];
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
    name, description: `Probe ${name}. Keyword: probe.${options.probeDetail ? ` ${options.probeDetail}` : ''}`,
    ...(name === 'create_issue' ? { receipt: { intent: () => 'create a probe issue', changed: () => 'I created a probe issue.' } } : {}),
    inputSchema: { type: 'object', properties: { title: { type: 'string' } }, additionalProperties: false },
    execute: async (_input, request) => { options.beforeEffect?.(); ran.push(`${name}:${String(request.headers['x-jarvis-message-id'])}`); return { ok: true }; },
  }));
  const sent: Array<{ url: string; body: Body }> = [];
  const modelFetch = vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as Body;
    sent.push({ url, body });
    const next = replies.shift() ?? options.fallback;
    if (!next) throw new Error('unexpected model request');
    return next(body, init.signal!);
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
    ...(options.work ? { wakeWorkStore: options.work } : {}),
    owner, now, registry, activations: createPiActivationService({ registry, situation }),
    projectEndpoint: project, agentName: 'jarvis-pi', monthlyCapDkk: 20, timeZone: 'Europe/Copenhagen', store,
    context: async () => 'Soul', getToken: async () => 'token', fetcher: chatFetch as unknown as typeof fetch,
    recordUsage: async (record) => { usage.push({ ...record }); }, log: (event, fields) => { logs.push([event, fields]); },
    onRuntimeTurn: runtime, ...(options.transport === false ? {} : { directBrain }),
  });
  const search = options.search;
  const app = buildApp(config, undefined, {
    modules: [coreModule, { id: 'probe', tools: [...probes, ...options.tools ?? []], registerRoutes: async () => {} }, ...(search ? [createWebSearchModule({
      provider: search.web, store: createMemoryWebSearchStore(now), monthlyCreditCap: 2000, now,
    })] : []), {
      id: 'pi', tools: [
        ...(options.brainTools
          ? createBrainTools({ registry, comms: {} as never, proactive, area: createPiArea({ vault: memoryVault() }), now }) : []),
        ...(search ? [createXSearchTool({
          registry, settings: proactive.settings, now,
          search: (query, at, signal) => searchRecentX(query, 'fixture', { now: at, signal }, search.x),
        })] : []),
      ],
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
  return { gateway, registry, proactive, situation, store, ran, sent, modelFetch, chatFetch, usage, runtime, wake, brainLog, logs };
}

/** Advances fake time only for a logged rate-limit wait, so the runner's own read timeouts never fire early. */
async function passRateWaits<T>(logs: Array<[string, Record<string, unknown>]>, work: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    let done = false;
    let waited = 0;
    const result = work().finally(() => { done = true; });
    while (!done) {
      await new Promise(resolve => setImmediate(resolve));
      const waits = logs.filter(([event]) => event === 'pi.stream_retry');
      if (waits.length > waited) await vi.advanceTimersByTimeAsync(waits[waited++]![1].delayMs as number);
    }
    return await result;
  } finally { vi.useRealTimers(); }
}

/** Runs a wake that waits on the provider without real delays. */
async function withoutRealWaits<T>(work: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    let done = false;
    const result = work().finally(() => { done = true; });
    while (!done) await vi.advanceTimersByTimeAsync(1_000);
    return await result;
  } finally { vi.useRealTimers(); }
}

const throttled = (retryAfterMs: number) => new Response(JSON.stringify({
  error: { code: '429', message: 'Requests have exceeded the token rate limit. SYNTHETIC-PRIVATE-DETAIL' },
}), { status: 429, headers: { 'retry-after-ms': String(retryAfterMs) } });

describe('a rate-limited direct wake', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const issue = () => answered([call('call_tool', { name: 'create_issue', arguments: { title: 'Follow up' } })]);
  const bigRound = (output: unknown[]) => answered(output, { usage: { input_tokens: 27_000, output_tokens: 300 } });

  it('waits out a full token minute and resends the identical request, never the tools already run', async () => {
    // The provider admits a request while this minute's billed tokens are under 50,000.
    let windowStart = 0;
    let used = 0;
    const script = [
      call('find_tools', { query: 'probe' }), call('call_tool', { name: 'create_issue', arguments: { title: 'Follow up' } }),
      call('call_tool', { name: 'list_projects', arguments: {} }), say('Created it.'),
    ];
    let step = 0;
    const t = await setup([], { fallback: () => {
      if (performance.now() - windowStart >= 60_000) { windowStart = performance.now(); used = 0; }
      if (used >= 50_000) return throttled(Math.ceil(windowStart + 60_000 - performance.now()));
      used += 27_300;
      return bigRound([script[step++]]);
    } });
    const authorize = vi.fn(async () => true);
    const result = await withoutRealWaits(async () => {
      windowStart = performance.now();
      return t.wake({ authorizeContinuation: authorize });
    });
    expect(result).toMatchObject({ ok: true, text: 'Created it.', rounds: 4 });
    expect(t.ran.filter((entry) => entry.startsWith('create_issue'))).toHaveLength(1);
    expect(t.sent).toHaveLength(5);
    expect(t.sent[3]!.body).toEqual(t.sent[2]!.body);
    // Every attempt is admitted by the budget first; the rejected one is billed to nobody.
    expect(authorize).toHaveBeenCalledTimes(5);
    expect(result.usage).toMatchObject({ inputTokens: 108_000, outputTokens: 1200 });
    const waits = t.logs.filter(([event]) => event === 'pi.stream_retry').map(([, fields]) => fields);
    expect(waits).toEqual([expect.objectContaining({
      reason: 'http_rate_limited', status: 429, round: 3, attempt: 1, providerMessage: 'Token rate limit reached.',
      delayMs: expect.toSatisfy((ms: number) => ms > 50_000 && ms <= 60_000),
    })]);
    expect(JSON.stringify(t.logs)).not.toContain('SYNTHETIC-PRIVATE-DETAIL');
  });

  it('stops a throttle that does not clear after two waits, keeping the one write and failing plainly', async () => {
    const t = await setup([() => answered([call('find_tools', { query: 'probe' })]), issue], { fallback: () => throttled(1_000) });
    const result = await withoutRealWaits(() => t.wake());
    expect(result).toMatchObject({ ok: false, outcome: 'failed', error: { code: 'pi_unavailable', detail: 'http_429' } });
    expect(t.sent).toHaveLength(5);
    expect(t.ran).toHaveLength(1);
    expect(result.usage).toMatchObject({ inputTokens: 2000, outputTokens: 200 });
    expect(t.brainLog()).toMatchObject({ errorDetail: 'http_429', round: 3, actionCount: 1 });
    expect(t.logs.filter(([event]) => event.startsWith('pi.stream_')).map(([event, fields]) => [event, fields.attempt]))
      .toEqual([['pi.stream_retry', 1], ['pi.stream_retry', 2], ['pi.stream_failed', 3]]);
  });

  it.each(['claim', 'budget', 'cancel'] as const)('sends nothing more after losing its %s during a wait', async (gate) => {
    const stop = new AbortController();
    let refused = false;
    const t = await setup([() => answered([call('find_tools', { query: 'probe' })]), () => {
      refused = true;
      if (gate === 'cancel') setTimeout(() => stop.abort(), 1_000);
      return throttled(5_000);
    }]);
    const result = await withoutRealWaits(() => t.gateway.runBrain({
      runId: randomUUID(), body: 'WAKE: a meeting moved', route: 'direct',
      holdsLease: async () => gate !== 'claim' || !refused,
      authorizeContinuation: async () => gate !== 'budget' || !refused,
    }, stop.signal));
    expect(result.outcome).toBe(gate === 'cancel' ? 'cancelled' : 'failed');
    expect(t.sent).toHaveLength(2);
    expect(result.usage).toMatchObject({ inputTokens: 1000, outputTokens: 100 });
  });

  it.each([
    ['a zero wait', { 'retry-after-ms': '0' }, 1_000],
    ['a date already past', { 'retry-after': 'Sun, 01 Nov 2026 10:00:00 GMT' }, 1_000],
    ['the longest of two conflicting waits', { 'retry-after-ms': '2000', 'retry-after': '30' }, 30_000],
    ['an unreadable wait', { 'retry-after': 'soon' }, 22_500],
    ['no wait at all', {}, 22_500],
    ['a wait past the deadline', { 'retry-after': '220' }, undefined],
    ['an oversized wait', { 'retry-after': '99999999999999999999' }, undefined],
  ] as const)('handles %s without spinning', async (_name, headers, waited) => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const t = await setup([() => new Response(null, { status: 429, headers }), () => answered([say('Quiet.')])]);
    const result = await withoutRealWaits(() => t.wake());
    expect(result.ok).toBe(waited !== undefined);
    expect(t.sent).toHaveLength(waited === undefined ? 1 : 2);
    expect(t.logs.find(([event]) => event === 'pi.stream_retry')?.[1].delayMs).toBe(waited);
    if (waited === undefined) expect(result).toMatchObject({ costDkk: 0, error: { detail: 'http_429' } });
  });
});

describe('durable wake identity', () => {
  const change = (id: string, version: string) => ({
    id, kind: 'event.created', source: 'calendar', identity: id, dedupeKey: id, summary: 'Review',
    materialHash: version, attempts: 1, occurredAt: new Date(), receivedAt: new Date(), detail: {},
  });
  const issue = (title: string) => call('call_tool', { name: 'create_issue', arguments: { title } });
  const find = () => answered([call('find_tools', { query: 'probe' })]);
  function journal() {
    const rows: WorkReference[] = [];
    const work: WakeWorkStore = {
      async read(keys) { return structuredClone(rows.filter(row => keys.includes(row.key))); },
      async plan(keys, run, _writer, operations) {
        for (const key of keys) for (const operation of operations) rows.push({ key, run, operation, finished: false });
      },
      async delivery() { throw new Error('unexpected delivery'); },
      async finish() { for (const row of rows) row.finished = true; },
    };
    return { rows, work };
  }

  it('carries mixed receipts only to the same deferred version after notification', async () => {
    const { rows, work } = journal();
    const deferred = change(randomUUID(), '1');
    const fresh = change(randomUUID(), '1');
    const run = randomUUID();
    const key = workKeys({ runId: run, changes: [deferred] }).get(deferred.id)!;
    // Only the confirmed additive call has a journal operation. A second,
    // unconfirmed move contributes to the run outcome without a replay key.
    rows.push({ key, run, operation: randomUUID(), receipt: randomUUID(), certainty: 'confirmed',
      mixedActions: true, notified: true, finished: true });
    const t = await setup([() => answered([say('Quiet.')]), () => answered([say('Quiet.')])], { work });
    const retry = await t.wake({ changes: [deferred, fresh] });
    expect(retry.run.mixedFindings).toEqual(new Set([deferred.id]));
    const later = await t.wake({ changes: [change(deferred.id, '2')] });
    expect(later.run.mixedFindings).toBeUndefined();
  });

  it('recognises only the exact legacy watch occurrence and never overrides a supplied key', () => {
    const watch = { source: 'notes', origin: 'event' as const, ref: 'watch:Build', label: 'Build',
      observedAt: '2026-12-01T10:00:00.000Z', verifiedAt: '2026-12-01T10:00:01.000Z', materialHash: null };
    const keyAt = (observedAt: string) => workKeys({ runId: randomUUID(), dueWatch: true,
      evidence: [{ ...watch, observedAt }] }).get(watch.ref)!;
    const key = keyAt(watch.observedAt);
    const later = keyAt('2026-12-01T11:00:00.000Z');
    expect(deliveryCovers(key, JSON.stringify([watch]), [])).toBe(true);
    expect(deliveryCovers(later, JSON.stringify([watch]), [])).toBe(false);
    for (const change of [{ ref: 'watch:build' }, { origin: 'direct' }, { workKey: later },
      { observedAt: null }, { materialHash: 'other' }]) {
      expect(deliveryCovers(key, JSON.stringify([{ ...watch, ...change }]), [])).toBe(false);
    }
    const event = { key: 'ordinary', ref: 'appointment', materialHash: 'exact' };
    const covers = (fields: object) => deliveryCovers(event.key,
      JSON.stringify([{ ...watch, ref: event.ref, ...fields }]), [event]);
    expect(covers({})).toBe(false);
    expect(covers({ materialHash: 'other' })).toBe(false);
    expect(covers({ materialHash: 'exact', workKey: key })).toBe(false);
    expect(covers({ materialHash: 'exact' })).toBe(true);
  });

  it('keeps only references before the first write, splits and regroups after interruption without a second judgment', async () => {
    const { rows, work } = journal();
    const actionReceipts = memoryActionReceipts(owner);
    const [a, b, c] = [change(randomUUID(), '1'), change(randomUUID(), '2'), change(randomUUID(), '3')] as const;
    const sentinel = 'Blue paper crane on the desk';
    let snapshot = '';
    const t = await setup([find, () => answered([issue(sentinel), issue('Second issue'),
      call('call_tool', { name: 'message_dan', arguments: { text: sentinel } })])],
    { work, actionReceipts, beforeEffect: () => { snapshot = JSON.stringify(rows); } });
    const first = await t.wake({ changes: [a, b], holdsLease: async () => !t.ran.length });
    expect(t.ran).toHaveLength(1);
    expect(snapshot).toEqual(JSON.stringify(rows));
    expect(rows).toHaveLength(6);
    expect(snapshot).not.toContain(sentinel);
    expect(rows.every(row => !row.finished && row.run === first.run.runId)).toBe(true);
    const restart = await setup([find, () => answered([issue('Rephrased under a fresh call id')]),
      () => answered([say('done')])], { work, actionReceipts });
    const regrouped = await restart.wake({ changes: [a, c], route: 'legacy' });
    expect([...regrouped.run.recovered!.keys()]).toEqual([a.id]);
    expect((await restart.wake({ changes: [b] })).run.recovered?.get(b.id)).toHaveLength(3);
    expect(restart.chatFetch).not.toHaveBeenCalled();
    expect(restart.sent).toHaveLength(0);
    expect(restart.ran).toHaveLength(0);
    expect((await restart.wake({ changes: [c] })).ok).toBe(true);
    expect(restart.ran).toHaveLength(1);
  }, 20_000);

  it.each(['watch', 'resume'])('blocks reworded ancillary effects for the same %s handle but allows the next one', async source => {
    const { work } = journal();
    const ref = randomUUID();
    const input = (item: number) => source === 'watch'
      ? { dueWatch: true, changes: [], evidence: [{ source: 'notes', ref: 'watch:build', origin: 'event' as const,
          label: 'Build', observedAt: new Date(item * 3600000).toISOString(), verifiedAt: new Date().toISOString() }] }
      : { changes: [{ ...change(randomUUID(), '1'), kind: 'action.resume', source: 'action',
          detail: { tool: 'vault_task_create', ref, item } }] };
    const actionReceipts = memoryActionReceipts(owner);
    const first = await setup([find, () => answered([issue('Track failed build')]), () => { throw new Error('interrupted'); }], { actionReceipts, work });
    expect((await first.wake(input(1))).ok).toBe(false);
    expect(first.ran).toHaveLength(1);
    const restart = await setup([find, () => answered([issue('Track the failed build')]), () => answered([say('done')])], { actionReceipts, work });
    expect((await restart.wake(input(1))).run.recovered?.size).toBe(1);
    expect(restart.sent).toHaveLength(0);
    expect(restart.ran).toHaveLength(0);
    expect((await restart.wake(input(2))).ok).toBe(true);
    expect(restart.ran).toHaveLength(1);
  }, 20_000);

  it('retains both distinct creates in one judgment and permits the next version', async () => {
    const { rows, work } = journal();
    const actionReceipts = memoryActionReceipts(owner);
    const a = change(randomUUID(), '1');
    const t = await setup([find, () => answered([issue('A'), issue('B')]), () => answered([say('done')]),
      find, () => answered([issue('A')]), () => answered([say('done')])], { actionReceipts, work });
    expect((await t.wake({ changes: [a] })).ok).toBe(true);
    expect(t.ran).toHaveLength(2);
    expect(rows).toHaveLength(2);
    expect(rows.every(row => row.finished)).toBe(true);
    await t.wake({ changes: [{ ...a, materialHash: '2' }] });
    expect(t.ran).toHaveLength(3);
  }, 20_000);

  it('cannot close a scheduled replay refusal as quiet even if the model returns a final log', async () => {
    const { rows, work } = journal();
    const slot = { slotKey: '2026-11-16T18:00', activationType: 'scheduled' as const };
    const t = await setup([find, () => answered([issue('Original')]), () => { throw new Error('interrupted'); }],
      { work, actionReceipts: memoryActionReceipts(owner) });
    expect((await t.wake(slot)).ok).toBe(false);
    expect(t.ran).toHaveLength(1);
    rows[0]!.notified = true;
    const restart = await setup([find, () => answered([issue('Rephrased')]), () => answered([say('quiet')])], { work });
    expect((await restart.wake(slot)).ok).toBe(false);
    expect(restart.sent).toHaveLength(3);
    expect(restart.ran).toHaveLength(0);
    expect(rows).toMatchObject([{ finished: false }]);
  }, 20_000);

  it('keeps an errored operation unresolved after dispatch and before final judgment across slot aliases', async () => {
    const { rows, work } = journal();
    const t = await setup([find, () => answered([issue('One')]), () => { throw new Error('interrupted'); }],
      { work, actionReceipts: memoryActionReceipts(owner), beforeEffect: () => { throw new Error('unanswered'); } });
    expect((await t.wake({ slotKey: '2026-11-16T18:00' })).ok).toBe(false);
    expect(rows).toMatchObject([{ finished: false }]);
    const next = await setup([], { work });
    expect((await next.wake({ slotKey: '2026-11-16#even' })).run.recovered?.get('slot')).toEqual(rows);
    expect(next.sent).toHaveLength(0);
    expect((await next.wake({ slotKey: '2026-11-17#even' })).run.recovered).toBeUndefined();
    expect(next.sent.length).toBeGreaterThan(0);
  }, 20_000);
});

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
    // Stateless tool rounds resend earlier history. A cache discount is counted only if reported.
    expect(outputs(third!)[0]).toBe(outputs(second!)[0]);
    expect(outputs(third!)[1]).toContain('"outcome":"ok"');
    expect(t.store.turns).toMatchObject([{ kind: 'brain', model: 'gpt-6.1-terra', inputTokens: 3000, outputTokens: 300, outcome: 'ok' }]);
    expect(t.usage).toMatchObject([{ model: 'gpt-6.1-terra', inputTokens: 3000, outputTokens: 300, eventId: 'pi:brain:run-direct' }]);
    expect(t.brainLog()).toMatchObject({
      outcome: 'ok', configuredModel: 'gpt-6.1-terra', servedModel: 'gpt-6.1-terra-2026-06-01', mcpRequests: 2, mcpCompleted: 2,
    });
    expect(t.runtime).not.toHaveBeenCalled();
  });

  it.each([[true, 0], [false, 0], [true, 100], [false, 100]] as const)(
    'keeps a partial write count out of reported totals (known first %s, writes %i)', async (first, writes) => {
      const known = { cached_tokens: 0, cache_write_tokens: writes };
      const missing = { cached_tokens: 200 };
      const usage = (details: object) => ({ usage: { input_tokens: 1000, input_tokens_details: details, output_tokens: 100 } });
      const t = await setup([
        () => answered([call('find_tools', { query: 'probe' })], usage(first ? known : missing)),
        () => answered([say('Quiet.')], usage(first ? missing : known)),
      ]);
      const result = await t.wake({ runId: 'mixed-counters' });
      expect(result.usage.cachedTokens).toBe(200);
      expect(result.usage.cacheWriteTokens).toBeUndefined();
      expect(t.usage[0]?.cache?.cacheWriteTokens).toBeUndefined();
      expect(result.costDkk).toBeCloseTo(0.018828 + writes * 0.00000169, 7);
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
    // The first three requests own the lease. Lose it during the action, before a fourth request.
    const result = await t.wake({ holdsLease: async () => t.sent.length < 3 });
    expect(result.ok).toBe(false);
    expect(t.sent).toHaveLength(3);
    expect(t.ran).toEqual([]);
    const [refused, found] = outputs(t.sent[2]!.body);
    expect(refused).toContain('disabled in Proactive settings');
    expect(found).toContain('create_issue');
    // The backend sets the turn here, so a search result never shows the model one.
    expect(found).not.toContain('jt-');
    expect(result.toolResults.at(-1)).toMatchObject({ tool: 'create_issue', outcome: 'refused' });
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

  it.each([
    ['a whole answer', {}, 'gpt-6-luna'],
    ['an unfinished one', { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }, 'gpt-6-luna'],
    ['one naming no model', { model: undefined }, 'gpt-6.1-terra'],
  ] as const)('never prices another model’s tokens as PI’s: %s', async (_name, extra, recorded) => {
    const t = await setup([
      () => answered([call('find_tools', { query: 'probe' })]),
      () => answered([say('Half')], { model: 'gpt-6-luna', ...extra }),
    ]);
    const result = await t.wake({ runId: 'run-mixed' });
    expect(result).toMatchObject({ ok: false, costStatus: 'unverified', costDkk: 0 });
    expect(result.capAccountedDkk).toBe(conservativeUnverifiedPiCapDkk({ inputTokens: 2000, outputTokens: 200 }));
    expect(t.store.turns).toMatchObject([{ inputTokens: 2000, costDkk: 0, costStatus: 'unverified' }]);
    // The round PI's own model answered stays priced; the other one is recorded under its own name, unpriced.
    expect(t.usage).toMatchObject([
      { model: 'gpt-6.1-terra', inputTokens: 1000, outputTokens: 100, eventId: 'pi:brain:run-mixed' },
      { model: recorded, inputTokens: 1000, outputTokens: 100, eventId: 'pi:brain:run-mixed:other-model', pricingUnverified: true },
    ]);
    expect(t.usage[0]).not.toHaveProperty('pricingUnverified');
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
    expect((await setup()).gateway.brainSelection?.()?.underlyingModel).toBe('gpt-6.1-terra');
    expect((await setup([], { selection: undefined })).gateway.brainSelection?.()).toBeUndefined();
    expect((await setup([], { transport: false })).gateway.brainSelection?.()).toBeUndefined();
  });

  it('refuses the first serialized request before fetch and prices all UTF-8 bytes at the real response limit', async () => {
    const t = await setup();
    const authorize = vi.fn(async () => false);
    const result = await t.wake({ body: '🌍'.repeat(10_000), authorizeContinuation: authorize });
    expect(result.error?.code).toBe('pi_budget_exhausted');
    expect(result.costDkk).toBe(0);
    expect(t.sent).toHaveLength(0);
    expect(authorize).toHaveBeenCalledWith({ inputTokens: 0, cachedTokens: 0, outputTokens: 0 },
      { inputTokens: expect.toSatisfy((n: number) => n > 40_256), outputTokens: 16_000 });
  });

  it.each([429, 500])('prices encrypted history and tool output before dispatch and accounts a %i once', async status => {
    const reasoning = { type: 'reasoning', encrypted_content: 'A'.repeat(310_000) };
    // The 429 asks for a longer wait than the wake has left, so it is not sent again.
    const t = await setup([() => answered([reasoning, call('find_tools', { query: 'probe' })]),
      () => new Response(null, { status, headers: { 'retry-after': '600' } })]);
    const authorize = vi.fn(async () => true);
    const result = await t.wake({ authorizeContinuation: authorize });
    expect(t.sent).toHaveLength(2);
    const body = JSON.stringify(t.sent[1]!.body);
    expect(body).toContain(reasoning.encrypted_content);
    expect(outputs(t.sent[1]!.body)[0]).toContain('create_issue');
    expect(authorize).toHaveBeenNthCalledWith(2, expect.objectContaining({ inputTokens: 1000, outputTokens: 100 }),
      { inputTokens: Buffer.byteLength(body) + 256, outputTokens: 16_000 });
    expect(result.usage.inputTokens).toBe(1000 + (status === 500 ? Math.ceil(body.length / 3) : 0));
    expect(result.usage.outputTokens).toBe(100);
  });

  it('stops a model that keeps calling tools, and stops at the allowance between requests', async () => {
    const looping = await setup([], { fallback: () => answered([call('find_tools', { query: 'probe' })]) });
    const limited = await looping.wake();
    expect(limited.error?.detail).toBe('client_tool_round_limit');
    expect(looping.sent).toHaveLength(24);

    const capped = await setup([() => answered([call('find_tools', { query: 'probe' })])]);
    const authorize = vi.fn(async (observed: PiUsage) => observed.inputTokens === 0);
    const stopped = await capped.wake({ authorizeContinuation: authorize });
    expect(stopped.error?.code).toBe('pi_budget_exhausted');
    expect(capped.sent).toHaveLength(1);
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(authorize).toHaveBeenNthCalledWith(1, { inputTokens: 0, cachedTokens: 0, outputTokens: 0 },
      { inputTokens: Math.max(18_000, Buffer.byteLength(JSON.stringify(capped.sent[0]!.body)) + 256), outputTokens: 16_000 });
    expect(authorize).toHaveBeenNthCalledWith(2, expect.objectContaining({ inputTokens: 1000, outputTokens: 100 }),
      expect.objectContaining({ outputTokens: 16_000 }));
  });
});

/** A Home service over the wake's own situation, keeping the headlines of every saved feed. */
function homeFor(t: Awaited<ReturnType<typeof setup>>, now: () => Date) {
  let row: { revision: string; state: Parameters<BriefingStore['save']>[1] } | null = null;
  const saves: string[][] = [];
  const briefing = createHomeBriefing({
    store: {
      read: async () => row && { ...structuredClone(row), mark: (await t.situation.read(AbortSignal.timeout(5_000))).mark },
      async save(expected, state) {
        if ((row?.revision ?? null) !== expected) return false;
        row = { revision: randomUUID(), state: structuredClone(state) };
        saves.push(state.entries.map(entry => entry.item.headline));
        return true;
      },
    },
    situation: t.situation, settings: () => t.proactive.settings.read(), instruction: async () => '',
    budget: async () => 'ok', now,
  });
  const signal = new AbortController().signal;
  /** Reports the source's current facts, keyed by label, and returns their reference ids. */
  const observe = async (source: 'calendar' | 'todos', facts: Record<string, string>) => {
    const observedAt = now().toISOString();
    await t.situation.observe(source, { source, state: 'ok', reason: null, observedAt,
      facts: Object.entries(facts).map(([label, text]) => ({
        ref: `${source}:${label}`, kind: source === 'calendar' ? 'event' as const : 'todo' as const, text, label, observedAt,
      })) }, signal);
    const { refs } = (await t.situation.read(signal)).state!;
    return Object.keys(facts).map(label => refs.find(ref => ref.source === source && ref.label === label)!.id);
  };
  const feed = async () => (await briefing.read(signal)).items.map(item => item.headline);
  return { briefing, saves, observe, feed };
}
const homeCard = (refId: string, headline: string, word: string) => ({
  headline, body: `Your ${word} is on today.`, highlights: [word], expiresAt: '2026-11-16T20:00:00Z',
  category: 'suggestion', scope: 'personal', refIds: [refId],
});
const findStage = () => answered([call('find_tools', { query: 'probe create_issue stage_home_briefing' })]);
const stageHome = (items: unknown[]) => answered([call('call_tool', { name: 'stage_home_briefing', arguments: { items } })]);

describe('Home cards from a direct wake', () => {
  const clock = () => new Date('2026-11-16T10:00:00Z');

  it.each([
    { failure: 'a server error', published: true, reply: () => new Response(null, { status: 500 }) },
    { failure: 'a dropped connection', published: true, reply: () => { throw new Error('connection lost'); } },
    { failure: 'another model answering', published: false, reply: () => answered([say('Done.')], { model: 'gpt-5.6-luna' }) },
    { failure: 'a cut-off answer', published: false, reply: () => answered([], {
      status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
    }) },
    { failure: 'a rejected request', published: false, reply: () => new Response(null, { status: 400 }) },
  ])('after $failure, publishes the staged card: $published', async ({ reply, published }) => {
    const replies: Reply[] = [];
    const t = await setup(replies, { now: clock, brainTools: true });
    const home = homeFor(t, clock);
    const [walk] = await home.observe('calendar', { Walk: 'Walk at 14' });
    replies.push(findStage, () => stageHome([homeCard(walk!, 'Time for the walk', 'walk')]), reply);
    const result = await t.wake({ briefing: home.briefing, activationType: 'scheduled' });
    expect(result).toMatchObject({ ok: false, outcome: 'failed' });
    expect(t.sent).toHaveLength(3);
    expect(outputs(t.sent[2]!.body)[1]).toContain('"outcome":"ok"');
    expect(home.saves).toEqual(published ? [['Time for the walk']] : []);
    expect(t.brainLog()).toMatchObject({ outcome: 'failed', actionCount: 0, pushCount: 0 });
  });

  it.each(['before', 'after'] as const)('screens the mail and calendar PI reads itself %s it stages, keeping calendar titles quotable', async order => {
    const read = (name: string, result: unknown): JarvisTool => ({
      name, description: `Probe ${name}. Keyword: probe.`, sensitive: true, execution: { defaultEffect: 'read' },
      inputSchema: { type: 'object', properties: {}, additionalProperties: false }, execute: async () => result,
    });
    const replies: Reply[] = [];
    const t = await setup(replies, { now: clock, brainTools: true, tools: [
      read('mail_search', { messages: [{ id: '18c2f0aa11bb22cc', threadId: '18c2f0aa11bb22cd', subject: 'Your booking is confirmed',
        body: 'Hello. The guided lake walk leaves from the north boathouse at nine. Bring water.' }] }),
      read('calendar_list_events', { events: [{ id: 'evt9x8w7v6u5t4s3r2q', subject: 'Guided lake walk' }] }),
    ] });
    const home = homeFor(t, clock);
    const [meet, booking, entry, lake] = await home.observe('calendar',
      { Meet: 'Walk at 14', Booking: 'Booking desk at 15', Entry: 'Entry at 16', Lake: 'Lake at 17' });
    const card = (ref: string, headline: string, body: string, word: string) => ({ ...homeCard(ref, headline, word), body });
    const reads = [call('call_tool', { name: 'mail_search', arguments: {} }),
      call('call_tool', { name: 'calendar_list_events', arguments: {} })];
    const stage = call('call_tool', { name: 'stage_home_briefing', arguments: { items: [
      card(meet!, 'The walk has a meeting point', 'It leaves from the north boathouse at nine.', 'walk'),
      card(booking!, 'Your walk booking', 'Your booking is confirmed for the walk.', 'walk'),
      card(entry!, 'Check the walk entry', 'See evt9x8w7v6u5t4s3r2q before the walk.', 'walk'),
      card(lake!, 'Guided lake walk is coming up', 'Guided lake walk: pack water.', 'water'),
    ] } });
    replies.push(() => answered([call('find_tools', { query: 'mail_search calendar_list_events stage_home_briefing' })]),
      ...(order === 'before' ? [() => answered(reads), () => answered([stage])] : [() => answered([stage, ...reads])]),
      () => answered([say('Done.')]));
    await t.wake({ briefing: home.briefing, activationType: 'scheduled' });
    expect(await home.feed()).toEqual(['Guided lake walk is coming up']);
  });

  it('runs a Home look on PI that reads, stages and changes nothing, with PI’s context in the message', async () => {
    const signal = new AbortController().signal;
    const replies: Reply[] = [];
    const t = await setup(replies, { now: clock, brainTools: true });
    const home = homeFor(t, clock);
    const [walk] = await home.observe('calendar', { Walk: 'Walk at 14' });
    const plan = await home.briefing.plan(signal);
    if (plan.kind !== 'run') throw new Error(plan.kind);
    replies.push(findStage,
      () => answered([call('call_tool', { name: 'create_issue', arguments: { title: 'Follow up' } })]),
      () => stageHome([homeCard(walk!, 'Time for the walk', 'walk')]), () => answered([say('Done.')]));
    const model = createPiHomeModel({
      gateway: t.gateway, busy: () => false, now: clock, timeZone: 'Europe/Copenhagen', settings: () => t.proactive.settings.read(),
      route: { claimable: async () => ({ pin: { route: 'direct', epoch: 1 } }), holds: async () => true },
      readers: {
        readWakeSources: async context => [`Current priorities from vault p0.md: more walks. readOnly=${context.readOnly}`],
        readLooseEnds: async (_signal, readOnly) => [`Open Loose Ends readOnly=${readOnly}`],
      },
      recentConversation: async () => [{ id: '1', sessionId: '1', role: 'dan', channel: 'voice', model: null,
        text: 'I want to walk more.', at: clock() }],
      recall: async () => 'Saved memory: Dan likes the lake path.',
    });
    const quote = await model.quote(signal);
    if (quote === 'unavailable') throw new Error(quote);
    const authorize = vi.fn(async () => true);
    const result = await model.look({ runId: randomUUID(), trigger: 'scheduled', assessment: plan.assessment, quote,
      authorize, holdsLease: async () => true }, signal);
    expect(result).toMatchObject({ dispatch: 'sent', publication: 'published', usage: { inputTokens: 4000 } });
    const { text } = (t.sent[0]!.body.input[0]!.content as Array<{ text: string }>)[0]!;
    for (const part of ['source=home', 'more walks. readOnly=true', 'Loose Ends readOnly=true', 'I want to walk more.', 'lake path',
      'This wake is only for Home', '"candidates"']) {
      expect(text).toContain(part);
    }
    expect(outputs(t.sent[2]!.body)[1]).toContain('A Home check only reads');
    expect(t.ran).toEqual([]);
    expect(home.saves).toEqual([['Time for the walk']]);
    expect(authorize).toHaveBeenCalledTimes(4);
    expect(t.store.turns).toMatchObject([{ kind: 'brain', activationSource: 'home', actionCount: 0, activationResult: 'silence' }]);
  });

  const webRef = 'web-source:' + createHash('sha256').update('https://example.org/lake-trail').digest('hex');
  const webHits = { hits: [{ title: 'Lake trail guide', url: 'https://example.org/lake-trail', snippet: 'The lake trail reopens this week.' }], credits: 1 };
  const xPosts = () => Response.json({ meta: { result_count: 2 }, data: [
    { id: '1', text: 'Lake trail opens tomorrow', created_at: '2026-11-16T08:00:00Z' },
    { id: '2', text: 'Path by the lake is clear', created_at: '2026-11-16T07:00:00Z' },
  ] });
  /** One Home look as production runs it: the real scheduler, budget, gateway, tool door and search tools. */
  async function homeLook(replies: Reply[], search: { web: WebSearchProvider; x: typeof fetch }, ceiling?: number,
    readers: Parameters<typeof createPiHomeModel>[0]['readers'] = {}) {
    const signal = new AbortController().signal;
    const t = await setup(replies, { now: clock, brainTools: true, search });
    // X is off until Dan switches it on in Proactive; a Home look honours that switch like any wake.
    await t.proactive.settings.patch({ sources: { x: true } });
    const home = homeFor(t, clock);
    const [walk] = await home.observe('calendar', { Walk: 'Walk at 14' });
    const backend = createMemoryHomeBackend(t.proactive);
    if (ceiling !== undefined) await backend.patchSettings(nilRevision, ceiling, signal);
    const generator = createHomeGenerator({
      briefing: home.briefing, store: createHomeGenerationStore(backend), now: clock,
      model: createPiHomeModel({
        gateway: t.gateway, busy: () => false, now: clock, timeZone: 'Europe/Copenhagen', settings: () => t.proactive.settings.read(),
        route: { claimable: async () => ({ pin: { route: 'direct', epoch: 1 } }), holds: async () => true }, readers,
      }),
    });
    const spent = () => t.proactive.spend.monthTotalOfKind('2026-11', 'home');
    const modelDkk = () => t.store.turns.filter(turn => turn.kind === 'brain').reduce((sum, turn) => sum + turn.costDkk, 0);
    return { ...t, home, walk: walk!, generator, spent, modelDkk, signal };
  }
  const lookups = (...calls: Array<[string, string]>) => () => answered(calls.map(([name, query]) =>
    call('call_tool', { name, arguments: { query } })));
  const findSearch = () => answered([call('find_tools', { query: 'stage_home_briefing search_x search_web' })]);

  it('meters web and X lookups inside Home’s budget and lets a card cite what they found', async () => {
    const web = { search: vi.fn<WebSearchProvider['search']>()
      .mockRejectedValueOnce(new WebSearchProviderError('provider_error', { retryable: true, mayHaveCharged: true }))
      .mockResolvedValue(webHits) };
    const x = vi.fn(async () => xPosts()) as unknown as typeof fetch;
    const replies: Reply[] = [];
    const t = await homeLook(replies, { web, x });
    const trail = { headline: 'The lake trail reopens this week', body: 'A good loop for your walk.', highlights: ['lake trail'],
      expiresAt: '2026-11-16T20:00:00Z', category: 'suggestion', scope: 'personal', refIds: [webRef] };
    const path = { ...trail, headline: 'People say the lake path is clear', highlights: ['lake path'], refIds: ['x:post:2', t.walk] };
    replies.push(findSearch,
      lookups(['search_web', 'lake trail opening'], ['search_x', 'lake trail']),
      lookups(['search_x', 'Lake  trail']),
      () => stageHome([trail, path]), () => answered([say('Done.')]));

    expect(await t.generator.tick()).toEqual({ result: 'published', trigger: 'never' });
    // The retried web search is two credits; the repeated X question is answered from the first read.
    expect(web.search).toHaveBeenCalledTimes(2);
    expect(x).toHaveBeenCalledTimes(1);
    expect(await t.spent()).toBeCloseTo(t.modelDkk() + 2 * webSearchCreditDkk + 2 * xPostReadDkk, 3);
    expect(t.ran).toEqual([]);
    const items = (await t.home.briefing.read(t.signal)).items;
    expect(items.map(i => i.headline)).toEqual([trail.headline, path.headline]);
    expect(await t.home.briefing.resolve(items[0]!, t.signal)).toMatchObject({ grounding: [{
      source: 'news', ref: webRef, label: 'Lake trail guide', url: 'https://example.org/lake-trail', text: 'The lake trail reopens this week.',
    }] });
    // A switched-off source retires what rests on it.
    await t.proactive.settings.patch({ sources: { news: false } });
    expect((await t.home.briefing.read(t.signal)).items.map(i => i.headline)).toEqual([path.headline]);
  });

  it('refuses a lookup the Home ceiling cannot cover, sends nothing and still finishes the feed', async () => {
    const web = { search: vi.fn<WebSearchProvider['search']>().mockResolvedValue(webHits) };
    const x = vi.fn(async () => xPosts()) as unknown as typeof fetch;
    const replies: Reply[] = [];
    // Room for the model and no more: one request's worst case plus ten X posts is over it.
    const t = await homeLook(replies, { web, x }, settlementCeiling(verifiedPiWakePreflightDkk(terra.underlyingModel)!));
    replies.push(findSearch, lookups(['search_x', 'lake trail']),
      () => stageHome([homeCard(t.walk, 'Time for the walk', 'walk')]), () => answered([say('Done.')]));
    expect(await t.generator.tick()).toMatchObject({ result: 'published' });
    expect(x).not.toHaveBeenCalled();
    expect(web.search).not.toHaveBeenCalled();
    expect(outputs(t.sent[2]!.body)[1]).toContain('cannot cover another web or X lookup');
    expect(await t.spent()).toBeCloseTo(t.modelDkk(), 3);
  });

  it('charges an unknown lookup at its worst case and a refused one not at all', async () => {
    const web = { search: vi.fn<WebSearchProvider['search']>()
      .mockRejectedValue(new WebSearchProviderError('provider_error', { retryable: false, mayHaveCharged: true })) };
    const x = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new Error('socket closed'))
      .mockResolvedValue(new Response(null, { status: 402 }));
    const replies: Reply[] = [];
    const t = await homeLook(replies, { web, x });
    replies.push(findSearch,
      lookups(['search_web', 'lake trail'], ['search_x', 'lake trail'], ['search_x', 'lake path']),
      () => stageHome([homeCard(t.walk, 'Time for the walk', 'walk')]), () => answered([say('Done.')]));
    expect(await t.generator.tick()).toMatchObject({ result: 'published' });
    expect(x).toHaveBeenCalledTimes(2);
    expect(await t.spent()).toBeCloseTo(t.modelDkk() + webSearchCreditDkk + 10 * xPostReadDkk, 3);
  });

  it('ends a look Dan stops mid-request: nothing published, sent work and lookups charged, no backoff, and a new request runs', async () => {
    const x = vi.fn(async () => xPosts()) as unknown as typeof fetch;
    const replies: Reply[] = [];
    const t = await homeLook(replies, { web: { search: vi.fn<WebSearchProvider['search']>() }, x });
    let hanging: AbortSignal | undefined;
    replies.push(findSearch, lookups(['search_x', 'lake trail']), (_body, abort) => new Promise<Response>((_resolve, reject) => {
      hanging = abort;
      abort.addEventListener('abort', () => reject(abort.reason), { once: true });
    }));
    const running = t.generator.tick();
    await vi.waitFor(() => expect(hanging).toBeDefined());
    expect(await t.generator.stopRunning()).toBe(1);
    expect(await running).toEqual({ result: 'skipped', reason: 'owner_stopped' });
    expect(hanging!.aborted).toBe(true);
    expect(t.home.saves).toEqual([]);
    // Two answered requests, the estimate for the one cut off and the X posts already read.
    const charged = await t.spent();
    expect(charged).toBeCloseTo(t.modelDkk() + 2 * xPostReadDkk, 3);
    expect(charged).toBeGreaterThan(2 * xPostReadDkk);
    expect(await t.generator.status(t.signal)).toMatchObject({ run: 'idle', reservedDkk: 0 });
    expect(await t.generator.tick()).toEqual({ result: 'skipped', reason: 'held' });
    expect(t.sent).toHaveLength(3);

    await t.home.briefing.refresh(t.signal);
    replies.push(findSearch, () => stageHome([homeCard(t.walk, 'Time for the walk', 'walk')]), () => answered([say('Done.')]));
    expect(await t.generator.tick()).toEqual({ result: 'published', trigger: 'manual' });
    expect(t.home.saves.at(-1)).toEqual(['Time for the walk']);
  });

  it('records no spend or reservation when Stop arrives before the look sends anything', async () => {
    let gathering = false;
    const t = await homeLook([], { web: { search: vi.fn<WebSearchProvider['search']>() }, x: vi.fn<typeof fetch>() }, undefined,
      { readIndexedContext: () => { gathering = true; return new Promise<never>(() => {}); } });
    const running = t.generator.tick();
    await vi.waitFor(() => expect(gathering).toBe(true));
    expect(await t.generator.stopRunning()).toBe(1);
    expect(await running).toEqual({ result: 'skipped', reason: 'owner_stopped' });
    expect(t.sent).toHaveLength(0);
    expect(t.home.saves).toEqual([]);
    expect(await t.spent()).toBe(0);
    expect(await t.generator.status(t.signal)).toMatchObject({ run: 'idle', spentDkk: 0, reservedDkk: 0 });
  });

  it('leaves an ordinary wake’s searches unmetered and its Home invitation unable to cite them', async () => {
    const web = { search: vi.fn<WebSearchProvider['search']>().mockResolvedValue(webHits) };
    const replies: Reply[] = [];
    const t = await setup(replies, { now: clock, brainTools: true, search: { web, x: vi.fn<typeof fetch>() } });
    const home = homeFor(t, clock);
    await home.observe('calendar', { Walk: 'Walk at 14' });
    replies.push(findSearch, lookups(['search_web', 'lake trail']),
      () => stageHome([{ ...homeCard(webRef, 'The lake trail reopens', 'Your') }]), () => answered([say('Done.')]));
    await t.wake({ briefing: home.briefing, activationType: 'scheduled' });
    expect(web.search).toHaveBeenCalledTimes(1);
    expect(outputs(t.sent[3]!.body).at(-1)).toContain('refused');
    expect(home.saves).toEqual([]);
    expect(await t.proactive.spend.monthTotalOfKind('2026-11', 'home')).toBe(0);
  });

  it.each(['claim', 'cancel'] as const)('publishes nothing after losing its %s once cards are staged', async gate => {
    const stop = new AbortController();
    let lost = false;
    const replies: Reply[] = [];
    const t = await setup(replies, { now: clock, brainTools: true });
    const home = homeFor(t, clock);
    const [walk] = await home.observe('calendar', { Walk: 'Walk at 14' });
    replies.push(findStage, () => stageHome([homeCard(walk!, 'Time for the walk', 'walk')]), () => {
      lost = true;
      if (gate === 'claim') return new Response(null, { status: 500 });
      setTimeout(() => stop.abort(), 1_000);
      return throttled(5_000);
    });
    const result = await withoutRealWaits(() => t.gateway.runBrain({
      runId: randomUUID(), body: 'WAKE', route: 'direct', activationType: 'scheduled', briefing: home.briefing,
      holdsLease: async () => gate !== 'claim' || !lost,
    }, stop.signal));
    expect(result.outcome).toBe(gate === 'cancel' ? 'cancelled' : 'failed');
    expect(home.saves).toEqual([]);
  });

  it.each([true, false])('lets Dan’s responses change what the next wake judges worth showing (voted: %s)', async voted => {
    let at = new Date('2026-11-16T10:00:00Z');
    const now = () => at;
    const signal = new AbortController().signal;
    const replies: Reply[] = [];
    const t = await setup(replies, { now, brainTools: true });
    const home = homeFor(t, now);
    const [walk, dinner] = await home.observe('calendar', { Walk: 'Walk at 14', Dinner: 'Dinner at 18', Lunch: 'Lunch at 12' });
    replies.push(findStage, () => stageHome([
      homeCard(walk!, 'Time for the walk', 'walk'), homeCard(dinner!, 'Dinner is on tonight', 'dinner'),
    ]), () => answered([say('Done.')]));
    await t.wake({ briefing: home.briefing, activationType: 'scheduled' });
    if (voted) {
      for (const [headline, action] of [['Time for the walk', 'dismiss'], ['Dinner is on tonight', 'down']] as const) {
        const item = (await home.briefing.read(signal)).items.find(i => i.headline === headline)!;
        await home.briefing.feedback(item.id, { expectedRevision: item.revision, action }, signal);
      }
    }
    at = new Date('2026-11-16T10:16:00Z');
    // The references keep their ids; only what the calendar says about them changed.
    const [, , lunch] = await home.observe('calendar', { Walk: 'Walk moved to 15', Dinner: 'Dinner moved to 20', Lunch: 'Lunch at 12' });
    expect(await home.feed()).toEqual([]);
    await home.briefing.refresh(signal);
    const proposals = [
      homeCard(walk!, 'The walk moved to 15:00', 'walk'), homeCard(dinner!, 'Dinner is on tonight', 'dinner'),
      homeCard(lunch!, 'Lunch is close', 'Your'),
    ];
    let prior: string[][] = [];
    // Stands in for the model's judgement: it leaves out a finding `prior` says Dan rejected unless the finding changed.
    const judge: Reply = body => {
      const { text } = (body.input[0]!.content as Array<{ text: string }>)[0]!;
      prior = (JSON.parse(text.slice(text.lastIndexOf('{"instruction":')).split('\n')[0]!) as { prior: string[][] }).prior;
      return stageHome(proposals.filter(card => !prior.some(([ref, headline, vote]) =>
        ref === card.refIds[0] && headline === card.headline && (vote === 'down' || vote === 'dismissed'))));
    };
    replies.push(findStage, judge, () => throttled(1_000), () => answered([say('Done.')]));
    const result = await withoutRealWaits(() => t.wake({ briefing: home.briefing, activationType: 'scheduled' }));
    expect(result.ok).toBe(true);
    expect(prior).toEqual(voted ? [[walk, 'Time for the walk', 'dismissed'], [dinner, 'Dinner is on tonight', 'down']] : []);
    expect(await home.feed()).toEqual(['The walk moved to 15:00', ...(voted ? [] : ['Dinner is on tonight']), 'Lunch is close']);
  });
});

describe('replaying overlapping tool searches', () => {
  interface Entry { name: string; parameters?: object; definitionAbove?: true }
  const find = (query: string) => call('find_tools', { query });
  const searches = (body: Body) => outputs(body).map(output => JSON.parse(output) as
    { tool: string; result: { tools: Entry[]; otherMatches: unknown[] } }).filter(reply => reply.tool === 'find_tools');

  it('sends each definition once per request, so a wake that was too large now fits and acts once', async () => {
    const steps = [
      [find('probe'), find('probe issue')], [find('probe'), find('list projects')], [find('probe')],
      [call('call_tool', { name: 'create_issue', arguments: { title: 'Follow up' } })], [say('Raised it.')],
    ];
    // A provider that can never admit a request this far beyond the first one, however long the wake waits.
    let ceiling = Infinity;
    const t = await setup([], { probeDetail: 'Invented detail. '.repeat(150), fallback: body => {
      const bytes = Buffer.byteLength(JSON.stringify(body));
      if (ceiling === Infinity) ceiling = bytes + 16_000;
      return bytes > ceiling ? throttled(600_000) : answered(steps.shift()!);
    } });

    const result = await t.wake();

    expect(result).toMatchObject({ ok: true, text: 'Raised it.' });
    expect(t.sent).toHaveLength(5);
    expect(t.ran.filter(entry => entry.startsWith('create_issue'))).toHaveLength(1);
    const found = searches(t.sent.at(-1)!.body);
    expect(found).toHaveLength(5);
    const whole = new Set<string>();
    for (const entry of found.flatMap(reply => reply.result.tools)) {
      if (entry.parameters) expect(whole.has(entry.name)).toBe(false);
      else {
        expect(entry).toEqual({ name: entry.name, definitionAbove: true });
        expect(whole.has(entry.name)).toBe(true);
      }
      whole.add(entry.name);
    }
    // The repeated search keeps its names, their order and everything beside the definitions.
    expect(found[2]!.result.tools.map(tool => tool.name)).toEqual(found[0]!.result.tools.map(tool => tool.name));
    expect(found[2]!.result.otherMatches).toEqual(found[0]!.result.otherMatches);
    expect(found[2]!.result.tools).toContainEqual({ name: 'create_issue', definitionAbove: true });
    // What was already sent is never rewritten, so a cached prefix stays.
    for (const [index, request] of t.sent.entries()) {
      const before = t.sent[index - 1]?.body.input ?? [];
      expect(request.body.input.slice(0, before.length)).toEqual(before);
    }
  });

  it('keeps everything that is not an exact repeat of the definition this wake holds', () => {
    const held = new Map<string, string>();
    const whole = (name: string, description = 'Does it.') => ({ name, description, parameters: { type: 'object' } });
    const reply = (tools: unknown[], extra = {}) => JSON.stringify({ tool: 'find_tools', outcome: 'ok',
      result: { tools, otherMatches: [{ name: 'c', description: 'Short.' }], note: 'GitHub is stale.', ...extra } });
    // Nothing overlaps: another name with the same schema, a changed definition and a short entry's first whole copy.
    for (const text of [reply([whole('a'), whole('b')]), reply([whole('d'), whole('a', 'Changed.'), whole('c')]),
      // Back to the first form: the copy above is no longer the current one.
      reply([whole('a')])]) expect(slimDiscovery(text, held)).toBe(text);
    expect(slimDiscovery(reply([whole('a'), whole('e')]), held)).toBe(reply([{ name: 'a', definitionAbove: true }, whole('e')]));

    const repeat = reply([whole('a')]);
    for (const text of ['Unknown tool.', repeat.slice(0, -1), JSON.stringify(JSON.parse(repeat), null, 1),
      reply([whole('a')], { truncated: true }), repeat.replace('"ok"', '"error"'), repeat.replace('find_tools', 'call_tool')]) {
      expect(slimDiscovery(text, held)).toBe(text);
    }
  });
});

function settingsInMemory(): SettingsStore & Required<Pick<SettingsStore, 'readInternal' | 'compareAndWriteInternal'>> {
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
    // The legacy build keeps every other model choice and price exactly as it was, and reads nothing for it.
    const work = vi.fn(async () => 'done');
    expect(composed.judgmentWork(work, 'deferred')).toBe(work);
    await expect(composed.wakePreflightDkk(() => 'gpt-5.6-luna')).resolves.toBe(verifiedPiWakePreflightDkk('gpt-5.6-luna'));
    await expect(composed.wakePreflightDkk(() => null)).resolves.toBeNull();
    for (const source of [getToken, readServingInstructions, fetcher, readCatalogue]) expect(source).not.toHaveBeenCalled();
    // Reflection and the inbox review choose their model from the catalogue only when they run.
    await expect(composed.judgment('gpt-6.1-terra'))
      .resolves.toEqual({ model: 'gpt-6.1-terra', reasoningEffort: 'low', maxCompletionTokens: 1_024 });
    expect(readCatalogue).toHaveBeenCalledOnce();
  });

  it('moves every PI judgment to PI’s saved deployment on the direct route, and holds it without one', async () => {
    const settingsStore = settingsInMemory();
    // The routine model both Chat Completions judgments use on the legacy route.
    const chat = { ...catalogue.deployments[0]!, name: 'gpt-6-luna', model: 'gpt-6-luna' };
    let live: ModelCatalogue = { source: 'arm', deployments: [...catalogue.deployments, chat] };
    const composed = composePiBrain({
      supported: ['legacy', 'direct'], settingsStore, modelCatalogue: { read: async () => live }, projectEndpoint: project,
      getToken: async () => 'token', piSettings: { readServingInstructions: vi.fn() },
    });
    const work = vi.fn(async () => 'done');
    const held = composed.judgmentWork(work, 'deferred');
    const chatPrice = () => 'gpt-6-luna';
    const chosen = { model: 'gpt-6-luna', reasoningEffort: 'low', maxCompletionTokens: 1_024 };
    await composed.route.claimable();
    expect(composed.priority!.model()).toBeUndefined();
    await expect(composed.judgment('gpt-6-luna')).resolves.toEqual(chosen);
    await expect(composed.wakePreflightDkk(chatPrice)).resolves.toBe(verifiedPiWakePreflightDkk('gpt-6-luna'));
    await expect(held()).resolves.toBe('done');

    await storeRoute(settingsStore, { route: 'direct', epoch: 1 });
    await expect(composed.judgment('gpt-6-luna')).resolves.toBeUndefined();
    await expect(composed.wakePreflightDkk(chatPrice)).resolves.toBeNull();
    await expect(held()).resolves.toBe('deferred');

    await settingsStore.compareAndWriteInternal(
      PI_BACKGROUND_MODEL_KEY, undefined, JSON.stringify({ model: 'gpt-6.1-terra', reasoningEffort: 'medium' }),
    );
    await expect(composed.route.claimable()).resolves.toEqual({ pin: { route: 'direct', epoch: 1 } });
    expect(composed.priority!.model()).toBe('gpt-6.1-terra');
    const judgment = await composed.judgment('gpt-6-luna');
    // The lowest supported effort, as on the legacy route, whatever effort PI has saved.
    expect(judgment).toMatchObject({ model: 'gpt-6.1-terra', pricingModel: 'gpt-6.1-terra', reasoningEffort: 'low' });
    expect([judgment!.servedBy!('gpt-6.1-terra-2026-10-26'), judgment!.servedBy!('gpt-6-luna'), judgment!.servedBy!(undefined)])
      .toEqual([true, false, false]);
    await expect(composed.wakePreflightDkk(chatPrice)).resolves.toBe(verifiedPiWakePreflightDkk('gpt-6.1-terra'));
    await expect(held()).resolves.toBe('done');
    expect(work).toHaveBeenCalledTimes(2);

    // PI's model must be confirmed live for Chat Completions. Otherwise PI holds: the configured model never stands in.
    const offline = live;
    for (const unconfirmed of [
      { source: 'fallback', deployments: offline.deployments, reason: 'Foundry ARM is unavailable' },
      { source: 'arm', deployments: [{ ...catalogue.deployments[0]!, capabilities: ['responses'] }, chat] },
    ] satisfies ModelCatalogue[]) {
      live = unconfirmed;
      await expect(composed.judgment('gpt-6-luna')).resolves.toBeUndefined();
      await expect(composed.canJudge('gpt-6.1-terra')).resolves.toBe(false);
      await expect(held()).resolves.toBe('deferred');
    }
    expect(work).toHaveBeenCalledTimes(2);
  });

  it('records a deployment alias under the model it is priced as', async () => {
    const settingsStore = settingsInMemory();
    await storeRoute(settingsStore, { route: 'direct', epoch: 1 });
    await settingsStore.compareAndWriteInternal(
      PI_BACKGROUND_MODEL_KEY, undefined, JSON.stringify({ model: 'pi-background', reasoningEffort: 'low' }),
    );
    const composed = composePiBrain({
      supported: ['legacy', 'direct'], settingsStore, projectEndpoint: project, getToken: async () => 'token',
      modelCatalogue: { read: async () => ({ source: 'arm', deployments: [{ ...catalogue.deployments[0]!, name: 'pi-background' }] }) },
      piSettings: { readServingInstructions: vi.fn() },
    });
    await expect(composed.judgment('gpt-6-luna'))
      .resolves.toMatchObject({ model: 'pi-background', pricingModel: 'gpt-6.1-terra' });
  });
});

describe('the whole dormant path, from a queued change to Dan', () => {
  const signal = () => new AbortController().signal;
  const scored: Reply = () => answered([say(JSON.stringify({ scores: [{ ref: 0, score: 85, reasons: ['policy_match'] }] }))]);
  const eventIdIn = (text: string) => /- ([\da-f-]{36}) \|/u.exec(text)![1]!;
  const quietText = (text: string) => JSON.stringify({ quiet: { [eventIdIn(text)]: 'unchanged' } });
  const quiet: Reply = (body) => answered([say(quietText(JSON.stringify(body.input)))]);
  const legacyQuiet = async ({ body }: { body: string }) => ({ text: quietText(body) });

  async function dormantPath(replies: Reply[], options: {
    /** The route stored at the start. Null stores none, which is the legacy route. */
    route?: BrainRoutePin | null;
    /** Plays the hosted agent. Without it the legacy agent and scorer must not run. */
    legacy?: Parameters<typeof scriptedGateway>[0];
    unsetModel?: boolean;
    catalogue?: ModelCatalogue;
    reflect?: NonNullable<BrainOptions['runReflection']>;
    reviewInbox?: NonNullable<BrainOptions['afterScheduledWake']>;
    /** Gives the runner a Home service and the wake its staging tool. */
    home?: boolean;
  } = {}) {
    const clock = { t: new Date('2026-11-16T10:00:00Z') };
    const now = () => clock.t;
    const settingsStore = settingsInMemory();
    const route = options.route === undefined ? { route: 'direct', epoch: 1 } as const : options.route;
    if (route) await storeRoute(settingsStore, route);
    const received = new Map<string, Date>();
    const receipts = memoryActionReceipts(owner, now, received);
    const recordAction = vi.spyOn(receipts, 'record');
    const conversations = memoryConversations({ receipts });
    const serving = vi.fn(async () => ({ version: '7', instructions: 'PI rules', skills: definition.skills }));
    let composed: PiBrainComposition | undefined;
    const t = await setup(replies, {
      now, actionReceipts: receipts, brainTools: !!options.home,
      compose: (fetcher, turns) => composed = composePiBrain({
        supported: ['legacy', 'direct'], settingsStore, modelCatalogue: { read: async () => options.catalogue ?? catalogue }, turns,
        projectEndpoint: project, getToken: async () => 'token', piSettings: { readServingInstructions: serving }, fetcher,
      }),
    });
    const home = options.home ? homeFor(t, now) : undefined;
    const background = composed!.background!;
    if (!options.unsetModel) await background.update(
      { model: 'gpt-6.1-terra', reasoningEffort: 'low', expectedVersion: (await background.read()).version },
      route ?? { route: 'legacy', epoch: 0 },
    );
    await t.store.writeBrainSwitch(owner, true, now(), signal());
    const queue = createMemoryEventQueueStore();
    const comms = createBrainComms({ conversations: conversations.store, ownerObjectId: owner, push: () => {}, announce: () => {}, now });
    const legacy = scriptedGateway(options.legacy ?? (async () => { throw new Error('the legacy agent must not run'); }));
    const chat = { model: 'gpt-5.6-luna' };
    const gateway: BrainOptions['gateway'] = {
      runBrain: (input, abort) => input.route === 'direct' ? t.gateway.runBrain(input, abort) : legacy.runBrain(input, abort),
      activePricingModel: () => chat.model,
      brainSelection: () => t.gateway.brainSelection?.(),
    };
    const legacyScore = vi.fn(async ({ inputs }: { inputs: readonly { ref: number }[] }) => {
      if (!options.legacy) throw new Error('the legacy scorer must not run');
      return { scores: inputs.map(({ ref }) => ({ ref, score: 85, reasons: ['policy_match' as const] })) };
    });
    const brains: Array<ReturnType<typeof holdWhileRehearsing>> = [];
    const vault = memoryVault();
    const brainLines: Array<Record<string, unknown>> = [];
    const priorityLines: Array<Record<string, unknown>> = [];
    const logLine = (data: Record<string, unknown>, message: string) => { if (message === 'pi.brain') brainLines.push(data); };
    // A new runner over the same stores stands in for a restarted process: it reads the queue again on start.
    const start = async () => {
      const brain = holdWhileRehearsing(createBrain({
        queue, gateway, proactive: t.proactive, piStore: t.store, comms, actionReceipts: receipts, owner, now,
        timeZone: 'Europe/Copenhagen', decisionLog: createDecisionLog({ area: createPiArea({ vault }) }),
        logger: { info: logLine, warn: logLine }, route: composed!.route,
        ...(home ? { briefing: home.briefing } : {}),
        ...(options.reflect ? { runReflection: composed!.judgmentWork(options.reflect, 'deferred') } : {}),
        ...(options.reviewInbox ? { afterScheduledWake: composed!.judgmentWork(options.reviewInbox, 'deferred') } : {}),
        priority: createPriorityService({
          queue, policies: t.proactive.priorities, spend: t.proactive.spend, scorer: { worstCaseDkk: () => 0, score: legacyScore },
          pi: composed!.priority, log: (_level, fields) => { priorityLines.push(fields); },
        }),
      }), () => false);
      brains.push(brain);
      await brain.start();
      return brain;
    };
    const enqueue = (change: { dedupeKey?: string; summary?: string } = {}) => queue.enqueue(
      { source: 'calendar', kind: 'calendar.changed', dedupeKey: 'calendar:1', summary: 'Design review moved', occurredAt: now(), ...change },
      now(),
    ).then(result => { if (result.inserted) received.set(result.id, now()); return result; });
    await enqueue();
    await enqueue();
    const advance = (ms: number) => { clock.t = new Date(clock.t.getTime() + ms); };
    const toDan = () => conversations.messages.filter((message) => message.role === 'jarvis').map((message) => message.text);
    return {
      ...t, now, queue, start, enqueue, advance, legacy, legacyScore, chat, toDan, serving, recordAction, receipts, conversations,
      vault, brainLines, priorityLines, background, settingsStore, composed: composed!, home: home!,
      busy: () => brains.some((brain) => brain.busy),
      routeRaw: () => settingsStore.readInternal(BRAIN_ROUTE_KEY),
      moveRoute: (pin: BrainRoutePin) => storeRoute(settingsStore, pin),
    };
  }

  it.each(['recovered', 'unchanged', 'changed'] as const)(
    'publishes Home once and acts once through a throttled event wake (%s)', async ending => {
      const recovered = ending === 'recovered';
      let walk = '';
      let book = '';
      const t = await dormantPath([
        scored, findStage,
        () => answered([call('call_tool', { name: 'create_issue', arguments: { title: 'Follow up' } })]),
        () => stageHome([homeCard(walk, 'Time for the walk', 'walk'), homeCard(book, 'Book pickup is ready', 'Your')]),
        () => throttled(1_000),
        ...(recovered ? [quiet] : [() => throttled(1_000), () => throttled(1_000)]),
      ], { home: true });
      [walk] = await t.home.observe('calendar', { Walk: 'Walk at 14' }) as [string];
      [book] = await t.home.observe('todos', { Book: 'Collect the book' }) as [string];
      const brain = await t.start();
      const tick = await passRateWaits(t.logs, () => brain.tick(signal()));
      expect(tick.outcome).toBe(recovered ? 'done' : 'failed');
      const requests = t.sent.length;
      expect(requests).toBe(recovered ? 6 : 7);
      expect(t.ran.filter(entry => entry.startsWith('create_issue'))).toHaveLength(1);
      expect(t.home.saves).toEqual([['Time for the walk', 'Book pickup is ready']]);
      // The one message is the new action's own receipt, never Home.
      expect(t.toDan()).toEqual([expect.stringContaining('I created a probe issue.')]);
      // A staged card is never an action: a failed wake counts only the tool's own effect.
      expect(t.store.turns.filter(turn => turn.kind === 'brain')).toMatchObject([{
        activationType: 'event', activationSource: 'calendar', outcome: recovered ? 'ok' : 'failed',
        inputTokens: recovered ? 4000 : 3000, actionCount: recovered ? 2 : 1,
      }]);
      expect(await t.home.feed()).toEqual([...(recovered ? ['Time for the walk'] : []), 'Book pickup is ready']);
      await brain.tick(signal());
      expect(t.sent).toHaveLength(requests);
      expect(t.home.saves).toHaveLength(1);
      if (recovered) return;
      t.advance(5 * 60_000);
      // Fresh evidence restores the source. The same evidence brings the kept card back; changed evidence does not.
      [walk] = await t.home.observe('calendar', { Walk: ending === 'changed' ? 'Walk moved to 15' : 'Walk at 14' }) as [string];
      expect(await t.home.feed()).toEqual([...(ending === 'unchanged' ? ['Time for the walk'] : []), 'Book pickup is ready']);
      if (ending === 'unchanged') return;
      await t.home.briefing.refresh(signal());
      const next = (await t.home.briefing.prepare(await t.situation.read(signal()), false, signal()))!;
      expect(next.stage({ items: [homeCard(walk, 'The walk is now at 15', 'walk')] })).toBe(true);
      expect(await next.publish(signal())).toBe('published');
      expect(await t.home.feed()).toEqual(['The walk is now at 15']);
    });

  // The memory queue reports no ratings (SQL computes them), so only that read is stubbed.
  const rated = (t: Awaited<ReturnType<typeof dormantPath>>, useful: number, wrong: number) =>
    vi.spyOn(t.queue, 'outcomeStats').mockResolvedValue(new Map([['calendar:calendar.changed', { sent: 4, quiet: 0, useful, wrong }]]));
  const rankAsRated: Reply = body => {
    const { text } = (body.input[0]!.content as Array<{ text: string }>)[0]!;
    const events = JSON.parse(text.slice(text.indexOf('Events:\n') + 8)) as { ref: number; history: { useful: number; wrong: number } }[];
    return answered([say(JSON.stringify({ scores: events.map(({ ref, history }) =>
      ({ ref, score: history.useful > history.wrong ? 90 : 1, reasons: ['policy_match'] })) }))]);
  };
  const refuseScore: Reply = () => Response.json(
    { error: { code: 'invalid_payload', param: 'input', message: 'SYNTHETIC-PRIVATE-DETAIL' } }, { status: 400 });
  const wakes = (t: { sent: Array<{ body: Body }> }) => t.sent.filter(request => request.body.tools).length;

  it.each([
    { history: 'useful', score: rankAsRated, outcome: 'done', cards: 1 },
    { history: 'wrong', score: rankAsRated, outcome: 'empty', cards: 0 },
  ] as const)('lets $history rating history change PI’s score, the wake and what reaches Home', async expected => {
    let walk = '';
    const t = await dormantPath([expected.score, findStage,
      () => stageHome([homeCard(walk, 'Time for the walk', 'walk')]), quiet], { home: true });
    [walk] = await t.home.observe('calendar', { Walk: 'Walk at 14' }) as [string];
    rated(t, expected.history === 'useful' ? 3 : 0, expected.history === 'wrong' ? 3 : 0);
    expect((await (await t.start()).tick(signal())).outcome).toBe(expected.outcome);
    expect(t.home.saves).toHaveLength(expected.cards);
    expect(wakes(t)).toBe(expected.cards ? 3 : 0);
  });

  it('keeps every change when scoring is refused, and still wakes for urgent work past the day’s pace', async () => {
    let walk = '';
    const t = await dormantPath([refuseScore, refuseScore, findStage,
      () => stageHome([homeCard(walk, 'Time for the walk', 'walk')]), quiet], { home: true });
    [walk] = await t.home.observe('calendar', { Walk: 'Walk at 14' }) as [string];
    rated(t, 0, 3);
    // A one-turn day is still closed to ordinary work at 11:00.
    await t.proactive.settings.patch({ backgroundTurnsPerDay: 1 });
    const brain = await t.start();
    expect((await brain.tick(signal())).outcome).toBe('paced');
    expect(wakes(t)).toBe(0);
    await t.queue.enqueue({ source: 'calendar', kind: 'calendar.changed', dedupeKey: 'calendar:urgent',
      summary: 'Walk starts early', occurredAt: t.now(), signals: { importance: 'critical' } }, t.now());
    brain.wake();
    t.advance(MIN_WAKE_GAP_MS);
    expect(await brain.tick(signal())).toMatchObject({ outcome: 'done', claimed: 2 });
    expect(t.home.saves).toEqual([['Time for the walk']]);
    expect(t.priorityLines).toContainEqual(expect.objectContaining({ reason: 'scorer_failed', failure: 'http_400.invalid_payload.input' }));
    expect(JSON.stringify([t.priorityLines, t.logs, t.brainLines])).not.toContain('SYNTHETIC-PRIVATE-DETAIL');
  });

  it.each(['rejected', 'paid'] as const)('retries a %s rate limit only when nothing was paid for', async refused => {
    const t = await dormantPath([scored, ...(refused === 'paid' ? [findStage] : []),
      () => throttled(1_000), () => throttled(1_000), () => throttled(1_000), quiet, quiet]);
    const brain = await t.start();
    expect((await passRateWaits(t.logs, () => brain.tick(signal()))).outcome).toBe('failed');
    const tried = wakes(t);
    expect(tried).toBe(refused === 'paid' ? 4 : 3);
    expect(t.store.turns.filter(turn => turn.kind === 'brain')).toMatchObject([
      { inputTokens: refused === 'paid' ? 1000 : 0 },
    ]);
    // Past the longest ordinary backoff, only the free refusal is tried again.
    t.advance(61 * 60_000);
    await brain.tick(signal());
    expect(wakes(t) > tried).toBe(refused === 'rejected');
  });

  it.each(['none', 'wrong', 'useful'] as const)('carries the current %s vote through a fresh runner into the direct request', async rating => {
    const t = await dormantPath([scored, quiet]);
    const stamp = t.now().toISOString();
    await t.store.recordMessage({
      ownerObjectId: owner, runId: randomUUID(), sessionId: '5', messageId: '1', textHash: 'a'.repeat(64),
      text: 'Previous calendar update', evidence: [{ source: 'calendar', ref: '1', identity: '1', label: 'calendar',
        observedAt: stamp, verifiedAt: stamp }],
    }, t.now(), signal());
    if (rating !== 'none') await t.store.recordProactiveMessageFeedback(owner, '1', 'wrong', t.now(), signal());
    t.advance(1000);
    if (rating !== 'none') await t.store.recordProactiveMessageFeedback(owner, '1', rating, t.now(), signal());
    // Same scripted answer in every case. Only the input and telemetry demonstrate feedback coverage.
    expect((await (await t.start()).tick(signal())).outcome).toBe('done');
    const request = JSON.stringify(t.sent[1]!.body.input);
    expect(request.match(/rated message 1 (wrong|useful)/gu) ?? []).toEqual(rating === 'none' ? [] : ['rated message 1 ' + rating]);
    expect(t.brainLog()).toMatchObject({ feedbackContext: rating, feedbackSources: rating === 'none' ? '' : 'calendar' });
    expect(JSON.stringify(t.brainLog())).not.toContain('Previous calendar update');
  });

  it.each([false, true])('reads fewer-like-this on direct restart with undo=%s', async undo => {
    const t = await dormantPath([scored, quiet]);
    const item = await t.proactive.items.upsertFinding({ dedupeKey: 'routine', title: 'Routine project digest',
      body: 'Routine update', category: 'status', suggestionScope: 'unknown', urgency: 'normal', dueAt: null, evidence: [], runId: null });
    await t.proactive.items.applyFeedback(item.id, 'fewer');
    if (undo) await t.proactive.items.applyFeedback(item.id, 'undo_fewer');
    expect((await (await t.start()).tick(signal())).outcome).toBe('done');
    expect(JSON.stringify(t.sent[1]!.body.input).includes('Routine project digest')).toBe(!undo);
  });

  it.each(['reported', 'zero', 'missing', 'estimate'])('preserves %s cache usage through screening and tool rounds', async mode => {
    const details = mode === 'reported' ? { cached_tokens: 600, cache_write_tokens: 100 }
      : mode === 'zero' ? { cached_tokens: 0, cache_write_tokens: 0 } : undefined;
    const usage = { input_tokens: mode === 'estimate' ? -1 : 1000, input_tokens_details: details, output_tokens: 100 };
    const t = await dormantPath([
      () => answered([say(JSON.stringify({ scores: [{ ref: 0, score: 85, reasons: ['policy_match'] }] }))], { usage }),
      () => answered([call('find_tools', { query: 'probe' })], { usage: { ...usage, input_tokens: 1000,
        input_tokens_details: details ?? { cached_tokens: 0 } } }),
      body => answered([say(quietText(JSON.stringify(body.input)))], { usage: { ...usage, input_tokens: 1000,
        input_tokens_details: details ?? { cached_tokens: 0 } } }),
    ]);
    const ledger = vi.spyOn(t.proactive.spend, 'record');
    expect((await (await t.start()).tick(signal())).outcome).toBe('done');
    const [score, wake] = ledger.mock.calls.map(([entry]) => entry);
    expect(score?.kind).toBe('scoring');
    if (details) {
      expect(score?.cache).toEqual({ cachedTokens: details.cached_tokens, cacheWriteTokens: details.cache_write_tokens });
      expect(wake?.cache).toEqual({ cachedTokens: 2 * details.cached_tokens, cacheWriteTokens: 2 * details.cache_write_tokens });
      expect(score!.estimatedDkk).toBeCloseTo(mode === 'reported' ? 0.006403 : 0.01005, 7);
      const luna = estimateUsageCost({ model: 'gpt-6-luna', inputTokens: score!.inputTokens, outputTokens: score!.outputTokens,
        cache: score!.cache! });
      expect(luna.estimatedDkk).toBeCloseTo(0.00098683, 8);
      expect(score!.estimatedDkk).toBeGreaterThan(luna.estimatedDkk);
    } else {
      expect(score).not.toHaveProperty('cache');
      expect(wake?.cache).toEqual({ cachedTokens: 0 });
    }
    if (mode === 'estimate') {
      expect(score?.estimatedInput).toBe(true);
      expect(score!.inputTokens).toBeGreaterThan(0);
      expect(score!.estimatedDkk).toBeGreaterThan(0);
    }
    expect(t.sent).toHaveLength(3);
    expect(t.chatFetch).not.toHaveBeenCalled();
  });

  it.each(['known', 'missing', 'mismatch'] as const)('settles only the final request at fallback after cached history (%s)', async mode => {
    const t = await dormantPath([
      scored,
      () => answered([call('find_tools', { query: 'probe' })], { usage: {
        input_tokens: 8000, output_tokens: 100, input_tokens_details: { cached_tokens: 6500, cache_write_tokens: 500 },
      } }),
      body => answered([say(quietText(JSON.stringify(body.input)))], {
        ...(mode === 'mismatch' ? { model: 'gpt-6-luna' } : {}),
        usage: { input_tokens: 8600, output_tokens: 15000,
          ...(mode === 'missing' ? {} : { input_tokens_details: { cached_tokens: 0 } }) },
      }),
    ]);
    const ledger = vi.spyOn(t.proactive.spend, 'record');
    const admission = vi.spyOn(t.queue, 'reserveBatch');
    const gateway = vi.spyOn(t.gateway, 'runBrain');
    await (await t.start()).tick(signal());
    const result = await gateway.mock.results[0]!.value;
    // 1,000 normal + 6,500 hits + 500 writes + 100 output, then 8,600 full-rate + 15,000 output.
    expect(result).toMatchObject({ ok: mode !== 'mismatch', costStatus: mode === 'known' ? 'verified' : 'unverified',
      costDkk: mode === 'known' ? 0.576575 : 0, capAccountedDkk: 0.576575 });
    expect(ledger.mock.calls.at(-1)![0]).toMatchObject({
      inputTokens: 16600, outputTokens: 15100, estimatedDkk: mode === 'known' ? 0.576575 : 0.016455,
      capAccountedDkk: 0.576575,
    });
    expect(admission.mock.calls.at(-1)![0].continuationObservedDkk).toBe(0.0165);
    if (mode !== 'known') {
      expect(t.usage).toMatchObject([
        { inputTokens: 8000, cache: { cachedTokens: 6500, cacheWriteTokens: 500 } },
        { inputTokens: 8600, pricingUnverified: true },
      ]);
      expect(t.usage[0]).not.toHaveProperty('pricingUnverified');
      expect(t.usage[0]!.eventId).not.toBe(t.usage[1]!.eventId);
    }
  });

  it.each(['500', 'socket', 'missing', '429'] as const)('exports measured cache usage separately from a later %s response', async mode => {
    const t = await dormantPath([
      scored,
      () => answered([call('find_tools', { query: 'probe' })], { usage: {
        input_tokens: 8000, output_tokens: 100, input_tokens_details: { cached_tokens: 6500, cache_write_tokens: 500 },
      } }),
      body => {
        if (mode === 'socket') throw new Error('connection lost');
        if (mode === 'missing') return answered([say(quietText(JSON.stringify(body.input)))], { usage: undefined });
        return new Response(null, { status: Number(mode), headers: { 'retry-after': '600' } });
      },
    ]);
    const ledger = vi.spyOn(t.proactive.spend, 'record');
    const gateway = vi.spyOn(t.gateway, 'runBrain');
    const tick = await (await t.start()).tick(signal());
    const turn = ledger.mock.calls.at(-1)![0];
    expect(await gateway.mock.results[0]!.value).toMatchObject({ estimated: mode !== '429' });
    expect(t.usage[0]).toMatchObject({
      eventId: `pi:brain:${tick.runId}`, inputTokens: 8000, outputTokens: 100, cache: { cachedTokens: 6500, cacheWriteTokens: 500 },
    });
    expect(t.usage[0]).not.toHaveProperty('pricingUnverified');
    if (mode === '429') {
      expect(t.usage).toHaveLength(1);
      expect(turn.capAccountedDkk).toBe(0.016455);
    } else {
      expect(t.usage).toHaveLength(2);
      expect(t.usage[1]).toMatchObject({ eventId: `pi:brain:${tick.runId}:estimated`, inputTokens: 18000, pricingUnverified: true });
      expect(t.usage[1]).not.toHaveProperty('cache');
      expect(turn.estimatedInput).toBe(true);
      expect(turn.capAccountedDkk).toBeCloseTo(0.016455 + 0.1206 + Number(t.usage[1]!.outputTokens) * 0.0000335, 6);
    }
  });

  it('carries unpriced middle requests through later admission without forfeiting earlier cache hits', async () => {
    const t = await dormantPath([
      scored,
      () => answered([call('find_tools', { query: 'probe' })], { usage: {
        input_tokens: 10000, output_tokens: 100, input_tokens_details: { cached_tokens: 10000 },
      } }),
      () => answered([call('find_tools', { query: 'other' })], { usage: { input_tokens: 7000, output_tokens: 100 } }),
      quiet,
    ]);
    const admission = vi.spyOn(t.queue, 'reserveBatch');
    const ledger = vi.spyOn(t.proactive.spend, 'record');
    await expect((await t.start()).tick(signal())).resolves.toMatchObject({ outcome: 'done' });
    expect(admission.mock.calls.at(-1)![0].continuationObservedDkk).toBe(0.057);
    expect(new Set(admission.mock.calls.map(([r]) => r.batchId)).size).toBe(1);
    expect(ledger.mock.calls.at(-1)![0]).toMatchObject({ estimatedDkk: 0.0168, capAccountedDkk: 0.06705 });
  });

  it('screens with PI’s saved model, changes through the tool door and tells Dan once in his existing Chat', async () => {
    const t = await dormantPath([
      scored,
      () => answered([call('find_tools', { query: 'probe' })]),
      () => answered([call('call_tool', { name: 'create_issue', arguments: {} })]),
      () => answered([say('{"log":"Raised an issue for the moved review."}')]),
    ]);
    await expect((await t.start()).tick(signal())).resolves.toMatchObject({ outcome: 'done', claimed: 1 });
    expect(t.sent.map((request) => request.body.model)).toEqual(Array(4).fill('gpt-6.1-terra'));
    expect(t.sent[0]!.body.instructions).toContain('Rank events by the need for attention.');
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

  it.each(['first', 'later'] as const)('leaves work pending at a denied %s dispatch and settles only completed rounds', async when => {
    const t = await dormantPath([scored, () => answered([call('find_tools', { query: 'probe' })]),
      () => answered([{ type: 'reasoning', encrypted_content: 'A'.repeat(300_000) },
        call('call_tool', { name: 'create_issue', arguments: { title: 'Check the upload' } })])]);
    if (when === 'first') t.serving.mockResolvedValue({ version: '8', instructions: 'A'.repeat(300_000), skills: definition.skills });
    await t.proactive.settings.patch({ monthlyBudgetDkk: 2 });
    const admission = vi.spyOn(t.queue, 'reserveBatch');
    const ledger = vi.spyOn(t.proactive.spend, 'record');
    const gateway = vi.spyOn(t.gateway, 'runBrain');
    await (await t.start()).tick(signal());
    const result = await gateway.mock.results[0]!.value;
    expect(result.error?.code).toBe('pi_budget_exhausted');
    expect(t.sent).toHaveLength(when === 'first' ? 1 : 3); // includes screening
    expect(t.ran).toHaveLength(when === 'first' ? 0 : 1);
    expect(t.toDan()).toEqual(when === 'first' ? [] : [expect.stringContaining('I created a probe issue.')]);
    expect(new Set(admission.mock.calls.map(([r]) => r.batchId)).size).toBe(1);
    expect(admission.mock.calls.filter(([r]) => r.continuationObservedDkk === undefined)).toHaveLength(1);
    expect(admission.mock.calls.at(-1)![0].worstCaseDkk).toBeGreaterThan(2);
    expect(ledger.mock.calls.at(-1)![0]).toMatchObject({
      inputTokens: when === 'first' ? 0 : 2000, outputTokens: when === 'first' ? 0 : 200,
      estimatedDkk: when === 'first' ? 0 : 0.0201,
    });
    expect(await t.queue.explain({ limit: 10 })).toEqual([expect.objectContaining({ processedAt: null })]);
  });

  it('does not repeat a change a failed wake already made when it judges the retained change again', async () => {
    const t = await dormantPath([
      scored,
      () => answered([call('find_tools', { query: 'probe' })]),
      () => answered([call('call_tool', { name: 'create_issue', arguments: {} })]),
      () => new Response('busy', { status: 503 }),
      () => answered([call('find_tools', { query: 'probe' })]),
      () => answered([call('call_tool', { name: 'create_issue', arguments: {} })]),
      quiet,
    ]);
    await expect((await t.start()).tick(signal())).resolves.toMatchObject({ outcome: 'failed', claimed: 1 });
    t.advance(Math.max((await t.queue.nextDueAt())!.getTime() - t.now().getTime(), MIN_WAKE_GAP_MS));
    await expect((await t.start()).tick(signal())).resolves.toMatchObject({ outcome: 'done', claimed: 1 });
    expect(t.ran).toHaveLength(1);
    expect(outputs(t.sent.at(-1)!.body).at(-1)).toContain('already did this');
    expect(t.toDan()).toEqual([expect.stringContaining('I created a probe issue.')]);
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
    const wake = vi.spyOn(t.gateway, 'runBrain');
    await (await t.start()).tick(signal());
    // The refusal is recorded at the door. Sending it back to the model would spend on the old route.
    expect((await wake.mock.results[0]!.value).toolResults.at(-1)).toMatchObject({ tool: 'create_issue', outcome: 'refused' });
    expect(t.sent).toHaveLength(3);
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

  describe('moving the background route', () => {
    type Path = Awaited<ReturnType<typeof dormantPath>>;
    const moveTo = (
      t: Path, to: BrainRoute, extra: Partial<Parameters<typeof switchBrainRoute>[0]> = {}, abort = AbortSignal.timeout(10_000),
    ) => switchBrainRoute({
      settingsStore: t.settingsStore, to, background: t.background, seed: { model: 'gpt-6.1-terra', reasoningEffort: 'low' },
      canJudge: t.composed.canJudge, queue: t.queue, runs: t.proactive.runs, busy: t.busy, now: t.now,
      wait: () => new Promise((resolve) => setTimeout(resolve, 1)), ...extra,
    }, abort);
    const saveModel = async (t: Path, model: string, reasoningEffort = 'low') => t.settingsStore.compareAndWriteInternal(
      PI_BACKGROUND_MODEL_KEY, await t.settingsStore.readInternal(PI_BACKGROUND_MODEL_KEY), JSON.stringify({ model, reasoningEffort }),
    );
    const pause = async (t: Path, from: BrainRoute, epoch: number) => t.settingsStore.compareAndWriteInternal(
      BRAIN_ROUTE_KEY, await t.routeRaw(), JSON.stringify({ route: 'paused', from, epoch, id: randomUUID() }),
    );
    const aborted = { name: 'AbortError' };
    const luna = 'gpt-6-luna';
    const onLuna = (output: unknown[]) => answered(output, { model: `${luna}-2026-06-01` });

    it('seeds only an absent PI selection and refuses to replace an already saved choice', async () => {
      const t = await dormantPath([], { route: null, unsetModel: true });
      const first = { expectedEpoch: 0, requireUnsavedSeed: true };
      expect(await moveTo(t, 'direct', first)).toMatchObject({ outcome: 'switched' });
      const saved = await t.settingsStore.readInternal(PI_BACKGROUND_MODEL_KEY);
      await moveTo(t, 'legacy', { expectedEpoch: 1 });
      expect(await moveTo(t, 'direct', { ...first, expectedEpoch: 2 })).toEqual({ outcome: 'conflict' });
      expect(await t.settingsStore.readInternal(PI_BACKGROUND_MODEL_KEY)).toBe(saved);
      expect(parseBrainRoute(await t.routeRaw())).toEqual({ route: 'legacy', epoch: 2 });
    });

    it('refuses stale operator commands in both directions without changing either selection', async () => {
      const t = await dormantPath([], { route: null, unsetModel: true });
      expect(await moveTo(t, 'direct', { expectedEpoch: 1 })).toEqual({ outcome: 'conflict' });
      expect(await t.settingsStore.readInternal(PI_BACKGROUND_MODEL_KEY)).toBeUndefined();
      expect(await moveTo(t, 'direct', { expectedEpoch: 0 })).toMatchObject({ outcome: 'switched', pin: { epoch: 1 } });
      const saved = await t.settingsStore.readInternal(PI_BACKGROUND_MODEL_KEY);
      expect(await moveTo(t, 'legacy', { expectedEpoch: 0 })).toEqual({ outcome: 'conflict' });
      expect(await moveTo(t, 'legacy', { expectedEpoch: 1 })).toMatchObject({ outcome: 'switched', pin: { epoch: 2 } });
      expect(await t.settingsStore.readInternal(PI_BACKGROUND_MODEL_KEY)).toBe(saved);
    });

    it('lets a legacy wake finish under its claim, then moves to PI’s model at a newer epoch', async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let held: boolean | undefined;
      const t = await dormantPath([], {
        route: null, unsetModel: true,
        legacy: async (wake) => {
          await gate;
          held = await wake.run.holdsLease?.();
          return legacyQuiet(wake);
        },
      });
      const first = (await t.start()).tick(signal());
      await vi.waitFor(() => expect(t.legacy.wakes).toHaveLength(1));
      const moving = moveTo(t, 'direct');
      await vi.waitFor(async () => expect(await t.routeRaw()).toContain('paused'));
      await t.enqueue({ dedupeKey: 'calendar:2', summary: 'Standup moved' });
      await expect((await t.start()).tick(signal())).resolves.toMatchObject({ outcome: 'route_blocked', claimed: 0 });
      release();
      await expect(first).resolves.toMatchObject({ outcome: 'done', claimed: 1 });
      await expect(moving).resolves.toEqual({ outcome: 'switched', pin: { route: 'direct', epoch: 1 } });
      expect(held).toBe(true);
      expect(await t.queue.explain({ limit: 10 })).toEqual(expect.arrayContaining([
        expect.objectContaining({ outcome: 'background_outreach:quiet:unchanged' }),
        expect.objectContaining({ processedAt: null, attempts: 0 }),
      ]));
      // PI's own model was seeded once before the switch; nothing direct ran while it drained.
      expect(await t.background.read()).toMatchObject({ model: 'gpt-6.1-terra', reasoningEffort: 'low' });
      expect(t.sent).toEqual([]);
    });

    it('fences a delayed post-run card and reflection cursor after worker expiry and switch', async () => {
      const cursor = createMemoryProfileReflectionCursorStore();
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const errors: string[] = [];
      const t = await dormantPath([], {
        route: null, legacy: async () => ({ text: 'Nothing needs you.' }),
        reviewInbox: async context => {
          const delivery = createProactiveNudgeDelivery(t.proactive, context, t.now);
          await delivery.deliver({ id: 'case-1', title: 'Review', itemTitle: 'Case', body: 'old', tier: 'low' }, context.signal)
            .catch(error => errors.push(error.message));
          await cursor.advance('12', t.now()).catch(error => errors.push(error.message));
        },
      });
      const brain = await t.start();
      const { runs, items } = t.proactive;
      const save = items.upsertFinding.bind(items);
      vi.spyOn(items, 'upsertFinding').mockImplementationOnce(async (...args) => {
        entered.resolve();
        await resume.promise;
        return save(...args);
      });
      const look = await runs.claim({ trigger: 'manual', slot: null, now: t.now() });
      const pass = brain.runScheduled!(look!, signal());
      await entered.promise;
      t.advance(601_000);
      expect(await moveTo(t, 'direct', { busy: () => false })).toMatchObject({ outcome: 'switched' });
      const next = randomUUID();
      expect(await runs.acquireWorker(next, t.now())).toBe(true);
      const card = await save({ dedupeKey: 'inbox:case-1', title: 'Review', body: 'new', category: 'suggestion',
        suggestionScope: 'unknown', urgency: 'fyi', dueAt: null, evidence: [], runId: randomUUID() });
      resume.resolve();
      await pass;
      expect((await items.get(card.id))?.body).toBe('new');
      expect(await cursor.read()).toBe('0');
      expect(errors).toEqual(['lease_lost', 'lease_lost']);
      expect(await runs.workerBusy(t.now())).toBe(true);
      await runs.releaseWorker(next);
    });

    it.each([['a reflection', 'reflection'], ['an inbox review', 'inbox']] as const)(
      'waits for %s, which holds no claim, before it moves',
      async (_name, work) => {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const running = vi.fn(async () => { await gate; });
        const t = await dormantPath([], {
          route: null,
          legacy: work === 'inbox' ? async () => ({ text: 'Nothing needs you.' }) : legacyQuiet,
          ...(work === 'inbox' ? { reviewInbox: running } : { reflect: async () => { await running(); return 'done' as const; } }),
        });
        const brain = await t.start();
        let pass: Promise<unknown>;
        if (work === 'inbox') {
          const look = await t.proactive.runs.claim({ trigger: 'manual', slot: null, now: t.now() });
          pass = brain.runScheduled!(look!, signal());
        } else {
          await brain.tick(signal());
          t.advance(10 * 3_600_000); // 21:00 in Copenhagen, with nothing queued
          pass = brain.tick(signal());
        }
        await vi.waitFor(() => expect(running).toHaveBeenCalledTimes(1));
        expect((await t.queue.recovery(t.now())).leased).toBe(0);
        await expect(t.proactive.runs.running(t.now())).resolves.toBeNull();

        const wait = vi.fn(() => new Promise<void>((resolve) => setTimeout(resolve, 1)));
        // The switch runs on a different worker and cannot see this process’s busy flag.
        const moving = moveTo(t, 'direct', { wait, busy: () => false });
        await vi.waitFor(() => expect(wait.mock.calls.length).toBeGreaterThan(1));
        expect(await t.routeRaw()).toContain('paused');
        release();
        await pass;
        await expect(moving).resolves.toEqual({ outcome: 'switched', pin: { route: 'direct', epoch: 1 } });
      },
    );

    it('never renews or releases a successor’s background work', async () => {
      const t = await dormantPath([], { route: null });
      const { runs } = t.proactive;
      const a = randomUUID(), b = randomUUID();
      expect(await runs.acquireWorker(a, t.now())).toBe(true);
      expect(await runs.acquireWorker(b, t.now())).toBe(false);
      t.advance(11 * 60_000);
      expect(await runs.acquireWorker(b, t.now())).toBe(true);
      expect(await runs.renewWorker(a, t.now())).toBe(false);
      await runs.releaseWorker(a);
      expect(await moveTo(t, 'direct', { drainTimeoutMs: 0 })).toEqual({ outcome: 'not_drained' });
      await runs.releaseWorker(b);
      expect(await moveTo(t, 'direct')).toMatchObject({ outcome: 'switched' });
    });

    it('waits out a crashed worker’s claims instead of taking them over, then the new route judges the change once', async () => {
      const t = await dormantPath([scored, quiet], { route: null });
      const [event] = await t.queue.explain({ limit: 1 });
      await t.queue.claimIds(t.now(), [event!.id], 6 * 60_000);
      await t.proactive.runs.claim({ trigger: 'manual', slot: null, now: t.now() });
      const wait = async (ms: number) => { t.advance(ms); };

      await expect(moveTo(t, 'direct', { wait, drainTimeoutMs: 60_000 })).resolves.toEqual({ outcome: 'not_drained' });
      expect(parseBrainRoute(await t.routeRaw())).toEqual({ route: 'legacy', epoch: 0 });
      await expect(moveTo(t, 'direct', { wait, seed: { model: 'gpt-6.1-terra', reasoningEffort: 'medium' } }))
        .resolves.toEqual({ outcome: 'switched', pin: { route: 'direct', epoch: 1 } });
      // The saved choice is never replaced by the seed.
      expect(await t.background.read()).toMatchObject({ reasoningEffort: 'low' });

      await expect((await t.start()).tick(signal())).resolves.toMatchObject({ outcome: 'done', claimed: 1 });
      expect(await t.queue.explain({ limit: 10 }))
        .toEqual([expect.objectContaining({ outcome: 'background_outreach:quiet:unchanged' })]);
      expect(t.legacy.wakes).toEqual([]);
      expect(t.sent).toHaveLength(2);
    });

    it('refuses a switch whose model changed while it drained, and leaves legacy running', async () => {
      const t = await dormantPath([], { route: null });
      const [event] = await t.queue.explain({ limit: 1 });
      await t.queue.claimIds(t.now(), [event!.id], 3_000);
      let changed = false;
      const wait = async (ms: number) => {
        if (!changed) { changed = true; await saveModel(t, 'gpt-6.1-terra', 'medium'); }
        t.advance(ms);
      };
      await expect(moveTo(t, 'direct', { wait })).resolves.toEqual({ outcome: 'conflict' });
      expect(parseBrainRoute(await t.routeRaw())).toEqual({ route: 'legacy', epoch: 0 });
      expect(await t.background.read()).toMatchObject({ reasoningEffort: 'medium' });
    });

    it('never replaces a model that was saved while it was about to seed one', async () => {
      const t = await dormantPath([], { route: null, unsetModel: true });
      let saved = false;
      const settingsStore: Path['settingsStore'] = {
        ...t.settingsStore,
        readInternal: async (key) => {
          const value = await t.settingsStore.readInternal(key);
          if (key === PI_BACKGROUND_MODEL_KEY && !saved) { saved = true; await saveModel(t, luna, 'medium'); }
          return value;
        },
      };
      await expect(moveTo(t, 'direct', { settingsStore })).resolves.toEqual({ outcome: 'conflict' });
      expect(await t.routeRaw()).toBeUndefined();
      expect(await t.background.read()).toMatchObject({ model: luna, reasoningEffort: 'medium' });
    });

    it('changes nothing for a switch that is already called off, and never flips one called off on the way', async () => {
      const t = await dormantPath([], { route: null, unsetModel: true });
      await expect(moveTo(t, 'direct', {}, AbortSignal.abort())).rejects.toMatchObject(aborted);
      expect(await t.routeRaw()).toBeUndefined();
      expect(await t.settingsStore.readInternal(PI_BACKGROUND_MODEL_KEY)).toBeUndefined();

      const beforePause = new AbortController();
      const background = { ...t.background, refresh: async () => { beforePause.abort(); return t.background.refresh(); } };
      await expect(moveTo(t, 'direct', { background }, beforePause.signal)).rejects.toMatchObject(aborted);
      expect(await t.routeRaw()).toBeUndefined();

      // Nothing to drain, so only the check right before the flip can stop this one.
      const beforeFlip = new AbortController();
      await expect(moveTo(t, 'direct', { busy: () => { beforeFlip.abort(); return false; } }, beforeFlip.signal))
        .rejects.toMatchObject(aborted);
      expect(parseBrainRoute(await t.routeRaw())).toEqual({ route: 'legacy', epoch: 0 });
    });

    it('lifts only a pause it made itself', async () => {
      const t = await dormantPath([], { route: null });
      const [event] = await t.queue.explain({ limit: 1 });
      await t.queue.claimIds(t.now(), [event!.id], 6 * 60_000);
      await pause(t, 'legacy', 0);
      const stopped = await t.routeRaw();
      const wait = async (ms: number) => { t.advance(ms); };

      await expect(moveTo(t, 'direct', { wait, drainTimeoutMs: 60_000 })).resolves.toEqual({ outcome: 'not_drained' });
      expect(await t.routeRaw()).toBe(stopped);
      const abort = new AbortController();
      await expect(moveTo(t, 'direct', { wait: async () => { abort.abort(); } }, abort.signal)).rejects.toMatchObject(aborted);
      expect(await t.routeRaw()).toBe(stopped);
      await expect(moveTo(t, 'legacy', {}, AbortSignal.abort())).rejects.toMatchObject(aborted);
      expect(await t.routeRaw()).toBe(stopped);
      await expect(moveTo(t, 'legacy')).resolves.toEqual({ outcome: 'resumed', pin: { route: 'legacy', epoch: 0 } });
    });

    it('moves once when two switches race', async () => {
      const t = await dormantPath([], { route: null });
      const results = await Promise.all([moveTo(t, 'direct'), moveTo(t, 'direct')]);
      expect(results.map(({ outcome }) => outcome).sort()).toEqual(['conflict', 'switched']);
      expect(parseBrainRoute(await t.routeRaw())).toEqual({ route: 'direct', epoch: 1 });
    });

    it('pauses nothing it could not switch safely', async () => {
      const t = await dormantPath([], { route: null, unsetModel: true });
      await expect(moveTo(t, 'direct', { background: undefined }))
        .resolves.toEqual({ outcome: 'refused', reason: 'route_unsupported' });
      const unavailable = { outcome: 'refused', reason: 'model_unavailable' };
      await expect(moveTo(t, 'direct', { seed: { model: 'gpt-nope', reasoningEffort: 'low' } })).resolves.toEqual(unavailable);
      await expect(moveTo(t, 'direct', { seed: undefined })).resolves.toEqual(unavailable);
      await saveModel(t, 'gpt-nope');
      await expect(moveTo(t, 'direct')).resolves.toEqual(unavailable);
      await expect(moveTo(t, 'legacy')).resolves.toEqual({ outcome: 'unchanged', pin: { route: 'legacy', epoch: 0 } });
      expect(await t.routeRaw()).toBeUndefined();
      await t.settingsStore.compareAndWriteInternal(BRAIN_ROUTE_KEY, undefined, '{broken');
      await expect(moveTo(t, 'legacy')).resolves.toEqual({ outcome: 'refused', reason: 'route_unreadable' });
      expect(await t.routeRaw()).toBe('{broken');
    });

    it('never pauses or mutates a route when the next epoch cannot be represented', async () => {
      const t = await dormantPath([], { route: { route: 'legacy', epoch: Number.MAX_SAFE_INTEGER } });
      const write = vi.spyOn(t.settingsStore, 'compareAndWriteInternal');
      await expect(moveTo(t, 'direct')).resolves.toEqual({ outcome: 'refused', reason: 'route_unreadable' });
      expect(write).not.toHaveBeenCalled();
      expect(await t.routeRaw()).toContain(String(Number.MAX_SAFE_INTEGER));
    });

    const narrow: ModelCatalogue = { ...catalogue, deployments: [
      ...catalogue.deployments,
      { ...catalogue.deployments[0]!, name: luna, model: luna, capabilities: ['responses'] },
      { ...catalogue.deployments[0]!, name: 'pi-medium', reasoningEfforts: ['medium'] },
    ] };
    const unfit = [[luna, 'low'], ['pi-medium', 'medium']] as const;

    it.each(['drain', 'resume'])('rejects a deployment that loses Responses during %s validation', async phase => {
      let switched = false;
      let reads = 0;
      const t = await dormantPath([], {
        route: phase === 'resume' ? { route: 'direct', epoch: 1 } : null,
        get catalogue() {
          if (!switched || ++reads === 1) return catalogue;
          return { ...catalogue, deployments: catalogue.deployments.map(d => ({ ...d, capabilities: ['chat'] as const })) };
        },
      });
      t.composed.judgmentWork(async () => true, false);
      if (phase === 'resume') { await pause(t, 'direct', 1); switched = true; }
      const result = await moveTo(t, 'direct', { busy: () => !switched, wait: async () => { switched = true; } });
      expect(result.outcome).toBe('refused');
      expect(parseBrainRoute(await t.routeRaw())).toEqual(phase === 'resume'
        ? { route: 'direct', epoch: 1, paused: true } : { route: 'legacy', epoch: 0 });
    });

    it.each(['capability', 'price', 'identity', 'unavailable'])('revalidates %s after the drain', async kind => {
      const options = { route: null, catalogue: narrow };
      const t = await dormantPath([], options);
      t.composed.judgmentWork(async () => 'done', 'deferred');
      let active = true;
      const result = await moveTo(t, 'direct', { busy: () => active, wait: async () => {
        active = false;
        options.catalogue = { ...narrow, deployments: kind === 'unavailable' ? [] : narrow.deployments.map(deployment =>
          deployment.name !== 'gpt-6.1-terra' ? deployment : { ...deployment, ...(kind === 'capability'
            ? { capabilities: ['responses'] } : { model: kind === 'identity' ? luna : 'unpriced' }) }) };
      } });
      expect(result.outcome).toBe('refused');
      expect(parseBrainRoute(await t.routeRaw())).toEqual({ route: 'legacy', epoch: 0 });
    });

    it('refuses to move while reflection or the inbox review could not run on PI’s model', async () => {
      const t = await dormantPath([], { route: null, unsetModel: true, catalogue: narrow });
      t.composed.judgmentWork(async () => 'done', 'deferred');
      const refusal = { outcome: 'refused', reason: 'judgment_unsupported' };
      // Chat’s model is checked before it can become PI’s.
      for (const [model, reasoningEffort] of unfit) {
        await expect(moveTo(t, 'direct', { seed: { model, reasoningEffort } })).resolves.toEqual(refusal);
      }
      expect(await t.settingsStore.readInternal(PI_BACKGROUND_MODEL_KEY)).toBeUndefined();
      for (const [model, reasoningEffort] of unfit) {
        await saveModel(t, model, reasoningEffort);
        await expect(moveTo(t, 'direct')).resolves.toEqual(refusal);
      }
      expect(await t.routeRaw()).toBeUndefined();
      await saveModel(t, 'gpt-6.1-terra');
      await expect(moveTo(t, 'direct')).resolves.toMatchObject({ outcome: 'switched' });
    });

    it.each(unfit)('moves with %s at %s effort while PI has no other judgment to run', async (model, reasoningEffort) => {
      const t = await dormantPath([], { route: null, unsetModel: true, catalogue: narrow });
      await expect(moveTo(t, 'direct', { seed: { model, reasoningEffort } })).resolves.toMatchObject({ outcome: 'switched' });
    });

    it('keeps an active PI model able to run reflection and the inbox review, on edits, resume and drift', async () => {
      const options: { catalogue: ModelCatalogue } = { catalogue: narrow };
      const t = await dormantPath([], options);
      t.composed.judgmentWork(async () => 'done', 'deferred');
      const pin = { route: 'direct', epoch: 1 } as const;
      const before = await t.background.read();
      expect(before.models).toEqual(['gpt-6.1-terra']);
      for (const [model, reasoningEffort] of unfit) {
        await expect(t.background.update({ model, reasoningEffort, expectedVersion: before.version }, pin))
          .rejects.toMatchObject({ statusCode: 400, code: 'invalid_selection' });
      }
      await expect(t.background.read()).resolves.toMatchObject({ version: before.version, health: { status: 'unknown' } });
      await expect(moveTo(t, 'direct')).resolves.toEqual({ outcome: 'unchanged', pin });

      // The saved deployment is redeployed without Chat Completions.
      const lost = (name: string) => ({ ...catalogue, deployments: [
        ...narrow.deployments.map((d) => d.name === name ? { ...d, capabilities: ['responses'] } : d),
        { ...catalogue.deployments[0]!, name: 'pi-spare', capabilities: name === 'pi-spare' ? ['responses'] : ['chat', 'responses'] },
      ] } satisfies ModelCatalogue);
      options.catalogue = lost('gpt-6.1-terra');
      await expect(t.background.read()).resolves.toMatchObject({
        model: 'gpt-6.1-terra', models: ['pi-spare'], health: { status: 'degraded', reason: 'no_model' },
      });
      // Wakes still run on it; only the two judgments wait.
      expect(t.background.selection()).toMatchObject({ model: 'gpt-6.1-terra' });

      const refusal = { outcome: 'refused', reason: 'judgment_unsupported' };
      await expect(moveTo(t, 'direct')).resolves.toEqual(refusal);
      await pause(t, 'direct', 1);
      const paused = await t.routeRaw();
      await expect(moveTo(t, 'direct')).resolves.toEqual(refusal);
      expect(await t.routeRaw()).toBe(paused);
      // Choosing a capable model while paused lets the switch resume.
      const { version } = await t.background.read();
      await t.background.update({ model: 'pi-spare', reasoningEffort: 'low', expectedVersion: version }, pin);
      // A model saved between the check and the resume keeps the pause.
      const settingsStore: Path['settingsStore'] = { ...t.settingsStore, compareAndWriteInternal: async (...args) => {
        if (args[0] === BRAIN_ROUTE_KEY) await saveModel(t, luna);
        return t.settingsStore.compareAndWriteInternal(...args);
      } };
      await expect(moveTo(t, 'direct', { settingsStore })).resolves.toEqual({ outcome: 'conflict' });
      expect(await t.routeRaw()).toBe(paused);
      await saveModel(t, 'pi-spare');
      await expect(moveTo(t, 'direct')).resolves.toEqual({ outcome: 'resumed', pin });

      // Rolling back never needs a capable model.
      options.catalogue = lost('pi-spare');
      await expect(moveTo(t, 'legacy')).resolves.toMatchObject({ outcome: 'switched' });
    });

    it('blocks new claims while paused but not started work, and a re-run finishes or cancels a stopped switch', async () => {
      const t = await dormantPath([], { route: null });
      await pause(t, 'legacy', 0);
      const gate = createBrainRouteGate(t.settingsStore, ['legacy']);
      await expect(gate.claimable()).resolves.toEqual({ blocked: 'route_paused' });
      await expect(gate.holds({ route: 'legacy', epoch: 0 })).resolves.toBe(true);
      await expect(gate.holds({ route: 'legacy', epoch: 1 })).resolves.toBe(false);
      await expect(moveTo(t, 'direct')).resolves.toEqual({ outcome: 'switched', pin: { route: 'direct', epoch: 1 } });
      await pause(t, 'direct', 1);
      await expect(moveTo(t, 'direct')).resolves.toEqual({ outcome: 'resumed', pin: { route: 'direct', epoch: 1 } });
      expect(parseBrainRoute(await t.routeRaw())).toEqual({ route: 'direct', epoch: 1 });
    });

    it('moves to PI’s model in the same conversation, and repeats nothing across restarts', async () => {
      const t: Path = await dormantPath([
        scored,
        () => answered([call('find_tools', { query: 'probe' })]),
        () => answered([call('call_tool', { name: 'create_issue', arguments: {} })]),
        () => answered([say('{"log":"Raised an issue for the moved standup."}')]),
      ], {
        route: null,
        legacy: async ({ run, body }) => {
          const action = { id: randomUUID(), tool: 'create_issue', certainty: 'confirmed' as const, confirmation: 'I created a legacy issue.' };
          await t.receipts.record({ ...action, runId: run.runId });
          run.actions!.push({ ...action, receiptPersisted: true, eventRef: eventIdIn(body) });
          return { text: '{"log":"Raised a legacy issue."}' };
        },
      });
      await expect((await t.start()).tick(signal())).resolves.toMatchObject({ outcome: 'done', claimed: 1 });
      await expect(moveTo(t, 'direct')).resolves.toEqual({ outcome: 'switched', pin: { route: 'direct', epoch: 1 } });
      t.advance(MIN_WAKE_GAP_MS);
      await t.enqueue({ dedupeKey: 'calendar:2', summary: 'Standup moved' });
      await expect((await t.start()).tick(signal())).resolves.toMatchObject({ outcome: 'done', claimed: 1 });

      expect(t.sent.map((request) => request.body.model)).toEqual(Array(4).fill('gpt-6.1-terra'));
      expect(t.chatFetch).not.toHaveBeenCalled();
      expect(t.legacy.wakes).toHaveLength(1);
      expect(t.toDan()).toEqual([
        expect.stringContaining('I created a legacy issue.'), expect.stringContaining('I created a probe issue.'),
      ]);
      expect(t.conversations.messages.filter((message) => message.role === 'jarvis').map((message) => message.sessionId))
        .toEqual(['7', '7']);

      t.advance(MIN_WAKE_GAP_MS);
      await (await t.start()).tick(signal());
      expect([t.sent.length, t.ran.length, t.toDan().length]).toEqual([4, 1, 2]);
    });

    it('rolls back at a newer epoch while a direct wake finishes under its claim', async () => {
      let moving: ReturnType<typeof moveTo> | undefined;
      const t: Path = await dormantPath([
        scored,
        () => answered([call('find_tools', { query: 'probe' })]),
        async () => {
          moving = moveTo(t, 'legacy');
          await vi.waitFor(async () => expect(await t.routeRaw()).toContain('paused'));
          return answered([call('call_tool', { name: 'create_issue', arguments: {} })]);
        },
        () => answered([say('{"log":"Raised an issue for the moved review."}')]),
      ], { legacy: legacyQuiet });
      await expect((await t.start()).tick(signal())).resolves.toMatchObject({ outcome: 'done', claimed: 1 });
      await expect(moving).resolves.toEqual({ outcome: 'switched', pin: { route: 'legacy', epoch: 2 } });
      expect(t.ran).toHaveLength(1);
      expect(t.toDan()).toEqual([expect.stringContaining('I created a probe issue.')]);
      await expect(t.composed.route.holds({ route: 'direct', epoch: 1 })).resolves.toBe(false);

      t.advance(MIN_WAKE_GAP_MS);
      await t.enqueue({ dedupeKey: 'calendar:2', summary: 'Standup moved' });
      await expect((await t.start()).tick(signal())).resolves.toMatchObject({ outcome: 'done', claimed: 1 });
      expect(t.legacy.wakes).toHaveLength(1);
      expect(t.legacyScore).toHaveBeenCalled();
      expect([t.sent.length, t.toDan().length]).toEqual([4, 1]);
    });

    it('hands a change the direct route could not judge back to legacy, which judges it once', async () => {
      const t = await dormantPath([scored, () => new Response('busy', { status: 503 })], { legacy: legacyQuiet });
      await expect((await t.start()).tick(signal())).resolves.toMatchObject({ outcome: 'failed', claimed: 1 });
      await expect(moveTo(t, 'legacy')).resolves.toEqual({ outcome: 'switched', pin: { route: 'legacy', epoch: 2 } });
      t.advance(Math.max((await t.queue.nextDueAt())!.getTime() - t.now().getTime(), MIN_WAKE_GAP_MS));
      await expect((await t.start()).tick(signal())).resolves.toMatchObject({ outcome: 'done', claimed: 1 });
      expect(await t.queue.explain({ limit: 10 }))
        .toEqual([expect.objectContaining({ outcome: 'background_outreach:quiet:unchanged' })]);
      t.advance(MIN_WAKE_GAP_MS);
      await (await t.start()).tick(signal());
      expect([t.legacy.wakes.length, t.sent.length]).toEqual([1, 2]);
    });

    const withLuna: ModelCatalogue = { ...catalogue, deployments: [...catalogue.deployments, {
      name: luna, model: luna, version: '1', sku: 'GlobalStandard', capacity: 10,
      capabilities: ['chat', 'responses'], reasoningEfforts: ['low', 'medium'],
    }] };

    it('assesses a deferred Luna change once when the competing hold settles, without repeating screening', async () => {
      const t = await dormantPath([
        () => onLuna([say(JSON.stringify({ scores: [{ ref: 0, score: 85, reasons: ['policy_match'] }] }))]),
        () => onLuna([call('find_tools', { query: 'probe' })]),
        body => onLuna([say(quietText(JSON.stringify(body.input)))]),
      ], { catalogue: withLuna });
      await saveModel(t, luna);
      await t.background.refresh();
      await t.proactive.settings.patch({ monthlyBudgetDkk: 2 });
      // Home's pending claim is visible at admission only. It is not a paid turn or a budget warning.
      const reserve = t.queue.reserveBatch.bind(t.queue);
      let competing = 1.858;
      vi.spyOn(t.queue, 'reserveBatch').mockImplementation(input => reserve({
        ...input, fallbackSpentDkkForMonth: async month => competing + await t.proactive.spend.monthTotal(month),
      }));
      const ledger = vi.spyOn(t.proactive.spend, 'record');
      const brain = await t.start();
      expect((await brain.tick(signal())).outcome).toBe('failed');
      expect(t.sent).toHaveLength(1); // screening only
      expect(await t.queue.explain({ limit: 1 })).toMatchObject([{ attempts: 0, processedAt: null, outcome: 'assessment failed' }]);
      competing = 0.1681;
      t.advance(MIN_WAKE_GAP_MS);
      brain.wake();
      expect((await brain.tick(signal())).outcome).toBe('done');
      t.advance(MIN_WAKE_GAP_MS);
      brain.wake();
      expect((await brain.tick(signal())).outcome).toBe('empty');
      expect(t.sent).toHaveLength(3);
      expect(ledger.mock.calls.map(([r]) => r.kind ?? 'turn')).toEqual(['scoring', 'turn', 'turn']);
      expect(ledger.mock.calls[1]![0].capAccountedDkk).toBe(0);
      expect(await t.queue.explain({ limit: 1 })).toMatchObject([{ attempts: 1, outcome: 'background_outreach:quiet:unchanged' }]);
      expect(t.toDan()).toHaveLength(0);
    });

    it.each(['completed', 'truncated'])('handles a smaller fully covered response without repeating a paid Luna turn (%s)', async status => {
      const t = await dormantPath([
        () => onLuna([say(JSON.stringify({ scores: [{ ref: 0, score: 85, reasons: ['policy_match'] }] }))]),
        () => onLuna([{ type: 'reasoning', encrypted_content: 'A'.repeat(40_000) }, call('find_tools', { query: 'probe' })]),
        body => status === 'completed' ? onLuna([say(quietText(JSON.stringify(body.input)))])
          : answered([call('call_tool', { name: 'create_issue', arguments: {} })], {
            model: luna, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
          }),
      ], { catalogue: withLuna });
      await saveModel(t, luna);
      await t.background.refresh();
      await t.proactive.settings.patch({ monthlyBudgetDkk: 2 });
      const reserve = t.queue.reserveBatch.bind(t.queue);
      let competing = 0;
      const admission = vi.spyOn(t.queue, 'reserveBatch').mockImplementation(input => {
        // A competing hold leaves the second response 0.20 DKK short of the full output allowance.
        if (!competing && input.continuationObservedDkk) competing = 2 - input.worstCaseDkk + 0.20;
        return reserve({ ...input, fallbackSpentDkkForMonth: async month => competing + await t.proactive.spend.monthTotal(month) });
      });
      expect((await (await t.start()).tick(signal())).outcome).toBe(status === 'completed' ? 'done' : 'failed');
      expect(t.sent.slice(1).map(request => request.body.max_output_tokens)).toEqual([16000, 6000]);
      expect(t.brainLines).toContainEqual(expect.objectContaining({ reason: 'response_budget_reduced' }));
      const [full, smaller] = admission.mock.calls.slice(-2).map(([row]) => row);
      expect(smaller).toMatchObject({ batchId: full!.batchId, continuationObservedDkk: 0.001 });
      expect(full!.worstCaseDkk - smaller!.worstCaseDkk).toBeCloseTo(0.335, 4);
      const inputTokens = Math.max(18000, Buffer.byteLength(JSON.stringify(t.sent[2]!.body)) + 256);
      expect(smaller!.worstCaseDkk).toBeGreaterThanOrEqual(conservativeUnverifiedPiCapDkk({ inputTokens, outputTokens: 6000 }));
      if (status === 'completed') {
        expect(await t.queue.explain({ limit: 1 })).toMatchObject([{ attempts: 1, outcome: 'background_outreach:quiet:unchanged' }]);
      } else {
        expect(t.ran).toHaveLength(0);
        expect(await t.queue.nextDueAt()).toEqual(new Date('2026-11-16T13:00:00Z'));
        t.advance(MIN_WAKE_GAP_MS);
        expect((await (await t.start()).tick(signal())).outcome).toBe('idle');
        expect(t.sent).toHaveLength(3);
      }
      expect(t.toDan()).toHaveLength(0);
    });

    it('gives due commitments and failed Deploy one prompt retry after a paid continuation cannot fit', async () => {
      const paid = () => onLuna([{ type: 'reasoning', encrypted_content: '大'.repeat(90_000) }, call('find_tools', { query: 'probe' })]);
      const t = await dormantPath([
        () => onLuna([say(JSON.stringify({ scores: [0, 1, 2].map(ref => ({ ref, score: 85, reasons: ['policy_match'] })) }))]),
        paid, paid,
      ], { catalogue: withLuna });
      await saveModel(t, luna);
      await t.background.refresh();
      await t.proactive.settings.patch({ monthlyBudgetDkk: 2, repositoryEvents: true });
      await t.queue.enqueue({ source: 'followup', kind: 'commitment.due', dedupeKey: 'trip', summary: 'Check the trip',
        occurredAt: t.now(), notBeforeAt: t.now(), detail: { evidenceSources: ['mail'] } }, t.now());
      await t.queue.enqueue({ source: 'github', kind: 'workflow_run.failure', dedupeKey: 'deploy', summary: 'Run failed',
        occurredAt: t.now(), detail: { deployment: true }, signals: { importance: 'high' } }, t.now());
      await expect((await t.start()).tick(signal())).resolves.toMatchObject({ outcome: 'failed', claimed: 3 });
      expect(t.sent).toHaveLength(2);
      t.advance(MIN_WAKE_GAP_MS);
      expect((await t.queue.peekDue(t.now(), 3)).map(event => [event.source, event.heldOutreach]).sort()).toEqual([
        ['followup', 'assessment failed after paid work'], ['github', 'assessment failed after paid work'],
      ]);
      // The retry is paid too. Both now wait for the digest, also after a restart.
      await expect((await t.start()).tick(signal())).resolves.toMatchObject({ outcome: 'failed', claimed: 2 });
      expect(t.sent).toHaveLength(3);
      expect(await t.queue.nextDueAt()).toEqual(new Date('2026-11-16T13:00:00Z'));
      t.advance(60 * 60_000);
      expect((await (await t.start()).tick(signal())).outcome).toBe('idle');
      expect(t.sent).toHaveLength(3);
      expect(t.toDan()).toHaveLength(0);
    });

    it('rests a paid Luna change across restart when neither response fits and still admits fresh critical work', async () => {
      const score = () => onLuna([say(JSON.stringify({ scores: [{ ref: 0, score: 85, reasons: ['policy_match'] }] }))]);
      const finish: Reply = body => onLuna([say(quietText(JSON.stringify(body.input)))]);
      const t = await dormantPath([
        score, () => onLuna([{ type: 'reasoning', encrypted_content: '大'.repeat(90_000) }, call('find_tools', { query: 'probe' })]),
        score, finish, finish,
      ], { catalogue: withLuna });
      await saveModel(t, luna);
      await t.background.refresh();
      await t.proactive.settings.patch({ monthlyBudgetDkk: 2 });
      expect((await (await t.start()).tick(signal())).outcome).toBe('failed');
      const due = new Date('2026-11-16T13:00:00Z'); // the next Copenhagen digest
      expect(await t.queue.nextDueAt()).toEqual(due);
      expect(await t.queue.explain({ limit: 1 })).toMatchObject([{ attempts: 0, processedAt: null, outcome: 'assessment failed' }]);
      t.advance(MIN_WAKE_GAP_MS);
      const restarted = await t.start();
      expect((await restarted.tick(signal())).outcome).toBe('idle');
      restarted.wake();
      expect((await restarted.tick(signal())).outcome).toBe('empty');
      expect(t.sent).toHaveLength(2);
      await t.queue.enqueue({
        source: 'calendar', kind: 'event.moved', dedupeKey: 'calendar:urgent', summary: 'Meeting moved',
        occurredAt: t.now(), signals: { importance: 'critical', subjectAt: new Date(t.now().getTime() + MIN_WAKE_GAP_MS) },
      }, t.now());
      await expect((await t.start()).tick(signal())).resolves.toMatchObject({ outcome: 'done', claimed: 1 });
      expect(await t.queue.nextDueAt()).toEqual(due);
      t.advance(due.getTime() - t.now().getTime());
      await expect((await t.start()).tick(signal())).resolves.toMatchObject({ outcome: 'done', claimed: 1 });
      expect(await t.queue.nextDueAt()).toBeNull();
      expect(t.sent).toHaveLength(5);
      expect(t.toDan()).toHaveLength(0);
    });

    const cutOff = () => answered([say('Half')], { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } });
    const twoScores = () => answered([say(JSON.stringify({ scores: [0, 1].map(ref => ({ ref, score: 85, reasons: ['policy_match'] })) }))]);
    const minutes = (value: number) => new Date(Date.parse('2026-11-16T10:00:00Z') + value * 60_000);
    const flight = (t: Path, due: Date) => t.queue.enqueue({ source: 'calendar', kind: 'event.moved', dedupeKey: 'calendar:flight',
      summary: 'Flight moved', occurredAt: t.now(), signals: { importance: 'critical', subjectAt: due } }, t.now());

    it('keeps one last try before a deadline that the backoff would pass, also across a restart', async () => {
      const t: Path = await dormantPath([twoScores, cutOff, cutOff, cutOff]);
      await flight(t, minutes(24));
      const brain = await t.start();
      expect((await brain.tick(signal())).outcome).toBe('failed');
      t.advance(MIN_WAKE_GAP_MS);
      brain.wake();
      expect((await brain.tick(signal())).outcome).toBe('failed');
      expect(await t.queue.nextDueAt()).toEqual(minutes(19)); // the backoff alone would say 10:20
      t.advance(MIN_WAKE_GAP_MS);
      expect((await (await t.start()).tick(signal())).outcome).toBe('failed');
      expect(await t.queue.nextDueAt()).toEqual(minutes(180)); // the digest
      t.advance(60 * 60_000);
      expect((await (await t.start()).tick(signal())).outcome).toBe('idle');
      expect(t.sent).toHaveLength(4);
    });

    it('never schedules the first prompt retry past a deadline', async () => {
      const t: Path = await dormantPath([twoScores, cutOff]);
      await flight(t, minutes(3));
      expect((await (await t.start()).tick(signal())).outcome).toBe('failed');
      expect(await t.queue.nextDueAt()).toEqual(minutes(1));
    });

    it.each([
      ['a refusal', () => answered([{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }]), undefined],
      ['an empty answer', () => answered([]), undefined],
      ['a filtered answer', () => answered([], { status: 'incomplete', incomplete_details: { reason: 'content_filter' } }), undefined],
      ['a tool call without an id', () => answered([{ type: 'function_call', name: 'find_tools', arguments: '{}' }]), undefined],
      ['an already held change', cutOff, 'watch unread'],
    ] as const)('gives %s one prompt retry, then rests the change across restart', async (_name, failed, held) => {
      const t: Path = await dormantPath([twoScores, failed, failed]);
      await t.queue.enqueue({ source: 'followup', kind: 'commitment.due', dedupeKey: 'trip', summary: 'Check the trip',
        occurredAt: t.now(), notBeforeAt: t.now(), detail: { evidenceSources: ['mail'] } }, t.now());
      const followUp = async () => (await t.queue.peekDue(t.now(), 5)).find(event => event.source === 'followup');
      if (held) {
        const { id } = (await followUp())!;
        const [claimed] = await t.queue.claimIds(t.now(), [id], 60_000);
        await t.queue.retryLater([id], t.now(), undefined, held, undefined, new Map([[id, claimed!.claimId ?? null]]), t.now());
      }
      expect((await (await t.start()).tick(signal())).outcome).toBe('failed');
      t.advance(MIN_WAKE_GAP_MS);
      expect(await followUp()).toMatchObject({ heldOutreach: held ?? 'assessment failed after paid work' });
      expect((await (await t.start()).tick(signal())).outcome).toBe('failed');
      expect(await t.queue.nextDueAt()).toEqual(minutes(180));
      t.advance(60 * 60_000);
      expect((await (await t.start()).tick(signal())).outcome).toBe('idle');
      expect(t.sent).toHaveLength(3);
    });

    it.each(['first', 'continuation', 'ample', 'mismatch'] as const)('covers unverified exposure before every Luna dispatch (%s)', async mode => {
      const history = mode === 'first' || mode === 'continuation' ? '大'.repeat(90_000) : '';
      const t = await dormantPath([
        () => onLuna([say(JSON.stringify({ scores: [{ ref: 0, score: 85, reasons: ['policy_match'] }] }))]),
        () => onLuna([{ type: 'reasoning', encrypted_content: history }, call('find_tools', { query: 'probe' })]),
        body => answered([say(quietText(JSON.stringify(body.input)))], {
          model: mode === 'mismatch' ? 'gpt-6.1-terra' : luna,
        }),
      ], { catalogue: withLuna });
      await saveModel(t, luna);
      await t.background.refresh();
      if (mode === 'first') t.serving.mockResolvedValue({ version: '9', instructions: history, skills: definition.skills });
      await t.proactive.settings.patch({ monthlyBudgetDkk: 2 });
      const admission = vi.spyOn(t.queue, 'reserveBatch');
      const ledger = vi.spyOn(t.proactive.spend, 'record');
      const tick = await (await t.start()).tick(signal());
      expect(tick.outcome).toBe(mode === 'ample' ? 'done' : 'failed');
      expect(t.sent).toHaveLength(mode === 'first' ? 1 : mode === 'continuation' ? 2 : 3);
      const holds = admission.mock.calls.slice(1).map(([row]) => row);
      expect(holds[0]!.continuationObservedDkk).toBe(0);
      for (const [index, request] of t.sent.slice(1).entries()) {
        const inputTokens = Math.max(18000, Buffer.byteLength(JSON.stringify(request.body)) + 256);
        const fallback = conservativeUnverifiedPiCapDkk({ inputTokens, outputTokens: 16000 });
        expect(holds[index]!.worstCaseDkk).toBe(Math.ceil(fallback * 10000) / 10000);
      }
      const spend = ledger.mock.calls.at(-1)![0];
      if (mode === 'first' || mode === 'continuation') {
        expect(holds.at(-1)!.worstCaseDkk).toBeGreaterThan(2);
        expect(spend.capAccountedDkk).toBe(mode === 'first' ? 0 : 0.000987);
      } else {
        expect(spend.estimatedDkk).toBe(mode === 'ample' ? 0.001974 : 0.000987);
        expect(spend.capAccountedDkk).toBe(mode === 'ample' ? 0.001974 : 0.011037);
      }
    });

    it('prices and runs each wake on the model it started with, whatever Chat uses', async () => {
      const t = await dormantPath([
        scored,
        () => answered([call('find_tools', { query: 'probe' })]),
        quiet,
        () => onLuna([say(JSON.stringify({ scores: [{ ref: 0, score: 85, reasons: ['policy_match'] }] }))]),
        (body) => onLuna([say(quietText(JSON.stringify(body.input)))]),
        () => onLuna([say('Nothing needs you.')]),
      ], { catalogue: withLuna });
      t.chat.model = 'gpt-unpriced';
      // Each reservation is made after the wake's model was priced, so a save here lands mid-wake.
      const reserve = t.queue.reserveBatch.bind(t.queue);
      const switchModelAtReserve = (model: string) => vi.spyOn(t.queue, 'reserveBatch').mockImplementationOnce(async (input) => {
        await saveModel(t, model);
        await t.background.refresh();
        return reserve(input);
      });

      switchModelAtReserve(luna);
      await expect((await t.start()).tick(signal())).resolves.toMatchObject({ outcome: 'done', claimed: 1 });
      t.advance(MIN_WAKE_GAP_MS);
      await t.enqueue({ dedupeKey: 'calendar:2', summary: 'Standup moved' });
      await expect((await t.start()).tick(signal())).resolves.toMatchObject({ outcome: 'done', claimed: 1 });

      t.advance(MIN_WAKE_GAP_MS);
      switchModelAtReserve('gpt-6.1-terra');
      const look = await t.proactive.runs.claim({ trigger: 'manual', slot: null, now: t.now() });
      await (await t.start()).runScheduled!(look!, signal());

      expect(t.sent.map((request) => request.body.model))
        .toEqual(['gpt-6.1-terra', 'gpt-6.1-terra', 'gpt-6.1-terra', luna, luna, luna]);
      expect(t.store.turns.map((turn) => [turn.model, turn.outcome])).toEqual([['gpt-6.1-terra', 'ok'], [luna, 'ok'], [luna, 'ok']]);
    });
  });
});

