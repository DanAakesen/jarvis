import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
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
  sku: { name: string; capacity: number };
  properties: {
    provisioningState: string;
    model: { format: string; name: string; version: string };
    versionUpgradeOption?: string;
    raiPolicyName?: string;
  };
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
      return jsonResponse({ value: state.capacities ?? [] });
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
        const sku = body.sku as { name: string; capacity: number };
        existing.sku = { name: sku.name, capacity: sku.capacity };
        existing.etag = `"etag-${state.writes.length}"`;
      } else if (method === 'PUT' && body) {
        const sku = body.sku as { name: string; capacity: number };
        const props = body.properties as {
          model: { format: string; name: string; version: string };
          versionUpgradeOption?: string;
          raiPolicyName?: string;
        };
        const updated: FakeArmDeployment = {
          name,
          etag: `"etag-${state.writes.length}"`,
          sku: { name: sku.name, capacity: sku.capacity },
          properties: {
            provisioningState: state.writeProvisioningSequence?.[0] ?? 'Succeeded',
            model: props.model,
            ...(props.versionUpgradeOption !== undefined ? { versionUpgradeOption: props.versionUpgradeOption } : {}),
            ...(props.raiPolicyName !== undefined ? { raiPolicyName: props.raiPolicyName } : {}),
          },
        };
        if (existing) {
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
    const settingsBody = settingsRes.json() as { options: { roles: { chat: { models: string[] } } } };
    expect(settingsBody.options.roles.chat.models).toEqual(['gpt-6.1-terra']);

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
      { kind: 'delete', summary: 'Delete the Foundry model deployment gpt-6-luna-2026-10-15?' },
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
});
