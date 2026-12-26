import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { isPiBackgroundSettings, isPiSettings, isPiSettingsUpdate } from '@jarvis/contracts';
import type { ModelCatalogue } from '@jarvis/contracts';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { setJarvisModelTool } from '../core/model-tools.js';
import { getSettingsTool, updateSettingsTool } from '../core/settings-tools.js';
import { createOwnerInteractionsFake, createSettingsFake } from './conformance/groups/core-stubs.testkit.js';
import { createEventHub } from '../core/event-hub.js';
import type { NowFeedUpdate } from '../core/now.js';
import { coreModule } from '../core/index.js';
import type { ModelCatalogueService } from '../core/model-catalog.js';
import { piModelOptions } from '../core/model-catalog.js';
import { registerSettingsRoutes, type SettingsStore } from '../core/settings.js';
import { PI_MODEL, PI_REASONING_EFFORT } from './definition.js';
import { BRAIN_ROUTE_KEY } from './brain/route.js';
import { createPiGateway } from './gateway.js';
import type { PiActivationService } from './activation.js';
import { createMemoryPiStore } from './store.js';
import { createPiTurnRegistry } from './turns.js';
import {
  PI_WAKE_PREFLIGHT_DKK,
  conservativeUnverifiedPiCapDkk,
  hasVerifiedPiPricing,
  piCostDkk,
  verifiedPiCostDkk,
  verifiedPiWakePreflightDkk,
} from './pricing.js';
import {
  PiSettingsError,
  PI_SETTINGS_POLL_TIMEOUT_MS,
  PI_SETTINGS_TOTAL_TIMEOUT_MS,
  createPiSettingsService,
  handlePiFoundryActivation,
} from './settings.js';
import { createPiBackgroundSettings, type PiBackgroundSettingsService } from './background-settings.js';
import { composePiBrain } from './brain/composition.js';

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
  '<!-- KEEP THIS BLOCK: backend tool contract (start) -->',
  'Always search tools through Jarvis MCP.',
  '<!-- KEEP THIS BLOCK: backend tool contract (end) -->',
].join('\n');

const LIVE_INSTRUCTIONS = `You are Jarvis PI (live portal instructions).\n\n${KEEP_BLOCK}\n\nSpeak briefly.`;
const BASE_DESCRIPTION = 'Personal intelligence agent';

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
        name: 'gpt-6-luna',
        model: 'gpt-6-luna',
        version: '2026-09-01',
        sku: 'GlobalStandard',
        capacity: 20,
        capabilities: ['chat', 'responses'],
        reasoningEfforts: ['low', 'medium', 'high'],
      },
      {
        name: 'pi-luna-alias',
        model: 'GPT-6-LUNA',
        version: '2026-09-01',
        sku: 'GlobalStandard',
        capacity: 15,
        capabilities: ['chat', 'responses'],
        reasoningEfforts: ['low', 'medium', 'high'],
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
  description?: string;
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
  postVersionStatus?: number;
  patchPinStatus?: number;
  failStatus?: number;
}

function makeVersion(version: string, overrides: Partial<FakeVersion> = {}): FakeVersion {
  return {
    name: 'jarvis-pi',
    version,
    status: 'active',
    description: BASE_DESCRIPTION,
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
      if (state.patchPinStatus) {
        return new Response(JSON.stringify({ error: { message: 'pin failed' } }), {
          status: state.patchPinStatus,
          headers: { 'content-type': 'application/json' },
        });
      }
      state.onBeforePin?.(state);
      const selector = (body?.agent_endpoint as { version_selector?: { version_selection_rules?: Array<{ agent_version?: string }> } } | undefined)?.version_selector;
      const target = selector?.version_selection_rules?.[0]?.agent_version;
      if (target) state.pinnedVersion = target;
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    if (method === 'POST' && path === '/agents/jarvis-pi/versions') {
      if (state.postVersionStatus) {
        return new Response(JSON.stringify({ error: { message: 'rejected by provider' } }), {
          status: state.postVersionStatus,
          headers: { 'content-type': 'application/json' },
        });
      }
      const version = String(state.nextVersion++);
      const payload = state.onPostBodyMutate ? state.onPostBodyMutate(body ?? {}) : (body ?? {});
      const initialStatus = state.onPostCreateStatus?.[0] ?? 'active';
      pollIndex = 0;
      state.versions[version] = {
        name: 'jarvis-pi',
        version,
        status: initialStatus,
        ...(typeof payload.description === 'string' ? { description: payload.description } : {}),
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

function makeCatalogueService(
  catalogue: ModelCatalogue | ((options?: { fresh?: boolean }) => Promise<ModelCatalogue>),
): ModelCatalogueService {
  return {
    read: async (options) => (typeof catalogue === 'function' ? catalogue(options) : catalogue),
    invalidate: () => {},
  };
}

describe('PI model discovery and pricing', () => {
  it('discovers all eligible live ARM Responses deployments regardless of the static price list, normalizes alias ARM models, and rejects fallback catalogues', () => {
    const discovered = piModelOptions(armCatalogue());
    expect(discovered?.models).toEqual(['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol', 'pi-luna-alias']);
    expect(discovered?.reasoningEffortsByModel).toEqual({
      'gpt-6-luna': ['low', 'medium', 'high'],
      'gpt-6.1-terra': ['none', 'low', 'medium', 'high', 'xhigh'],
      'gpt-6.2-sol': ['low', 'medium', 'high'],
      'pi-luna-alias': ['low', 'medium', 'high'],
    });
    expect(discovered?.underlyingModelByDeployment).toMatchObject({
      'gpt-6.1-terra': 'gpt-6.1-terra',
      'gpt-6-luna': 'gpt-6-luna',
      'pi-luna-alias': 'gpt-6-luna',
      'gpt-6.2-sol': 'gpt-6.2-sol',
    });

    expect(piModelOptions(armCatalogue({ source: 'fallback' }))).toBeNull();
  });

  it('normalizes model casing, uses only verified rates, exposes conservative unverified cap reserve, and never returns a sentinel or Terra fallback for unknowns', () => {
    const usage = { inputTokens: 10_000, cachedTokens: 4_000, outputTokens: 1_000 };
    const terraDefault = piCostDkk(usage);
    const terraUpper = verifiedPiCostDkk(usage, 'GPT-6.1-TERRA');
    const lunaUpper = verifiedPiCostDkk(usage, 'GPT-6-LUNA');
    const luna56 = verifiedPiCostDkk(usage, 'gpt-5.6-luna');

    expect(hasVerifiedPiPricing('GPT-6.1-TERRA')).toBe(true);
    expect(hasVerifiedPiPricing('GPT-6-LUNA')).toBe(true);
    expect(hasVerifiedPiPricing('gpt-6.2-sol')).toBe(false);
    expect(hasVerifiedPiPricing('pi-luna-alias')).toBe(false);
    expect(hasVerifiedPiPricing(null)).toBe(false);

    expect(terraUpper).toBe(terraDefault);
    expect(lunaUpper).not.toBeNull();
    expect(luna56).not.toBeNull();
    expect(lunaUpper!).toBeLessThan(luna56!);
    expect(luna56!).toBeLessThan(terraDefault);

    // Unknown models and unresolved aliases never silently fall back to Terra.
    expect(verifiedPiCostDkk(usage, 'gpt-6.2-sol')).toBeNull();
    expect(verifiedPiCostDkk(usage, 'pi-luna-alias')).toBeNull();
    expect(() => piCostDkk(usage, 'gpt-6.2-sol')).toThrow(/No verified PI pricing/u);

    // Conservative cap reserve is strictly positive for nonzero token usage and at least as large as Terra.
    expect(conservativeUnverifiedPiCapDkk(usage)).toBeGreaterThanOrEqual(terraDefault);
    expect(conservativeUnverifiedPiCapDkk({ inputTokens: 0, cachedTokens: 0, outputTokens: 0 })).toBe(0);

    // Model-aware wake preflight scales with verified rates and returns null (never a 1001 sentinel) for unknowns.
    const terraPreflight = verifiedPiWakePreflightDkk('GPT-6.1-TERRA');
    const lunaPreflight = verifiedPiWakePreflightDkk('gpt-6-luna');
    expect(terraPreflight).toBe(PI_WAKE_PREFLIGHT_DKK);
    expect(lunaPreflight).not.toBeNull();
    expect(lunaPreflight!).toBeLessThan(PI_WAKE_PREFLIGHT_DKK);
    expect(verifiedPiWakePreflightDkk('gpt-6.2-sol')).toBeNull();
    expect(verifiedPiWakePreflightDkk(null)).toBeNull();
  });
});

describe('createPiSettingsService', () => {
  it('does not seed verified Terra billing before initial confirmed sync, verifies real KEEP start/end block and description, and tracks alias underlying ARM model', async () => {
    const { fetchImpl } = createFakeFoundry({
      pinnedVersion: '4',
      versions: {
        '4': makeVersion('4', {
          definition: {
            ...makeVersion('4').definition,
            model: 'pi-luna-alias',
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

    // Before confirmed sync, version: null MUST keep underlyingModel: null (never seed verified Terra billing).
    expect(service.activeSelection()).toEqual({
      model: PI_MODEL,
      underlyingModel: null,
      effort: PI_REASONING_EFFORT,
      version: null,
    });
    const live = await service.read();
    expect(isPiSettings(live)).toBe(true);
    expect(live).toEqual({
      model: 'pi-luna-alias',
      reasoningEffort: 'medium',
      version: '4',
      models: ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol', 'pi-luna-alias'],
      reasoningEffortsByModel: {
        'gpt-6-luna': ['low', 'medium', 'high'],
        'gpt-6.1-terra': ['none', 'low', 'medium', 'high', 'xhigh'],
        'gpt-6.2-sol': ['low', 'medium', 'high'],
        'pi-luna-alias': ['low', 'medium', 'high'],
      },
    });
    expect(service.activeSelection()).toEqual({
      model: 'pi-luna-alias',
      underlyingModel: 'gpt-6-luna',
      effort: 'medium',
      version: '4',
    });
  });

  it('keeps dynamic selection open to unpriced eligible Responses deployments and never matches an unresolved alias name as verified pricing', async () => {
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

    const live = await service.read();
    expect(live.model).toBe('gpt-6.2-sol');
    expect(live.models).toContain('gpt-6.2-sol');
    expect(live.reasoningEffortsByModel['gpt-6.2-sol']).toEqual(['low', 'medium', 'high']);
    expect(service.activeSelection()).toEqual({
      model: 'gpt-6.2-sol',
      underlyingModel: 'gpt-6.2-sol',
      effort: 'medium',
      version: '4',
    });
    expect(hasVerifiedPiPricing(service.activeSelection().underlyingModel)).toBe(false);

    // Owner can switch to and adjust reasoning on an unpriced eligible Responses deployment.
    const updated = await service.update({
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
      expectedVersion: '4',
    });
    expect(updated.model).toBe('gpt-6.2-sol');
    expect(updated.reasoningEffort).toBe('high');
    expect(updated.version).toBe('5');

    // An unresolved alias whose deployment name matches a priced model name MUST NOT be treated as verified pricing.
    const aliasNameMatchingPriced = createFakeFoundry({
      pinnedVersion: '9',
      versions: {
        '9': makeVersion('9', {
          definition: {
            ...makeVersion('9').definition,
            model: 'gpt-6-luna',
            reasoning: { effort: 'low' },
          },
        }),
      },
    });
    const catalogueWithoutLuna = armCatalogue({
      deployments: armCatalogue().deployments.filter((d) => d.name !== 'gpt-6-luna'),
    });
    const unresolvedService = createPiSettingsService({
      projectEndpoint: FOUNDRY_PROJECT_ENDPOINT,
      agentName: 'jarvis-pi',
      getToken: async () => 'token-1',
      modelCatalogue: makeCatalogueService(catalogueWithoutLuna),
      fetch: aliasNameMatchingPriced.fetchImpl,
      sleep: async () => {},
    });
    await unresolvedService.read();
    expect(unresolvedService.activeSelection()).toEqual({
      model: 'gpt-6-luna',
      underlyingModel: null,
      effort: 'low',
      version: '9',
    });
  });

  it('creates a new verified version preserving live instructions, real KEEP start/end block, description, tools, skills, extra fields, and metadata, polls until active, pins, and verifies readback', async () => {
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
      model: 'pi-luna-alias',
      reasoningEffort: 'high',
      expectedVersion: '4',
    });

    expect(updated).toEqual({
      model: 'pi-luna-alias',
      reasoningEffort: 'high',
      version: '5',
      models: ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol', 'pi-luna-alias'],
      reasoningEffortsByModel: {
        'gpt-6-luna': ['low', 'medium', 'high'],
        'gpt-6.1-terra': ['none', 'low', 'medium', 'high', 'xhigh'],
        'gpt-6.2-sol': ['low', 'medium', 'high'],
        'pi-luna-alias': ['low', 'medium', 'high'],
      },
    });
    expect(state.pinnedVersion).toBe('5');
    expect(service.activeSelection()).toEqual({
      model: 'pi-luna-alias',
      underlyingModel: 'gpt-6-luna',
      effort: 'high',
      version: '5',
    });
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
    expect(created.description).toBe(BASE_DESCRIPTION);
    expect(created.metadata).toEqual(BASE_METADATA);
    expect(created.definition.instructions).toBe(LIVE_INSTRUCTIONS);
    expect(created.definition.tools).toEqual(BASE_TOOLS);
    expect(created.definition.skills).toEqual(BASE_SKILLS);
    expect(created.definition.temperature).toBe(0.2);
    expect(created.definition.model).toBe('pi-luna-alias');
    expect(created.definition.reasoning).toEqual({ effort: 'high' });
  });

  it('rejects malformed KEEP guards and description drift fail-closed without writing', async () => {
    const malformedCases = [
      'Start only <!-- KEEP THIS BLOCK: backend tool contract (start) --> missing end',
      'Reversed <!-- KEEP THIS BLOCK: backend tool contract (end) --> then <!-- KEEP THIS BLOCK: backend tool contract (start) -->',
      `${KEEP_BLOCK}\n${KEEP_BLOCK}`,
    ];

    for (const badInstructions of malformedCases) {
      const { state, fetchImpl } = createFakeFoundry({
        pinnedVersion: '4',
        versions: {
          '4': makeVersion('4', {
            definition: { ...makeVersion('4').definition, instructions: badInstructions },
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

      await expect(service.update({
        model: 'gpt-6-luna',
        reasoningEffort: 'high',
        expectedVersion: '4',
      })).rejects.toMatchObject({ statusCode: 503, code: 'unavailable' });
      expect(state.requests.filter((r) => r.method !== 'GET')).toHaveLength(0);
    }

    // Provider mutating description on POST readback fails closed before pinning.
    const { state, fetchImpl } = createFakeFoundry({
      pinnedVersion: '4',
      onPostBodyMutate: (body) => ({ ...body, description: 'mutated description' }),
    });
    const service = createPiSettingsService({
      projectEndpoint: FOUNDRY_PROJECT_ENDPOINT,
      agentName: 'jarvis-pi',
      getToken: async () => 'token-1',
      modelCatalogue: makeCatalogueService(armCatalogue()),
      fetch: fetchImpl,
      sleep: async () => {},
    });

    await expect(service.update({
      model: 'gpt-6-luna',
      reasoningEffort: 'high',
      expectedVersion: '4',
    })).rejects.toMatchObject({ statusCode: 503, code: 'unavailable' });
    expect(state.pinnedVersion).toBe('4');
  });

  it('returns definite 400 invalid_selection for POST 400/422 while preserving unknown-effect 503 for real failures and bounds timeouts below Windows 25s', async () => {
    expect(PI_SETTINGS_TOTAL_TIMEOUT_MS).toBeLessThan(25_000);
    expect(PI_SETTINGS_POLL_TIMEOUT_MS).toBeLessThan(PI_SETTINGS_TOTAL_TIMEOUT_MS);
    expect(PI_SETTINGS_TOTAL_TIMEOUT_MS).toBe(22_000);
    expect(PI_SETTINGS_POLL_TIMEOUT_MS).toBe(15_000);

    // Provider 400 and 422 on POST /versions -> definite 400 invalid_selection (never unknown-effect 503).
    for (const status of [400, 422]) {
      const { state, fetchImpl } = createFakeFoundry({ pinnedVersion: '4', postVersionStatus: status });
      const service = createPiSettingsService({
        projectEndpoint: FOUNDRY_PROJECT_ENDPOINT,
        agentName: 'jarvis-pi',
        getToken: async () => 'token-1',
        modelCatalogue: makeCatalogueService(armCatalogue()),
        fetch: fetchImpl,
        sleep: async () => {},
      });
      await expect(service.update({
        model: 'gpt-6-luna',
        reasoningEffort: 'high',
        expectedVersion: '4',
      })).rejects.toMatchObject({
        statusCode: 400,
        code: 'invalid_selection',
        message: expect.stringMatching(/rejected the requested PI model/iu),
      });
      expect(state.pinnedVersion).toBe('4');
    }

    // Provider 500 on POST /versions -> 503 unavailable preserving unknown-effect semantics.
    {
      const { fetchImpl } = createFakeFoundry({ pinnedVersion: '4', postVersionStatus: 500 });
      const service = createPiSettingsService({
        projectEndpoint: FOUNDRY_PROJECT_ENDPOINT,
        agentName: 'jarvis-pi',
        getToken: async () => 'token-1',
        modelCatalogue: makeCatalogueService(armCatalogue()),
        fetch: fetchImpl,
        sleep: async () => {},
      });
      await expect(service.update({
        model: 'gpt-6-luna',
        reasoningEffort: 'high',
        expectedVersion: '4',
      })).rejects.toMatchObject({
        statusCode: 503,
        code: 'unavailable',
        message: expect.stringMatching(/refresh PI settings to verify/iu),
      });
    }

    // Post-POST pin failure -> 503 unavailable preserving unknown-effect semantics.
    {
      const { fetchImpl } = createFakeFoundry({ pinnedVersion: '4', patchPinStatus: 500 });
      const service = createPiSettingsService({
        projectEndpoint: FOUNDRY_PROJECT_ENDPOINT,
        agentName: 'jarvis-pi',
        getToken: async () => 'token-1',
        modelCatalogue: makeCatalogueService(armCatalogue()),
        fetch: fetchImpl,
        sleep: async () => {},
      });
      await expect(service.update({
        model: 'gpt-6-luna',
        reasoningEffort: 'high',
        expectedVersion: '4',
      })).rejects.toMatchObject({
        statusCode: 503,
        code: 'unavailable',
        message: expect.stringMatching(/Refresh PI settings/iu),
      });
    }

    // Poll timeout -> 503 unavailable before pinning.
    {
      const { state, fetchImpl } = createFakeFoundry({
        pinnedVersion: '4',
        onPostCreateStatus: ['creating'],
      });
      const service = createPiSettingsService({
        projectEndpoint: FOUNDRY_PROJECT_ENDPOINT,
        agentName: 'jarvis-pi',
        getToken: async () => 'token-1',
        modelCatalogue: makeCatalogueService(armCatalogue()),
        fetch: fetchImpl,
        sleep: async (ms) => { await new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10))); },
        pollTimeoutMs: 25,
        totalTimeoutMs: 200,
      });
      await expect(service.update({
        model: 'gpt-6-luna',
        reasoningEffort: 'high',
        expectedVersion: '4',
      })).rejects.toMatchObject({
        statusCode: 503,
        code: 'unavailable',
        message: expect.stringMatching(/did not become active before timeout/iu),
      });
      expect(state.pinnedVersion).toBe('4');
    }

    // Total timeout bounds hanging catalogue reads too.
    {
      const { fetchImpl } = createFakeFoundry({ pinnedVersion: '4' });
      const hangingCatalogue = makeCatalogueService(() => new Promise(() => {}));
      const service = createPiSettingsService({
        projectEndpoint: FOUNDRY_PROJECT_ENDPOINT,
        agentName: 'jarvis-pi',
        getToken: async () => 'token-1',
        modelCatalogue: hangingCatalogue,
        fetch: fetchImpl,
        sleep: async () => {},
        totalTimeoutMs: 25,
      });
      await expect(service.read()).rejects.toMatchObject({ statusCode: 503, code: 'unavailable' });
    }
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
      model: 'gpt-6-luna',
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
      model: 'gpt-6-luna',
      reasoningEffort: 'xhigh',
      expectedVersion: '4',
    })).rejects.toMatchObject({ statusCode: 400, code: 'invalid_selection' });

    // Shared Foundry busy mutex -> 409 conflict.
    busy.add('jarvis-pi');
    await expect(service.update({
      model: 'gpt-6-luna',
      reasoningEffort: 'low',
      expectedVersion: '4',
    })).rejects.toMatchObject({ statusCode: 409, code: 'conflict' });
    busy.delete('jarvis-pi');

    // Split traffic -> 409 on write, 503 on read.
    state.splitTraffic = true;
    await expect(service.read()).rejects.toMatchObject({ statusCode: 503, code: 'unavailable' });
    await expect(service.update({
      model: 'gpt-6-luna',
      reasoningEffort: 'low',
      expectedVersion: '4',
    })).rejects.toMatchObject({ statusCode: 409, code: 'conflict' });
    state.splitTraffic = false;

    // Failed version activation -> 503 unavailable, never pins, never updates activeSelection.
    state.onPostCreateStatus = ['failed'];
    await expect(service.update({
      model: 'gpt-6-luna',
      reasoningEffort: 'high',
      expectedVersion: '4',
    })).rejects.toMatchObject({ statusCode: 503, code: 'unavailable' });
    expect(state.pinnedVersion).toBe('4');
    expect(service.activeSelection()).toEqual({
      model: PI_MODEL,
      underlyingModel: null,
      effort: PI_REASONING_EFFORT,
      version: null,
    });
    state.onPostCreateStatus = undefined;

    // Readback drift (provider dropped KEEP block or mutated model) -> 503 unavailable, never pins.
    state.onPostBodyMutate = (body) => ({
      ...body,
      definition: { ...(body.definition as Record<string, unknown>), instructions: 'dropped keep block' },
    });
    await expect(service.update({
      model: 'gpt-6-luna',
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
      model: 'gpt-6-luna',
      reasoningEffort: 'low',
      expectedVersion: '4',
    })).rejects.toMatchObject({ statusCode: 503, code: 'unavailable' });
  });

  it('retries startup sync with bounded backoff on transient failures, stops on success or abort, and logs safe reasons only', async () => {
    const events: Array<{ event: string; fields: Record<string, unknown> }> = [];
    const delays: number[] = [];
    let attempts = 0;
    const { fetchImpl } = createFakeFoundry({
      pinnedVersion: '4',
      versions: {
        '4': makeVersion('4', {
          definition: { ...makeVersion('4').definition, model: 'pi-luna-alias', reasoning: { effort: 'high' } },
        }),
      },
    });
    const retryingService = createPiSettingsService({
      projectEndpoint: FOUNDRY_PROJECT_ENDPOINT,
      agentName: 'jarvis-pi',
      getToken: async () => 'token-1',
      modelCatalogue: makeCatalogueService(armCatalogue()),
      fetch: async (input, init) => {
        attempts += 1;
        if (attempts <= 2) return new Response('sensitive provider error body', { status: 503 });
        return fetchImpl(input, init);
      },
      startupSyncMaxAttempts: 4,
      startupSyncBaseDelayMs: 2_000,
      sleep: async (ms) => { delays.push(ms); },
      log: (event, fields) => { events.push({ event, fields }); },
    });

    const synced = await retryingService.syncFromFoundryWithRetry();
    expect(synced).toBe(true);
    expect(delays).toEqual([2_000, 4_000]);
    expect(retryingService.activeSelection()).toEqual({
      model: 'pi-luna-alias',
      underlyingModel: 'gpt-6-luna',
      effort: 'high',
      version: '4',
    });
    expect(events.filter((e) => e.event === 'pi.settings_sync_failed')).toEqual([
      { event: 'pi.settings_sync_failed', fields: { agent: 'jarvis-pi', reason: 'unavailable' } },
      { event: 'pi.settings_sync_failed', fields: { agent: 'jarvis-pi', reason: 'unavailable' } },
    ]);
    expect(JSON.stringify(events)).not.toMatch(/sensitive|private/u);

    // Exhausted retries stop cleanly after maxAttempts.
    const exhaustedDelays: number[] = [];
    const failingService = createPiSettingsService({
      projectEndpoint: FOUNDRY_PROJECT_ENDPOINT,
      agentName: 'jarvis-pi',
      getToken: async () => { throw new Error('private credential details'); },
      modelCatalogue: makeCatalogueService(armCatalogue()),
      fetch: async () => new Response('', { status: 200 }),
      startupSyncMaxAttempts: 3,
      startupSyncBaseDelayMs: 1_000,
      sleep: async (ms) => { exhaustedDelays.push(ms); },
      log: (event, fields) => { events.push({ event, fields }); },
    });
    const exhausted = await failingService.syncFromFoundryWithRetry();
    expect(exhausted).toBe(false);
    expect(exhaustedDelays).toEqual([1_000, 2_000]);
    expect(JSON.stringify(events)).not.toMatch(/private/u);

    // Aborted retry exits cleanly without extra attempts.
    const ac = new AbortController();
    ac.abort();
    const aborted = await failingService.syncFromFoundryWithRetry(ac.signal);
    expect(aborted).toBe(false);

    // Continued bounded recovery after 4 initial attempts recovers when Foundry/ARM comes back or alias appears, and aborts cleanly on close.
    const recoveryDelays: number[] = [];
    let recoveryAttempts = 0;
    const { fetchImpl: aliasFoundryFetch } = createFakeFoundry({
      pinnedVersion: '4',
      versions: {
        '4': makeVersion('4', {
          definition: { ...makeVersion('4').definition, model: 'pi-luna-alias', reasoning: { effort: 'high' } },
        }),
      },
    });
    const recoveringService = createPiSettingsService({
      projectEndpoint: FOUNDRY_PROJECT_ENDPOINT,
      agentName: 'jarvis-pi',
      getToken: async () => 'token-1',
      modelCatalogue: makeCatalogueService(async () => {
        // First 5 attempts omit pi-luna-alias from ARM; 6th attempt resolves it.
        if (recoveryAttempts < 6) {
          return armCatalogue({
            deployments: armCatalogue().deployments.filter((d) => d.name !== 'pi-luna-alias'),
          });
        }
        return armCatalogue();
      }),
      fetch: async (input, init) => {
        recoveryAttempts += 1;
        // First 4 attempts fail Foundry with 503; 5th succeeds Foundry but alias missing from ARM; 6th succeeds fully.
        if (recoveryAttempts <= 4) return new Response('unavailable', { status: 503 });
        return aliasFoundryFetch(input, init);
      },
      startupSyncMaxAttempts: 4,
      startupSyncBaseDelayMs: 1_000,
      startupSyncRecoveryBaseDelayMs: 30_000,
      startupSyncRecoveryMaxDelayMs: 60_000,
      startupSyncMaxRecoveryAttempts: 5,
      sleep: async (ms) => { recoveryDelays.push(ms); },
    });
    const recovered = await recoveringService.syncFromFoundryWithRetry(new AbortController().signal);
    expect(recovered).toBe(true);
    expect(recoveryDelays).toEqual([1_000, 2_000, 4_000, 30_000, 60_000]);
    expect(recoveringService.activeSelection()).toEqual({
      model: 'pi-luna-alias',
      underlyingModel: 'gpt-6-luna',
      effort: 'high',
      version: '4',
    });

    // Recovery stops immediately when callerSignal aborts during backoff sleep (simulating server onClose).
    const closeAc = new AbortController();
    const abortDelays: number[] = [];
    const abortingService = createPiSettingsService({
      projectEndpoint: FOUNDRY_PROJECT_ENDPOINT,
      agentName: 'jarvis-pi',
      getToken: async () => 'token-1',
      modelCatalogue: makeCatalogueService(armCatalogue()),
      fetch: async () => new Response('down', { status: 503 }),
      startupSyncMaxAttempts: 4,
      startupSyncBaseDelayMs: 1_000,
      startupSyncRecoveryBaseDelayMs: 30_000,
      startupSyncRecoveryMaxDelayMs: 120_000,
      sleep: async (ms, signal) => {
        abortDelays.push(ms);
        if (abortDelays.length === 5) {
          closeAc.abort();
          signal.throwIfAborted();
        }
      },
    });
    const stopped = await abortingService.syncFromFoundryWithRetry(closeAc.signal);
    expect(stopped).toBe(false);
    expect(abortDelays).toEqual([1_000, 2_000, 4_000, 30_000, 60_000]);
  });

  it.each(['syncFromFoundry', 'read', 'readLiveServing'] as const)(
    'prevents a delayed %s from overwriting a newer verified PI selection',
    async (operation) => {
      let markReadStarted!: () => void;
      const readStarted = new Promise<void>((resolve) => { markReadStarted = resolve; });
      let releaseStaleSync!: () => void;
      const staleSyncGate = new Promise<void>((resolve) => { releaseStaleSync = resolve; });
      const { state: raceState, fetchImpl: raceFetch } = createFakeFoundry({ pinnedVersion: '4' });
      let firstGetPaused = false;
      const oldCatalogue = armCatalogue({
        deployments: armCatalogue().deployments.filter((d) => d.name !== 'pi-luna-alias'),
      });
      const raceService = createPiSettingsService({
        projectEndpoint: FOUNDRY_PROJECT_ENDPOINT,
        agentName: 'jarvis-pi',
        getToken: async () => 'token-1',
        modelCatalogue: makeCatalogueService(async (options) => options?.fresh ? armCatalogue() : oldCatalogue),
        fetch: async (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const method = (init?.method ?? 'GET').toUpperCase();
          if (!firstGetPaused && method === 'GET' && url.includes('/versions/4')) {
            firstGetPaused = true;
            const res = await raceFetch(input, init);
            markReadStarted();
            await staleSyncGate;
            return res;
          }
          return raceFetch(input, init);
        },
        sleep: async () => {},
      });
      const slowRead = raceService[operation]();
      await readStarted;
      await raceService.update({ model: 'pi-luna-alias', reasoningEffort: 'high', expectedVersion: '4' });
      expect(raceState.pinnedVersion).toBe('5');
      releaseStaleSync();
      if (operation === 'syncFromFoundry') await slowRead;
      else await expect(slowRead).rejects.toMatchObject({ statusCode: 503, code: 'unavailable' });
      expect(raceService.activeSelection()).toEqual({
        model: 'pi-luna-alias',
        underlyingModel: 'gpt-6-luna',
        effort: 'high',
        version: '5',
      });
      expect((await raceService.readLiveServing()).underlyingModel).toBe('gpt-6-luna');
    },
  );

  it('syncs partial manage_foundry_agent onActivate callbacks without reusing stale effort, invalidates on failed resync, and always emits settings_changed for jarvis-pi', async () => {
    const { fetchImpl } = createFakeFoundry({
      pinnedVersion: '7',
      versions: {
        '7': makeVersion('7', {
          definition: {
            ...makeVersion('7').definition,
            model: 'pi-luna-alias',
            reasoning: { effort: 'high' },
          },
        }),
      },
    });
    let failFoundry = false;
    const service = createPiSettingsService({
      projectEndpoint: FOUNDRY_PROJECT_ENDPOINT,
      agentName: 'jarvis-pi',
      getToken: async () => 'token-1',
      modelCatalogue: makeCatalogueService(armCatalogue()),
      fetch: async (input, init) => {
        if (failFoundry) return new Response('down', { status: 503 });
        return fetchImpl(input, init);
      },
      sleep: async () => {},
    });

    let emitted = 0;
    // Unrelated agent activation does nothing.
    await handlePiFoundryActivation(
      service,
      'jarvis-pi',
      { agent: 'other-agent', model: 'gpt-6-luna', reasoningEffort: 'low', version: '2' },
      () => { emitted += 1; },
    );
    expect(emitted).toBe(0);

    // Partial callback (missing reasoningEffort) syncs from Foundry and emits settings_changed.
    await handlePiFoundryActivation(
      service,
      'jarvis-pi',
      { agent: 'jarvis-pi', model: 'pi-luna-alias', version: '7' },
      () => { emitted += 1; },
    );
    expect(emitted).toBe(1);
    expect(service.activeSelection()).toEqual({
      model: 'pi-luna-alias',
      underlyingModel: 'gpt-6-luna',
      effort: 'high',
      version: '7',
    });

    // Full callback for already-known deployment updates cache directly without extra sync and still emits settings_changed.
    await handlePiFoundryActivation(
      service,
      'jarvis-pi',
      { agent: 'jarvis-pi', model: 'gpt-6.1-terra', reasoningEffort: 'medium', version: '8' },
      () => { emitted += 1; },
    );
    expect(emitted).toBe(2);
    expect(service.activeSelection()).toEqual({
      model: 'gpt-6.1-terra',
      underlyingModel: 'gpt-6.1-terra',
      effort: 'medium',
      version: '8',
    });

    // Partial callback when Foundry resync fails MUST NOT reuse stale effort/pricing as synced: clears verified pricing and emits settings_changed.
    failFoundry = true;
    await handlePiFoundryActivation(
      service,
      'jarvis-pi',
      { agent: 'jarvis-pi', model: 'pi-luna-alias', version: '9' },
      () => { emitted += 1; },
    );
    expect(emitted).toBe(3);
    expect(service.activeSelection()).toEqual({
      model: 'pi-luna-alias',
      underlyingModel: null,
      effort: PI_REASONING_EFFORT,
      version: null,
    });
  });
});

describe('HTTP /settings/pi contract, auth, fresh catalogue, and wire compatibility', () => {
  it('serves owner-only GET and PATCH /settings/pi with Cache-Control: no-store, honors wantsFreshModelCatalogue, and keeps GET/PATCH /settings wire-compatible', async () => {
    const ownerObjectId = 'owner-oid-1';
    const { fetchImpl } = createFakeFoundry({ pinnedVersion: '4' });
    const freshCalls: boolean[] = [];
    const catalogue = makeCatalogueService(async (options) => {
      freshCalls.push(Boolean(options?.fresh));
      return armCatalogue();
    });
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

    // Owner GET returns exact top-level contract with Cache-Control: no-store and fresh: false by default.
    const getRes = await app.inject({ method: 'GET', url: '/settings/pi', headers: { 'x-test-oid': ownerObjectId } });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.headers['cache-control']).toBe('no-store');
    expect(freshCalls).toEqual([false]);
    const initial = getRes.json();
    expect(isPiSettings(initial)).toBe(true);
    expect(initial).toEqual({
      model: 'gpt-6.1-terra',
      reasoningEffort: 'low',
      version: '4',
      models: ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol', 'pi-luna-alias'],
      reasoningEffortsByModel: {
        'gpt-6-luna': ['low', 'medium', 'high'],
        'gpt-6.1-terra': ['none', 'low', 'medium', 'high', 'xhigh'],
        'gpt-6.2-sol': ['low', 'medium', 'high'],
        'pi-luna-alias': ['low', 'medium', 'high'],
      },
    });

    // GET /settings/pi?fresh=1 and Cache-Control: no-cache propagate fresh: true to modelCatalogue.read.
    const refreshQuery = await app.inject({ method: 'GET', url: '/settings/pi?fresh=1', headers: { 'x-test-oid': ownerObjectId } });
    expect(refreshQuery.statusCode).toBe(200);
    const refreshHeader = await app.inject({
      method: 'GET',
      url: '/settings/pi',
      headers: { 'x-test-oid': ownerObjectId, 'cache-control': 'no-cache' },
    });
    expect(refreshHeader.statusCode).toBe(200);
    expect(freshCalls).toEqual([false, true, true]);

    // Strict input contract validation.
    expect(isPiSettingsUpdate({ model: 'gpt-6-luna', reasoningEffort: 'medium', expectedVersion: '4' })).toBe(true);
    expect(isPiSettingsUpdate({ model: 'gpt-6-luna', reasoningEffort: 'medium' })).toBe(false);
    const badPatch = await app.inject({
      method: 'PATCH',
      url: '/settings/pi',
      headers: { 'x-test-oid': ownerObjectId },
      payload: { model: 'gpt-6-luna', reasoningEffort: 'medium', expectedVersion: '4', extra: true },
    });
    expect(badPatch.statusCode).toBe(400);
    expect(badPatch.headers['cache-control']).toBe('no-store');

    // Valid owner PATCH switches model/effort, returns updated serving version with no-store.
    const patchRes = await app.inject({
      method: 'PATCH',
      url: '/settings/pi',
      headers: { 'x-test-oid': ownerObjectId },
      payload: { model: 'gpt-6-luna', reasoningEffort: 'medium', expectedVersion: '4' },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.headers['cache-control']).toBe('no-store');
    expect(patchRes.json()).toMatchObject({
      model: 'gpt-6-luna',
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

  it('refuses a version read before a route switch or rollback, even when the serving agent version did not change', async () => {
    const ownerObjectId = 'owner-oid-1';
    const { fetchImpl, state } = createFakeFoundry({ pinnedVersion: '4' });
    const catalogue = makeCatalogueService(armCatalogue());
    let route: string | undefined;
    const app = Fastify();
    app.decorate('ownerObjectId', ownerObjectId);
    app.decorate('modelCatalogue', catalogue);
    app.decorate('settingsStore', { ...createMemorySettingsStore(), readInternal: async (key: string) => key === BRAIN_ROUTE_KEY ? route : undefined });
    app.decorate('piSettings', createPiSettingsService({
      projectEndpoint: FOUNDRY_PROJECT_ENDPOINT, agentName: 'jarvis-pi', getToken: async () => 'token-1',
      modelCatalogue: catalogue, fetch: fetchImpl, sleep: async () => {},
    }));
    app.addHook('preHandler', async (req) => { req.principal = { objectId: ownerObjectId, name: 'Test', issuer: 'test', scopes: [] }; });
    registerSettingsRoutes(app);
    const read = async () => (await app.inject({ method: 'GET', url: '/settings/pi' })).json() as { version: string };
    const save = async (expectedVersion: string) => app.inject({
      method: 'PATCH', url: '/settings/pi', payload: { model: 'gpt-6-luna', reasoningEffort: 'medium', expectedVersion },
    });

    const before = await read();
    expect(before.version).toBe('4');
    // A switch to direct and its rollback: the route is legacy again, at a newer epoch.
    route = JSON.stringify({ route: 'legacy', epoch: 2 });
    expect((await save(before.version)).statusCode).toBe(409);
    expect(state.requests.filter((request) => request.method !== 'GET')).toHaveLength(0);

    const after = await read();
    expect(after.version).toBe('4.e2');
    expect(isPiSettings(after)).toBe(true);
    const saved = await save(after.version);
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ model: 'gpt-6-luna', version: '5.e2' });

    route = 'not a route';
    expect((await save('5.e2')).statusCode).toBe(503);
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

  it('delivers scoped settings_changed events over real /now/events SSE for both PI settings updates and manage_foundry_agent activations with no sensitive data', async () => {
    const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
    const app = buildApp(config, undefined, {
      modules: [coreModule],
      auth: async () => ({
        objectId: config.auth.ownerObjectId,
        tenantId: config.auth.tenantId,
        displayName: 'Owner',
      }),
    });
    const { fetchImpl } = createFakeFoundry({ pinnedVersion: '4' });
    const piSettings = createPiSettingsService({
      projectEndpoint: FOUNDRY_PROJECT_ENDPOINT,
      agentName: 'jarvis-pi',
      getToken: async () => 'secret-bearer-token-xyz',
      modelCatalogue: makeCatalogueService(armCatalogue()),
      fetch: fetchImpl,
      sleep: async () => {},
      onChanged: () => {
        app.nowEventHub.publish({ type: 'settings_changed', scope: 'models' });
      },
    });
    app.piSettings = piSettings;

    const ac = new AbortController();
    const frames: Array<{ event: string; data: string }> = [];
    let readLoop: Promise<void> = Promise.resolve();
    try {
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const response = await fetch(`${address}/now/events`, {
        headers: { authorization: 'Bearer owner.test.token' },
        signal: ac.signal,
      });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      readLoop = (async () => {
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            for (;;) {
              const split = buffer.indexOf('\n\n');
              if (split === -1) break;
              const raw = buffer.slice(0, split);
              buffer = buffer.slice(split + 2);
              const eventLine = raw.split('\n').find((line) => line.startsWith('event: '));
              const dataLine = raw.split('\n').find((line) => line.startsWith('data: '));
              if (eventLine && dataLine) {
                frames.push({ event: eventLine.slice(7), data: dataLine.slice(6) });
              }
            }
          }
        } catch {
          // Closed via AbortController.
        }
      })();
      const waitForFrames = async (count: number) => {
        const deadline = Date.now() + 2_000;
        while (frames.length < count) {
          if (Date.now() > deadline) {
            throw new Error(`Timed out waiting for ${count} SSE frames (got ${frames.length})`);
          }
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
      };

      await waitForFrames(1);
      expect(frames[0]?.event).toBe('workspace-ready');

      // Unscoped settings_changed is dropped by /now/events; refresh proves stream ordering.
      app.nowEventHub.publish({ type: 'settings_changed' });
      app.nowEventHub.publish({ type: 'refresh' });
      await waitForFrames(2);
      expect(frames[1]).toEqual({ event: 'now', data: '{}' });

      // 1) PATCH /settings/pi triggers piSettings.onChanged -> scoped SSE frame.
      const patchRes = await app.inject({
        method: 'PATCH',
        url: '/settings/pi',
        headers: { authorization: 'Bearer owner.test.token' },
        payload: { model: 'gpt-6-luna', reasoningEffort: 'high', expectedVersion: '4' },
      });
      expect(patchRes.statusCode).toBe(200);
      await waitForFrames(3);
      expect(frames[2]).toEqual({ event: 'settings_changed', data: '{}' });

      // 2) handlePiFoundryActivation triggers scoped SSE frame.
      await handlePiFoundryActivation(
        piSettings,
        'jarvis-pi',
        { agent: 'jarvis-pi', model: 'pi-luna-alias', version: '5' },
        () => app.nowEventHub.publish({ type: 'settings_changed', scope: 'models' }),
      );
      await waitForFrames(4);
      expect(frames[3]).toEqual({ event: 'settings_changed', data: '{}' });

      const serialized = JSON.stringify(frames.slice(1));
      expect(serialized).not.toMatch(/secret|bearer|token|gpt-6|pi-luna|jarvis-pi/iu);
    } finally {
      ac.abort();
      await readLoop;
      await app.close();
    }
  });
});

describe('PI keeps a model of its own apart from Chat', () => {
  const owner = 'owner-oid-1';
  const background = '/settings/pi/background';

  function routedStore() {
    const values = new Map<string, string>();
    let route: string | undefined;
    return {
      values,
      switchTo(next: 'legacy' | 'direct', epoch: number) { route = JSON.stringify({ route: next, epoch }); },
      store: {
        ...createMemorySettingsStore(),
        readInternal: async (key: string) => key === BRAIN_ROUTE_KEY ? route : values.get(key),
        compareAndWriteInternal: async (key: string, expected: string | undefined, value: string,
          guards: readonly { readonly key: string; readonly expected: string | undefined }[] = []) => {
          const stored = (name: string) => name === BRAIN_ROUTE_KEY ? route : values.get(name);
          if (stored(key) !== expected || guards.some((guard) => stored(guard.key) !== guard.expected)) {
            return { ok: false as const, current: stored(key) };
          }
          values.set(key, value);
          return { ok: true as const };
        },
      } satisfies SettingsStore,
    };
  }

  function serve(settings: ReturnType<typeof routedStore>, foundry = createFakeFoundry({ pinnedVersion: '4' }),
    catalogue = makeCatalogueService(armCatalogue()), controls?: PiBackgroundSettingsService | null) {
    const own = controls === undefined
      ? createPiBackgroundSettings({ settingsStore: settings.store, modelCatalogue: catalogue }) : controls;
    const app = Fastify();
    app.decorate('ownerObjectId', owner);
    app.decorate('modelCatalogue', catalogue);
    app.decorate('settingsStore', settings.store);
    app.decorate('piSettings', createPiSettingsService({
      projectEndpoint: FOUNDRY_PROJECT_ENDPOINT, agentName: 'jarvis-pi', getToken: async () => 'token-1',
      modelCatalogue: catalogue, fetch: foundry.fetchImpl, sleep: async () => {},
    }));
    app.decorate('piBackgroundSettings', own);
    app.addHook('preHandler', async (req) => {
      const oid = req.headers['x-test-oid'];
      req.principal = { objectId: typeof oid === 'string' ? oid : owner, name: 'Test', issuer: 'test', scopes: [] };
    });
    registerSettingsRoutes(app);
    const get = async (url: string) => (await app.inject({ method: 'GET', url })).json();
    const patch = (url: string, model: string, reasoningEffort: string, expectedVersion: string) =>
      app.inject({ method: 'PATCH', url, payload: { model, reasoningEffort, expectedVersion } });
    return { app, own: own!, get, patch };
  }

  it('changes the serving assignment through both Chat tools without overwriting Advanced or background PI', async () => {
    const settings = routedStore();
    settings.switchTo('direct', 1);
    const { app, get } = serve(settings);
    app.decorate('ownerInteractions', createOwnerInteractionsFake(owner));
    const request = { server: app, principal: { objectId: owner } } as unknown as import('fastify').FastifyRequest;
    const signal = new AbortController().signal;
    try {
      const current = await get('/settings/pi');
      expect(await setJarvisModelTool.execute({ model: 'gpt-6-luna' }, request, signal)).toMatchObject({
        model: 'gpt-6-luna', reasoning: current.reasoningEffort,
      });
      const result = await updateSettingsTool.execute({ settings: { roles: { chat: { reasoningEffort: 'medium' } } } }, request, signal);
      expect(result).toMatchObject({ settings: { jarvis: { model: 'gpt-6-luna', reasoning: 'medium' } } });
      expect(await get('/settings/pi')).toMatchObject({ model: 'gpt-6-luna', reasoningEffort: 'medium' });
      expect(await getSettingsTool.execute({ area: 'roles' }, request, signal)).toMatchObject({
        settings: { roles: { chat: { model: 'gpt-6-luna', reasoningEffort: 'medium' } } },
      });
      expect((await get(background)).model).toBeNull();
      expect(settings.values.size).toBe(0);
      expect(await settings.store.read()).toEqual(new Map());
    } finally { await app.close(); }
  });

  it('saves Chat reasoning and calendar alerts once without writing the legacy model', async () => {
    const settings = routedStore();
    Object.assign(settings.store, createSettingsFake());
    const { app, get } = serve(settings);
    const hub = createEventHub<NowFeedUpdate>();
    app.decorate('nowEventHub', hub);
    const publish = vi.spyOn(hub, 'publish');
    const interactions = createOwnerInteractionsFake(owner);
    app.decorate('ownerInteractions', interactions);
    const request = { server: app, principal: { objectId: owner } } as unknown as import('fastify').FastifyRequest;
    const run = vi.spyOn(interactions, 'runRequested');
    const write = vi.spyOn(settings.store, 'write');
    const update = vi.spyOn(app.piSettings!, 'update');
    try {
      const result = await updateSettingsTool.execute({ settings: { jarvis: { reasoning: 'medium' }, calendar: { eventAlerts: true } } },
        request, new AbortController().signal);
      expect(result).toMatchObject({ settings: {
        jarvis: { reasoning: 'medium' }, roles: { chat: { reasoningEffort: 'medium' } }, calendar: { eventAlerts: true },
      } });
      expect(await get('/settings/pi')).toMatchObject({ reasoningEffort: 'medium' });
      expect(run).toHaveBeenCalledTimes(1);
      expect(publish).toHaveBeenCalledWith({ type: 'settings_changed' });
      expect(update).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledTimes(1);
      expect(write.mock.calls[0]?.[0]).toEqual({ calendar: { eventAlerts: true } });
      expect(await settings.store.read()).toMatchObject({ 'calendar.event_alerts': 'true' });
    } finally { await app.close(); }
  });

  it.each([
    ['before commit', 'Different now: calendar.eventAlerts. Matches now: Chat model, Chat reasoning'],
    ['lost receipt', 'Matches now: Chat model, Chat reasoning, calendar.eventAlerts'],
    ['read unavailable', 'Unverified: calendar.eventAlerts. Matches now: Chat model, Chat reasoning'],
  ])('reads back each field after a settings failure without replay (%s)', async (mode, expected) => {
    const settings = routedStore();
    const store = createSettingsFake();
    Object.assign(settings.store, store);
    const { app, get } = serve(settings);
    app.decorate('ownerInteractions', createOwnerInteractionsFake(owner));
    const request = { server: app, principal: { objectId: owner } } as unknown as import('fastify').FastifyRequest;
    const update = vi.spyOn(app.piSettings!, 'update');
    const write = vi.spyOn(settings.store, 'write').mockImplementationOnce(async patch => {
      if (mode === 'lost receipt') await store.write(patch);
      if (mode === 'read unavailable') vi.spyOn(settings.store, 'read').mockRejectedValueOnce(new Error('offline'));
      throw new Error('private storage detail');
    });
    try {
      const result = updateSettingsTool.execute({ settings: {
        roles: { chat: { model: 'gpt-6-luna', reasoningEffort: 'medium' } }, calendar: { eventAlerts: true },
      } }, request, new AbortController().signal);
      await expect(result).rejects.toMatchObject({
        outcomeUnknown: true,
        message: expect.stringContaining(expected),
      });
      expect(await get('/settings/pi')).toMatchObject({ model: 'gpt-6-luna', reasoningEffort: 'medium' });
      expect(update).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledTimes(1);
    } finally { await app.close(); }
  });

  it('refuses invalid mixed settings, stale versions and wakes, and never retries an unverified write', async () => {
    const settings = routedStore();
    const { app, get } = serve(settings);
    app.decorate('ownerInteractions', createOwnerInteractionsFake(owner));
    const request = { server: app, principal: { objectId: owner } } as unknown as import('fastify').FastifyRequest;
    const signal = new AbortController().signal;
    try {
      const current = await get('/settings/pi');
      const update = vi.spyOn(app.piSettings!, 'update');
      await expect(updateSettingsTool.execute({ settings: { jarvis: { reasoning: 'medium' }, calendar: { eventAlerts: 'yes' } } },
        request, signal)).rejects.toThrow();
      await expect(updateSettingsTool.execute({ settings: { roles: { chat: { model: 'not-offered' } }, calendar: { eventAlerts: true } } },
        request, signal)).rejects.toThrow('offered');
      request.jarvisPi = 'wake';
      await expect(setJarvisModelTool.execute({ reasoning: 'medium' }, request, signal)).rejects.toThrow('owner');
      delete request.jarvisPi;
      expect(update).not.toHaveBeenCalled();
      update.mockRejectedValueOnce(new PiSettingsError(409, 'conflict', 'Serving assignment changed.'));
      const write = vi.spyOn(settings.store, 'write');
      await expect(updateSettingsTool.execute({ settings: { jarvis: { reasoning: 'medium' }, calendar: { eventAlerts: true } } },
        request, signal)).rejects.toThrow('Serving assignment changed');
      expect(write).not.toHaveBeenCalled();
      update.mockResolvedValueOnce(current);
      await expect(setJarvisModelTool.execute({ reasoning: 'medium' }, request, signal)).rejects.toMatchObject({ outcomeUnknown: true });
      expect(update).toHaveBeenCalledTimes(2);
      expect(await settings.store.read()).toEqual(new Map());
    } finally { await app.close(); }
  });

  it.each([false, true])('keeps a verified new assignment when an earlier background read finishes late (failure %s)', async fail => {
    const settings = routedStore();
    settings.switchTo('direct', 1);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let started!: () => void;
    const pending = new Promise<void>(resolve => { started = resolve; });
    let delay = false;
    const catalogue = makeCatalogueService(async () => {
      if (delay) {
        delay = false;
        started();
        await gate;
        if (fail) throw new Error('Earlier read failed');
      }
      return armCatalogue();
    });
    const { app, get, own, patch } = serve(settings, undefined, catalogue);
    try {
      const first = (await patch(background, 'gpt-6-luna', 'low', (await get(background)).version)).json();
      delay = true;
      const previous = own.refresh();
      await pending;
      const next = await patch(background, 'gpt-6.1-terra', 'high', first.version);
      release();
      await previous;
      expect(next.statusCode).toBe(200);
      expect(own.selection()).toMatchObject({ model: 'gpt-6.1-terra', effort: 'high' });
    } finally { release(); await app.close(); }
  });

  it('offers PI no model of its own while the current route serves, and writes nothing', async () => {
    const settings = routedStore();
    const { app, get, patch } = serve(settings);
    expect(await get(background)).toEqual({ available: false });
    expect((await patch(background, 'gpt-6-luna', 'low', 'x')).statusCode).toBe(409);
    expect((await app.inject({ method: 'GET', url: background, headers: { 'x-test-oid': 'someone-else' } })).statusCode).toBe(403);
    expect(settings.values.size).toBe(0);
    await app.close();
  });

  it('keeps each role on its own model through changes to either one and a restart', async () => {
    const settings = routedStore();
    settings.switchTo('direct', 1);
    const foundry = createFakeFoundry({ pinnedVersion: '4' });
    let api = serve(settings, foundry);

    const empty = await api.get(background);
    expect(isPiBackgroundSettings(empty)).toBe(true);
    expect(empty).toMatchObject({ available: true, model: null, health: { status: 'degraded', reason: 'no_model' } });
    // Only deployments with a verified price can run PI.
    expect(empty.models).toEqual(['gpt-6-luna', 'gpt-6.1-terra', 'pi-luna-alias']);
    expect(api.own.selection()).toBeUndefined();
    expect((await api.patch(background, 'gpt-6.2-sol', 'low', empty.version)).statusCode).toBe(400);

    const saved = await api.patch(background, 'gpt-6-luna', 'medium', empty.version);
    expect(saved.statusCode).toBe(200);
    expect(await api.get('/settings/pi')).toMatchObject({ model: 'gpt-6.1-terra', reasoningEffort: 'low', version: '4.e1' });
    expect(api.own.selection()).toEqual({ model: 'gpt-6-luna', underlyingModel: 'gpt-6-luna', effort: 'medium' });
    expect(foundry.state.requests.filter((request) => request.method !== 'GET')).toHaveLength(0);

    const chat = await api.get('/settings/pi');
    expect((await api.patch('/settings/pi', 'gpt-6.2-sol', 'high', chat.version)).statusCode).toBe(200);
    expect(await api.get(background)).toMatchObject({ model: 'gpt-6-luna', reasoningEffort: 'medium', version: saved.json().version });

    // A restart reads both back from where each is stored, never from the other.
    await api.app.close();
    api = serve(settings, foundry);
    expect(api.own.selection()).toBeUndefined();
    expect(await api.own.refresh()).toMatchObject({ model: 'gpt-6-luna', effort: 'medium' });
    expect(await api.get('/settings/pi')).toMatchObject({ model: 'gpt-6.2-sol', reasoningEffort: 'high' });

    const before = await api.get(background);
    expect((await api.patch(background, 'gpt-6.1-terra', 'high', before.version)).statusCode).toBe(200);
    expect(await api.get('/settings/pi')).toMatchObject({ model: 'gpt-6.2-sol', reasoningEffort: 'high' });
    expect(api.own.selection()).toMatchObject({ model: 'gpt-6.1-terra' });
    await api.app.close();
  });

  it('refuses a version read before a switch or rollback, or before another device saved', async () => {
    const settings = routedStore();
    settings.switchTo('direct', 1);
    const { app, get, patch } = serve(settings);
    const saved = (await patch(background, 'gpt-6-luna', 'low', (await get(background)).version)).json();
    // Rolled back and switched again: the saved model is unchanged, the epoch is not.
    settings.switchTo('legacy', 2);
    expect((await patch(background, 'gpt-6.1-terra', 'low', saved.version)).statusCode).toBe(409);
    settings.switchTo('direct', 3);
    expect((await patch(background, 'gpt-6.1-terra', 'low', saved.version)).statusCode).toBe(409);
    const current = await get(background);
    expect(current.model).toBe('gpt-6-luna');
    expect((await patch(background, 'gpt-6.1-terra', 'low', current.version)).statusCode).toBe(200);
    expect((await patch(background, 'pi-luna-alias', 'low', current.version)).statusCode).toBe(409);
    await app.close();
  });

  it('saves nothing when the route moves on while the live catalogue is read', async () => {
    const settings = routedStore();
    settings.switchTo('direct', 1);
    const catalogue = makeCatalogueService(async (options) => {
      if (options?.fresh) settings.switchTo('direct', 2);
      return armCatalogue();
    });
    const { app, get, patch } = serve(settings, undefined, catalogue);
    const { version } = await get(background);
    expect((await patch(background, 'gpt-6-luna', 'low', version)).statusCode).toBe(409);
    expect(settings.values.size).toBe(0);
    await app.close();
  });

  it('enables no controls for a stored direct route in a build that runs no direct worker', async () => {
    const settings = routedStore();
    settings.switchTo('direct', 1);
    const catalogue = makeCatalogueService(armCatalogue());
    const composed = composePiBrain({
      supported: ['legacy'], settingsStore: settings.store, modelCatalogue: catalogue, projectEndpoint: FOUNDRY_PROJECT_ENDPOINT,
      getToken: async () => 'token-1', piSettings: { readServingInstructions: vi.fn() },
    });
    const { app, get, patch } = serve(settings, undefined, catalogue, composed.background ?? null);
    expect(await get(background)).toEqual({ error: 'PI settings are unavailable.' });
    expect((await patch(background, 'gpt-6-luna', 'low', 'x.e1')).statusCode).toBe(503);
    expect(settings.values.size).toBe(0);
    await app.close();
  });
});

describe('PiGateway active selection, alias billing, turn-start snapshot, and unverified pricing guard', () => {
  const makeActivations = (registry: ReturnType<typeof createPiTurnRegistry>): PiActivationService => ({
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
  });

  const sseFrame = (event: Record<string, unknown>) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`;

  it('bills deployment aliases using underlying ARM model, snapshots selection at turn start across mid-turn switches, and makes zero per-turn ARM/Foundry calls', async () => {
    const { state, fetchImpl: foundryFetch } = createFakeFoundry({ pinnedVersion: '4' });
    const piSettings = createPiSettingsService({
      projectEndpoint: FOUNDRY_PROJECT_ENDPOINT,
      agentName: 'jarvis-pi',
      getToken: async () => 'token-1',
      modelCatalogue: makeCatalogueService(armCatalogue()),
      fetch: foundryFetch,
      sleep: async () => {},
    });

    await piSettings.update({ model: 'pi-luna-alias', reasoningEffort: 'high', expectedVersion: '4' });
    const foundryRequestsAfterSwitch = state.requests.length;

    let currentSelection = piSettings.activeSelection();
    const recorded: Array<{ model: string; inputTokens: number; outputTokens: number }> = [];
    const logs: Array<[string, Record<string, unknown>]> = [];
    const store = createMemoryPiStore(() => new Date('2026-11-15T16:00:00Z'));
    const registry = createPiTurnRegistry();
    const owner = '11111111-1111-4111-8111-111111111111';

    const sse = [
      sseFrame({ type: 'response.output_text.delta', delta: 'Hello' }),
      sseFrame({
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
      activations: makeActivations(registry),
      getToken: async () => 'token-1',
      context: async () => 'CONTEXT',
      activeSelection: () => currentSelection,
      fetcher: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/conversations')) {
          return new Response(JSON.stringify({ id: 'conv-1' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        // Simulate owner switching PI to gpt-6.1-terra while this response is already in flight.
        currentSelection = { model: 'gpt-6.1-terra', underlyingModel: 'gpt-6.1-terra', effort: 'low', version: '6' };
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

    expect(gateway.activeModel?.()).toBe('pi-luna-alias');
    expect(gateway.activePricingModel?.()).toBe('gpt-6-luna');
    const status = await gateway.status(new AbortController().signal);
    expect(status).toMatchObject({ agent: { model: 'pi-luna-alias', effort: 'high' } });

    const chunks = [];
    for await (const chunk of gateway.stream(
      { messageId: 'msg-1', sessionId: 'sess-1', text: 'hi' },
      'Bearer x',
      new AbortController().signal,
    )) {
      chunks.push(chunk);
    }

    expect(chunks).toEqual(['Hello']);
    // Usage store bills the snapshotted start-of-turn underlying ARM model ('gpt-6-luna'), not the mid-turn switched Terra.
    expect(recorded).toEqual([{ model: 'gpt-6-luna', inputTokens: 1000, outputTokens: 200 }]);
    expect(store.turns).toHaveLength(1);
    expect(store.turns[0]?.costDkk).toBeCloseTo(
      piCostDkk({ inputTokens: 1000, cachedTokens: 0, outputTokens: 200 }, 'gpt-6-luna'),
      8,
    );
    const turnLogs = logs.filter(([event]) => event === 'pi.turn').map(([, fields]) => fields);
    expect(turnLogs.some((l) => l.configuredModel === 'pi-luna-alias' && l.configuredEffort === 'high')).toBe(true);
    // Zero extra Foundry admin or ARM calls during the turn.
    expect(state.requests.length).toBe(foundryRequestsAfterSwitch);
  });

  it('keeps interactive Chat and Voice available when pricing is unverified, meters actual tokens honestly without Terra fallback, enforces conservative cap reserve, and still blocks autonomous warm turns', async () => {
    const store = createMemoryPiStore(() => new Date('2026-11-15T16:00:00Z'));
    const registry = createPiTurnRegistry();
    const owner = '11111111-1111-4111-8111-111111111111';
    const recordedUsage: Array<{ model: string; inputTokens: number; outputTokens: number; pricingUnverified?: boolean }> = [];
    const logs: Array<[string, Record<string, unknown>]> = [];
    let fetchCalls = 0;

    // Seed one verified turn (1.25 DKK) so we prove known verified spend is preserved separately from unverified turns.
    await store.recordTurn({
      kind: 'chat',
      messageId: 'seed-verified',
      model: 'gpt-6-luna',
      inputTokens: 1000,
      cachedTokens: 0,
      outputTokens: 200,
      costDkk: 1.25,
      costStatus: 'verified',
      firstTextMs: 50,
      totalMs: 100,
      outcome: 'ok',
    }, new AbortController().signal);

    // 100k input + 10k output tokens -> conservative reserve (~0.99 DKK) + 1.25 DKK verified > 2 DKK cap!
    const largeUsageSse = [
      sseFrame({ type: 'response.output_text.delta', delta: 'Still here' }),
      sseFrame({
        type: 'response.completed',
        response: {
          status: 'completed',
          usage: { input_tokens: 100_000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10_000 },
        },
      }),
    ].join('');

    const gateway = createPiGateway({
      projectEndpoint: FOUNDRY_PROJECT_ENDPOINT,
      agentName: 'jarvis-pi',
      owner,
      monthlyCapDkk: 2,
      timeZone: 'Europe/Copenhagen',
      store,
      registry,
      activations: makeActivations(registry),
      getToken: async () => 'token-1',
      context: async () => 'CONTEXT',
      // Active deployment alias name intentionally matches a priced model, while underlyingModel is null (unresolved alias).
      activeSelection: () => ({ model: 'gpt-6-luna', underlyingModel: null, effort: 'medium', version: '4' }),
      fetcher: async (input) => {
        fetchCalls += 1;
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/conversations')) {
          return new Response(JSON.stringify({ id: 'conv-1' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(largeUsageSse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      },
      recordUsage: async (entry) => {
        recordedUsage.push({
          model: entry.model,
          inputTokens: entry.inputTokens,
          outputTokens: entry.outputTokens,
          pricingUnverified: entry.pricingUnverified,
        });
      },
      log: (event, fields) => { logs.push([event, fields]); },
      now: () => new Date('2026-11-15T16:00:00Z'),
      streamRetryDelayMs: 0,
    });

    expect(gateway.activePricingModel?.()).toBeNull();

    // Autonomous warm-up MUST still skip unpriced background spend.
    const warm = await gateway.warm(new AbortController().signal);
    expect(warm).toMatchObject({ state: 'cold', alreadyWarm: false, skipped: 'unverified_pricing' });
    expect(fetchCalls).toBe(0);

    // Interactive Chat/Voice stream MUST succeed with zero extra ARM/metadata calls.
    const chunks: unknown[] = [];
    for await (const chunk of gateway.stream(
      { messageId: 'msg-unverified', sessionId: 'sess-1', text: 'hello', channel: 'voice' },
      'Bearer x',
      new AbortController().signal,
    )) {
      chunks.push(chunk);
    }
    expect(chunks).toEqual(['Still here']);
    // Only conversation creation + single response stream (zero extra metadata lookups).
    expect(fetchCalls).toBe(2);

    // Actual tokens recorded with explicit pricingUnverified: true so usage store never bills deployment name as verified/estimated.
    expect(recordedUsage).toEqual([{
      model: 'gpt-6-luna',
      inputTokens: 100_000,
      outputTokens: 10_000,
      pricingUnverified: true,
    }]);

    // PI turn log marks costStatus: 'unverified' and never emits a fake costDkk: 0 or Terra cost.
    const turnLog = logs.find(([event]) => event === 'pi.turn')?.[1];
    expect(turnLog).toMatchObject({
      channel: 'voice',
      outcome: 'ok',
      costStatus: 'unverified',
      inputTokens: 100_000,
      outputTokens: 10_000,
    });
    expect(turnLog?.costDkk).toBeUndefined();

    // Status preserves known verified spend (1.25 DKK) separately from conservative reserve, marks unverified explicitly.
    const status = await gateway.status(new AbortController().signal);
    expect(status.agent).toMatchObject({ model: 'gpt-6-luna', effort: 'medium', pricingStatus: 'unverified' });
    expect(status.month.spentDkk).toBe(1.25);
    expect(status.month.costStatus).toBe('unverified');
    expect(status.month.unverifiedTurns).toBe(1);
    expect(status.month.conservativeCapReserveDkk).toBeGreaterThan(0.75);
    expect(status.month.remainingDkk).toBe(0);
    expect(status.lastTurn).toMatchObject({
      costDkk: null,
      costStatus: 'unverified',
      inputTokens: 100_000,
      outputTokens: 10_000,
    });

    // Separate conservative cap reserve protects the monthly cap against subsequent runaway spend.
    const nextTurn = async () => {
      for await (const chunk of gateway.stream(
        { messageId: 'msg-capped', sessionId: 'sess-1', text: 'another' },
        'Bearer x',
        new AbortController().signal,
      )) {
        expect(chunk).toBeUndefined();
      }
    };
    await expect(nextTurn()).rejects.toMatchObject({ code: 'pi_budget_exhausted' });
    expect(fetchCalls).toBe(2);
  });
});
