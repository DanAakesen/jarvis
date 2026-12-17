import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { isPiSettings, isPiSettingsUpdate } from '@jarvis/contracts';
import type { ModelCatalogue } from '@jarvis/contracts';
import type { ModelCatalogueService } from '../core/model-catalog.js';
import { piModelOptions } from '../core/model-catalog.js';
import { registerSettingsRoutes, type SettingsStore } from '../core/settings.js';
import { PI_MODEL, PI_REASONING_EFFORT } from './definition.js';
import { createPiGateway } from './gateway.js';
import type { PiActivationService } from './activation.js';
import { createMemoryPiStore } from './store.js';
import { createPiTurnRegistry } from './turns.js';
import { piCostDkk } from './pricing.js';
import { createPiSettingsService } from './settings.js';

const FOUNDRY_PROJECT_ENDPOINT = 'https://demo.services.ai.azure.com/api/projects/demo';

function createMemorySettingsStore(initial: Record<string, string> = {}): SettingsStore {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    read: async () => new Map(store),
    write: async (entries) => {
      for (const [key, value] of Object.entries(entries)) {
        if (value === null) store.delete(key);
        else store.set(key, value);
      }
    },
  };
}

const KEEP_BLOCK = [
  '<!-- KEEP THIS BLOCK: backend tool contract -->',
  'Always search tools through Jarvis MCP.',
  '<!-- END KEEP THIS BLOCK -->',
].join('\n');

const LIVE_INSTRUCTIONS = `You are Jarvis PI (live portal instructions).\n\n${KEEP_BLOCK}\n\nSpeak briefly.`;

const BASE_TOOLS = [
  { type: 'microsoft_copilot_toolset_preview', default_config: { enabled: false } },
  {
    type: 'mcp',
    server_label: 'jarvis',
    server_url: 'https://backend.example/pi/mcp',
    require_approval: 'never',
    project_connection_id: 'jarvis-pi-mcp',
  },
];

const BASE_SKILLS = [
  { type: 'skill_reference', name: 'jarvis-inbox-triage', version: '3' },
  { type: 'skill_reference', name: 'jarvis-brain', version: '2' },
];

const BASE_METADATA = {
  jarvis_pi_fingerprint: 'a'.repeat(64),
  owner_note: 'keep-me',
};

function armCatalogue(overrides: Partial<ModelCatalogue> = {}): ModelCatalogue {
  return {
    source: 'arm',
    deployments: [
      {
        name: 'gpt-6.1-terra',
        model: 'gpt-6.1-terra',
        version: '2026-08-01',
        sku: 'GlobalStandard',
        capacity: 50,
        capabilities: ['chat', 'responses'],
        reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh'],
      },
      {
        name: 'gpt-6.2-sol',
        model: 'gpt-6.2-sol',
        version: '2026-09-01',
        sku: 'GlobalStandard',
        capacity: 20,
        capabilities: ['chat', 'responses'],
        reasoningEfforts: ['low', 'medium', 'high'],
      },
      {
        name: 'gpt-6.2-astra',
        model: 'gpt-6.2-astra',
        version: '2026-09-01',
        sku: 'GlobalStandard',
        capacity: 20,
        capabilities: ['chat', 'responses'],
        reasoningEfforts: ['low', 'medium', 'high'],
      },
      {
        name: 'gpt-realtime-2.1',
        model: 'gpt-realtime-2.1',
        version: '2026-07-07',
        sku: 'GlobalStandard',
        capacity: 10,
        capabilities: ['realtime'],
        reasoningEfforts: ['none'],
      },
      {
        name: 'MAI-Transcribe-2-Streaming',
        model: 'MAI-Transcribe-2-Streaming',
        version: '2026-08-06',
        sku: 'GlobalStandard',
        capacity: 10,
        capabilities: [],
        reasoningEfforts: ['none'],
      },
      {
        name: 'decision-1.1',
        model: 'Microsoft-Decision-1.1',
        version: '1',
        sku: 'GlobalStandard',
        capacity: 60,
        capabilities: [],
        reasoningEfforts: ['none'],
      },
      {
        name: 'text-embedding-3-large',
        model: 'text-embedding-3-large',
        version: '1',
        sku: 'Standard',
        capacity: 10,
        capabilities: ['embeddings'],
        reasoningEfforts: ['none'],
      },
      {
        name: 'legacy-chat-only',
        model: 'gpt-4o',
        version: '2024-11-20',
        sku: 'GlobalStandard',
        capacity: 10,
        capabilities: ['chat'],
        reasoningEfforts: ['none'],
      },
    ],
    ...overrides,
  };
}

interface FakeVersion {
  name: string;
  version: string;
  status: string;
  metadata: Record<string, string>;
  definition: Record<string, unknown>;
}

interface FakeFoundryState {
  pinnedVersion: string | null;
  splitTraffic?: boolean;
  versions: Record<string, FakeVersion>;
  nextVersion: number;
  requests: Array<{ method: string; path: string; body?: unknown }>;
  onPostCreateStatus?: string[];
  onBeforePin?: (state: FakeFoundryState) => void;
  onPostBodyMutate?: (body: Record<string, unknown>) => Record<string, unknown>;
  failStatus?: number;
}

function makeVersion(version: string, overrides: Partial<FakeVersion> = {}): FakeVersion {
  return {
    name: 'jarvis-pi',
    version,
    status: 'active',
    metadata: { ...BASE_METADATA },
    definition: {
      kind: 'prompt',
      harness: { type: 'microsoft_copilot_preview' },
      model: PI_MODEL,
      reasoning: { effort: PI_REASONING_EFFORT },
      instructions: LIVE_INSTRUCTIONS,
      tools: BASE_TOOLS,
      skills: BASE_SKILLS,
      temperature: 0.2,
    },
    ...overrides,
  };
}

function createFakeFoundry(initial: Partial<FakeFoundryState> = {}) {
  const state: FakeFoundryState = {
    pinnedVersion: '4',
    versions: { '4': makeVersion('4') },
    nextVersion: 5,
    requests: [],
    ...initial,
  };

  let pollIndex = 0;

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = url.pathname.replace(/^\/api\/projects\/demo/u, '');
    const body = typeof init?.body === 'string' && init.body.length > 0 ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    state.requests.push({ method, path, body });

    if (state.failStatus) {
      return new Response(JSON.stringify({ error: { message: 'foundry error' } }), {
        status: state.failStatus,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (method === 'GET' && path === '/agents/jarvis-pi') {
      const latestKey = Object.keys(state.versions).sort((a, b) => Number(a) - Number(b)).at(-1) ?? null;
      const rules = state.splitTraffic
        ? [
          { type: 'FixedRatio', agent_version: '4', traffic_percentage: 50 },
          { type: 'FixedRatio', agent_version: '5', traffic_percentage: 50 },
        ]
        : state.pinnedVersion
          ? [{ type: 'FixedRatio', agent_version: state.pinnedVersion, traffic_percentage: 100 }]
          : [];
      return new Response(JSON.stringify({
        id: 'jarvis-pi',
        name: 'jarvis-pi',
        agent_endpoint: { version_selector: { version_selection_rules: rules } },
        versions: latestKey ? { latest: { version: latestKey } } : {},
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    if (method === 'PATCH' && path === '/agents/jarvis-pi') {
      state.onBeforePin?.(state);
      const selector = (body?.agent_endpoint as { version_selector?: { version_selection_rules?: Array<{ agent_version?: string }> } } | undefined)?.version_selector;
      const target = selector?.version_selection_rules?.[0]?.agent_version;
      if (target) state.pinnedVersion = target;
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    if (method === 'POST' && path === '/agents/jarvis-pi/versions') {
      const version = String(state.nextVersion++);
      const payload = state.onPostBodyMutate ? state.onPostBodyMutate(body ?? {}) : (body ?? {});
      const initialStatus = state.onPostCreateStatus?.[0] ?? 'active';
      pollIndex = 0;
      state.versions[version] = {
        name: 'jarvis-pi',
        version,
        status: initialStatus,
        metadata: (payload.metadata as Record<string, string>) ?? {},
        definition: (payload.definition as Record<string, unknown>) ?? {},
      };
      return new Response(JSON.stringify({ name: 'jarvis-pi', version, status: initialStatus }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    const versionMatch = /^\/agents\/jarvis-pi\/versions\/([^/]+)$/u.exec(path);
    if (method === 'GET' && versionMatch) {
      const key = decodeURIComponent(versionMatch[1]!);
      const entry = state.versions[key];
      if (!entry) {
        return new Response(JSON.stringify({ error: { message: 'not found' } }), { status: 404 });
      }
      if (state.onPostCreateStatus && Number(key) >= 5) {
        const nextStatus = state.onPostCreateStatus[Math.min(pollIndex++, state.onPostCreateStatus.length - 1)]!;
        entry.status = nextStatus;
      }
      return new Response(JSON.stringify(entry), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    return new Response(JSON.stringify({ error: { message: `unexpected ${method} ${path}` } }), { status: 404 });
  };

  return { state, fetchImpl };
}

function makeCatalogueService(catalogue: ModelCatalogue | (() => Promise<ModelCatalogue>)): ModelCatalogueService {
  return {
    read: async () => (typeof catalogue === 'function' ? catalogue() : catalogue),
    invalidate: () => {},
  };
}

describe('PI model discovery and pricing', () => {
  it('discovers only eligible live ARM Responses deployments with reasoning efforts and rejects fallback catalogues', () => {
    const discovered = piModelOptions(armCatalogue());
    expect(discovered).toEqual({
      models: ['gpt-6.1-terra', 'gpt-6.2-sol'],
      reasoningEffortsByModel: {
        'gpt-6.1-terra': ['none', 'low', 'medium', 'high', 'xhigh'],
        'gpt-6.2-sol': ['low', 'medium', 'high'],
      },
    });

    expect(piModelOptions(armCatalogue({ source: 'fallback' }))).toBeNull();
  });

  it('computes model-aware DKK cost preserving exact Terra cache rates and falling back conservatively for unknown models', () => {
    const usage = { inputTokens: 10_000, cachedTokens: 4_000, outputTokens: 1_000 };
    const terraDefault = piCostDkk(usage);
    const terraExplicit = piCostDkk(usage, 'gpt-6.1-terra');
    const solCost = piCostDkk(usage, 'gpt-6.2-sol');
    const unpricedCost = piCostDkk(usage, 'gpt-9.9-future');

    expect(terraExplicit).toBe(terraDefault);
    expect(solCost).toBeGreaterThan(terraExplicit);
    expect(unpricedCost).toBeGreaterThanOrEqual(solCost);
  });
});

describe('createPiSettingsService', () => {
  it('reads live serving state, verifies KEEP block, returns contract shape, and updates synchronous active selection', async () => {
    const { fetchImpl } = createFakeFoundry({
      pinnedVersion: '4',
      versions: {
        '4': makeVersion('4', {
          definition: {
            ...makeVersion('4').definition,
            model: 'gpt-6.2-sol',
            reasoning: { effort: 'medium' },
          },
        }),
      },
    });
    const service = createPiSettingsService({
      projectEndpoint: FOUNDRY_PROJECT_ENDPOINT,
      agentName: 'jarvis-pi',
      getToken: async () => 'token-1',
      modelCatalogue: makeCatalogueService(armCatalogue()),
      fetch: fetchImpl,
      sleep: async () => {},
    });

    expect(service.activeSelection()).toEqual({ model: PI_MODEL, effort: PI_REASONING_EFFORT, version: null });
    const live = await service.read();
    expect(isPiSettings(live)).toBe(true);
    expect(live).toEqual({
      model: 'gpt-6.2-sol',
      reasoningEffort: 'medium',
      version: '4',
      models: ['gpt-6.1-terra', 'gpt-6.2-sol'],
      reasoningEffortsByModel: {
        'gpt-6.1-terra': ['none', 'low', 'medium', 'high', 'xhigh'],
        'gpt-6.2-sol': ['low', 'medium', 'high'],
      },
    });
    expect(service.activeSelection()).toEqual({ model: 'gpt-6.2-sol', effort: 'medium', version: '4' });
  });

  it('creates a new verified version preserving live instructions, KEEP block, tools, skills, extra fields, and metadata, polls until active, pins, and verifies readback', async () => {
    const { state, fetchImpl } = createFakeFoundry({
      pinnedVersion: null,
      versions: { '4': makeVersion('4') },
      onPostCreateStatus: ['creating', 'active'],
    });
    let changedCalls = 0;
    const service = createPiSettingsService({
      projectEndpoint: FOUNDRY_PROJECT_ENDPOINT,
      agentName: 'jarvis-pi',
      getToken: async () => 'token-1',
      modelCatalogue: makeCatalogueService(armCatalogue()),
      fetch: fetchImpl,
      sleep: async () => {},
      onChanged: () => { changedCalls += 1; },
    });

    const updated = await service.update({
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
      expectedVersion: '4',
    });

    expect(updated).toEqual({
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
      version: '5',
      models: ['gpt-6.1-terra', 'gpt-6.2-sol'],
      reasoningEffortsByModel: {
        'gpt-6.1-terra': ['none', 'low', 'medium', 'high', 'xhigh'],
        'gpt-6.2-sol': ['low', 'medium', 'high'],
      },
    });
    expect(state.pinnedVersion).toBe('5');
    expect(service.activeSelection()).toEqual({ model: 'gpt-6.2-sol', effort: 'high', version: '5' });
    expect(changedCalls).toBe(1);

    // Must pin baseline v4 before posting v5 because v4 started unpinned.
    const mutationSeq = state.requests
      .filter((r) => r.method !== 'GET')
      .map((r) => `${r.method} ${r.path}`);
    expect(mutationSeq).toEqual([
      'PATCH /agents/jarvis-pi',
      'POST /agents/jarvis-pi/versions',
      'PATCH /agents/jarvis-pi',
    ]);

    const created = state.versions['5']!;
    expect(created.metadata).toEqual(BASE_METADATA);
    expect(created.definition.instructions).toBe(LIVE_INSTRUCTIONS);
    expect(created.definition.tools).toEqual(BASE_TOOLS);
    expect(created.definition.skills).toEqual(BASE_SKILLS);
    expect(created.definition.temperature).toBe(0.2);
    expect(created.definition.model).toBe('gpt-6.2-sol');
    expect(created.definition.reasoning).toEqual({ effort: 'high' });
  });

  it('rejects stale expectedVersion, shared busy lock, split traffic, unsupported models/efforts, failed activation, and readback drift without leaving stale cache', async () => {
    const busy = new Set<string>();
    const { state, fetchImpl } = createFakeFoundry({ pinnedVersion: '4' });
    const service = createPiSettingsService({
      projectEndpoint: FOUNDRY_PROJECT_ENDPOINT,
      agentName: 'jarvis-pi',
      getToken: async () => 'token-1',
      modelCatalogue: makeCatalogueService(armCatalogue()),
      busy,
      fetch: fetchImpl,
      sleep: async () => {},
    });

    // Stale expectedVersion -> 409 conflict, zero writes.
    await expect(service.update({
      model: 'gpt-6.2-sol',
      reasoningEffort: 'low',
      expectedVersion: '3',
    })).rejects.toMatchObject({ statusCode: 409, code: 'conflict' });
    expect(state.requests.filter((r) => r.method !== 'GET')).toHaveLength(0);

    // Unsupported model / effort -> 400 invalid_selection.
    await expect(service.update({
      model: 'gpt-6.2-astra',
      reasoningEffort: 'low',
      expectedVersion: '4',
    })).rejects.toMatchObject({ statusCode: 400, code: 'invalid_selection' });
    await expect(service.update({
      model: 'gpt-6.2-sol',
      reasoningEffort: 'xhigh',
      expectedVersion: '4',
    })).rejects.toMatchObject({ statusCode: 400, code: 'invalid_selection' });

    // Shared Foundry busy mutex -> 409 conflict.
    busy.add('jarvis-pi');
    await expect(service.update({
      model: 'gpt-6.2-sol',
      reasoningEffort: 'low',
      expectedVersion: '4',
    })).rejects.toMatchObject({ statusCode: 409, code: 'conflict' });
    busy.delete('jarvis-pi');

    // Split traffic -> 409 on write, 503 on read.
    state.splitTraffic = true;
    await expect(service.read()).rejects.toMatchObject({ statusCode: 503, code: 'unavailable' });
    await expect(service.update({
      model: 'gpt-6.2-sol',
      reasoningEffort: 'low',
      expectedVersion: '4',
    })).rejects.toMatchObject({ statusCode: 409, code: 'conflict' });
    state.splitTraffic = false;

    // Failed version activation -> 503 unavailable, never pins, never updates activeSelection.
    state.onPostCreateStatus = ['failed'];
    await expect(service.update({
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
      expectedVersion: '4',
    })).rejects.toMatchObject({ statusCode: 503, code: 'unavailable' });
    expect(state.pinnedVersion).toBe('4');
    expect(service.activeSelection()).toEqual({ model: PI_MODEL, effort: PI_REASONING_EFFORT, version: null });
    state.onPostCreateStatus = undefined;

    // Readback drift (provider dropped KEEP block or mutated model) -> 503 unavailable, never pins.
    state.onPostBodyMutate = (body) => ({
      ...body,
      definition: { ...(body.definition as Record<string, unknown>), instructions: 'dropped keep block' },
    });
    await expect(service.update({
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
      expectedVersion: '4',
    })).rejects.toMatchObject({ statusCode: 503, code: 'unavailable' });
    expect(state.pinnedVersion).toBe('4');
    state.onPostBodyMutate = undefined;
  });

  it('refuses to read or write when ARM discovery is unavailable or fallback only', async () => {
    const { fetchImpl } = createFakeFoundry({ pinnedVersion: '4' });
    const service = createPiSettingsService({
      projectEndpoint: FOUNDRY_PROJECT_ENDPOINT,
      agentName: 'jarvis-pi',
      getToken: async () => 'token-1',
      modelCatalogue: makeCatalogueService(armCatalogue({ source: 'fallback' })),
      fetch: fetchImpl,
      sleep: async () => {},
    });

    await expect(service.read()).rejects.toMatchObject({ statusCode: 503, code: 'unavailable' });
    await expect(service.update({
      model: 'gpt-6.2-sol',
      reasoningEffort: 'low',
      expectedVersion: '4',
    })).rejects.toMatchObject({ statusCode: 503, code: 'unavailable' });
  });

  it('logs fixed safe reason codes when syncFromFoundry fails instead of raw error messages', async () => {
    const events: Array<{ event: string; fields: Record<string, unknown> }> = [];
    const unavailableService = createPiSettingsService({
      projectEndpoint: FOUNDRY_PROJECT_ENDPOINT,
      agentName: 'jarvis-pi',
      getToken: async () => 'token-1',
      modelCatalogue: makeCatalogueService(armCatalogue()),
      fetch: async () => new Response('sensitive provider error body', { status: 503 }),
      sleep: async () => {},
      log: (event, fields) => { events.push({ event, fields }); },
    });
    await unavailableService.syncFromFoundry();

    const unexpectedService = createPiSettingsService({
      projectEndpoint: FOUNDRY_PROJECT_ENDPOINT,
      agentName: 'jarvis-pi',
      getToken: async () => { throw new Error('private credential details'); },
      modelCatalogue: makeCatalogueService(armCatalogue()),
      fetch: async () => new Response('', { status: 200 }),
      sleep: async () => {},
      log: (event, fields) => { events.push({ event, fields }); },
    });
    await unexpectedService.syncFromFoundry();

    expect(events).toEqual([
      { event: 'pi.settings_sync_failed', fields: { agent: 'jarvis-pi', reason: 'unavailable' } },
      { event: 'pi.settings_sync_failed', fields: { agent: 'jarvis-pi', reason: 'unavailable' } },
    ]);
    expect(JSON.stringify(events)).not.toMatch(/sensitive|private/u);
  });
});

describe('HTTP /settings/pi contract, auth, and wire compatibility', () => {
  it('serves owner-only GET and PATCH /settings/pi with Cache-Control: no-store while keeping GET/PATCH /settings wire-compatible', async () => {
    const ownerObjectId = 'owner-oid-1';
    const { fetchImpl } = createFakeFoundry({ pinnedVersion: '4' });
    const catalogue = makeCatalogueService(armCatalogue());
    const piSettings = createPiSettingsService({
      projectEndpoint: FOUNDRY_PROJECT_ENDPOINT,
      agentName: 'jarvis-pi',
      getToken: async () => 'token-1',
      modelCatalogue: catalogue,
      fetch: fetchImpl,
      sleep: async () => {},
    });

    const app = Fastify();
    app.decorate('ownerObjectId', ownerObjectId);
    app.decorate('modelCatalogue', catalogue);
    app.decorate('settingsStore', createMemorySettingsStore());
    app.decorate('piSettings', piSettings);
    app.addHook('preHandler', async (req) => {
      const oid = req.headers['x-test-oid'];
      if (typeof oid === 'string' && oid.length > 0) {
        req.principal = { objectId: oid, name: 'Test', issuer: 'test', scopes: [] };
      }
    });
    registerSettingsRoutes(app);

    // Non-owner and missing principal are rejected by owner-only guard.
    const unauth = await app.inject({ method: 'GET', url: '/settings/pi' });
    expect(unauth.statusCode).toBe(403);
    const nonOwner = await app.inject({ method: 'GET', url: '/settings/pi', headers: { 'x-test-oid': 'someone-else' } });
    expect(nonOwner.statusCode).toBe(403);

    // Owner GET returns exact top-level contract with Cache-Control: no-store.
    const getRes = await app.inject({ method: 'GET', url: '/settings/pi', headers: { 'x-test-oid': ownerObjectId } });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.headers['cache-control']).toBe('no-store');
    const initial = getRes.json();
    expect(isPiSettings(initial)).toBe(true);
    expect(initial).toEqual({
      model: 'gpt-6.1-terra',
      reasoningEffort: 'low',
      version: '4',
      models: ['gpt-6.1-terra', 'gpt-6.2-sol'],
      reasoningEffortsByModel: {
        'gpt-6.1-terra': ['none', 'low', 'medium', 'high', 'xhigh'],
        'gpt-6.2-sol': ['low', 'medium', 'high'],
      },
    });

    // Strict input contract validation.
    expect(isPiSettingsUpdate({ model: 'gpt-6.2-sol', reasoningEffort: 'medium', expectedVersion: '4' })).toBe(true);
    expect(isPiSettingsUpdate({ model: 'gpt-6.2-sol', reasoningEffort: 'medium' })).toBe(false);
    const badPatch = await app.inject({
      method: 'PATCH',
      url: '/settings/pi',
      headers: { 'x-test-oid': ownerObjectId },
      payload: { model: 'gpt-6.2-sol', reasoningEffort: 'medium', expectedVersion: '4', extra: true },
    });
    expect(badPatch.statusCode).toBe(400);
    expect(badPatch.headers['cache-control']).toBe('no-store');

    // Valid owner PATCH switches model/effort, returns updated serving version with no-store.
    const patchRes = await app.inject({
      method: 'PATCH',
      url: '/settings/pi',
      headers: { 'x-test-oid': ownerObjectId },
      payload: { model: 'gpt-6.2-sol', reasoningEffort: 'medium', expectedVersion: '4' },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.headers['cache-control']).toBe('no-store');
    expect(patchRes.json()).toMatchObject({
      model: 'gpt-6.2-sol',
      reasoningEffort: 'medium',
      version: '5',
    });

    // Stale expectedVersion returns 409 conflict with no-store.
    const conflictRes = await app.inject({
      method: 'PATCH',
      url: '/settings/pi',
      headers: { 'x-test-oid': ownerObjectId },
      payload: { model: 'gpt-6.1-terra', reasoningEffort: 'low', expectedVersion: '4' },
    });
    expect(conflictRes.statusCode).toBe(409);
    expect(conflictRes.headers['cache-control']).toBe('no-store');

    // Generic /settings remains wire-compatible.
    const genericGet = await app.inject({ method: 'GET', url: '/settings', headers: { 'x-test-oid': ownerObjectId } });
    expect(genericGet.statusCode).toBe(200);
    const genericBody = genericGet.json() as { settings: { roles: { chat: { model: string; reasoningEffort: string } } } };
    expect(genericBody.settings.roles.chat).toBeDefined();

    await app.close();
  });

  it('returns truthful 503 when piSettings is not configured', async () => {
    const ownerObjectId = 'owner-oid-1';
    const app = Fastify();
    app.decorate('ownerObjectId', ownerObjectId);
    app.decorate('modelCatalogue', makeCatalogueService(armCatalogue()));
    app.decorate('settingsStore', createMemorySettingsStore());
    app.addHook('preHandler', async (req) => {
      req.principal = { objectId: ownerObjectId, name: 'Test', issuer: 'test', scopes: [] };
    });
    registerSettingsRoutes(app);

    const res = await app.inject({ method: 'GET', url: '/settings/pi' });
    expect(res.statusCode).toBe(503);
    expect(res.headers['cache-control']).toBe('no-store');
    await app.close();
  });
});

describe('PiGateway active selection integration with zero per-turn roundtrips', () => {
  it('uses active PI model and effort for usage recording, status, and logs without extra provider calls per turn', async () => {
    const { state, fetchImpl: foundryFetch } = createFakeFoundry({ pinnedVersion: '4' });
    const piSettings = createPiSettingsService({
      projectEndpoint: FOUNDRY_PROJECT_ENDPOINT,
      agentName: 'jarvis-pi',
      getToken: async () => 'token-1',
      modelCatalogue: makeCatalogueService(armCatalogue()),
      fetch: foundryFetch,
      sleep: async () => {},
    });

    await piSettings.update({ model: 'gpt-6.2-sol', reasoningEffort: 'high', expectedVersion: '4' });
    const foundryRequestsAfterSwitch = state.requests.length;

    const recorded: Array<{ model: string; inputTokens: number; outputTokens: number }> = [];
    const logs: Array<[string, Record<string, unknown>]> = [];
    const store = createMemoryPiStore(() => new Date('2026-11-15T16:00:00Z'));
    const registry = createPiTurnRegistry();
    const owner = '11111111-1111-4111-8111-111111111111';
    const activations: PiActivationService = {
      situation: { context: async () => ({ text: '', view: {} as never }) } as never,
      async begin(input) {
        const grant = registry.open({
          ownerObjectId: input.ownerObjectId,
          sessionId: input.sessionId,
          messageId: input.messageId,
          signal: input.signal,
          activation: {
            id: '00000000-0000-4000-8000-000000000001',
            type: input.type,
            source: input.source,
            slotKey: input.slotKey ?? null,
            stateRevision: 0,
            stateHash: null,
            policyRevision: 'a'.repeat(64),
            staleSources: 0,
            disabledSources: [],
          },
        });
        return {
          grant,
          context: '',
          situation: {
            state: null, revision: 0, hash: null, policyRevision: 'a'.repeat(64),
            staleSources: [], missingSources: [], disabledSources: [], freshSources: [],
            asOf: null, updatedAt: null, lastActivation: null,
          },
        };
      },
      async failed() {},
    };
    const frame = (event: Record<string, unknown>) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`;
    const sse = [
      frame({ type: 'response.output_text.delta', delta: 'Hello' }),
      frame({
        type: 'response.completed',
        response: {
          status: 'completed',
          usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 200 },
        },
      }),
    ].join('');

    const gateway = createPiGateway({
      projectEndpoint: FOUNDRY_PROJECT_ENDPOINT,
      agentName: 'jarvis-pi',
      owner,
      monthlyCapDkk: 50,
      timeZone: 'Europe/Copenhagen',
      store,
      registry,
      activations,
      getToken: async () => 'token-1',
      context: async () => 'CONTEXT',
      activeSelection: () => piSettings.activeSelection(),
      fetcher: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/conversations')) {
          return new Response(JSON.stringify({ id: 'conv-1' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      },
      recordUsage: async (entry) => {
        recorded.push({ model: entry.model, inputTokens: entry.inputTokens, outputTokens: entry.outputTokens });
      },
      log: (event, fields) => {
        logs.push([event, fields]);
      },
      now: () => new Date('2026-11-15T16:00:00Z'),
      streamRetryDelayMs: 0,
    });

    expect(gateway.activeModel?.()).toBe('gpt-6.2-sol');
    const status = await gateway.status(new AbortController().signal);
    expect(status).toMatchObject({ agent: { model: 'gpt-6.2-sol', effort: 'high' } });

    const chunks = [];
    for await (const chunk of gateway.stream(
      { messageId: 'msg-1', sessionId: 'sess-1', text: 'hi' },
      'Bearer x',
      new AbortController().signal,
    )) {
      chunks.push(chunk);
    }

    expect(chunks).toEqual(['Hello']);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toEqual({ model: 'gpt-6.2-sol', inputTokens: 1000, outputTokens: 200 });
    expect(store.turns).toHaveLength(1);
    expect(store.turns[0]?.costDkk).toBeCloseTo(
      piCostDkk({ inputTokens: 1000, cachedTokens: 0, outputTokens: 200 }, 'gpt-6.2-sol'),
      8,
    );
    const turnLogs = logs.filter(([event]) => event === 'pi.turn').map(([, fields]) => fields);
    expect(turnLogs.some((l) => l.configuredModel === 'gpt-6.2-sol' && l.configuredEffort === 'high')).toBe(true);
    // Zero extra Foundry admin or ARM calls during the turn.
    expect(state.requests.length).toBe(foundryRequestsAfterSwitch);
  });
});
