import { isNowSseEvent } from '@jarvis/contracts';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { coreModule } from './index.js';
import {
  armApiVersion,
  createArmModelCatalogueReader,
  isSafeArmUrl,
} from './model-catalog.js';
import {
  createArmModelDeploymentClient,
  createModelDeploymentWorkflow,
  manageModelDeploymentTool,
  ModelDeploymentError,
  registerModelDeploymentRoutes,
} from './model-deployments.js';
import { registerSettingsRoutes } from './settings.js';
import type { FastifyRequest } from 'fastify';

const resourceId =
  '/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/rg-jarvis/providers/Microsoft.CognitiveServices/accounts/jarvis-foundry';
const ownerObjectId = '00000000-0000-0000-0000-000000000001';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

interface FakeArmDeployment {
  name: string;
  etag: string;
  tags?: Record<string, string>;
  sku: {
    name: string;
    capacity: number;
    tier?: string;
    size?: string;
    family?: string;
    [key: string]: unknown;
  };
  properties: {
    provisioningState: string;
    model: {
      format: string;
      name: string;
      version: string;
      publisher?: string;
      source?: string;
      sourceAccount?: string;
      [key: string]: unknown;
    };
    versionUpgradeOption?: string;
    raiPolicyName?: string;
    dynamicThrottlingEnabled?: boolean;
    spilloverDeploymentName?: string;
    parentDeploymentName?: string;
    capacitySettings?: { designatedCapacity?: number; priority?: number; [key: string]: unknown };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface FakeArmState {
  region?: string;
  accountStatus?: number;
  modelsPages: unknown[][];
  nextLinkOverride?: string;
  deployments: FakeArmDeployment[];
  raiPolicies?: string[];
  raiStatus?: number;
  capacities?: unknown[];
  capacitiesStatus?: number;
  usages?: unknown[];
  usagesStatus?: number;
  asyncStatusSequence?: Array<{ status: string; error?: { message: string } }>;
  writeStatus?: number;
  writeAsyncUrl?: string;
  writeProvisioningSequence?: string[];
  dropPreservedOnWrite?: boolean;
  writes: Array<{ method: string; path: string; body?: unknown }>;
  reads: string[];
}

function createFakeArmFetcher(state: FakeArmState): typeof fetch {
  let asyncIndex = 0;
  let getDeploymentCalls = 0;

  return (async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl);
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = url.pathname;
    state.reads.push(`${method} ${path}${url.search}`);

    if (method === 'GET' && path === resourceId) {
      if (state.accountStatus && state.accountStatus !== 200) return jsonResponse({ error: 'denied' }, state.accountStatus);
      return jsonResponse({ id: resourceId, location: state.region ?? 'swedencentral' });
    }

    if (method === 'GET' && path === `${resourceId}/models`) {
      const pageParam = Number(url.searchParams.get('page') ?? '0');
      const items = state.modelsPages[pageParam] ?? [];
      const hasNext = pageParam + 1 < state.modelsPages.length;
      const nextLink = state.nextLinkOverride ??
        (hasNext
          ? `https://management.azure.com${resourceId}/models?api-version=${armApiVersion}&page=${pageParam + 1}`
          : undefined);
      return jsonResponse({ value: items, ...(nextLink ? { nextLink } : {}) });
    }

    if (method === 'GET' && path === `${resourceId}/raiPolicies`) {
      if (state.raiStatus && state.raiStatus !== 200) return jsonResponse({ error: 'forbidden' }, state.raiStatus);
      return jsonResponse({ value: (state.raiPolicies ?? []).map((name) => ({ name })) });
    }

    if (method === 'GET' && path.endsWith('/providers/Microsoft.CognitiveServices/modelCapacities')) {
      if (state.capacitiesStatus && state.capacitiesStatus !== 200) {
        return jsonResponse({ error: 'forbidden' }, state.capacitiesStatus);
      }
      const modelVersion = url.searchParams.get('modelVersion');
      const items = (state.capacities ?? []).filter((entry) => {
        const entryVersion = (entry as { properties?: { model?: { version?: string } } }).properties?.model?.version;
        return !modelVersion || !entryVersion || entryVersion === modelVersion;
      });
      return jsonResponse({ value: items });
    }

    if (method === 'GET' && /\/providers\/Microsoft\.CognitiveServices\/locations\/[^/]+\/usages$/u.test(path)) {
      if (state.usagesStatus && state.usagesStatus !== 200) {
        return jsonResponse({ error: 'forbidden' }, state.usagesStatus);
      }
      return jsonResponse({ value: state.usages ?? [] });
    }

    if (method === 'GET' && path.includes('/operationResults/')) {
      const entry = state.asyncStatusSequence?.[Math.min(asyncIndex, (state.asyncStatusSequence?.length ?? 1) - 1)]
        ?? { status: 'Succeeded' };
      asyncIndex += 1;
      return jsonResponse(entry);
    }

    if (method === 'GET' && path === `${resourceId}/deployments`) {
      return jsonResponse({ value: state.deployments });
    }

    if (method === 'GET' && path.startsWith(`${resourceId}/deployments/`)) {
      const name = decodeURIComponent(path.slice(`${resourceId}/deployments/`.length));
      const found = state.deployments.find((item) => item.name === name);
      if (!found) return jsonResponse({ error: { message: 'Not found' } }, 404);
      const overrideState = state.writeProvisioningSequence?.[getDeploymentCalls];
      getDeploymentCalls += 1;
      if (overrideState) {
        found.properties.provisioningState = overrideState;
        return jsonResponse(found);
      }
      return jsonResponse(found);
    }

    if ((method === 'PUT' || method === 'PATCH') && path.startsWith(`${resourceId}/deployments/`)) {
      const name = decodeURIComponent(path.slice(`${resourceId}/deployments/`.length));
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      state.writes.push({ method, path, body });
      const existing = state.deployments.find((item) => item.name === name);
      if (method === 'PATCH' && existing && body?.sku && typeof body.sku === 'object') {
        const sku = body.sku as FakeArmDeployment['sku'];
        existing.sku = { ...sku };
        existing.etag = `"etag-${state.writes.length}"`;
      } else if (method === 'PUT' && body) {
        const sku = body.sku as FakeArmDeployment['sku'];
        const props = body.properties as Record<string, unknown>;
        const rawTags = body.tags as Record<string, string> | undefined;
        const storedProperties: FakeArmDeployment['properties'] = state.dropPreservedOnWrite
          ? {
            provisioningState: state.writeProvisioningSequence?.[0] ?? 'Succeeded',
            model: props.model as FakeArmDeployment['properties']['model'],
            ...(props.versionUpgradeOption !== undefined ? { versionUpgradeOption: String(props.versionUpgradeOption) } : {}),
            ...(props.raiPolicyName !== undefined ? { raiPolicyName: String(props.raiPolicyName) } : {}),
          }
          : {
            ...props,
            provisioningState: state.writeProvisioningSequence?.[0] ?? 'Succeeded',
            model: props.model as FakeArmDeployment['properties']['model'],
          };
        const updated: FakeArmDeployment = {
          name,
          etag: `"etag-${state.writes.length}"`,
          ...(rawTags && !state.dropPreservedOnWrite ? { tags: { ...rawTags } } : {}),
          sku: state.dropPreservedOnWrite ? { name: sku.name, capacity: sku.capacity } : { ...sku },
          properties: storedProperties,
        };
        if (existing) {
          for (const key of Object.keys(existing)) delete existing[key];
          Object.assign(existing, updated);
        } else {
          state.deployments.push(updated);
        }
      }
      const headers: Record<string, string> = {};
      if (state.writeAsyncUrl) headers['azure-asyncoperation'] = state.writeAsyncUrl;
      return jsonResponse(
        { name, properties: { provisioningState: state.writeProvisioningSequence?.[0] ?? 'Succeeded' } },
        state.writeStatus ?? 200,
        headers,
      );
    }

    if (method === 'DELETE' && path.startsWith(`${resourceId}/deployments/`)) {
      const name = decodeURIComponent(path.slice(`${resourceId}/deployments/`.length));
      state.writes.push({ method, path });
      state.deployments = state.deployments.filter((item) => item.name !== name);
      const headers: Record<string, string> = {};
      if (state.writeAsyncUrl) headers['azure-asyncoperation'] = state.writeAsyncUrl;
      return jsonResponse({}, state.writeStatus ?? 200, headers);
    }

    return jsonResponse({ error: `Unhandled ${method} ${path}` }, 404);
  }) as typeof fetch;
}

function baseModels(): unknown[] {
  return [
    {
      format: 'OpenAI',
      name: 'gpt-6.1-terra',
      version: '2026-04-01',
      isDefaultVersion: true,
      lifecycleStatus: 'GenerallyAvailable',
      capabilities: { chatCompletion: 'true' },
      skus: [
        {
          name: 'GlobalStandard',
          usageName: 'OpenAI.GlobalStandard.gpt-6.1-terra',
          capacity: { minimum: 1, maximum: 500, step: 1, default: 25 },
        },
      ],
    },
    {
      format: 'OpenAI',
      name: 'gpt-6-luna',
      version: '2026-10-15',
      isDefaultVersion: true,
      lifecycleStatus: 'GenerallyAvailable',
      capabilities: { chatCompletion: 'true', vision: 'true' },
      skus: [
        {
          name: 'GlobalStandard',
          usageName: 'OpenAI.GlobalStandard.gpt-6-luna',
          capacity: { minimum: 1, maximum: 1000, step: 1, default: 50 },
        },
        {
          name: 'ProvisionedManaged',
          usageName: 'OpenAI.ProvisionedManaged.gpt-6-luna',
          capacity: { minimum: 10, maximum: 100, step: 10, default: 10 },
        },
      ],
    },
    {
      format: 'OpenAI',
      name: 'gpt-deprecated',
      version: '2025-01-01',
      isDefaultVersion: true,
      lifecycleStatus: 'Deprecated',
      capabilities: { chatCompletion: 'true' },
      skus: [{ name: 'GlobalStandard', capacity: { minimum: 1, maximum: 10, step: 1, default: 1 } }],
    },
    {
      format: 'OpenAI',
      name: 'unsupported-reranker',
      version: '1',
      isDefaultVersion: true,
      lifecycleStatus: 'GenerallyAvailable',
      capabilities: { rerank: 'true' },
      skus: [{ name: 'GlobalStandard', capacity: { minimum: 1, maximum: 10, step: 1, default: 1 } }],
    },
  ];
}

function buildSettingsStore(initial: Record<string, string> = {}) {
  return {
    read: async () => initial,
    write: async () => {},
  };
}

describe('ARM 2025-06-01 model discovery, safety and catalogue filtering', () => {
  it('validates ARM URLs strictly against management.azure.com and expected path prefix', () => {
    expect(isSafeArmUrl(`https://management.azure.com${resourceId}/models?api-version=${armApiVersion}`, `${resourceId}/models`))
      .toBe(true);
    expect(isSafeArmUrl('https://evil.example.com/subscriptions/1/models', resourceId)).toBe(false);
    expect(isSafeArmUrl(`http://management.azure.com${resourceId}/models`, resourceId)).toBe(false);
    expect(isSafeArmUrl(`https://management.azure.com:444${resourceId}/models`, resourceId)).toBe(false);
    expect(isSafeArmUrl(`https://management.azure.com${resourceId}/../other`, resourceId)).toBe(false);
    expect(isSafeArmUrl(`https://management.azure.com${resourceId}/models%2f..`, resourceId)).toBe(false);
    expect(isSafeArmUrl('https://management.azure.com/subscriptions/other/models', resourceId)).toBe(false);
  });

  it('paginates account models independent of deployed list and rejects hostile nextLink URLs', async () => {
    const state: FakeArmState = {
      region: 'swedencentral',
      modelsPages: [
        [baseModels()[0]!],
        [baseModels()[1]!, baseModels()[2]!, baseModels()[3]!],
      ],
      deployments: [],
      raiPolicies: ['Microsoft.DefaultV2', 'StrictFilter'],
      writes: [],
      reads: [],
    };
    const fetcher = createFakeArmFetcher(state);
    const client = createArmModelDeploymentClient({ resourceId, getToken: async () => 'token', fetcher });
    const catalogue = createArmModelCatalogueReader({ resourceId, getToken: async () => 'token', fetcher });
    const workflow = createModelDeploymentWorkflow({
      catalogue,
      settings: buildSettingsStore(),
      client,
      confirm: async (_k, _s, action) => action(),
      sleep: async () => {},
    });

    const options = await workflow.readDeploymentOptions();
    expect(options.schemaVersion).toBe(1);
    expect(options.region).toBe('swedencentral');
    expect(options.contentFilters).toEqual(['Microsoft.DefaultV2', 'StrictFilter']);
    expect(options.deployments).toEqual([]);
    expect(options.models.map((m) => `${m.model}@${m.version}`)).toEqual([
      'gpt-6-luna@2026-10-15',
      'gpt-6.1-terra@2026-04-01',
    ]);
    expect(state.reads.some((r) => r.includes(`api-version=${armApiVersion}`))).toBe(true);

    const hostileState: FakeArmState = {
      ...state,
      modelsPages: [[baseModels()[0]!], [baseModels()[1]!]],
      nextLinkOverride: 'https://attacker.invalid/models?page=1',
      reads: [],
    };
    const hostileClient = createArmModelDeploymentClient({
      resourceId,
      getToken: async () => 'token',
      fetcher: createFakeArmFetcher(hostileState),
    });
    await expect(hostileClient.listAccountModels!()).rejects.toThrow('Foundry ARM pagination link was invalid');
  });

  it('degrades gracefully when optional metadata endpoints return 403 and keeps unknown fields omitted', async () => {
    const state: FakeArmState = {
      accountStatus: 403,
      raiStatus: 403,
      capacitiesStatus: 403,
      usagesStatus: 403,
      modelsPages: [baseModels()],
      deployments: [
        {
          name: 'gpt-6.1-terra',
          etag: '"e1"',
          sku: { name: 'GlobalStandard', capacity: 25 },
          properties: {
            provisioningState: 'Succeeded',
            model: { format: 'OpenAI', name: 'gpt-6.1-terra', version: '2026-04-01' },
            versionUpgradeOption: 'OnceNewDefaultVersionAvailable',
            raiPolicyName: 'Microsoft.DefaultV2',
          },
        },
      ],
      writes: [],
      reads: [],
    };
    const fetcher = createFakeArmFetcher(state);
    const client = createArmModelDeploymentClient({ resourceId, getToken: async () => 'token', fetcher });
    const catalogue = createArmModelCatalogueReader({ resourceId, getToken: async () => 'token', fetcher });
    const workflow = createModelDeploymentWorkflow({
      catalogue,
      settings: buildSettingsStore(),
      client,
      confirm: async (_k, _s, action) => action(),
      sleep: async () => {},
    });

    const options = await workflow.readDeploymentOptions({ model: 'gpt-6.1-terra' });
    expect(options.region).toBeUndefined();
    expect(options.contentFilters).toBeUndefined();
    expect(options.models).toHaveLength(1);
    expect(options.models[0]!.skus[0]!.availableCapacity).toBeUndefined();
    expect(options.models[0]!.skus[0]!.quotaRemaining).toBeUndefined();
    expect(options.deployments[0]!.editableFields).toContain('capacity');
    expect(options.deployments[0]!.editableFields).toContain('versionUpgradeOption');
    expect(options.deployments[0]!.editableFields).not.toContain('raiPolicyName');
  });

  it('keeps pending and failed ARM deployments out of GET /models and /settings role options', async () => {
    const state: FakeArmState = {
      modelsPages: [baseModels()],
      deployments: [
        {
          name: 'gpt-6.1-terra',
          etag: '"e1"',
          sku: { name: 'GlobalStandard', capacity: 25 },
          properties: {
            provisioningState: 'Succeeded',
            model: { format: 'OpenAI', name: 'gpt-6.1-terra', version: '2026-04-01' },
          },
        },
        {
          name: 'gpt-6-luna-creating',
          etag: '"e2"',
          sku: { name: 'GlobalStandard', capacity: 50 },
          properties: {
            provisioningState: 'Creating',
            model: { format: 'OpenAI', name: 'gpt-6-luna', version: '2026-10-15' },
          },
        },
        {
          name: 'gpt-6-luna-failed',
          etag: '"e3"',
          sku: { name: 'GlobalStandard', capacity: 50 },
          properties: {
            provisioningState: 'Failed',
            model: { format: 'OpenAI', name: 'gpt-6-luna', version: '2026-10-15' },
          },
        },
      ],
      writes: [],
      reads: [],
    };
    const fetcher = createFakeArmFetcher(state);
    const catalogue = createArmModelCatalogueReader({ resourceId, getToken: async () => 'token', fetcher });
    const app = Fastify();
    app.decorate('ownerObjectId', ownerObjectId);
    app.decorate('modelCatalogue', catalogue);
    app.decorate('settingsStore', buildSettingsStore());
    app.addHook('preHandler', async (req) => {
      req.principal = { objectId: ownerObjectId, name: 'Dan', issuer: 'test', scopes: [] };
    });
    registerSettingsRoutes(app);

    const modelsRes = await app.inject({ method: 'GET', url: '/models' });
    expect(modelsRes.statusCode).toBe(200);
    expect(modelsRes.headers['cache-control']).toBe('private, no-cache');
    const modelsBody = modelsRes.json() as { deployments: Array<{ name: string }> };
    expect(modelsBody.deployments.map((d) => d.name)).toEqual(['gpt-6.1-terra']);

    const settingsRes = await app.inject({ method: 'GET', url: '/settings' });
    expect(settingsRes.statusCode).toBe(200);
    const settingsBody = settingsRes.json() as {
      options: {
        roles: { chat: { models: string[] } };
        taskOnlyModels: {
          codex: { models: string[]; reasoningEffortsByModel: Record<string, string[]> };
          copilot: { models: string[]; reasoningEffortsByModel: Record<string, string[]> };
        };
      };
    };
    expect(settingsBody.options.roles.chat.models).toEqual(['gpt-6.1-terra']);
    expect(settingsBody.options.taskOnlyModels).toEqual({
      codex: { models: [], reasoningEffortsByModel: {} },
      copilot: {
        models: ['gpt-6.2-astra'],
        reasoningEffortsByModel: { 'gpt-6.2-astra': ['none', 'low', 'medium', 'high'] },
      },
    });

    await app.close();
  });
});

describe('Model deployment create, update, approval, stale guard and async readback', () => {
  it('resolves unambiguous by-name create and refuses ambiguous version, SKU or missing default capacity', async () => {
    const state: FakeArmState = {
      region: 'swedencentral',
      modelsPages: [[
        ...baseModels(),
        {
          format: 'OpenAI',
          name: 'gpt-multi-version',
          version: '1',
          lifecycleStatus: 'GenerallyAvailable',
          capabilities: { chatCompletion: 'true' },
          skus: [{ name: 'GlobalStandard', capacity: { minimum: 1, maximum: 50, step: 1, default: 10 } }],
        },
        {
          format: 'OpenAI',
          name: 'gpt-multi-version',
          version: '2',
          lifecycleStatus: 'GenerallyAvailable',
          capabilities: { chatCompletion: 'true' },
          skus: [{ name: 'GlobalStandard', capacity: { minimum: 1, maximum: 50, step: 1, default: 10 } }],
        },
        {
          format: 'OpenAI',
          name: 'gpt-multi-sku',
          version: '1',
          isDefaultVersion: true,
          lifecycleStatus: 'GenerallyAvailable',
          capabilities: { chatCompletion: 'true' },
          skus: [
            { name: 'Standard', capacity: { minimum: 1, maximum: 50, step: 1, default: 10 } },
            { name: 'GlobalStandard', capacity: { minimum: 1, maximum: 50, step: 1, default: 10 } },
          ],
        },
        {
          format: 'OpenAI',
          name: 'gpt-no-default-cap',
          version: '1',
          isDefaultVersion: true,
          lifecycleStatus: 'GenerallyAvailable',
          capabilities: { chatCompletion: 'true' },
          skus: [{ name: 'GlobalStandard', capacity: { minimum: 1, maximum: 50, step: 1 } }],
        },
      ]],
      deployments: [],
      writes: [],
      reads: [],
    };
    const fetcher = createFakeArmFetcher(state);
    const client = createArmModelDeploymentClient({ resourceId, getToken: async () => 'token', fetcher });
    const catalogue = createArmModelCatalogueReader({ resourceId, getToken: async () => 'token', fetcher });
    const summaries: string[] = [];
    const onChanged = vi.fn();
    const workflow = createModelDeploymentWorkflow({
      catalogue,
      settings: buildSettingsStore(),
      client,
      confirm: async (_k, summary, action) => {
        summaries.push(summary);
        return action();
      },
      onChanged,
      sleep: async () => {},
    });

    await expect(workflow.startCreate({ model: 'gpt-multi-version' }))
      .rejects.toMatchObject({ statusCode: 409, code: 'ambiguous_version' });
    await expect(workflow.startCreate({ model: 'gpt-multi-sku' }))
      .rejects.toMatchObject({ statusCode: 409, code: 'ambiguous_sku' });
    await expect(workflow.startCreate({ model: 'gpt-no-default-cap' }))
      .rejects.toMatchObject({ statusCode: 409, code: 'ambiguous_capacity' });

    const created = await workflow.create({ model: 'gpt-6-luna' });
    expect(created).toMatchObject({
      name: 'gpt-6-luna-2026-10-15',
      model: 'gpt-6-luna',
      version: '2026-10-15',
      sku: 'GlobalStandard',
      capacity: 50,
    });
    expect(summaries[0]).toContain('gpt-6-luna-2026-10-15');
    expect(summaries[0]).toContain('GlobalStandard');
    expect(summaries[0]).toContain('capacity 50');
    expect(onChanged).toHaveBeenCalledTimes(1);

    // Duplicate check catches same (model, version) even if requested again.
    await expect(workflow.startCreate({ model: 'gpt-6-luna' }))
      .rejects.toMatchObject({ statusCode: 409 });
  });

  it('uses PATCH for capacity-only updates, PUT preserving existing properties for policy/version updates, and blocks stale updates after approval', async () => {
    const state: FakeArmState = {
      region: 'swedencentral',
      modelsPages: [[
        ...baseModels(),
        {
          format: 'OpenAI',
          name: 'gpt-6.1-terra',
          version: '2026-05-01',
          lifecycleStatus: 'GenerallyAvailable',
          capabilities: { chatCompletion: 'true' },
          skus: [
            {
              name: 'GlobalStandard',
              usageName: 'OpenAI.GlobalStandard.gpt-6.1-terra',
              capacity: { minimum: 1, maximum: 500, step: 1, default: 25 },
            },
          ],
        },
      ]],
      raiPolicies: ['Microsoft.DefaultV2', 'StrictFilter'],
      capacities: [
        {
          location: 'swedencentral',
          properties: {
            model: { format: 'OpenAI', name: 'gpt-6.1-terra', version: '2026-04-01' },
            skuName: 'GlobalStandard',
            availableCapacity: 40,
          },
        },
        {
          location: 'swedencentral',
          properties: {
            model: { format: 'OpenAI', name: 'gpt-6.1-terra', version: '2026-05-01' },
            skuName: 'GlobalStandard',
            availableCapacity: 60,
          },
        },
      ],
      deployments: [
        {
          name: 'gpt-6.1-terra',
          etag: '"e1"',
          sku: { name: 'GlobalStandard', capacity: 25 },
          properties: {
            provisioningState: 'Succeeded',
            model: { format: 'OpenAI', name: 'gpt-6.1-terra', version: '2026-04-01' },
            versionUpgradeOption: 'OnceNewDefaultVersionAvailable',
            raiPolicyName: 'StrictFilter',
          },
        },
      ],
      writes: [],
      reads: [],
    };
    const fetcher = createFakeArmFetcher(state);
    const client = createArmModelDeploymentClient({ resourceId, getToken: async () => 'token', fetcher });
    const catalogue = createArmModelCatalogueReader({ resourceId, getToken: async () => 'token', fetcher });

    let approvePending: (() => void) | undefined;
    const workflow = createModelDeploymentWorkflow({
      catalogue,
      settings: buildSettingsStore(),
      client,
      confirm: async (_k, _s, action) => {
        if (approvePending) {
          await new Promise<void>((resolve) => {
            approvePending = resolve;
          });
        }
        return action();
      },
      sleep: async () => {},
    });

    // Capacity increase +30 fits availableCapacity 40 (total 55 > 40 is OK because delta is 30 <= 40).
    const capUpdated = await workflow.update!('gpt-6.1-terra', { capacity: 55 });
    expect(capUpdated.capacity).toBe(55);
    expect(state.writes[0]?.method).toBe('PATCH');
    expect(state.writes[0]?.body).toEqual({ sku: { name: 'GlobalStandard', capacity: 55 } });

    // Version update uses PUT and preserves existing versionUpgradeOption + raiPolicyName!
    const verUpdated = await workflow.update!('gpt-6.1-terra', { version: '2026-05-01' });
    expect(verUpdated.version).toBe('2026-05-01');
    expect(verUpdated.versionUpgradeOption).toBe('OnceNewDefaultVersionAvailable');
    expect(verUpdated.raiPolicyName).toBe('StrictFilter');
    expect(state.writes[1]?.method).toBe('PUT');
    expect(state.writes[1]?.body).toEqual({
      sku: { name: 'GlobalStandard', capacity: 55 },
      properties: {
        model: { format: 'OpenAI', name: 'gpt-6.1-terra', version: '2026-05-01' },
        versionUpgradeOption: 'OnceNewDefaultVersionAvailable',
        raiPolicyName: 'StrictFilter',
      },
    });

    // Unsupported content filter is rejected with 422.
    await expect(workflow.startUpdate!('gpt-6.1-terra', { raiPolicyName: 'UnknownFilter' }))
      .rejects.toMatchObject({ statusCode: 422, code: 'unsupported_field' });

    // Stale-state guard: mutate etag/capacity while waiting for owner approval.
    approvePending = () => {};
    const pending = await workflow.startUpdate!('gpt-6.1-terra', { capacity: 60 });
    state.deployments[0]!.etag = '"external-change"';
    state.deployments[0]!.sku.capacity = 70;
    approvePending();
    await expect(pending.completion).rejects.toMatchObject({ statusCode: 409, code: 'stale_state' });
    expect(state.writes).toHaveLength(2);
  });

  it('verifies async ARM operations and readback before invalidating caches, and never writes when Activity rejects', async () => {
    const asyncOpUrl = `https://management.azure.com/subscriptions/11111111-1111-1111-1111-111111111111/providers/Microsoft.CognitiveServices/locations/swedencentral/operationResults/op-1?api-version=${armApiVersion}`;
    const state: FakeArmState = {
      region: 'swedencentral',
      modelsPages: [baseModels()],
      deployments: [],
      writeStatus: 202,
      writeAsyncUrl: asyncOpUrl,
      asyncStatusSequence: [{ status: 'Running' }, { status: 'Succeeded' }],
      writeProvisioningSequence: ['Creating', 'Succeeded'],
      writes: [],
      reads: [],
    };
    const fetcher = createFakeArmFetcher(state);
    const client = createArmModelDeploymentClient({ resourceId, getToken: async () => 'token', fetcher });
    const catalogue = createArmModelCatalogueReader({ resourceId, getToken: async () => 'token', fetcher });
    const onChanged = vi.fn();

    // Rejection path: zero ARM writes, zero cache invalidation.
    const rejectingWorkflow = createModelDeploymentWorkflow({
      catalogue,
      settings: buildSettingsStore(),
      client,
      confirm: async () => {
        throw new Error('Dan rejected the request.');
      },
      onChanged,
      sleep: async () => {},
    });
    await expect(rejectingWorkflow.create({ model: 'gpt-6-luna' })).rejects.toThrow('Dan rejected');
    expect(state.writes).toHaveLength(0);
    expect(onChanged).not.toHaveBeenCalled();

    // Approved async path: polls async status + readback until Succeeded, then refreshes cache + notifies.
    await catalogue.read();
    const approvingWorkflow = createModelDeploymentWorkflow({
      catalogue,
      settings: buildSettingsStore(),
      client,
      confirm: async (_k, _s, action) => action(),
      onChanged,
      sleep: async () => {},
      pollIntervalMs: 1,
      maxReadbackAttempts: 5,
    });
    const result = await approvingWorkflow.create({
      model: 'gpt-6-luna',
      version: '2026-10-15',
      sku: 'GlobalStandard',
      capacity: 50,
    });
    expect(result.name).toBe('gpt-6-luna-2026-10-15');
    expect(state.reads.some((r) => r.includes('/operationResults/op-1'))).toBe(true);
    expect(onChanged).toHaveBeenCalledTimes(1);
    const refreshed = await catalogue.read();
    expect(refreshed.deployments.some((d) => d.name === 'gpt-6-luna-2026-10-15')).toBe(true);

    // Async terminal failure path: reports failure and does not trigger onChanged.
    const failState: FakeArmState = {
      region: 'swedencentral',
      modelsPages: [baseModels()],
      deployments: [],
      writeStatus: 202,
      writeAsyncUrl: asyncOpUrl,
      asyncStatusSequence: [{ status: 'Failed', error: { message: 'Quota exceeded in region' } }],
      writes: [],
      reads: [],
    };
    const failFetcher = createFakeArmFetcher(failState);
    const failChanged = vi.fn();
    const failWorkflow = createModelDeploymentWorkflow({
      catalogue: createArmModelCatalogueReader({ resourceId, getToken: async () => 'token', fetcher: failFetcher }),
      settings: buildSettingsStore(),
      client: createArmModelDeploymentClient({ resourceId, getToken: async () => 'token', fetcher: failFetcher }),
      confirm: async (_k, _s, action) => action(),
      onChanged: failChanged,
      sleep: async () => {},
      pollIntervalMs: 1,
    });
    await expect(failWorkflow.create({ model: 'gpt-6-luna' }))
      .rejects.toThrow('Azure reported that deployment gpt-6-luna-2026-10-15 failed.');
    expect(failChanged).not.toHaveBeenCalled();

    // Readback timeout path: stays Creating past maxReadbackAttempts, fails truthfully without claiming success.
    const timeoutState: FakeArmState = {
      region: 'swedencentral',
      modelsPages: [baseModels()],
      deployments: [],
      writeStatus: 202,
      writeProvisioningSequence: ['Creating', 'Creating', 'Creating'],
      writes: [],
      reads: [],
    };
    const timeoutFetcher = createFakeArmFetcher(timeoutState);
    const timeoutChanged = vi.fn();
    const timeoutWorkflow = createModelDeploymentWorkflow({
      catalogue: createArmModelCatalogueReader({ resourceId, getToken: async () => 'token', fetcher: timeoutFetcher }),
      settings: buildSettingsStore(),
      client: createArmModelDeploymentClient({ resourceId, getToken: async () => 'token', fetcher: timeoutFetcher }),
      confirm: async (_k, _s, action) => action(),
      onChanged: timeoutChanged,
      sleep: async () => {},
      pollIntervalMs: 1,
      maxReadbackAttempts: 2,
    });
    await expect(timeoutWorkflow.create({ model: 'gpt-6-luna' })).rejects.toThrow(/did not finish|Creating/iu);
    expect(timeoutChanged).not.toHaveBeenCalled();
  });

  it('enforces owner-only HTTP routes, ?fresh=1 bypass, and preserves PI single-confirmation delete', async () => {
    const state: FakeArmState = {
      region: 'swedencentral',
      modelsPages: [baseModels()],
      deployments: [
        {
          name: 'gpt-6-luna-2026-10-15',
          etag: '"e1"',
          sku: { name: 'GlobalStandard', capacity: 50 },
          properties: {
            provisioningState: 'Succeeded',
            model: { format: 'OpenAI', name: 'gpt-6-luna', version: '2026-10-15' },
          },
        },
      ],
      writes: [],
      reads: [],
    };
    const fetcher = createFakeArmFetcher(state);
    const client = createArmModelDeploymentClient({ resourceId, getToken: async () => 'token', fetcher });
    const catalogue = createArmModelCatalogueReader({ resourceId, getToken: async () => 'token', fetcher });
    const readSpy = vi.spyOn(catalogue, 'read');
    const confirmCalls: Array<{ kind: string; summary: string }> = [];
    const ownerInteractions = {
      notify: vi.fn(async () => {}),
      requestConfirmation: vi.fn(async (kind: string, summary: string) => {
        confirmCalls.push({ kind, summary });
      }),
    };
    const workflow = createModelDeploymentWorkflow({
      catalogue,
      settings: buildSettingsStore(),
      client,
      confirm: async (kind, summary, action, signal) => {
        await ownerInteractions.requestConfirmation(kind, summary);
        signal?.throwIfAborted();
        return action();
      },
      sleep: async () => {},
    });

    const app = Fastify();
    let currentPrincipal = ownerObjectId;
    app.decorate('ownerObjectId', ownerObjectId);
    app.decorate('modelCatalogue', catalogue);
    app.decorate('settingsStore', buildSettingsStore());
    app.decorate('modelDeploymentWorkflow', workflow);
    app.decorate('ownerInteractions', ownerInteractions as never);
    app.addHook('preHandler', async (req) => {
      req.principal = { objectId: currentPrincipal, name: 'User', issuer: 'test', scopes: [] };
    });
    registerSettingsRoutes(app);
    registerModelDeploymentRoutes(app);

    // Non-owner rejected with 403 on all model deployment and catalogue routes.
    currentPrincipal = '99999999-9999-9999-9999-999999999999';
    expect((await app.inject({ method: 'GET', url: '/models' })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/models/deployment-options' })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/models/deployments', payload: { model: 'gpt-6.1-terra' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PATCH', url: '/models/deployments/gpt-6-luna-2026-10-15', payload: { capacity: 60 } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: '/models/deployments/gpt-6-luna-2026-10-15' })).statusCode).toBe(403);

    // Owner gets options and fresh bypass works on /models and /settings.
    currentPrincipal = ownerObjectId;
    const optsRes = await app.inject({ method: 'GET', url: '/models/deployment-options?model=gpt-6-luna' });
    expect(optsRes.statusCode).toBe(200);
    expect(optsRes.headers['cache-control']).toBe('private, no-cache');
    expect((optsRes.json() as { schemaVersion: number; models: unknown[] }).schemaVersion).toBe(1);

    await app.inject({ method: 'GET', url: '/models?fresh=1' });
    expect(readSpy).toHaveBeenLastCalledWith({ fresh: true });
    await app.inject({ method: 'GET', url: '/settings', headers: { 'cache-control': 'no-cache' } });
    expect(readSpy).toHaveBeenLastCalledWith({ fresh: true });

    // PI tool delete uses exactly one confirmation ('delete') and does not double-prompt.
    confirmCalls.length = 0;
    const toolResult = await manageModelDeploymentTool.execute(
      { action: 'delete', name: 'gpt-6-luna-2026-10-15' },
      { agentPrincipal: {}, jarvisPi: 'turn', server: app } as unknown as FastifyRequest,
      new AbortController().signal,
    );
    expect(toolResult).toEqual({ status: 'accepted', name: 'gpt-6-luna-2026-10-15' });
    expect(confirmCalls).toEqual([
      {
        kind: 'delete',
        summary: 'Delete deployment gpt-6-luna-2026-10-15 (model gpt-6-luna, version 2026-10-15, SKU GlobalStandard, capacity 50).',
      },
    ]);

    // Legacy minimal { create, delete } client stub (used by PI conformance) still works without account discovery.
    const stubCreate = vi.fn(async () => undefined);
    const stubDelete = vi.fn(async () => undefined);
    const stubCatalogue = {
      read: async () => ({
        source: 'arm' as const,
        fetchedAt: new Date().toISOString(),
        deployments: [
          {
            name: 'gpt-6-luna',
            model: 'gpt-6-luna',
            version: '2026-10-15',
            sku: 'GlobalStandard',
            capacity: 50,
            capabilities: ['chat' as const],
            reasoningEfforts: ['none' as const],
          },
        ],
      }),
      invalidate: () => {},
    };
    const stubWorkflow = createModelDeploymentWorkflow({
      catalogue: stubCatalogue,
      settings: buildSettingsStore(),
      client: { create: stubCreate, delete: stubDelete },
      confirm: async (_k, _s, action) => action(),
      sleep: async () => {},
    });
    await expect(stubWorkflow.create({ model: 'gpt-6-luna' })).rejects.toMatchObject({ statusCode: 503 });
    const stubCreated = await stubWorkflow.create({
      model: 'gpt-6-luna',
      version: '2026-10-15',
      sku: 'GlobalStandard',
      capacity: 50,
    });
    expect(stubCreated.name).toBe('gpt-6-luna-2026-10-15');
    expect(stubCreate).toHaveBeenCalledTimes(1);

    // Invalid error status mapping sanity check.
    expect(new ModelDeploymentError(422, 'bad', 'unsupported_field').code).toBe('unsupported_field');
    await app.close();
  });

  it('refuses delete on post-approval target drift, protects active roles despite fallback/filtered catalogues, and preserves PI exact-target single confirmation', async () => {
    const state: FakeArmState = {
      region: 'swedencentral',
      modelsPages: [baseModels()],
      deployments: [
        {
          name: 'custom-dep',
          etag: '"e1"',
          sku: { name: 'GlobalStandard', capacity: 20 },
          properties: {
            provisioningState: 'Succeeded',
            model: { format: 'OpenAI', name: 'gpt-6-luna', version: '2026-10-15' },
          },
        },
        {
          name: 'failed-chat-dep',
          etag: '"e-fail"',
          sku: { name: 'GlobalStandard', capacity: 10 },
          properties: {
            provisioningState: 'Failed',
            model: { format: 'OpenAI', name: 'gpt-6-luna', version: '2026-10-15' },
          },
        },
        {
          name: 'legacy-chat-dep',
          etag: '"e-legacy"',
          sku: { name: 'GlobalStandard', capacity: 10 },
          properties: {
            provisioningState: 'Succeeded',
            model: { format: 'OpenAI', name: 'gpt-6-luna', version: '2026-10-15' },
          },
        },
      ],
      writes: [],
      reads: [],
    };
    const fetcher = createFakeArmFetcher(state);
    const client = createArmModelDeploymentClient({ resourceId, getToken: async () => 'token', fetcher });
    // Catalogue always returns fallback (simulating ARM catalogue outage or filtered-out deployments).
    const fallbackCatalogue = {
      read: async () => ({
        source: 'fallback' as const,
        deployments: [],
        reason: 'fallback',
      }),
      invalidate: () => {},
    };

    // 1. Post-approval drift on discovery delete (same name now targets different model/version/capacity/etag) -> 409 stale_state, zero DELETE.
    const driftWorkflow = createModelDeploymentWorkflow({
      catalogue: fallbackCatalogue,
      settings: buildSettingsStore(),
      client,
      confirm: async (_kind, _summary, action) => {
        state.deployments[0] = {
          name: 'custom-dep',
          etag: '"e2"',
          sku: { name: 'GlobalStandard', capacity: 40 },
          properties: {
            provisioningState: 'Succeeded',
            model: { format: 'OpenAI', name: 'gpt-6.1-terra', version: '2026-04-01' },
          },
        };
        return action();
      },
      sleep: async () => {},
    });
    await expect(driftWorkflow.delete('custom-dep')).rejects.toMatchObject({ statusCode: 409, code: 'stale_state' });
    expect(state.writes.filter((w) => w.method === 'DELETE')).toHaveLength(0);

    // 2. Active role protection holds when catalogue falls back or filters out a Failed deployment or legacy jarvis.model.
    const protectedWorkflow = createModelDeploymentWorkflow({
      catalogue: fallbackCatalogue,
      settings: buildSettingsStore({
        'roles.vision.model': JSON.stringify('failed-chat-dep'),
        'jarvis.model': JSON.stringify('legacy-chat-dep'),
      }),
      client,
      confirm: async (_kind, _summary, action) => action(),
      sleep: async () => {},
    });
    await expect(protectedWorkflow.delete('failed-chat-dep')).rejects.toMatchObject({ statusCode: 409, code: 'conflict' });
    await expect(protectedWorkflow.delete('LEGACY-CHAT-DEP')).rejects.toMatchObject({ statusCode: 409, code: 'conflict' });
    expect(state.writes.filter((w) => w.method === 'DELETE')).toHaveLength(0);

    // 3. Legacy non-discovery delete also refuses stale_state when catalogue record drifts during approval.
    let legacyReadCount = 0;
    const legacyDeleteSpy = vi.fn(async () => undefined);
    const legacyWorkflow = createModelDeploymentWorkflow({
      catalogue: {
        read: async () => {
          legacyReadCount += 1;
          return {
            source: 'arm' as const,
            fetchedAt: new Date().toISOString(),
            deployments: [
              {
                name: 'swap-dep',
                model: legacyReadCount === 1 ? 'gpt-6-luna' : 'gpt-6.1-terra',
                version: legacyReadCount === 1 ? '2026-10-15' : '2026-04-01',
                sku: 'GlobalStandard',
                capacity: legacyReadCount === 1 ? 20 : 50,
                capabilities: ['chat' as const],
                reasoningEfforts: ['none' as const],
              },
            ],
          };
        },
        invalidate: () => {},
      },
      settings: buildSettingsStore(),
      client: { create: vi.fn(async () => undefined), delete: legacyDeleteSpy },
      confirm: async (_kind, _summary, action) => action(),
      sleep: async () => {},
    });
    await expect(legacyWorkflow.delete('swap-dep')).rejects.toMatchObject({ statusCode: 409, code: 'stale_state' });
    expect(legacyDeleteSpy).not.toHaveBeenCalled();

    // 4. PI tool delete triggers single confirmation with exact target and refuses drift during confirmation.
    const piConfirmCalls: Array<{ kind: string; summary: string }> = [];
    const piApp = Fastify();
    const piWorkflow = createModelDeploymentWorkflow({
      catalogue: fallbackCatalogue,
      settings: buildSettingsStore(),
      client,
      confirm: async () => { throw new Error('workflow confirm should not double-prompt PI delete'); },
      sleep: async () => {},
    });
    piApp.decorate('modelDeploymentWorkflow', piWorkflow);
    piApp.decorate('ownerInteractions', {
      notify: vi.fn(async () => {}),
      requestConfirmation: vi.fn(async (kind: string, summary: string) => {
        piConfirmCalls.push({ kind, summary });
        state.deployments[0]!.etag = '"e3"';
      }),
    } as never);
    await expect(manageModelDeploymentTool.execute(
      { action: 'delete', name: 'custom-dep' },
      { agentPrincipal: {}, jarvisPi: 'turn', server: piApp } as unknown as FastifyRequest,
      new AbortController().signal,
    )).rejects.toThrow(/changed before approval completed/i);
    expect(piConfirmCalls).toEqual([
      {
        kind: 'delete',
        summary: 'Delete deployment custom-dep (model gpt-6.1-terra, version 2026-04-01, SKU GlobalStandard, capacity 40).',
      },
    ]);
    expect(state.writes.filter((w) => w.method === 'DELETE')).toHaveLength(0);
    await piApp.close();
  });

  it('preserves ARM 2025-06-01 writable fields on PUT, verifies readback and drift, and refuses unsafe unpreserved edits', async () => {
    const state: FakeArmState = {
      region: 'swedencentral',
      modelsPages: [[
        ...baseModels(),
        {
          format: 'OpenAI',
          name: 'gpt-6-luna',
          version: '2026-11-01',
          isDefaultVersion: false,
          lifecycleStatus: 'GenerallyAvailable',
          capabilities: { chatCompletion: 'true', vision: 'true' },
          skus: [
            {
              name: 'GlobalStandard',
              usageName: 'OpenAI.GlobalStandard.gpt-6-luna',
              capacity: { minimum: 1, maximum: 500, step: 1, default: 20 },
            },
          ],
        },
      ]],
      raiPolicies: ['Microsoft.DefaultV2', 'StrictFilter'],
      deployments: [
        {
          name: 'rich-dep',
          etag: '"r1"',
          tags: { env: 'prod', owner: 'dan' },
          sku: { name: 'GlobalStandard', capacity: 50, tier: 'Standard', size: 'S1', family: 'F1' },
          properties: {
            provisioningState: 'Succeeded',
            model: {
              format: 'OpenAI',
              name: 'gpt-6-luna',
              version: '2026-10-15',
              publisher: 'OpenAI',
              source: 'AzureOpenAI',
              sourceAccount: '/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/src',
            },
            versionUpgradeOption: 'OnceCurrentVersionExpired',
            raiPolicyName: 'Microsoft.DefaultV2',
            dynamicThrottlingEnabled: true,
            spilloverDeploymentName: 'spillover-dep',
            parentDeploymentName: 'parent-dep',
            rateLimits: [{ key: 'token', count: 1000 }],
            currentCapacity: 50,
          },
        },
        {
          name: 'internal-cap-dep',
          etag: '"ic1"',
          sku: { name: 'GlobalStandard', capacity: 30, tier: 'Standard' },
          properties: {
            provisioningState: 'Succeeded',
            model: { format: 'OpenAI', name: 'gpt-6-luna', version: '2026-10-15' },
            versionUpgradeOption: 'NoAutoUpgrade',
            capacitySettings: { designatedCapacity: 15, priority: 2 },
          },
        },
        {
          name: 'legacy-scale-dep',
          etag: '"s1"',
          sku: { name: 'GlobalStandard', capacity: 30, tier: 'Standard' },
          properties: {
            provisioningState: 'Succeeded',
            model: { format: 'OpenAI', name: 'gpt-6-luna', version: '2026-10-15' },
            versionUpgradeOption: 'NoAutoUpgrade',
            scaleSettings: { scaleType: 'Manual', capacity: 30 },
          },
        },
        {
          name: 'unknown-sku-dep',
          etag: '"u1"',
          sku: { name: 'GlobalStandard', capacity: 30, customSkuFlag: true },
          properties: {
            provisioningState: 'Succeeded',
            model: { format: 'OpenAI', name: 'gpt-6-luna', version: '2026-10-15' },
          },
        },
      ],
      writes: [],
      reads: [],
    };
    const fetcher = createFakeArmFetcher(state);
    const client = createArmModelDeploymentClient({ resourceId, getToken: async () => 'token', fetcher });
    const catalogue = createArmModelCatalogueReader({ resourceId, getToken: async () => 'token', fetcher });
    const workflow = createModelDeploymentWorkflow({
      catalogue,
      settings: buildSettingsStore(),
      client,
      confirm: async (_kind, _summary, action) => action(),
      sleep: async () => {},
    });

    // Editable fields expose full editing on rich-dep, capacity-only on internal-cap-dep and legacy-scale-dep, and none on unknown-sku-dep.
    const opts = await workflow.readDeploymentOptions();
    expect(opts.deployments.find((d) => d.name === 'rich-dep')?.editableFields).toEqual([
      'capacity', 'version', 'versionUpgradeOption', 'raiPolicyName',
    ]);
    expect(opts.deployments.find((d) => d.name === 'internal-cap-dep')?.editableFields).toEqual(['capacity']);
    expect(opts.deployments.find((d) => d.name === 'legacy-scale-dep')?.editableFields).toEqual(['capacity']);
    expect(opts.deployments.find((d) => d.name === 'unknown-sku-dep')?.editableFields).toEqual([]);

    // Non-capacity PUT preserves supported writable fields (tags, sku/model metadata, dynamicThrottlingEnabled, spilloverDeploymentName, parentDeploymentName) and never sends internal capacitySettings.
    await workflow.update('rich-dep', { versionUpgradeOption: 'NoAutoUpgrade', raiPolicyName: 'StrictFilter' });
    expect(state.writes).toHaveLength(1);
    expect(state.writes[0]?.method).toBe('PUT');
    expect(state.writes[0]?.body).toEqual({
      tags: { env: 'prod', owner: 'dan' },
      sku: { name: 'GlobalStandard', capacity: 50, tier: 'Standard', size: 'S1', family: 'F1' },
      properties: {
        model: {
          format: 'OpenAI',
          name: 'gpt-6-luna',
          version: '2026-10-15',
          publisher: 'OpenAI',
          source: 'AzureOpenAI',
          sourceAccount: '/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/src',
        },
        versionUpgradeOption: 'NoAutoUpgrade',
        raiPolicyName: 'StrictFilter',
        dynamicThrottlingEnabled: true,
        spilloverDeploymentName: 'spillover-dep',
        parentDeploymentName: 'parent-dep',
      },
    });
    expect((state.writes[0]?.body as { properties?: Record<string, unknown> })?.properties).not.toHaveProperty('capacitySettings');

    // Preserved-field drift during approval refuses 409 stale_state with no write.
    const driftUpdateWorkflow = createModelDeploymentWorkflow({
      catalogue,
      settings: buildSettingsStore(),
      client,
      confirm: async (_kind, _summary, action) => {
        state.deployments[0]!.properties.spilloverDeploymentName = 'other-spillover';
        return action();
      },
      sleep: async () => {},
    });
    const writesBeforeDrift = state.writes.length;
    await expect(driftUpdateWorkflow.update('rich-dep', { versionUpgradeOption: 'OnceNewDefaultVersionAvailable' }))
      .rejects.toMatchObject({ statusCode: 409, code: 'stale_state' });
    expect(state.writes).toHaveLength(writesBeforeDrift);

    // If ARM drops preserved writable settings on readback, verification fails instead of reporting false success.
    state.dropPreservedOnWrite = true;
    await expect(workflow.update('rich-dep', { versionUpgradeOption: 'OnceNewDefaultVersionAvailable' }))
      .rejects.toMatchObject({ statusCode: 503, code: 'verification_pending' });
    state.dropPreservedOnWrite = false;

    // Deployment carrying internal-only capacitySettings avoids PUT (422 unsupported_field) while allowing SKU-only PATCH without sending capacitySettings.
    const writesBeforeInternalCap = state.writes.length;
    await expect(workflow.update('internal-cap-dep', { versionUpgradeOption: 'OnceCurrentVersionExpired' }))
      .rejects.toMatchObject({ statusCode: 422, code: 'unsupported_field' });
    expect(state.writes).toHaveLength(writesBeforeInternalCap);

    await workflow.update('internal-cap-dep', { capacity: 40 });
    expect(state.writes.at(-1)).toMatchObject({
      method: 'PATCH',
      body: { sku: { name: 'GlobalStandard', capacity: 40, tier: 'Standard' } },
    });
    expect(JSON.stringify(state.writes.at(-1)?.body)).not.toContain('capacitySettings');
    expect(state.deployments.find((d) => d.name === 'internal-cap-dep')?.properties.capacitySettings).toEqual({
      designatedCapacity: 15,
      priority: 2,
    });

    // Legacy scaleSettings deployment refuses non-capacity PUT (422 unsupported_field) but allows capacity PATCH preserving sku.tier.
    const writesBeforeUnsafe = state.writes.length;
    await expect(workflow.update('legacy-scale-dep', { versionUpgradeOption: 'OnceCurrentVersionExpired' }))
      .rejects.toMatchObject({ statusCode: 422, code: 'unsupported_field' });
    expect(state.writes).toHaveLength(writesBeforeUnsafe);

    await workflow.update('legacy-scale-dep', { capacity: 40 });
    expect(state.writes.at(-1)).toMatchObject({
      method: 'PATCH',
      body: { sku: { name: 'GlobalStandard', capacity: 40, tier: 'Standard' } },
    });
    expect(state.deployments.find((d) => d.name === 'legacy-scale-dep')?.properties.scaleSettings).toEqual({
      scaleType: 'Manual',
      capacity: 30,
    });

    // Unknown SKU field refuses capacity PATCH too.
    const writesBeforeSkuRefusal = state.writes.length;
    await expect(workflow.update('unknown-sku-dep', { capacity: 40 }))
      .rejects.toMatchObject({ statusCode: 422, code: 'unsupported_field' });
    expect(state.writes).toHaveLength(writesBeforeSkuRefusal);
  });

  it('conservatively floors fractional ARM capacities and usages to safe whole units and omits unsafe/unknown values', async () => {
    const state: FakeArmState = {
      region: 'swedencentral',
      modelsPages: [
        [
          {
            format: 'OpenAI',
            name: 'gpt-6-luna',
            version: '2026-10-15',
            isDefaultVersion: true,
            lifecycleStatus: 'GenerallyAvailable',
            capabilities: { chatCompletion: 'true' },
            skus: [
              {
                name: 'GlobalStandard',
                usageName: 'OpenAI.GlobalStandard.gpt-6-luna',
                capacity: { minimum: 1, maximum: 500, step: 1, default: 20 },
              },
              {
                name: 'Standard',
                usageName: 'OpenAI.Standard.gpt-6-luna',
                capacity: { minimum: 1, maximum: 100, step: 1, default: 10 },
              },
              {
                name: 'DataZoneStandard',
                usageName: 'OpenAI.DataZoneStandard.gpt-6-luna',
                capacity: { minimum: 1, maximum: 100, step: 1, default: 10 },
              },
            ],
          },
        ],
      ],
      deployments: [
        {
          name: 'gpt-6-luna',
          etag: '"c1"',
          sku: { name: 'GlobalStandard', capacity: 20 },
          properties: {
            provisioningState: 'Succeeded',
            model: { format: 'OpenAI', name: 'gpt-6-luna', version: '2026-10-15' },
          },
        },
      ],
      capacities: [
        // Fractional positive capacity floors conservatively (never rounds up to 13).
        { location: 'swedencentral', properties: { skuName: 'GlobalStandard', availableCapacity: 12.7 } },
        // Sub-unit capacity floors to 0 and must not advertise the region as having whole-unit headroom.
        { location: 'eastus2', properties: { skuName: 'GlobalStandard', availableCapacity: 0.9 } },
        { location: 'westeurope', properties: { skuName: 'GlobalStandard', availableCapacity: 25.4 } },
        // Unsafe / invalid capacity values must be omitted, never silently coerced to 0.
        { location: 'swedencentral', properties: { skuName: 'Standard', availableCapacity: -3.5 } },
        { location: 'swedencentral', properties: { skuName: 'DataZoneStandard', availableCapacity: 1e20 } },
        { location: 'eastus', properties: { skuName: 'DataZoneStandard', availableCapacity: null } },
      ],
      usages: [
        // 100.9 - 20.2 = 80.7 -> conservatively floored to 80.
        { name: { value: 'OpenAI.GlobalStandard.gpt-6-luna' }, limit: 100.9, currentValue: 20.2, status: 'Included' },
        // 10.9 - 10.1 = 0.8 -> conservatively floored to 0 (no whole unit remaining).
        { name: { value: 'OpenAI.Standard.gpt-6-luna' }, limit: 10.9, currentValue: 10.1, status: 'Included' },
        // Unknown status or unsafe/missing numbers must be omitted, never treated as 0.
        { name: { value: 'OpenAI.DataZoneStandard.gpt-6-luna' }, limit: 0, currentValue: 0, status: 'Unknown' },
      ],
      writes: [],
      reads: [],
    };
    const fetcher = createFakeArmFetcher(state);
    const client = createArmModelDeploymentClient({ resourceId, getToken: async () => 'token', fetcher });
    const catalogue = createArmModelCatalogueReader({ resourceId, getToken: async () => 'token', fetcher });
    const workflow = createModelDeploymentWorkflow({
      catalogue,
      settings: buildSettingsStore(),
      client,
      confirm: async (_kind, _summary, action) => action(),
      sleep: async () => {},
    });

    const assertAllNumbersSafeNonNegativeInts = (value: unknown): void => {
      if (typeof value === 'number') {
        expect(Number.isSafeInteger(value) && value >= 0).toBe(true);
      } else if (Array.isArray(value)) {
        for (const item of value) assertAllNumbersSafeNonNegativeInts(item);
      } else if (value && typeof value === 'object') {
        for (const entry of Object.values(value)) assertAllNumbersSafeNonNegativeInts(entry);
      }
    };

    // Unfiltered response omits optional capacity/usage metadata and emits only safe whole integers.
    const unfiltered = await workflow.readDeploymentOptions();
    assertAllNumbersSafeNonNegativeInts(unfiltered);
    for (const sku of unfiltered.models[0]!.skus) {
      expect(sku.availableCapacity).toBeUndefined();
      expect(sku.quotaRemaining).toBeUndefined();
      expect(sku.regions).toBeUndefined();
    }

    // Filtered response floors fractional headroom and omits unsafe/unknown values.
    const filtered = await workflow.readDeploymentOptions({ model: 'gpt-6-luna' });
    assertAllNumbersSafeNonNegativeInts(filtered);
    const globalSku = filtered.models[0]!.skus.find((s) => s.sku === 'GlobalStandard');
    const standardSku = filtered.models[0]!.skus.find((s) => s.sku === 'Standard');
    const dataZoneSku = filtered.models[0]!.skus.find((s) => s.sku === 'DataZoneStandard');

    expect(globalSku).toMatchObject({
      availableCapacity: 12,
      quotaRemaining: 80,
      regions: ['swedencentral', 'westeurope'],
    });
    expect(standardSku?.availableCapacity).toBeUndefined();
    expect(standardSku?.regions).toBeUndefined();
    expect(standardSku?.quotaRemaining).toBe(0);
    expect(dataZoneSku?.availableCapacity).toBeUndefined();
    expect(dataZoneSku?.regions).toBeUndefined();
    expect(dataZoneSku?.quotaRemaining).toBeUndefined();

    // Over-quota fractional usage clamps cleanly to 0, while unsafe > MAX_SAFE_INTEGER limit is omitted.
    state.usages = [
      { name: { value: 'OpenAI.GlobalStandard.gpt-6-luna' }, limit: 10.2, currentValue: 12.8, status: 'InOverage' },
      { name: { value: 'OpenAI.Standard.gpt-6-luna' }, limit: 1e20, currentValue: 0, status: 'Included' },
    ];
    const filteredOverQuota = await workflow.readDeploymentOptions({ model: 'gpt-6-luna' });
    assertAllNumbersSafeNonNegativeInts(filteredOverQuota);
    expect(filteredOverQuota.models[0]!.skus.find((s) => s.sku === 'GlobalStandard')?.quotaRemaining).toBe(0);
    expect(filteredOverQuota.models[0]!.skus.find((s) => s.sku === 'Standard')?.quotaRemaining).toBeUndefined();
  });

  it('emits scoped settings_changed {} on owner /now/events only after verified model writes and keeps unrelated settings updates internal', async () => {
    const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
    const app = buildApp(config, undefined, {
      modules: [coreModule],
      auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' }),
    });
    const controller = new AbortController();
    const internalSettingsEvents: Array<{ type: string; scope?: string }> = [];
    const unsubscribeInternal = app.nowEventHub.subscribe((event) => {
      if (event.type === 'settings_changed') internalSettingsEvents.push(event);
    });

    try {
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const response = await fetch(`${address}/now/events`, {
        headers: { authorization: 'Bearer owner.test.token' },
        signal: controller.signal,
      });
      expect(response.status).toBe(200);

      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const frames: Array<{ event: string; data: unknown; raw: string }> = [];
      let waiter: (() => void) | null = null;
      const readLoop = (async () => {
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            for (;;) {
              const split = buffer.indexOf('\n\n');
              if (split < 0) break;
              const raw = buffer.slice(0, split);
              buffer = buffer.slice(split + 2);
              const eventLine = raw.split('\n').find((line) => line.startsWith('event: '));
              const dataLine = raw.split('\n').find((line) => line.startsWith('data: '));
              if (eventLine && dataLine) {
                frames.push({
                  event: eventLine.slice(7),
                  data: JSON.parse(dataLine.slice(6)),
                  raw,
                });
                waiter?.();
              }
            }
          }
        } catch {
          // Stream closed via AbortController during cleanup.
        }
      })();
      const waitForFrames = async (count: number) => {
        const deadline = Date.now() + 2_000;
        while (frames.length < count) {
          if (Date.now() > deadline) throw new Error(`Timed out waiting for ${count} SSE frames (got ${frames.length})`);
          await new Promise<void>((resolve) => {
            waiter = resolve;
            setTimeout(resolve, 25);
          });
          waiter = null;
        }
      };

      await waitForFrames(1);
      expect(frames[0]?.event).toBe('workspace-ready');

      // 1. Unrelated settings_changed stays internal: internal subscribers fire, /now/events emits nothing.
      app.nowEventHub.publish({ type: 'settings_changed' });
      app.nowEventHub.publish({ type: 'refresh' });
      await waitForFrames(2);
      expect(internalSettingsEvents).toEqual([{ type: 'settings_changed' }]);
      expect(frames.slice(1).map((f) => f.event)).toEqual(['now']);

      // 2. Verified create, update, and delete invalidate catalogue first, then emit now + settings_changed {}.
      const state: FakeArmState = {
        region: 'swedencentral',
        modelsPages: [baseModels()],
        deployments: [],
        writes: [],
        reads: [],
      };
      const fetcher = createFakeArmFetcher(state);
      const client = createArmModelDeploymentClient({ resourceId, getToken: async () => 'token', fetcher });
      const rawCatalogue = createArmModelCatalogueReader({ resourceId, getToken: async () => 'token', fetcher });
      const order: string[] = [];
      const catalogue = {
        read: (options?: { fresh?: boolean }) => rawCatalogue.read(options),
        invalidate: () => {
          order.push('invalidate');
          rawCatalogue.invalidate();
        },
      };
      let confirmMode: 'approve' | 'refuse' | 'drift' = 'approve';
      const workflow = createModelDeploymentWorkflow({
        catalogue,
        settings: buildSettingsStore(),
        client,
        confirm: async (_kind, _summary, action) => {
          if (confirmMode === 'refuse') throw new Error('Owner refused');
          if (confirmMode === 'drift' && state.deployments[0]) {
            state.deployments[0].etag = '"drifted"';
          }
          return action();
        },
        onChanged: () => {
          order.push('onChanged');
          app.nowEventHub.publish({ type: 'refresh' });
          app.nowEventHub.publish({ type: 'settings_changed', scope: 'models' });
        },
        sleep: async () => {},
        maxReadbackAttempts: 2,
      });

      const beforeCreateFrames = frames.length;
      order.length = 0;
      await workflow.create({ model: 'gpt-6-luna', version: '2026-10-15', sku: 'GlobalStandard', capacity: 20 });
      await waitForFrames(beforeCreateFrames + 2);
      expect(order.slice(-2)).toEqual(['invalidate', 'onChanged']);
      const createFrames = frames.slice(beforeCreateFrames);
      expect(createFrames.map((f) => ({ event: f.event, data: f.data }))).toEqual([
        { event: 'now', data: {} },
        { event: 'settings_changed', data: {} },
      ]);
      for (const frame of createFrames) {
        expect(isNowSseEvent({ event: frame.event, data: frame.data })).toBe(true);
        expect(frame.raw).not.toContain('gpt-6-luna');
      }

      const beforeUpdateFrames = frames.length;
      order.length = 0;
      await workflow.update('gpt-6-luna-2026-10-15', { capacity: 30 });
      await waitForFrames(beforeUpdateFrames + 2);
      expect(order.slice(-2)).toEqual(['invalidate', 'onChanged']);
      expect(frames.slice(beforeUpdateFrames).map((f) => ({ event: f.event, data: f.data }))).toEqual([
        { event: 'now', data: {} },
        { event: 'settings_changed', data: {} },
      ]);

      // 3. Refusal, post-approval drift, and verification timeout emit zero settings_changed SSE frames.
      const beforeNegativeFrames = frames.length;
      confirmMode = 'refuse';
      await expect(workflow.update('gpt-6-luna-2026-10-15', { capacity: 40 })).rejects.toThrow('Owner refused');

      confirmMode = 'drift';
      await expect(workflow.update('gpt-6-luna-2026-10-15', { capacity: 40 }))
        .rejects.toMatchObject({ statusCode: 409, code: 'stale_state' });

      confirmMode = 'approve';
      const pendingState: FakeArmState = {
        region: 'swedencentral',
        modelsPages: [baseModels()],
        deployments: [],
        writeProvisioningSequence: ['Creating', 'Creating', 'Creating'],
        writes: [],
        reads: [],
      };
      const pendingFetcher = createFakeArmFetcher(pendingState);
      const pendingWorkflow = createModelDeploymentWorkflow({
        catalogue: createArmModelCatalogueReader({ resourceId, getToken: async () => 'token', fetcher: pendingFetcher }),
        settings: buildSettingsStore(),
        client: createArmModelDeploymentClient({ resourceId, getToken: async () => 'token', fetcher: pendingFetcher }),
        confirm: async (_kind, _summary, action) => action(),
        onChanged: () => {
          app.nowEventHub.publish({ type: 'refresh' });
          app.nowEventHub.publish({ type: 'settings_changed', scope: 'models' });
        },
        sleep: async () => {},
        maxReadbackAttempts: 2,
      });
      await expect(pendingWorkflow.create({
        model: 'gpt-6-luna',
        version: '2026-10-15',
        sku: 'GlobalStandard',
        capacity: 20,
      })).rejects.toMatchObject({ statusCode: 503, code: 'verification_pending' });

      // Sentinel refresh proves no settings_changed frames were queued by any of the three non-verified outcomes.
      app.nowEventHub.publish({ type: 'refresh' });
      await waitForFrames(beforeNegativeFrames + 1);
      expect(frames.slice(beforeNegativeFrames).map((f) => f.event)).toEqual(['now']);

      // 4. Verified delete invalidates catalogue first, then emits now + settings_changed {}.
      const beforeDeleteFrames = frames.length;
      order.length = 0;
      await workflow.delete('gpt-6-luna-2026-10-15');
      await waitForFrames(beforeDeleteFrames + 2);
      expect(order.slice(-2)).toEqual(['invalidate', 'onChanged']);
      expect(frames.slice(beforeDeleteFrames).map((f) => ({ event: f.event, data: f.data }))).toEqual([
        { event: 'now', data: {} },
        { event: 'settings_changed', data: {} },
      ]);
      expect(internalSettingsEvents.filter((e) => e.scope === 'models')).toHaveLength(3);

      controller.abort();
      await readLoop;
    } finally {
      unsubscribeInternal();
      controller.abort();
      await app.close();
    }
  });

  it('PATCH version switches enforce full target regional availability and full target quota when quota pool changes (pre and post approval) while preserving shared usageName delta and same-version increments', async () => {
    const makeModels = (
      v1UsageName: string,
      v2UsageName: string,
      v1Lifecycle: string = 'GenerallyAvailable',
    ) => [
      {
        format: 'OpenAI',
        name: 'gpt-6-luna',
        version: '2026-01-01',
        lifecycleStatus: v1Lifecycle,
        capabilities: { chatCompletion: 'true' },
        skus: [{
          name: 'GlobalStandard',
          usageName: v1UsageName,
          capacity: { minimum: 1, maximum: 500, step: 1, default: 20 },
        }],
      },
      {
        format: 'OpenAI',
        name: 'gpt-6-luna',
        version: '2026-06-01',
        lifecycleStatus: 'GenerallyAvailable',
        capabilities: { chatCompletion: 'true' },
        skus: [{
          name: 'GlobalStandard',
          usageName: v2UsageName,
          capacity: { minimum: 1, maximum: 500, step: 1, default: 20 },
        }],
      },
    ];

    const makeDeployment = (version = '2026-01-01', capacity = 50): FakeArmDeployment => ({
      name: 'gpt-6-luna-prod',
      etag: '"etag-1"',
      sku: { name: 'GlobalStandard', capacity },
      properties: {
        provisioningState: 'Succeeded',
        model: { format: 'OpenAI', name: 'gpt-6-luna', version },
      },
    });

    const runScenario = (options: {
      v1UsageName: string;
      v2UsageName: string;
      v1Lifecycle?: string;
      capacitiesByVersion: Record<string, number>;
      usages: Array<{ name: string; limit: number; currentValue: number }>;
      onConfirm?: (state: {
        capacitiesByVersion: Record<string, number>;
        usages: Array<{ name: string; limit: number; currentValue: number }>;
      }) => void;
    }) => {
      const dynamic = {
        capacitiesByVersion: { ...options.capacitiesByVersion },
        usages: options.usages.map((u) => ({ ...u })),
      };
      const state: FakeArmState = {
        region: 'swedencentral',
        modelsPages: [makeModels(options.v1UsageName, options.v2UsageName, options.v1Lifecycle)],
        deployments: [makeDeployment()],
        writes: [],
        reads: [],
      };
      const baseFetcher = createFakeArmFetcher(state);
      const fetcher: typeof fetch = async (input, init) => {
        const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const url = new URL(rawUrl);
        if (url.pathname.endsWith('/providers/Microsoft.CognitiveServices/modelCapacities')) {
          const version = url.searchParams.get('modelVersion') ?? '';
          const avail = dynamic.capacitiesByVersion[version];
          state.reads.push(`GET ${url.pathname}${url.search}`);
          return jsonResponse({
            value: avail === undefined
              ? []
              : [{ location: 'swedencentral', properties: { skuName: 'GlobalStandard', availableCapacity: avail } }],
          });
        }
        if (/\/providers\/Microsoft\.CognitiveServices\/locations\/[^/]+\/usages$/u.test(url.pathname)) {
          state.reads.push(`GET ${url.pathname}${url.search}`);
          return jsonResponse({
            value: dynamic.usages.map((u) => ({
              name: { value: u.name },
              limit: u.limit,
              currentValue: u.currentValue,
            })),
          });
        }
        return baseFetcher(input, init);
      };
      const client = createArmModelDeploymentClient({ resourceId, getToken: async () => 'token', fetcher });
      const workflow = createModelDeploymentWorkflow({
        catalogue: createArmModelCatalogueReader({ resourceId, getToken: async () => 'token', fetcher }),
        settings: buildSettingsStore(),
        client,
        confirm: async (_kind, _summary, action) => {
          options.onConfirm?.(dynamic);
          return action();
        },
        sleep: async () => {},
        maxReadbackAttempts: 2,
      });
      return { workflow, state };
    };

    // 1. Different quota pool + unchanged capacity (50): insufficient target regional availability (20 < 50) blocks pre-approval with 0 writes.
    const lowAvailUnchanged = runScenario({
      v1UsageName: 'OpenAI.GlobalStandard.gpt-6-luna-v1',
      v2UsageName: 'OpenAI.GlobalStandard.gpt-6-luna-v2',
      capacitiesByVersion: { '2026-06-01': 20 },
      usages: [{ name: 'OpenAI.GlobalStandard.gpt-6-luna-v2', limit: 200, currentValue: 0 }],
    });
    await expect(lowAvailUnchanged.workflow.update('gpt-6-luna-prod', { version: '2026-06-01' }))
      .rejects.toMatchObject({ statusCode: 422, code: 'insufficient_capacity' });
    expect(lowAvailUnchanged.state.writes).toHaveLength(0);

    // 2. Different quota pool + reduced capacity (50 -> 30): insufficient target regional availability (20 < 30) blocks pre-approval.
    await expect(lowAvailUnchanged.workflow.update('gpt-6-luna-prod', { version: '2026-06-01', capacity: 30 }))
      .rejects.toMatchObject({ statusCode: 422, code: 'insufficient_capacity' });
    expect(lowAvailUnchanged.state.writes).toHaveLength(0);

    // 3. Different quota pool + unchanged/reduced capacity: insufficient target quota (20 < 30 and < 50) blocks pre-approval with 0 writes.
    const lowQuotaDifferentPool = runScenario({
      v1UsageName: 'OpenAI.GlobalStandard.gpt-6-luna-v1',
      v2UsageName: 'OpenAI.GlobalStandard.gpt-6-luna-v2',
      capacitiesByVersion: { '2026-06-01': 100 },
      usages: [{ name: 'OpenAI.GlobalStandard.gpt-6-luna-v2', limit: 100, currentValue: 80 }],
    });
    await expect(lowQuotaDifferentPool.workflow.update('gpt-6-luna-prod', { version: '2026-06-01' }))
      .rejects.toMatchObject({ statusCode: 422, code: 'insufficient_capacity' });
    await expect(lowQuotaDifferentPool.workflow.update('gpt-6-luna-prod', { version: '2026-06-01', capacity: 30 }))
      .rejects.toMatchObject({ statusCode: 422, code: 'insufficient_capacity' });
    expect(lowQuotaDifferentPool.state.writes).toHaveLength(0);

    // 4. Legitimate shared usageName pool (even when upgrading from a Deprecated version):
    //    unchanged capacity (50) with target regional availability 50 and shared pool quotaRemaining 0 SUCCEEDS!
    const sharedPoolOk = runScenario({
      v1UsageName: 'OpenAI.GlobalStandard.gpt-6-luna',
      v2UsageName: 'OpenAI.GlobalStandard.gpt-6-luna',
      v1Lifecycle: 'Deprecated',
      capacitiesByVersion: { '2026-06-01': 50 },
      usages: [{ name: 'OpenAI.GlobalStandard.gpt-6-luna', limit: 50, currentValue: 50 }],
    });
    const sharedUpdated = await sharedPoolOk.workflow.update('gpt-6-luna-prod', { version: '2026-06-01' });
    expect(sharedUpdated.version).toBe('2026-06-01');
    expect(sharedUpdated.capacity).toBe(50);
    expect(sharedPoolOk.state.writes).toHaveLength(1);

    // 5. Shared usageName pool still checks FULL target regional availability on version switch (40 < 50 fails).
    const sharedPoolLowRegional = runScenario({
      v1UsageName: 'OpenAI.GlobalStandard.gpt-6-luna',
      v2UsageName: 'OpenAI.GlobalStandard.gpt-6-luna',
      capacitiesByVersion: { '2026-06-01': 40 },
      usages: [{ name: 'OpenAI.GlobalStandard.gpt-6-luna', limit: 200, currentValue: 0 }],
    });
    await expect(sharedPoolLowRegional.workflow.update('gpt-6-luna-prod', { version: '2026-06-01' }))
      .rejects.toMatchObject({ statusCode: 422, code: 'insufficient_capacity' });
    expect(sharedPoolLowRegional.state.writes).toHaveLength(0);

    // 6. Same-version increment (50 -> 70, delta 20) still checks delta only (25 >= 20 succeeds).
    const sameVersionInc = runScenario({
      v1UsageName: 'OpenAI.GlobalStandard.gpt-6-luna-v1',
      v2UsageName: 'OpenAI.GlobalStandard.gpt-6-luna-v2',
      capacitiesByVersion: { '2026-01-01': 25 },
      usages: [{ name: 'OpenAI.GlobalStandard.gpt-6-luna-v1', limit: 75, currentValue: 50 }],
    });
    const incResult = await sameVersionInc.workflow.update('gpt-6-luna-prod', { capacity: 70 });
    expect(incResult.capacity).toBe(70);
    expect(sameVersionInc.state.writes).toHaveLength(1);

    // 7. Post-approval recheck: capacity/quota drops after approval -> rejected with 422 and ZERO ARM writes.
    const postApprovalAvailDrop = runScenario({
      v1UsageName: 'OpenAI.GlobalStandard.gpt-6-luna-v1',
      v2UsageName: 'OpenAI.GlobalStandard.gpt-6-luna-v2',
      capacitiesByVersion: { '2026-06-01': 100 },
      usages: [{ name: 'OpenAI.GlobalStandard.gpt-6-luna-v2', limit: 200, currentValue: 0 }],
      onConfirm: (dynamic) => { dynamic.capacitiesByVersion['2026-06-01'] = 10; },
    });
    await expect(postApprovalAvailDrop.workflow.update('gpt-6-luna-prod', { version: '2026-06-01', capacity: 30 }))
      .rejects.toMatchObject({ statusCode: 422, code: 'insufficient_capacity' });
    expect(postApprovalAvailDrop.state.writes).toHaveLength(0);

    const postApprovalQuotaDrop = runScenario({
      v1UsageName: 'OpenAI.GlobalStandard.gpt-6-luna-v1',
      v2UsageName: 'OpenAI.GlobalStandard.gpt-6-luna-v2',
      capacitiesByVersion: { '2026-06-01': 100 },
      usages: [{ name: 'OpenAI.GlobalStandard.gpt-6-luna-v2', limit: 200, currentValue: 0 }],
      onConfirm: (dynamic) => { dynamic.usages = [{ name: 'OpenAI.GlobalStandard.gpt-6-luna-v2', limit: 100, currentValue: 90 }]; },
    });
    await expect(postApprovalQuotaDrop.workflow.update('gpt-6-luna-prod', { version: '2026-06-01' }))
      .rejects.toMatchObject({ statusCode: 422, code: 'insufficient_capacity' });
    expect(postApprovalQuotaDrop.state.writes).toHaveLength(0);
  });

  it('readDiscoveryContext prioritizes actual create/PATCH targets beyond the first 5 versions without increasing fanout, pre/post approval, preserving known 0 vs 403', async () => {
    const eightVersions = (defaultIndices: number[]) =>
      Array.from({ length: 8 }, (_, idx) => {
        const version = `2026-0${idx + 1}-01`;
        return {
          format: 'OpenAI',
          name: 'gpt-6-luna',
          version,
          isDefaultVersion: defaultIndices.includes(idx),
          lifecycleStatus: 'GenerallyAvailable',
          capabilities: { chatCompletion: 'true' },
          skus: [{
            name: 'GlobalStandard',
            usageName: `OpenAI.GlobalStandard.gpt-6-luna-v${idx + 1}`,
            capacity: { minimum: 1, maximum: 500, step: 1, default: 20 },
          }],
        };
      });

    const buildEnv = (options: {
      defaultIndices: number[];
      deployments: FakeArmDeployment[];
      capacityByVersion: Record<string, number | '403'>;
      omitGetDeployment?: boolean;
      onConfirm?: (capacityByVersion: Record<string, number | '403'>) => void;
    }) => {
      const capMap: Record<string, number | '403'> = { ...options.capacityByVersion };
      const capacityQueries: string[] = [];
      const state: FakeArmState = {
        region: 'swedencentral',
        modelsPages: [eightVersions(options.defaultIndices)],
        deployments: options.deployments,
        writes: [],
        reads: [],
      };
      const baseFetcher = createFakeArmFetcher(state);
      const fetcher: typeof fetch = async (input, init) => {
        const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const url = new URL(rawUrl);
        if (url.pathname.endsWith('/providers/Microsoft.CognitiveServices/modelCapacities')) {
          const version = url.searchParams.get('modelVersion') ?? '';
          capacityQueries.push(version);
          const outcome = capMap[version];
          if (outcome === '403') return jsonResponse({ error: 'forbidden' }, 403);
          return jsonResponse({
            value: outcome === undefined
              ? []
              : [{ location: 'swedencentral', properties: { skuName: 'GlobalStandard', availableCapacity: outcome } }],
          });
        }
        return baseFetcher(input, init);
      };
      const rawClient = createArmModelDeploymentClient({ resourceId, getToken: async () => 'token', fetcher });
      const client = options.omitGetDeployment
        ? { ...rawClient, getDeployment: undefined }
        : rawClient;
      const workflow = createModelDeploymentWorkflow({
        catalogue: createArmModelCatalogueReader({ resourceId, getToken: async () => 'token', fetcher }),
        settings: buildSettingsStore(),
        client,
        confirm: async (_kind, _summary, action) => {
          options.onConfirm?.(capMap);
          return action();
        },
        sleep: async () => {},
        maxReadbackAttempts: 2,
      });
      return { workflow, state, capacityQueries };
    };

    // 1. Quick create (by_name) where default version is #8 (index 7, beyond first 5) with KNOWN 0 capacity:
    //    blocked pre-approval with 422 and queries ONLY version #8 (fanout = 1 <= 5).
    const quickZero = buildEnv({
      defaultIndices: [7],
      deployments: [],
      capacityByVersion: { '2026-08-01': 0 },
    });
    await expect(quickZero.workflow.create({ model: 'gpt-6-luna' }))
      .rejects.toMatchObject({ statusCode: 422, code: 'insufficient_capacity' });
    expect(quickZero.capacityQueries).toEqual(['2026-08-01']);
    expect(quickZero.state.writes).toHaveLength(0);

    // 2. Preserves known 0 vs unknown/403 + post-approval recheck:
    //    403 pre-approval stays unknown (does not block), then known 0 post-approval blocks with 422 and 0 writes.
    const quick403ThenZero = buildEnv({
      defaultIndices: [7],
      deployments: [],
      capacityByVersion: { '2026-08-01': '403' },
      onConfirm: (capMap) => { capMap['2026-08-01'] = 0; },
    });
    await expect(quick403ThenZero.workflow.create({ model: 'gpt-6-luna' }))
      .rejects.toMatchObject({ statusCode: 422, code: 'insufficient_capacity' });
    expect(quick403ThenZero.capacityQueries).toEqual(['2026-08-01', '2026-08-01']);
    expect(quick403ThenZero.state.writes).toHaveLength(0);

    // 3. Ambiguity data is retained across all 8 versions (two defaults at index 0 and 7 still fail 409 ambiguous_version, 0 wasted capacity calls).
    const ambiguous = buildEnv({
      defaultIndices: [0, 7],
      deployments: [],
      capacityByVersion: { '2026-01-01': 100, '2026-08-01': 100 },
    });
    await expect(ambiguous.workflow.create({ model: 'gpt-6-luna' }))
      .rejects.toMatchObject({ statusCode: 409, code: 'ambiguous_version' });
    expect(ambiguous.capacityQueries).toEqual([]);

    // 4. PATCH requested version #8 (index 7, beyond first 5) with client.getDeployment omitted:
    //    resolves live deployment from discovery list, checks version #8 pre-approval, blocks on known 0 with fanout = 1.
    const patchRequestedBeyond5 = buildEnv({
      defaultIndices: [7],
      deployments: [{
        name: 'gpt-6-luna-live',
        etag: '"etag-1"',
        sku: { name: 'GlobalStandard', capacity: 20 },
        properties: { provisioningState: 'Succeeded', model: { format: 'OpenAI', name: 'gpt-6-luna', version: '2026-01-01' } },
      }],
      capacityByVersion: { '2026-08-01': 0 },
      omitGetDeployment: true,
    });
    await expect(patchRequestedBeyond5.workflow.update('gpt-6-luna-live', { version: '2026-08-01' }))
      .rejects.toMatchObject({ statusCode: 422, code: 'insufficient_capacity' });
    expect(patchRequestedBeyond5.capacityQueries).toEqual(['2026-08-01']);
    expect(patchRequestedBeyond5.state.writes).toHaveLength(0);

    // 5. Capacity-only PATCH when current deployment is already on version #8 (index 7, beyond first 5):
    //    checks current version #8 pre-approval and post-approval with fanout = 1 per pass.
    const patchCurrentBeyond5PostDrop = buildEnv({
      defaultIndices: [7],
      deployments: [{
        name: 'gpt-6-luna-v8',
        etag: '"etag-8"',
        sku: { name: 'GlobalStandard', capacity: 20 },
        properties: { provisioningState: 'Succeeded', model: { format: 'OpenAI', name: 'gpt-6-luna', version: '2026-08-01' } },
      }],
      capacityByVersion: { '2026-08-01': 50 },
      onConfirm: (capMap) => { capMap['2026-08-01'] = 10; },
    });
    await expect(patchCurrentBeyond5PostDrop.workflow.update('gpt-6-luna-v8', { capacity: 40 }))
      .rejects.toMatchObject({ statusCode: 422, code: 'insufficient_capacity' });
    expect(patchCurrentBeyond5PostDrop.capacityQueries).toEqual(['2026-08-01', '2026-08-01']);
    expect(patchCurrentBeyond5PostDrop.state.writes).toHaveLength(0);
  });

  it('surfaces active Transcription vs compatible models in Settings/deployment-options and protects effective Voice and Transcription deployments from delete before and after approval', async () => {
    const state: FakeArmState = {
      region: 'swedencentral',
      modelsPages: [[
        ...baseModels(),
        {
          format: 'Microsoft',
          name: 'MAI-Transcribe-2-Streaming',
          version: '2026-08-06',
          isDefaultVersion: true,
          lifecycleStatus: 'GenerallyAvailable',
          capabilities: { transcription: 'true' },
          skus: [{ name: 'GlobalStandard', capacity: { minimum: 1, maximum: 100, step: 1, default: 10 } }],
        },
        {
          format: 'OpenAI',
          name: 'whisper',
          version: '001',
          isDefaultVersion: true,
          lifecycleStatus: 'GenerallyAvailable',
          capabilities: { audioTranscription: 'true' },
          skus: [{ name: 'Standard', capacity: { minimum: 1, maximum: 10, step: 1, default: 1 } }],
        },
      ]],
      deployments: [
        {
          name: 'gpt-realtime-2.1',
          etag: '"v1"',
          sku: { name: 'GlobalStandard', capacity: 10 },
          properties: {
            provisioningState: 'Succeeded',
            model: { format: 'OpenAI', name: 'gpt-realtime-2.1', version: '2026-07-07' },
          },
        },
        {
          name: 'MAI-Transcribe-2-Streaming',
          etag: '"t1"',
          sku: { name: 'GlobalStandard', capacity: 10 },
          properties: {
            provisioningState: 'Succeeded',
            model: { format: 'Microsoft', name: 'MAI-Transcribe-2-Streaming', version: '2026-08-06' },
          },
        },
        {
          name: 'whisper-unused',
          etag: '"w1"',
          sku: { name: 'Standard', capacity: 1 },
          properties: {
            provisioningState: 'Succeeded',
            model: { format: 'OpenAI', name: 'whisper', version: '001' },
          },
        },
      ],
      writes: [],
      reads: [],
    };
    const fetcher = createFakeArmFetcher(state);
    const client = createArmModelDeploymentClient({ resourceId, getToken: async () => 'token', fetcher });
    const catalogue = createArmModelCatalogueReader({ resourceId, getToken: async () => 'token', fetcher });
    let runtimeAssignments = {
      voice: 'gpt-realtime-2.1',
      transcription: 'MAI-Transcribe-2-Streaming',
    };
    const workflow = createModelDeploymentWorkflow({
      catalogue,
      settings: buildSettingsStore(),
      client,
      readRuntimeAssignments: () => runtimeAssignments,
      confirm: async (_kind, _summary, action) => action(),
      sleep: async () => {},
    });

    // 1. Legacy GET /models ARM catalogue omits non-legacy capability values so installed apps pass isModelCatalogue.
    const cat = await catalogue.read({ fresh: true });
    expect(cat.deployments.find((d) => d.name === 'MAI-Transcribe-2-Streaming')?.capabilities).toEqual([]);
    expect(cat.deployments.find((d) => d.name === 'whisper-unused')?.capabilities).toEqual([]);

    // 2. deployment-options marks active Voice + Transcription deployments inUse with activeRoles, while unused compatible whisper is not inUse.
    const options = await workflow.readDeploymentOptions();
    const existingByName = new Map(options.deployments.map((d) => [d.name, d]));
    expect(existingByName.get('gpt-realtime-2.1')).toMatchObject({
      capabilities: ['realtime'],
      activeRoles: ['voice'],
      inUse: true,
    });
    expect(existingByName.get('MAI-Transcribe-2-Streaming')).toMatchObject({
      capabilities: ['transcription'],
      activeRoles: ['transcription'],
      inUse: true,
    });
    expect(existingByName.get('whisper-unused')).toMatchObject({
      capabilities: ['transcription'],
      activeRoles: [],
      inUse: false,
    });

    // 3. Pre-approval delete protection blocks effective Voice and Transcription deployments (case-insensitive) with 409 conflict.
    await expect(workflow.delete('gpt-realtime-2.1')).rejects.toMatchObject({ statusCode: 409, code: 'conflict' });
    await expect(workflow.delete('mai-transcribe-2-streaming')).rejects.toMatchObject({ statusCode: 409, code: 'conflict' });
    expect(state.writes.filter((w) => w.method === 'DELETE')).toHaveLength(0);

    // 4. Post-approval delete protection blocks deletion if a deployment becomes the active Transcription assignment before approval finishes.
    const postApprovalWorkflow = createModelDeploymentWorkflow({
      catalogue,
      settings: buildSettingsStore(),
      client,
      readRuntimeAssignments: () => runtimeAssignments,
      confirm: async (_kind, _summary, action) => {
        runtimeAssignments = {
          voice: 'gpt-realtime-2.1',
          transcription: 'whisper-unused',
        };
        return action();
      },
      sleep: async () => {},
    });
    await expect(postApprovalWorkflow.delete('whisper-unused')).rejects.toMatchObject({ statusCode: 409, code: 'conflict' });
    expect(state.writes.filter((w) => w.method === 'DELETE')).toHaveLength(0);

    // 5. Unused compatible transcription model CAN be deleted when not assigned.
    runtimeAssignments = {
      voice: 'gpt-realtime-2.1',
      transcription: 'MAI-Transcribe-2-Streaming',
    };
    await workflow.delete('whisper-unused');
    expect(state.writes.filter((w) => w.method === 'DELETE')).toHaveLength(1);

    // 6. HTTP /settings exposes active read-only transcription + runtimeRoles, and PATCH /settings rejects roles.transcription.
    const app = Fastify();
    app.decorate('ownerObjectId', ownerObjectId);
    app.decorate('modelCatalogue', catalogue);
    app.decorate('settingsStore', buildSettingsStore());
    app.decorate('runtimeModelAssignments', () => runtimeAssignments);
    app.addHook('preHandler', async (req) => {
      req.principal = { objectId: ownerObjectId, name: 'Owner', issuer: 'test', scopes: [] };
    });
    registerSettingsRoutes(app);

    const getRes = await app.inject({ method: 'GET', url: '/settings' });
    expect(getRes.statusCode).toBe(200);
    const body = getRes.json() as {
      settings: { roles: Record<string, { model: string; reasoningEffort: string }> };
      options: {
        roles: Record<string, { models: string[]; readOnly?: boolean }>;
        runtimeRoles: {
          voice: { activeDeployment: string | null; deployed: boolean; readOnly: boolean };
          transcription: { activeDeployment: string | null; deployed: boolean; readOnly: boolean };
        };
      };
    };
    expect(body.settings.roles.transcription).toEqual({ model: 'MAI-Transcribe-2-Streaming', reasoningEffort: 'none' });
    expect(body.options.roles.transcription).toMatchObject({
      models: ['MAI-Transcribe-2-Streaming'],
      readOnly: true,
    });
    expect(body.options.runtimeRoles.voice).toMatchObject({
      activeDeployment: 'gpt-realtime-2.1',
      deployed: true,
      readOnly: true,
    });
    expect(body.options.runtimeRoles.transcription).toMatchObject({
      activeDeployment: 'MAI-Transcribe-2-Streaming',
      deployed: true,
      readOnly: true,
    });

    const patchRes = await app.inject({
      method: 'PATCH',
      url: '/settings',
      payload: { roles: { transcription: { model: 'whisper-unused' } } },
    });
    expect(patchRes.statusCode).toBe(400);
    await app.close();
  });

  it('discovers Microsoft-Decision-1.1 with dedicated decision capability honoring exact Microsoft format, excludes Deprecating Decision-1 from create options, creates deployment decision-1.1, and protects active serving decision deployment from deletion', async () => {
    const state: FakeArmState = {
      region: 'swedencentral',
      modelsPages: [[
        {
          format: 'Microsoft',
          name: 'Microsoft-Decision-1.1',
          version: '1',
          isDefaultVersion: true,
          lifecycleStatus: 'GenerallyAvailable',
          capabilities: { decision: 'true', chatCompletion: 'false' },
          skus: [
            { name: 'GlobalStandard', capacity: { minimum: 1, maximum: 100, step: 1, default: 60 } },
            { name: 'DataZoneStandard', capacity: { minimum: 1, maximum: 100, step: 1, default: 60 } },
          ],
        },
        {
          format: 'Microsoft',
          name: 'Microsoft-Decision-1',
          version: '1',
          isDefaultVersion: true,
          lifecycleStatus: 'Deprecating',
          capabilities: { decision: 'true', chatCompletion: 'false' },
          skus: [{ name: 'GlobalStandard', capacity: { minimum: 1, maximum: 100, step: 1, default: 60 } }],
        },
        {
          format: 'OpenAI',
          name: 'Microsoft-Decision-1.1',
          version: '1',
          lifecycleStatus: 'GenerallyAvailable',
          capabilities: { decision: 'true', chatCompletion: 'false' },
          skus: [{ name: 'GlobalStandard', capacity: { minimum: 1, maximum: 100, step: 1, default: 60 } }],
        },
      ]],
      deployments: [
        {
          name: 'decision-1',
          sku: { name: 'GlobalStandard', capacity: 60 },
          properties: {
            provisioningState: 'Succeeded',
            model: { format: 'Microsoft', name: 'Microsoft-Decision-1', version: '1' },
          },
        },
        {
          name: 'gpt-realtime-2.1',
          sku: { name: 'GlobalStandard', capacity: 5 },
          properties: {
            provisioningState: 'Succeeded',
            model: { format: 'OpenAI', name: 'gpt-realtime-2.1', version: '2026-08-01' },
          },
        },
      ],
      writes: [],
      reads: [],
    };
    const fetcher = createFakeArmFetcher(state);
    const client = createArmModelDeploymentClient({
      resourceId,
      getToken: async () => 'arm-token',
      fetcher,
    });
    const catalogue = createArmModelCatalogueReader({
      resourceId,
      getToken: async () => 'arm-token',
      fetcher,
    });
    let runtimeAssignments: { voice?: string; transcription?: string; decision?: string; decisionProviderConfigured?: boolean } = {
      voice: 'gpt-realtime-2.1',
      decision: 'decision-1.1',
      decisionProviderConfigured: true,
    };
    const settingsStore = {
      read: async () => ({
        'roles.chat.model': '"gpt-6.1-terra"',
        'roles.vision.model': '"gpt-6.1-terra"',
        'roles.image.model': '"gpt-6-luna"',
        'roles.voice.model': '"gpt-live-1.5"',
        'roles.embedding.model': '"text-embedding-3-small"',
      }),
      write: async () => {},
    };
    const workflow = createModelDeploymentWorkflow({
      catalogue,
      settings: settingsStore,
      client,
      readRuntimeAssignments: () => runtimeAssignments,
      confirm: async (_kind, _summary, action) => action(),
      sleep: async () => {},
    });

    // 1. Discovery lists only GA Microsoft-format Microsoft-Decision-1.1 with dedicated ['decision'] capability (never chat/voice).
    const options = await workflow.readDeploymentOptions!();
    expect(options.models).toHaveLength(1);
    expect(options.models[0]).toMatchObject({
      model: 'Microsoft-Decision-1.1',
      version: '1',
      format: 'Microsoft',
      capabilities: ['decision'],
    });
    const existingDecision1 = options.deployments.find((d) => d.name === 'decision-1');
    expect(existingDecision1).toMatchObject({
      model: 'Microsoft-Decision-1',
      capabilities: ['decision'],
      activeRoles: [],
      inUse: false,
    });

    // 2. Creating Microsoft-Decision-1.1 version '1' uses deployment name 'decision-1.1' and format 'Microsoft'.
    const created = await workflow.create({
      model: 'Microsoft-Decision-1.1',
      version: '1',
      sku: 'GlobalStandard',
      capacity: 60,
    });
    expect(created).toMatchObject({
      name: 'decision-1.1',
      model: 'Microsoft-Decision-1.1',
      version: '1',
      sku: 'GlobalStandard',
      capacity: 60,
    });
    const putWrite = state.writes.find((w) => w.method === 'PUT' && w.path.includes('/deployments/decision-1.1'));
    expect((putWrite?.body as { properties?: { model?: { format?: string } } })?.properties?.model?.format).toBe('Microsoft');

    // 3. Discovery now marks decision-1.1 as active serving decision deployment and blocks deletion pre-approval.
    const afterCreate = await workflow.readDeploymentOptions!();
    expect(afterCreate.deployments.find((d) => d.name === 'decision-1.1')).toMatchObject({
      model: 'Microsoft-Decision-1.1',
      capabilities: ['decision'],
      activeRoles: ['decision'],
      inUse: true,
    });
    await expect(workflow.delete('decision-1.1')).rejects.toMatchObject({ statusCode: 409, code: 'conflict' });
    expect(state.writes.filter((w) => w.method === 'DELETE')).toHaveLength(0);

    // 4. Post-approval protection blocks deleting decision-1 if runtime switches to decision-1 before approval finishes.
    const postApprovalWorkflow = createModelDeploymentWorkflow({
      catalogue,
      settings: settingsStore,
      client,
      readRuntimeAssignments: () => runtimeAssignments,
      confirm: async (_kind, _summary, action) => {
        runtimeAssignments = { ...runtimeAssignments, decision: 'decision-1' };
        return action();
      },
      sleep: async () => {},
    });
    await expect(postApprovalWorkflow.delete('decision-1')).rejects.toMatchObject({ statusCode: 409, code: 'conflict' });
    expect(state.writes.filter((w) => w.method === 'DELETE')).toHaveLength(0);

    // 5. GET /settings exposes options.decisionProviderModels and clean Voice visibility.
    runtimeAssignments = {
      voice: 'gpt-realtime-2.1',
      decision: 'decision-1.1',
      decisionProviderConfigured: true,
    };
    const app = Fastify();
    app.decorate('ownerObjectId', ownerObjectId);
    app.decorate('modelCatalogue', catalogue);
    app.decorate('settingsStore', settingsStore);
    app.decorate('runtimeModelAssignments', () => runtimeAssignments);
    app.addHook('preHandler', async (req) => {
      req.principal = { objectId: ownerObjectId, name: 'Owner', issuer: 'test', scopes: [] };
    });
    registerSettingsRoutes(app);

    const getRes = await app.inject({ method: 'GET', url: '/settings' });
    expect(getRes.statusCode).toBe(200);
    const body = getRes.json() as {
      settings: {
        decisions: { provider: string };
        roles: { voice: { model: string; reasoningEffort: string } };
      };
      options: {
        decisionProviders: string[];
        decisionProviderModels: {
          jev: { model: string };
          microsoft: { model: string; deployment: string; version: string; available: boolean };
        };
        roles: { voice: { models: string[]; reasoningEffortsByModel: Record<string, string[]> } };
      };
    };
    expect(body.settings.decisions.provider).toBe('jev');
    expect(body.options.decisionProviders).toEqual(['jev', 'microsoft']);
    expect(body.options.decisionProviderModels).toEqual({
      jev: { model: 'jev-latest' },
      microsoft: {
        model: 'Microsoft-Decision-1.1',
        deployment: 'decision-1.1',
        version: '1',
        available: true,
      },
    });
    expect(body.settings.roles.voice).toEqual({ model: 'gpt-realtime-2.1', reasoningEffort: 'none' });
    expect(body.options.roles.voice).toEqual({
      models: ['gpt-realtime-2.1'],
      reasoningEffortsByModel: { 'gpt-realtime-2.1': ['none'] },
    });

    // 6. HTTP GET /models preserves all live deployments (including MAI transcription and Microsoft Decision)
    //    and strictly passes the installed-client legacy isModelCatalogue validator (5 capabilities only, no extra keys).
    state.deployments.push({
      name: 'MAI-Transcribe-2-Streaming',
      sku: { name: 'GlobalStandard', capacity: 10 },
      properties: {
        provisioningState: 'Succeeded',
        model: { format: 'Microsoft', name: 'MAI-Transcribe-2-Streaming', version: '2026-08-06' },
      },
    });
    const modelsRes = await app.inject({ method: 'GET', url: '/models?fresh=1' });
    expect(modelsRes.statusCode).toBe(200);
    const modelsPayload = modelsRes.json() as {
      source: string;
      deployments: Array<{ name: string; model: string; capabilities: string[] }>;
    };
    const legacyAllowedCaps = new Set(['chat', 'responses', 'realtime', 'embeddings', 'image']);
    const legacyAllowedTopKeys = new Set(['source', 'deployments', 'reason']);
    const legacyAllowedDepKeys = new Set(['name', 'model', 'version', 'sku', 'capacity', 'capabilities', 'reasoningEfforts']);
    expect(Object.keys(modelsPayload).every((k) => legacyAllowedTopKeys.has(k))).toBe(true);
    expect(modelsPayload.deployments.map((d) => d.name).sort()).toEqual([
      'MAI-Transcribe-2-Streaming',
      'decision-1',
      'decision-1.1',
      'gpt-realtime-2.1',
    ]);
    for (const dep of modelsPayload.deployments) {
      expect(Object.keys(dep).every((k) => legacyAllowedDepKeys.has(k))).toBe(true);
      expect(dep.capabilities.every((c) => legacyAllowedCaps.has(c))).toBe(true);
    }
    expect(modelsPayload.deployments.find((d) => d.name === 'MAI-Transcribe-2-Streaming')?.capabilities).toEqual([]);
    expect(modelsPayload.deployments.find((d) => d.name === 'decision-1')?.capabilities).toEqual([]);
    expect(modelsPayload.deployments.find((d) => d.name === 'decision-1.1')?.capabilities).toEqual([]);
    expect(modelsPayload.deployments.find((d) => d.name === 'gpt-realtime-2.1')?.capabilities).toEqual(['realtime']);

    await app.close();
  });

  it('protects the live Foundry PI deployment from deletion before and after approval, and fails closed when live PI state is unreadable', async () => {
    const state: FakeArmState = {
      region: 'swedencentral',
      modelsPages: [[
        {
          format: 'OpenAI',
          name: 'gpt-6.1-terra',
          version: '2026-08-01',
          isDefaultVersion: true,
          lifecycleStatus: 'GenerallyAvailable',
          capabilities: { chatCompletion: 'true', responses: 'true' },
          skus: [{ name: 'GlobalStandard', capacity: { minimum: 1, maximum: 100, step: 1, default: 10 } }],
        },
        {
          format: 'OpenAI',
          name: 'gpt-6.2-sol',
          version: '2026-09-01',
          isDefaultVersion: true,
          lifecycleStatus: 'GenerallyAvailable',
          capabilities: { chatCompletion: 'true', responses: 'true' },
          skus: [{ name: 'GlobalStandard', capacity: { minimum: 1, maximum: 100, step: 1, default: 10 } }],
        },
      ]],
      deployments: [
        {
          name: 'gpt-6.1-terra',
          sku: { name: 'GlobalStandard', capacity: 10 },
          properties: {
            provisioningState: 'Succeeded',
            model: { format: 'OpenAI', name: 'gpt-6.1-terra', version: '2026-08-01' },
          },
        },
        {
          name: 'gpt-6.2-sol',
          sku: { name: 'GlobalStandard', capacity: 10 },
          properties: {
            provisioningState: 'Succeeded',
            model: { format: 'OpenAI', name: 'gpt-6.2-sol', version: '2026-09-01' },
          },
        },
      ],
      usages: [{ name: { value: 'OpenAI.GlobalStandard.gpt-6.2-sol' }, currentValue: 10, limit: 100 }],
      writes: [],
      reads: [],
    };
    const fetcher = createFakeArmFetcher(state);
    const client = createArmModelDeploymentClient({
      resourceId,
      getToken: async () => 'arm-token',
      fetcher,
    });
    const catalogue = createArmModelCatalogueReader({
      resourceId,
      getToken: async () => 'arm-token',
      fetcher,
    });
    const settingsStore = buildSettingsStore({
      'roles.chat.model': '"gpt-6.1-terra"',
      'roles.chat.reasoning': '"low"',
    });

    let livePiModel: string | null = 'gpt-6.2-sol';
    const workflow = createModelDeploymentWorkflow({
      catalogue,
      settings: settingsStore,
      client,
      readActivePiModel: async () => livePiModel,
      confirm: async (_kind, _summary, action) => action(),
      sleep: async () => {},
    });

    // Live PI deployment is marked inUse under role 'pi' even though roles.chat points to gpt-6.1-terra.
    const options = await workflow.readDeploymentOptions({ fresh: true });
    expect(options.deployments.find((d) => d.name === 'gpt-6.2-sol')).toMatchObject({
      activeRoles: ['pi'],
      inUse: true,
    });
    await expect(workflow.delete('gpt-6.2-sol')).rejects.toMatchObject({ statusCode: 409, code: 'conflict' });
    expect(state.writes.filter((w) => w.method === 'DELETE')).toHaveLength(0);

    // Post-approval protection blocks deleting gpt-6.2-sol if PI switches to it during approval.
    livePiModel = 'gpt-6.1-terra';
    const postApprovalWorkflow = createModelDeploymentWorkflow({
      catalogue,
      settings: settingsStore,
      client,
      readActivePiModel: async () => livePiModel,
      confirm: async (_kind, _summary, action) => {
        livePiModel = 'gpt-6.2-sol';
        return action();
      },
      sleep: async () => {},
    });
    await expect(postApprovalWorkflow.delete('gpt-6.2-sol')).rejects.toMatchObject({ statusCode: 409, code: 'conflict' });
    expect(state.writes.filter((w) => w.method === 'DELETE')).toHaveLength(0);

    // Fail-closed: if live PI state cannot be verified during delete, refuse deletion with 503.
    const unreadableWorkflow = createModelDeploymentWorkflow({
      catalogue,
      settings: settingsStore,
      client,
      readActivePiModel: async () => { throw new Error('foundry down'); },
      confirm: async (_kind, _summary, action) => action(),
      sleep: async () => {},
    });
    await expect(unreadableWorkflow.delete('gpt-6.2-sol')).rejects.toMatchObject({ statusCode: 503, code: 'unavailable' });
    expect(state.writes.filter((w) => w.method === 'DELETE')).toHaveLength(0);

    // Options view isolates PI outage: known non-PI active roles stay intact while non-protected deployments omit inUse/activeRoles rather than claiming unused.
    const degradedOptions = await unreadableWorkflow.readDeploymentOptions({ fresh: true });
    const terraOption = degradedOptions.deployments.find((d) => d.name === 'gpt-6.1-terra');
    expect(terraOption?.inUse).toBe(true);
    expect(terraOption?.activeRoles).toContain('chat');
    const solOption = degradedOptions.deployments.find((d) => d.name === 'gpt-6.2-sol');
    expect(solOption?.activeRoles).toBeUndefined();
    expect(solOption?.inUse).toBeUndefined();

    // PI's own saved model keeps its deployment protected even though no role or agent points there.
    livePiModel = 'gpt-6.1-terra';
    const ownModelWorkflow = createModelDeploymentWorkflow({
      catalogue,
      settings: { ...settingsStore, readInternal: async () => JSON.stringify({ model: 'gpt-6.2-sol', reasoningEffort: 'low' }) },
      client,
      readActivePiModel: async () => livePiModel,
      confirm: async (_kind, _summary, action) => action(),
      sleep: async () => {},
    });
    const protectedOptions = await ownModelWorkflow.readDeploymentOptions({ fresh: true });
    expect(protectedOptions.deployments.find((d) => d.name === 'gpt-6.2-sol'))
      .toMatchObject({ activeRoles: ['pi-background'], inUse: true });
    await expect(ownModelWorkflow.delete('gpt-6.2-sol')).rejects.toMatchObject({ statusCode: 409, code: 'conflict' });
    expect(state.writes.filter((w) => w.method === 'DELETE')).toHaveLength(0);
  });
});
