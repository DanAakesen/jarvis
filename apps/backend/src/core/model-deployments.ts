import type { ModelCatalogue, ModelDeployment } from '@jarvis/contracts';
import type { FastifyInstance } from 'fastify';
import type { SettingsStore } from './settings.js';
import { isPiCall } from './pi-authority.js';
import { readSettings } from './settings.js';
import { ToolFailure, ToolRefusal, type JarvisTool } from './tool-registry.js';
import {
  accountResourceIdPattern,
  armApiVersion,
  inferCapabilities,
  isSafeArmUrl,
  readBoundedJson,
  routineModel,
  type ModelCatalogueReader,
} from './model-catalog.js';

const armScope = 'https://management.azure.com/.default';
const requestTimeoutMs = 10_000;
const maxPages = 20;
const maxModelsResponseBytes = 4 * 1024 * 1024;
const maxResponseBytes = 512 * 1024;
const maxModels = 2_000;
const maxDeployments = 1_000;
const maxRaiPolicies = 500;
const maxCapacitiesPerQuery = 500;
const maxCapacityQueries = 5;
const maxUsageNamesPerQuery = 15;
const defaultMaxReadbackAttempts = 12;
const defaultPollIntervalMs = 2_000;
const maxRetryAfterMs = 10_000;

const deploymentNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const safeIdentifierPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const safeSkuPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const safeUsageNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
const safeLocationPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;

export const deploymentVersionUpgradeOptions = [
  'OnceNewDefaultVersionAvailable',
  'OnceCurrentVersionExpired',
  'NoAutoUpgrade',
] as const;

export type DeploymentVersionUpgradeOption = typeof deploymentVersionUpgradeOptions[number];

export const editableDeploymentFields = [
  'capacity',
  'version',
  'versionUpgradeOption',
  'raiPolicyName',
] as const;

export type EditableDeploymentField = typeof editableDeploymentFields[number];

const interactivePayGoSkus = new Set(['standard', 'datazonestandard', 'globalstandard']);
const activeTransitionStates = new Set(['Accepted', 'Creating', 'Deleting', 'Moving']);
const terminalFailureStates = new Set(['Failed', 'Canceled', 'Disabled']);
const foundryProtectedRoles = ['chat', 'vision', 'image', 'voice', 'embedding'] as const;

export interface NewModelDeployment {
  readonly name: string;
  readonly format?: string;
  readonly model: string;
  readonly version: string;
  readonly sku: string;
  readonly capacity: number;
  readonly versionUpgradeOption?: DeploymentVersionUpgradeOption;
  readonly raiPolicyName?: string;
}

export interface CreateModelDeploymentInput {
  readonly model: string;
  readonly version?: string;
  readonly sku?: string;
  readonly capacity?: number;
  readonly versionUpgradeOption?: DeploymentVersionUpgradeOption;
  readonly raiPolicyName?: string;
}

export interface UpdateModelDeploymentInput {
  readonly capacity?: number;
  readonly version?: string;
  readonly versionUpgradeOption?: DeploymentVersionUpgradeOption;
  readonly raiPolicyName?: string;
}

export interface AcceptedModelDeployment extends NewModelDeployment {
  readonly status: 'accepted';
}

export interface DeploymentOptionSku {
  readonly sku: string;
  readonly minCapacity?: number;
  readonly maxCapacity?: number;
  readonly capacityStep?: number;
  readonly defaultCapacity?: number;
  readonly availableCapacity?: number;
  readonly quotaRemaining?: number;
  readonly regions?: readonly string[];
  readonly versionUpgradeOptions?: readonly DeploymentVersionUpgradeOption[];
  readonly supportsContentFilter?: boolean;
}

export interface DeploymentOptionModel {
  readonly model: string;
  readonly version: string;
  readonly format: string;
  readonly isDefaultVersion: boolean;
  readonly skus: readonly DeploymentOptionSku[];
}

export interface DeploymentOptionExisting {
  readonly name: string;
  readonly model: string;
  readonly version: string;
  readonly sku: string;
  readonly capacity: number;
  readonly provisioningState: string;
  readonly versionUpgradeOption?: DeploymentVersionUpgradeOption;
  readonly raiPolicyName?: string;
  readonly editableFields: readonly EditableDeploymentField[];
}

export interface DeploymentOptionsResponse {
  readonly schemaVersion: 1;
  readonly region?: string;
  readonly models: readonly DeploymentOptionModel[];
  readonly contentFilters?: readonly string[];
  readonly deployments: readonly DeploymentOptionExisting[];
}

export interface DeploymentOptionsFilter {
  readonly model?: string;
  readonly version?: string;
}

export interface ArmAccountModelSku {
  readonly name: string;
  readonly usageName?: string;
  readonly minCapacity?: number;
  readonly maxCapacity?: number;
  readonly capacityStep?: number;
  readonly defaultCapacity?: number;
  readonly allowedValues?: readonly number[];
}

export interface ArmAccountModel {
  readonly model: string;
  readonly version: string;
  readonly format: string;
  readonly isDefaultVersion: boolean;
  readonly lifecycleStatus?: string;
  readonly capabilities?: Record<string, unknown>;
  readonly skus: readonly ArmAccountModelSku[];
}

export interface ArmDeploymentRecord {
  readonly name: string;
  readonly etag?: string;
  readonly format?: string;
  readonly model: string;
  readonly version: string;
  readonly sku: string;
  readonly capacity: number;
  readonly provisioningState: string;
  readonly versionUpgradeOption?: DeploymentVersionUpgradeOption;
  readonly raiPolicyName?: string;
}

export interface ArmModelSkuCapacity {
  readonly location: string;
  readonly skuName: string;
  readonly availableCapacity: number;
}

export interface ArmWriteReceipt {
  readonly asyncOperationUrl?: string;
  readonly retryAfterMs?: number;
  readonly deployment?: ArmDeploymentRecord;
}

export interface ArmAsyncOperationStatus {
  readonly status: 'Running' | 'Succeeded' | 'Failed' | 'Canceled' | 'Unknown';
}

export interface ArmDeploymentUpdateRequest {
  readonly mode: 'sku_only' | 'full_put';
  readonly name: string;
  readonly format: string;
  readonly model: string;
  readonly version: string;
  readonly sku: string;
  readonly capacity: number;
  readonly versionUpgradeOption?: DeploymentVersionUpgradeOption;
  readonly raiPolicyName?: string;
}

export interface ModelDeploymentClient {
  create(deployment: NewModelDeployment, signal?: AbortSignal): Promise<ArmWriteReceipt | void>;
  delete(name: string, signal?: AbortSignal): Promise<ArmWriteReceipt | void>;
  update?(request: ArmDeploymentUpdateRequest, signal?: AbortSignal): Promise<ArmWriteReceipt | void>;
  readAccount?(signal?: AbortSignal): Promise<{ location?: string }>;
  listAccountModels?(signal?: AbortSignal): Promise<readonly ArmAccountModel[]>;
  listDeployments?(signal?: AbortSignal): Promise<readonly ArmDeploymentRecord[]>;
  getDeployment?(name: string, signal?: AbortSignal): Promise<ArmDeploymentRecord | null>;
  listRaiPolicies?(signal?: AbortSignal): Promise<readonly string[] | undefined>;
  listModelCapacities?(
    target: { readonly format: string; readonly model: string; readonly version: string },
    signal?: AbortSignal,
  ): Promise<readonly ArmModelSkuCapacity[] | undefined>;
  listUsages?(
    location: string,
    usageNames: readonly string[],
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<string, number> | undefined>;
  getAsyncOperationStatus?(url: string, signal?: AbortSignal): Promise<ArmAsyncOperationStatus>;
}

export interface PendingModelDeployment<T> {
  readonly name: string;
  readonly completion: Promise<T>;
}

export interface ModelDeploymentWorkflow {
  readDeploymentOptions?(filter?: DeploymentOptionsFilter, signal?: AbortSignal): Promise<DeploymentOptionsResponse>;
  startCreate(input: CreateModelDeploymentInput, signal?: AbortSignal): Promise<PendingModelDeployment<AcceptedModelDeployment>>;
  startUpdate?(
    name: string,
    input: UpdateModelDeploymentInput,
    signal?: AbortSignal,
  ): Promise<PendingModelDeployment<AcceptedModelDeployment>>;
  startDelete(
    name: string,
    signal?: AbortSignal,
    options?: { readonly alreadyConfirmed?: boolean },
  ): Promise<PendingModelDeployment<{ name: string; status: 'accepted' }>>;
  create(input: CreateModelDeploymentInput, signal?: AbortSignal): Promise<AcceptedModelDeployment>;
  update?(name: string, input: UpdateModelDeploymentInput, signal?: AbortSignal): Promise<AcceptedModelDeployment>;
  delete(
    name: string,
    signal?: AbortSignal,
    options?: { readonly alreadyConfirmed?: boolean },
  ): Promise<{ name: string; status: 'accepted' }>;
}

export type ModelDeploymentErrorStatus = 400 | 404 | 409 | 422 | 503;

export class ModelDeploymentError extends Error {
  constructor(
    readonly statusCode: ModelDeploymentErrorStatus,
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'ModelDeploymentError';
  }
}

interface ArmModelDeploymentClientOptions {
  readonly resourceId: string;
  readonly getToken: (scope: string, signal: AbortSignal) => Promise<string>;
  readonly fetcher?: typeof fetch;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positiveSafeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : undefined;
}

function isVersionUpgradeOption(value: unknown): value is DeploymentVersionUpgradeOption {
  return typeof value === 'string' && (deploymentVersionUpgradeOptions as readonly string[]).includes(value);
}

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header || !/^\d+$/u.test(header.trim())) return undefined;
  const seconds = Number(header.trim());
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.min(seconds * 1_000, maxRetryAfterMs);
}

function parseArmAccountModelSku(raw: unknown, fallbackMaxCapacity?: number): ArmAccountModelSku | null {
  if (!isObject(raw) || typeof raw.name !== 'string' || !safeSkuPattern.test(raw.name)) return null;
  const capacity = isObject(raw.capacity) ? raw.capacity : undefined;
  const minCapacity = positiveSafeInt(capacity?.minimum);
  const maxCapacity = positiveSafeInt(capacity?.maximum) ?? fallbackMaxCapacity;
  const capacityStep = positiveSafeInt(capacity?.step);
  const defaultCapacity = positiveSafeInt(capacity?.default);
  const rawAllowed = Array.isArray(capacity?.allowedValues) ? capacity.allowedValues : undefined;
  const allowedValues = rawAllowed
    ? rawAllowed.filter((entry): entry is number => typeof entry === 'number' && Number.isSafeInteger(entry) && entry >= 1)
    : undefined;
  const usageName = typeof raw.usageName === 'string' && safeUsageNamePattern.test(raw.usageName)
    ? raw.usageName
    : undefined;
  return {
    name: raw.name,
    ...(usageName ? { usageName } : {}),
    ...(minCapacity !== undefined ? { minCapacity } : {}),
    ...(maxCapacity !== undefined ? { maxCapacity } : {}),
    ...(capacityStep !== undefined ? { capacityStep } : {}),
    ...(defaultCapacity !== undefined ? { defaultCapacity } : {}),
    ...(allowedValues && allowedValues.length > 0 ? { allowedValues } : {}),
  };
}

function parseArmAccountModel(raw: unknown): ArmAccountModel | null {
  if (!isObject(raw)) return null;
  const model = raw.name;
  const version = raw.version;
  const format = raw.format;
  if (typeof model !== 'string' || !safeIdentifierPattern.test(model) ||
      typeof version !== 'string' || !safeIdentifierPattern.test(version) ||
      typeof format !== 'string' || !safeIdentifierPattern.test(format)) {
    return null;
  }
  const fallbackMaxCapacity = positiveSafeInt(raw.maxCapacity);
  const skus: ArmAccountModelSku[] = [];
  if (Array.isArray(raw.skus)) {
    for (const entry of raw.skus) {
      const parsed = parseArmAccountModelSku(entry, fallbackMaxCapacity);
      if (parsed && !skus.some((existing) => existing.name.toLowerCase() === parsed.name.toLowerCase())) {
        skus.push(parsed);
      }
    }
  }
  return {
    model,
    version,
    format,
    isDefaultVersion: raw.isDefaultVersion === true,
    ...(typeof raw.lifecycleStatus === 'string' && raw.lifecycleStatus.length > 0
      ? { lifecycleStatus: raw.lifecycleStatus }
      : {}),
    ...(isObject(raw.capabilities) ? { capabilities: raw.capabilities } : {}),
    skus,
  };
}

function parseArmDeploymentRecord(raw: unknown): ArmDeploymentRecord | null {
  if (!isObject(raw)) return null;
  const properties = raw.properties;
  const sku = raw.sku;
  if (!isObject(properties) || !isObject(properties.model) || !isObject(sku)) return null;
  const name = raw.name;
  const model = properties.model.name;
  const version = properties.model.version;
  const format = properties.model.format;
  const skuName = sku.name;
  const capacity = sku.capacity;
  if (typeof name !== 'string' || !deploymentNamePattern.test(name) ||
      typeof model !== 'string' || model.length < 1 || model.length > 128 ||
      typeof version !== 'string' || version.length < 1 || version.length > 128 ||
      typeof skuName !== 'string' || skuName.length < 1 || skuName.length > 64 ||
      typeof capacity !== 'number' || !Number.isSafeInteger(capacity) || capacity < 0) {
    return null;
  }
  const provisioningState = typeof properties.provisioningState === 'string' && properties.provisioningState.length > 0
    ? properties.provisioningState
    : 'Unknown';
  const versionUpgradeOption = isVersionUpgradeOption(properties.versionUpgradeOption)
    ? properties.versionUpgradeOption
    : undefined;
  const raiPolicyName = typeof properties.raiPolicyName === 'string' && properties.raiPolicyName.length > 0
    ? properties.raiPolicyName
    : undefined;
  const etag = typeof raw.etag === 'string' && raw.etag.length > 0 ? raw.etag : undefined;
  return {
    name,
    ...(etag ? { etag } : {}),
    ...(typeof format === 'string' && format.length > 0 ? { format } : {}),
    model,
    version,
    sku: skuName,
    capacity,
    provisioningState,
    ...(versionUpgradeOption ? { versionUpgradeOption } : {}),
    ...(raiPolicyName ? { raiPolicyName } : {}),
  };
}

function parseArmModelSkuCapacity(raw: unknown): ArmModelSkuCapacity | null {
  if (!isObject(raw) || !isObject(raw.properties)) return null;
  const location = raw.location;
  const skuName = raw.properties.skuName;
  const availableCapacity = raw.properties.availableCapacity;
  if (typeof location !== 'string' || !safeLocationPattern.test(location) ||
      typeof skuName !== 'string' || !safeSkuPattern.test(skuName) ||
      typeof availableCapacity !== 'number' || !Number.isFinite(availableCapacity) || availableCapacity < 0) {
    return null;
  }
  return { location, skuName, availableCapacity };
}

function parseAsyncOperationStatus(raw: unknown): ArmAsyncOperationStatus {
  if (!isObject(raw) || typeof raw.status !== 'string') return { status: 'Unknown' };
  const normalized = raw.status.toLowerCase();
  if (normalized === 'succeeded') return { status: 'Succeeded' };
  if (normalized === 'failed') return { status: 'Failed' };
  if (normalized === 'canceled' || normalized === 'cancelled') return { status: 'Canceled' };
  if (['inprogress', 'running', 'accepted', 'creating', 'updating', 'deleting', 'notstarted'].includes(normalized)) {
    return { status: 'Running' };
  }
  return { status: 'Unknown' };
}

export function createArmModelDeploymentClient({
  resourceId,
  getToken,
  fetcher = fetch,
}: ArmModelDeploymentClientOptions): ModelDeploymentClient {
  const match = accountResourceIdPattern.exec(resourceId);
  if (!match) throw new Error('Invalid Foundry account resource ID');
  const subscriptionId = match[1]!;
  const subscriptionCogPrefix = `/subscriptions/${subscriptionId}/providers/Microsoft.CognitiveServices`;
  const accountUrl = `https://management.azure.com${resourceId}`;
  const deploymentsPath = `${resourceId}/deployments`;
  const modelsPath = `${resourceId}/models`;
  const raiPoliciesPath = `${resourceId}/raiPolicies`;
  const modelCapacitiesPath = `${subscriptionCogPrefix}/modelCapacities`;

  function buildSignal(requestSignal?: AbortSignal): AbortSignal {
    return requestSignal
      ? AbortSignal.any([requestSignal, AbortSignal.timeout(requestTimeoutMs)])
      : AbortSignal.timeout(requestTimeoutMs);
  }

  async function bearerHeader(signal: AbortSignal): Promise<string> {
    const token = await getToken(armScope, signal);
    if (!token.trim() || /[\r\n]/u.test(token)) throw new Error('Foundry deployment identity token unavailable');
    return `${['Bear', 'er'].join('')} ${token}`;
  }

  function validAsyncHeader(response: Response): string | undefined {
    const candidate = response.headers.get('azure-asyncoperation') ?? response.headers.get('location');
    if (!candidate) return undefined;
    if (isSafeArmUrl(candidate, subscriptionCogPrefix) || isSafeArmUrl(candidate, resourceId)) {
      return candidate;
    }
    return undefined;
  }

  async function fetchPaginated(
    initialUrl: URL,
    expectedPathPrefix: string,
    maxBytesPerPage: number,
    maxItems: number,
    requestSignal?: AbortSignal,
  ): Promise<unknown[]> {
    const signal = buildSignal(requestSignal);
    const authorization = await bearerHeader(signal);
    const items: unknown[] = [];
    let next: URL | undefined = initialUrl;
    for (let page = 0; next && page < maxPages; page += 1) {
      const response = await fetcher(next, {
        headers: { Authorization: authorization, Accept: 'application/json' },
        redirect: 'error',
        signal,
      });
      if (response.redirected || !response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`Foundry ARM read failed (${response.status})`);
      }
      const body = await readBoundedJson(response, maxBytesPerPage);
      if (!isObject(body) || !Array.isArray(body.value)) {
        throw new Error('Foundry ARM paginated response was incomplete');
      }
      items.push(...body.value);
      if (items.length > maxItems) throw new Error('Foundry ARM response exceeded item limit');
      const nextLink = body.nextLink;
      if (nextLink === undefined || nextLink === null || nextLink === '') {
        next = undefined;
      } else if (typeof nextLink === 'string' && isSafeArmUrl(nextLink, expectedPathPrefix)) {
        next = new URL(nextLink);
      } else {
        throw new Error('Foundry ARM pagination link was invalid');
      }
    }
    if (next) throw new Error('Foundry ARM pagination exceeded page limit');
    return items;
  }

  async function writeRequest(
    method: 'PUT' | 'PATCH' | 'DELETE',
    name: string,
    payload?: Record<string, unknown>,
    requestSignal?: AbortSignal,
  ): Promise<ArmWriteReceipt> {
    if (!deploymentNamePattern.test(name)) throw new ModelDeploymentError(400, 'Invalid deployment name.', 'invalid_request');
    const signal = buildSignal(requestSignal);
    const authorization = await bearerHeader(signal);
    const url = new URL(`${accountUrl}/deployments/${encodeURIComponent(name)}`);
    url.searchParams.set('api-version', armApiVersion);
    const response = await fetcher(url, {
      method,
      headers: {
        Authorization: authorization,
        Accept: 'application/json',
        ...(payload ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
      redirect: 'error',
      signal,
    });
    const asyncOperationUrl = validAsyncHeader(response);
    const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
    if (response.redirected || !(response.ok || response.status === 202)) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Foundry model deployment request failed (${response.status})`);
    }
    let deployment: ArmDeploymentRecord | undefined;
    if (method !== 'DELETE' && response.status !== 204 && response.body) {
      try {
        const parsed = parseArmDeploymentRecord(await readBoundedJson(response, maxResponseBytes));
        if (parsed) deployment = parsed;
      } catch {
        // Non-JSON or empty body on 202 Accepted is valid; readback verifies state.
      }
    } else {
      await response.body?.cancel().catch(() => undefined);
    }
    return {
      ...(asyncOperationUrl ? { asyncOperationUrl } : {}),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...(deployment ? { deployment } : {}),
    };
  }

  return {
    async readAccount(requestSignal) {
      try {
        const signal = buildSignal(requestSignal);
        const authorization = await bearerHeader(signal);
        const url = new URL(accountUrl);
        url.searchParams.set('api-version', armApiVersion);
        const response = await fetcher(url, {
          headers: { Authorization: authorization, Accept: 'application/json' },
          redirect: 'error',
          signal,
        });
        if (response.redirected || !response.ok) {
          await response.body?.cancel().catch(() => undefined);
          return {};
        }
        const body = await readBoundedJson(response, maxResponseBytes);
        const location = isObject(body) && typeof body.location === 'string' && safeLocationPattern.test(body.location.trim())
          ? body.location.trim()
          : undefined;
        return location ? { location } : {};
      } catch {
        return {};
      }
    },

    async listAccountModels(requestSignal) {
      const url = new URL(`${accountUrl}/models`);
      url.searchParams.set('api-version', armApiVersion);
      const raw = await fetchPaginated(url, modelsPath, maxModelsResponseBytes, maxModels, requestSignal);
      const result: ArmAccountModel[] = [];
      for (const entry of raw) {
        const parsed = parseArmAccountModel(entry);
        if (parsed) result.push(parsed);
      }
      return result;
    },

    async listDeployments(requestSignal) {
      const url = new URL(`${accountUrl}/deployments`);
      url.searchParams.set('api-version', armApiVersion);
      const raw = await fetchPaginated(url, deploymentsPath, maxResponseBytes, maxDeployments, requestSignal);
      const result: ArmDeploymentRecord[] = [];
      for (const entry of raw) {
        const parsed = parseArmDeploymentRecord(entry);
        if (!parsed) throw new Error('Foundry deployment record was incomplete');
        result.push(parsed);
      }
      return result;
    },

    async getDeployment(name, requestSignal) {
      if (!deploymentNamePattern.test(name)) throw new ModelDeploymentError(400, 'Invalid deployment name.', 'invalid_request');
      const signal = buildSignal(requestSignal);
      const authorization = await bearerHeader(signal);
      const url = new URL(`${accountUrl}/deployments/${encodeURIComponent(name)}`);
      url.searchParams.set('api-version', armApiVersion);
      const response = await fetcher(url, {
        headers: { Authorization: authorization, Accept: 'application/json' },
        redirect: 'error',
        signal,
      });
      if (response.status === 404) {
        await response.body?.cancel().catch(() => undefined);
        return null;
      }
      if (response.redirected || !response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`Foundry deployment readback failed (${response.status})`);
      }
      const parsed = parseArmDeploymentRecord(await readBoundedJson(response, maxResponseBytes));
      if (!parsed) throw new Error('Foundry deployment readback was incomplete');
      return parsed;
    },

    async listRaiPolicies(requestSignal) {
      try {
        const url = new URL(`${accountUrl}/raiPolicies`);
        url.searchParams.set('api-version', armApiVersion);
        const raw = await fetchPaginated(url, raiPoliciesPath, maxResponseBytes, maxRaiPolicies, requestSignal);
        const names = new Set<string>();
        for (const entry of raw) {
          if (isObject(entry) && typeof entry.name === 'string' && safeIdentifierPattern.test(entry.name)) {
            names.add(entry.name);
          }
        }
        return [...names].sort((a, b) => a.localeCompare(b));
      } catch {
        return undefined;
      }
    },

    async listModelCapacities(target, requestSignal) {
      if (!safeIdentifierPattern.test(target.format) ||
          !safeIdentifierPattern.test(target.model) ||
          !safeIdentifierPattern.test(target.version)) {
        return undefined;
      }
      try {
        const url = new URL(`https://management.azure.com${modelCapacitiesPath}`);
        url.searchParams.set('api-version', armApiVersion);
        url.searchParams.set('modelFormat', target.format);
        url.searchParams.set('modelName', target.model);
        url.searchParams.set('modelVersion', target.version);
        const raw = await fetchPaginated(url, modelCapacitiesPath, maxResponseBytes, maxCapacitiesPerQuery, requestSignal);
        const result: ArmModelSkuCapacity[] = [];
        for (const entry of raw) {
          const parsed = parseArmModelSkuCapacity(entry);
          if (parsed) result.push(parsed);
        }
        return result;
      } catch {
        return undefined;
      }
    },

    async listUsages(location, usageNames, requestSignal) {
      if (!safeLocationPattern.test(location)) return undefined;
      const validNames = [...new Set(usageNames.filter((name) => safeUsageNamePattern.test(name)))]
        .slice(0, maxUsageNamesPerQuery);
      if (validNames.length === 0) return undefined;
      try {
        const usagesPath = `${subscriptionCogPrefix}/locations/${encodeURIComponent(location)}/usages`;
        const url = new URL(`https://management.azure.com${usagesPath}`);
        url.searchParams.set('api-version', armApiVersion);
        url.searchParams.set('$filter', validNames.map((name) => `name.value eq '${name}'`).join(' or '));
        const raw = await fetchPaginated(url, usagesPath, maxResponseBytes, maxCapacitiesPerQuery, requestSignal);
        const remaining = new Map<string, number>();
        for (const entry of raw) {
          if (!isObject(entry) || !isObject(entry.name) || typeof entry.name.value !== 'string') continue;
          const limit = typeof entry.limit === 'number' && Number.isFinite(entry.limit) && entry.limit >= 0
            ? entry.limit
            : undefined;
          const current = typeof entry.currentValue === 'number' && Number.isFinite(entry.currentValue) && entry.currentValue >= 0
            ? entry.currentValue
            : undefined;
          if (limit !== undefined && current !== undefined) {
            remaining.set(entry.name.value.toLowerCase(), Math.max(0, limit - current));
          }
        }
        return remaining;
      } catch {
        return undefined;
      }
    },

    async getAsyncOperationStatus(asyncUrl, requestSignal) {
      if (!isSafeArmUrl(asyncUrl, subscriptionCogPrefix) && !isSafeArmUrl(asyncUrl, resourceId)) {
        return { status: 'Unknown' };
      }
      try {
        const signal = buildSignal(requestSignal);
        const authorization = await bearerHeader(signal);
        const response = await fetcher(new URL(asyncUrl), {
          headers: { Authorization: authorization, Accept: 'application/json' },
          redirect: 'error',
          signal,
        });
        if (response.redirected || !response.ok) {
          await response.body?.cancel().catch(() => undefined);
          return { status: 'Unknown' };
        }
        return parseAsyncOperationStatus(await readBoundedJson(response, maxResponseBytes));
      } catch {
        return { status: 'Unknown' };
      }
    },

    create(deployment, signal) {
      return writeRequest('PUT', deployment.name, {
        sku: { name: deployment.sku, capacity: deployment.capacity },
        properties: {
          model: {
            format: deployment.format ?? 'OpenAI',
            name: deployment.model,
            version: deployment.version,
          },
          ...(deployment.versionUpgradeOption !== undefined
            ? { versionUpgradeOption: deployment.versionUpgradeOption }
            : {}),
          ...(deployment.raiPolicyName !== undefined
            ? { raiPolicyName: deployment.raiPolicyName }
            : {}),
        },
      }, signal);
    },

    update(request, signal) {
      if (request.mode === 'sku_only') {
        return writeRequest('PATCH', request.name, {
          sku: { name: request.sku, capacity: request.capacity },
        }, signal);
      }
      return writeRequest('PUT', request.name, {
        sku: { name: request.sku, capacity: request.capacity },
        properties: {
          model: {
            format: request.format,
            name: request.model,
            version: request.version,
          },
          ...(request.versionUpgradeOption !== undefined
            ? { versionUpgradeOption: request.versionUpgradeOption }
            : {}),
          ...(request.raiPolicyName !== undefined
            ? { raiPolicyName: request.raiPolicyName }
            : {}),
        },
      }, signal);
    },

    delete(name, signal) {
      return writeRequest('DELETE', name, undefined, signal);
    },
  };
}

interface ModelDeploymentWorkflowOptions {
  readonly catalogue: ModelCatalogueReader;
  readonly settings: SettingsStore;
  readonly client: ModelDeploymentClient;
  readonly confirm: <T>(
    actionKind: 'model_deployment',
    summary: string,
    action: () => Promise<T>,
    signal?: AbortSignal,
  ) => Promise<T>;
  readonly onChanged?: () => void;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly pollIntervalMs?: number;
  readonly maxReadbackAttempts?: number;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    signal?.throwIfAborted();
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isArmCatalogue(catalogue: ModelCatalogue): boolean {
  return catalogue.source === 'arm';
}

function deploymentNameFor(model: string, version: string): string {
  const name = `${model}-${version}`;
  if (!deploymentNamePattern.test(name)) {
    throw new ModelDeploymentError(400, 'The model and version do not produce a valid deployment name.', 'invalid_request');
  }
  return name;
}

function isCompatibleAccountModel(entry: ArmAccountModel): boolean {
  if (entry.lifecycleStatus?.toLowerCase() === 'deprecated') return false;
  return inferCapabilities(entry.model, entry.capabilities).length > 0;
}

function validateCapacityAgainstSku(
  capacity: number,
  sku: ArmAccountModelSku,
  extraDelta: number,
  availableCapacity?: number,
  quotaRemaining?: number,
): void {
  if (sku.minCapacity !== undefined && capacity < sku.minCapacity) {
    throw new ModelDeploymentError(
      422,
      `Capacity ${capacity} is below the minimum (${sku.minCapacity}) for SKU ${sku.name}.`,
      'unsupported_capacity',
    );
  }
  if (sku.maxCapacity !== undefined && capacity > sku.maxCapacity) {
    throw new ModelDeploymentError(
      422,
      `Capacity ${capacity} exceeds the maximum (${sku.maxCapacity}) for SKU ${sku.name}.`,
      'unsupported_capacity',
    );
  }
  if (sku.allowedValues && sku.allowedValues.length > 0 && !sku.allowedValues.includes(capacity)) {
    throw new ModelDeploymentError(
      422,
      `Capacity ${capacity} is not in the allowed values (${sku.allowedValues.join(', ')}) for SKU ${sku.name}.`,
      'unsupported_capacity',
    );
  } else if (sku.capacityStep !== undefined && sku.capacityStep > 1) {
    const base = sku.minCapacity ?? 0;
    if ((capacity - base) % sku.capacityStep !== 0) {
      throw new ModelDeploymentError(
        422,
        `Capacity ${capacity} must align with step ${sku.capacityStep} (starting at ${base}) for SKU ${sku.name}.`,
        'unsupported_capacity',
      );
    }
  }
  if (extraDelta > 0 && availableCapacity !== undefined && extraDelta > availableCapacity) {
    throw new ModelDeploymentError(
      422,
      `Requested capacity requires ${extraDelta} additional units, exceeding available capacity (${availableCapacity}) for SKU ${sku.name}.`,
      'insufficient_capacity',
    );
  }
  if (extraDelta > 0 && quotaRemaining !== undefined && extraDelta > quotaRemaining) {
    throw new ModelDeploymentError(
      422,
      `Requested capacity requires ${extraDelta} additional units, exceeding remaining quota (${quotaRemaining}) for SKU ${sku.name}.`,
      'insufficient_capacity',
    );
  }
}

function skuSupportsVersionUpgrade(
  format: string,
  deployments: readonly ArmDeploymentRecord[],
  model: string,
): readonly DeploymentVersionUpgradeOption[] | undefined {
  if (format.toLowerCase() === 'openai') return [...deploymentVersionUpgradeOptions];
  if (deployments.some((d) =>
    d.model.toLowerCase() === model.toLowerCase() &&
    (!d.format || d.format.toLowerCase() === format.toLowerCase()) &&
    d.versionUpgradeOption !== undefined)) {
    return [...deploymentVersionUpgradeOptions];
  }
  return undefined;
}

function skuSupportsContentFilter(
  format: string,
  contentFilters: readonly string[] | undefined,
  deployments: readonly ArmDeploymentRecord[],
  model: string,
): boolean | undefined {
  if (!contentFilters || contentFilters.length === 0) return undefined;
  if (format.toLowerCase() === 'openai') return true;
  if (deployments.some((d) =>
    d.model.toLowerCase() === model.toLowerCase() &&
    (!d.format || d.format.toLowerCase() === format.toLowerCase()) &&
    d.raiPolicyName !== undefined)) {
    return true;
  }
  return undefined;
}

function computeEditableFields(
  deployment: ArmDeploymentRecord,
  compatibleModels: readonly ArmAccountModel[],
  contentFilters: readonly string[] | undefined,
): EditableDeploymentField[] {
  if (deployment.provisioningState !== 'Succeeded') return [];
  const fields: EditableDeploymentField[] = [];
  const sameModelVersions = compatibleModels.filter((entry) =>
    entry.model.toLowerCase() === deployment.model.toLowerCase() &&
    (!deployment.format || entry.format.toLowerCase() === deployment.format.toLowerCase()));
  const currentModel = sameModelVersions.find((entry) => entry.version === deployment.version);
  const currentSku = currentModel?.skus.find((sku) => sku.name.toLowerCase() === deployment.sku.toLowerCase());

  if (currentSku) {
    const hasMultipleAllowed = currentSku.allowedValues !== undefined && currentSku.allowedValues.length > 1;
    const hasRange = currentSku.minCapacity !== undefined &&
      currentSku.maxCapacity !== undefined &&
      currentSku.maxCapacity > currentSku.minCapacity;
    if (hasMultipleAllowed || hasRange) {
      fields.push('capacity');
    }
  }

  const hasAlternativeVersion = sameModelVersions.some((entry) =>
    entry.version !== deployment.version &&
    entry.skus.some((sku) => sku.name.toLowerCase() === deployment.sku.toLowerCase()));
  if (hasAlternativeVersion) {
    fields.push('version');
  }

  const isOpenAi = deployment.format?.toLowerCase() === 'openai';
  if (deployment.versionUpgradeOption !== undefined || isOpenAi) {
    fields.push('versionUpgradeOption');
  }

  if (contentFilters && contentFilters.length > 0 && (deployment.raiPolicyName !== undefined || isOpenAi)) {
    fields.push('raiPolicyName');
  }

  return fields;
}

function formatCreateSummary(deployment: NewModelDeployment): string {
  const details = [
    ...(deployment.format ? [`format ${deployment.format}`] : []),
    `SKU ${deployment.sku}`,
    `capacity ${deployment.capacity}`,
    ...(deployment.versionUpgradeOption ? [`upgrade policy ${deployment.versionUpgradeOption}`] : []),
    ...(deployment.raiPolicyName ? [`content filter ${deployment.raiPolicyName}`] : []),
  ];
  return `Deploy ${deployment.model} version ${deployment.version} as ${deployment.name} (${details.join(', ')}).`;
}

function formatUpdateSummary(
  current: ArmDeploymentRecord,
  target: ArmDeploymentUpdateRequest,
  patch: UpdateModelDeploymentInput,
): string {
  const changes: string[] = [];
  if (patch.version !== undefined && patch.version !== current.version) {
    changes.push(`version ${current.version} -> ${target.version}`);
  }
  if (patch.capacity !== undefined && patch.capacity !== current.capacity) {
    changes.push(`capacity ${current.capacity} -> ${target.capacity}`);
  }
  if (patch.versionUpgradeOption !== undefined && patch.versionUpgradeOption !== current.versionUpgradeOption) {
    changes.push(`upgrade policy ${current.versionUpgradeOption ?? 'unset'} -> ${target.versionUpgradeOption}`);
  }
  if (patch.raiPolicyName !== undefined && patch.raiPolicyName !== current.raiPolicyName) {
    changes.push(`content filter ${current.raiPolicyName ?? 'unset'} -> ${target.raiPolicyName}`);
  }
  const resulting = [
    `version ${target.version}`,
    `SKU ${target.sku}`,
    `capacity ${target.capacity}`,
    ...(target.versionUpgradeOption ? [`upgrade policy ${target.versionUpgradeOption}`] : []),
    ...(target.raiPolicyName ? [`content filter ${target.raiPolicyName}`] : []),
  ];
  return `Update deployment ${current.name} (model ${current.model}): ${changes.join(', ')} (resulting: ${resulting.join(', ')}).`;
}

function deploymentMatchesExpected(
  live: ArmDeploymentRecord,
  expected: {
    readonly name: string;
    readonly model: string;
    readonly version: string;
    readonly sku: string;
    readonly capacity: number;
    readonly versionUpgradeOption?: DeploymentVersionUpgradeOption;
    readonly raiPolicyName?: string;
  },
): boolean {
  if (live.name !== expected.name) return false;
  if (live.model.toLowerCase() !== expected.model.toLowerCase()) return false;
  if (live.version !== expected.version) return false;
  if (live.sku.toLowerCase() !== expected.sku.toLowerCase()) return false;
  if (live.capacity !== expected.capacity) return false;
  if (expected.versionUpgradeOption !== undefined && live.versionUpgradeOption !== expected.versionUpgradeOption) {
    return false;
  }
  if (expected.raiPolicyName !== undefined && live.raiPolicyName !== expected.raiPolicyName) {
    return false;
  }
  return true;
}

function deploymentDrifted(snapshot: ArmDeploymentRecord, live: ArmDeploymentRecord): boolean {
  if (snapshot.etag !== undefined && live.etag !== snapshot.etag) return true;
  return snapshot.model !== live.model ||
    snapshot.format !== live.format ||
    snapshot.version !== live.version ||
    snapshot.sku !== live.sku ||
    snapshot.capacity !== live.capacity ||
    snapshot.versionUpgradeOption !== live.versionUpgradeOption ||
    snapshot.raiPolicyName !== live.raiPolicyName;
}

function parseCreateInputMode(input: CreateModelDeploymentInput): 'by_name' | 'detailed' {
  if (typeof input.model !== 'string' || !safeIdentifierPattern.test(input.model)) {
    throw new ModelDeploymentError(400, 'Invalid model name.', 'invalid_request');
  }
  const hasAnyDetailed = input.version !== undefined ||
    input.sku !== undefined ||
    input.capacity !== undefined ||
    input.versionUpgradeOption !== undefined ||
    input.raiPolicyName !== undefined;
  if (!hasAnyDetailed) return 'by_name';
  if (typeof input.version !== 'string' || !safeIdentifierPattern.test(input.version) ||
      typeof input.sku !== 'string' || !safeSkuPattern.test(input.sku) ||
      typeof input.capacity !== 'number' || !Number.isSafeInteger(input.capacity) ||
      input.capacity < 1 || input.capacity > 100_000) {
    throw new ModelDeploymentError(
      400,
      'Provide either { model } alone or all of { model, version, sku, capacity }.',
      'invalid_request',
    );
  }
  if (input.versionUpgradeOption !== undefined && !isVersionUpgradeOption(input.versionUpgradeOption)) {
    throw new ModelDeploymentError(400, 'Invalid versionUpgradeOption.', 'invalid_request');
  }
  if (input.raiPolicyName !== undefined &&
      (typeof input.raiPolicyName !== 'string' || !safeIdentifierPattern.test(input.raiPolicyName))) {
    throw new ModelDeploymentError(400, 'Invalid raiPolicyName.', 'invalid_request');
  }
  return 'detailed';
}

function validateUpdateInput(input: UpdateModelDeploymentInput): EditableDeploymentField[] {
  const requested: EditableDeploymentField[] = [];
  if (input.capacity !== undefined) {
    if (typeof input.capacity !== 'number' || !Number.isSafeInteger(input.capacity) ||
        input.capacity < 1 || input.capacity > 100_000) {
      throw new ModelDeploymentError(400, 'Invalid capacity.', 'invalid_request');
    }
    requested.push('capacity');
  }
  if (input.version !== undefined) {
    if (typeof input.version !== 'string' || !safeIdentifierPattern.test(input.version)) {
      throw new ModelDeploymentError(400, 'Invalid model version.', 'invalid_request');
    }
    requested.push('version');
  }
  if (input.versionUpgradeOption !== undefined) {
    if (!isVersionUpgradeOption(input.versionUpgradeOption)) {
      throw new ModelDeploymentError(400, 'Invalid versionUpgradeOption.', 'invalid_request');
    }
    requested.push('versionUpgradeOption');
  }
  if (input.raiPolicyName !== undefined) {
    if (typeof input.raiPolicyName !== 'string' || !safeIdentifierPattern.test(input.raiPolicyName)) {
      throw new ModelDeploymentError(400, 'Invalid raiPolicyName.', 'invalid_request');
    }
    requested.push('raiPolicyName');
  }
  if (requested.length === 0) {
    throw new ModelDeploymentError(400, 'At least one editable field must be provided.', 'invalid_request');
  }
  return requested;
}

function requireLegacyModel(catalogue: ModelCatalogue, model: string): void {
  if (!isArmCatalogue(catalogue)) {
    throw new ModelDeploymentError(503, 'The live Foundry model catalogue is unavailable.', 'unavailable');
  }
  if (!catalogue.deployments.some((deployment) => deployment.model === model)) {
    throw new ModelDeploymentError(400, 'Only models in the live Foundry catalogue can be deployed.', 'unsupported_model');
  }
}

function requireUnusedDeploymentFromCatalogue(
  catalogue: ModelCatalogue,
  settings: Awaited<ReturnType<typeof readSettings>>,
  name: string,
): ModelDeployment {
  if (!isArmCatalogue(catalogue)) {
    throw new ModelDeploymentError(503, 'The live Foundry model catalogue is unavailable.', 'unavailable');
  }
  const deployment = catalogue.deployments.find((candidate) => candidate.name === name);
  if (!deployment) throw new ModelDeploymentError(404, 'Foundry model deployment not found.', 'not_found');
  if (name === routineModel || foundryProtectedRoles.some((role) => settings.roles[role].model === name)) {
    throw new ModelDeploymentError(409, 'This deployment is selected by a model role and cannot be deleted.', 'conflict');
  }
  return deployment;
}

function requireUnusedDeploymentRecord(
  deployments: readonly ArmDeploymentRecord[],
  settings: Awaited<ReturnType<typeof readSettings>>,
  name: string,
): ArmDeploymentRecord {
  const deployment = deployments.find((candidate) => candidate.name === name);
  if (!deployment) throw new ModelDeploymentError(404, 'Foundry model deployment not found.', 'not_found');
  if (activeTransitionStates.has(deployment.provisioningState)) {
    throw new ModelDeploymentError(
      409,
      `Deployment ${name} is currently ${deployment.provisioningState} and cannot be deleted right now.`,
      'conflict',
    );
  }
  if (name === routineModel || foundryProtectedRoles.some((role) => settings.roles[role].model === name)) {
    throw new ModelDeploymentError(409, 'This deployment is selected by a model role and cannot be deleted.', 'conflict');
  }
  return deployment;
}

export function createModelDeploymentWorkflow({
  catalogue,
  settings,
  client,
  confirm,
  onChanged,
  sleep = defaultSleep,
  pollIntervalMs = defaultPollIntervalMs,
  maxReadbackAttempts = defaultMaxReadbackAttempts,
}: ModelDeploymentWorkflowOptions): ModelDeploymentWorkflow {
  const pending = new Set<string>();
  const supportsAccountDiscovery = typeof client.listAccountModels === 'function' &&
    typeof client.listDeployments === 'function';

  function start<T>(
    name: string,
    summary: string,
    signal: AbortSignal | undefined,
    action: () => Promise<T>,
    options?: { readonly alreadyConfirmed?: boolean },
  ): PendingModelDeployment<T> {
    const key = name.toLowerCase();
    if (pending.has(key)) {
      throw new ModelDeploymentError(409, 'A request for this deployment is already pending.', 'conflict');
    }
    pending.add(key);
    const completion = Promise.resolve()
      .then(() => (options?.alreadyConfirmed ? action() : confirm('model_deployment', summary, action, signal)))
      .finally(() => pending.delete(key));
    void completion.catch(() => undefined);
    return { name, completion };
  }

  async function readDiscoveryContext(
    filter?: DeploymentOptionsFilter,
    signal?: AbortSignal,
    includeOptionalCapacityAndUsage = false,
  ): Promise<{
    readonly region?: string;
    readonly accountModels: readonly ArmAccountModel[];
    readonly compatibleModels: readonly ArmAccountModel[];
    readonly deployments: readonly ArmDeploymentRecord[];
    readonly contentFilters?: readonly string[];
    readonly capacitiesByModelKey: ReadonlyMap<string, readonly ArmModelSkuCapacity[]>;
    readonly usagesByName?: ReadonlyMap<string, number>;
  }> {
    if (!supportsAccountDiscovery) {
      throw new ModelDeploymentError(503, 'Model deployment discovery is unavailable.', 'unavailable');
    }
    let accountModels: readonly ArmAccountModel[];
    let deployments: readonly ArmDeploymentRecord[];
    let region: string | undefined;
    let contentFilters: readonly string[] | undefined;
    try {
      const [accountInfo, rawModels, rawDeployments, rawRaiPolicies] = await Promise.all([
        client.readAccount
          ? client.readAccount(signal).catch((): { readonly location?: string } => ({}))
          : Promise.resolve<{ readonly location?: string }>({}),
        client.listAccountModels!(signal),
        client.listDeployments!(signal),
        client.listRaiPolicies ? client.listRaiPolicies(signal).catch(() => undefined) : Promise.resolve(undefined),
      ]);
      region = accountInfo.location;
      accountModels = rawModels;
      deployments = rawDeployments;
      contentFilters = rawRaiPolicies;
    } catch (error) {
      if (error instanceof ModelDeploymentError) throw error;
      throw new ModelDeploymentError(503, 'Live Foundry account models are unavailable.', 'unavailable');
    }

    const compatibleModels = accountModels.filter(isCompatibleAccountModel);
    const filteredModels = compatibleModels.filter((entry) => {
      if (filter?.model && entry.model.toLowerCase() !== filter.model.toLowerCase()) return false;
      if (filter?.version && entry.version !== filter.version) return false;
      return true;
    });

    const capacitiesByModelKey = new Map<string, readonly ArmModelSkuCapacity[]>();
    let usagesByName: ReadonlyMap<string, number> | undefined;

    if (includeOptionalCapacityAndUsage && filteredModels.length > 0) {
      if (client.listModelCapacities) {
        const capacityTargets = filteredModels.slice(0, maxCapacityQueries);
        const results = await Promise.all(
          capacityTargets.map(async (entry) => {
            const key = `${entry.format.toLowerCase()}|${entry.model.toLowerCase()}|${entry.version}`;
            const capacities = await client.listModelCapacities!(entry, signal).catch(() => undefined);
            return [key, capacities] as const;
          }),
        );
        for (const [key, capacities] of results) {
          if (capacities) capacitiesByModelKey.set(key, capacities);
        }
      }
      if (client.listUsages && region) {
        const usageNames = filteredModels.flatMap((entry) =>
          entry.skus.map((sku) => sku.usageName).filter((name): name is string => typeof name === 'string'));
        if (usageNames.length > 0) {
          usagesByName = await client.listUsages(region, usageNames, signal).catch(() => undefined);
        }
      }
    }

    return {
      ...(region ? { region } : {}),
      accountModels,
      compatibleModels,
      deployments,
      ...(contentFilters !== undefined ? { contentFilters } : {}),
      capacitiesByModelKey,
      ...(usagesByName !== undefined ? { usagesByName } : {}),
    };
  }

  function skuOptionalMetadata(
    model: ArmAccountModel,
    sku: ArmAccountModelSku,
    region: string | undefined,
    capacitiesByModelKey: ReadonlyMap<string, readonly ArmModelSkuCapacity[]>,
    usagesByName: ReadonlyMap<string, number> | undefined,
  ): {
    readonly availableCapacity?: number;
    readonly quotaRemaining?: number;
    readonly regions?: readonly string[];
  } {
    const key = `${model.format.toLowerCase()}|${model.model.toLowerCase()}|${model.version}`;
    const capacities = capacitiesByModelKey.get(key);
    let availableCapacity: number | undefined;
    let regions: readonly string[] | undefined;
    if (capacities) {
      const matchingSku = capacities.filter((entry) => entry.skuName.toLowerCase() === sku.name.toLowerCase());
      if (region) {
        const local = matchingSku.find((entry) => entry.location.toLowerCase() === region.toLowerCase());
        if (local) availableCapacity = local.availableCapacity;
      }
      const availableRegions = [...new Set(
        matchingSku.filter((entry) => entry.availableCapacity > 0).map((entry) => entry.location),
      )].sort((a, b) => a.localeCompare(b));
      if (matchingSku.length > 0) {
        regions = availableRegions;
      }
    }
    const quotaRemaining = sku.usageName && usagesByName
      ? usagesByName.get(sku.usageName.toLowerCase())
      : undefined;
    return {
      ...(availableCapacity !== undefined ? { availableCapacity } : {}),
      ...(quotaRemaining !== undefined ? { quotaRemaining } : {}),
      ...(regions !== undefined ? { regions } : {}),
    };
  }

  async function readDeploymentOptions(
    filter?: DeploymentOptionsFilter,
    signal?: AbortSignal,
  ): Promise<DeploymentOptionsResponse> {
    if (filter?.model !== undefined && !safeIdentifierPattern.test(filter.model)) {
      throw new ModelDeploymentError(400, 'Invalid model filter.', 'invalid_query');
    }
    if (filter?.version !== undefined && !safeIdentifierPattern.test(filter.version)) {
      throw new ModelDeploymentError(400, 'Invalid version filter.', 'invalid_query');
    }
    const includeFilteredOptional = Boolean(filter?.model);
    const context = await readDiscoveryContext(filter, signal, includeFilteredOptional);

    const matchingModels = context.compatibleModels
      .filter((entry) => {
        if (filter?.model && entry.model.toLowerCase() !== filter.model.toLowerCase()) return false;
        if (filter?.version && entry.version !== filter.version) return false;
        return true;
      })
      .sort((a, b) =>
        a.model.localeCompare(b.model) || a.version.localeCompare(b.version) || a.format.localeCompare(b.format));

    const models: DeploymentOptionModel[] = matchingModels.map((entry) => {
      const versionUpgradeOptions = skuSupportsVersionUpgrade(entry.format, context.deployments, entry.model);
      const supportsContentFilter = skuSupportsContentFilter(
        entry.format,
        context.contentFilters,
        context.deployments,
        entry.model,
      );
      const skus: DeploymentOptionSku[] = [...entry.skus]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((sku) => {
          const meta = skuOptionalMetadata(
            entry,
            sku,
            context.region,
            context.capacitiesByModelKey,
            context.usagesByName,
          );
          return {
            sku: sku.name,
            ...(sku.minCapacity !== undefined ? { minCapacity: sku.minCapacity } : {}),
            ...(sku.maxCapacity !== undefined ? { maxCapacity: sku.maxCapacity } : {}),
            ...(sku.capacityStep !== undefined ? { capacityStep: sku.capacityStep } : {}),
            ...(sku.defaultCapacity !== undefined ? { defaultCapacity: sku.defaultCapacity } : {}),
            ...(meta.availableCapacity !== undefined ? { availableCapacity: meta.availableCapacity } : {}),
            ...(meta.quotaRemaining !== undefined ? { quotaRemaining: meta.quotaRemaining } : {}),
            ...(meta.regions !== undefined ? { regions: meta.regions } : {}),
            ...(versionUpgradeOptions ? { versionUpgradeOptions } : {}),
            ...(supportsContentFilter !== undefined ? { supportsContentFilter } : {}),
          };
        });
      return {
        model: entry.model,
        version: entry.version,
        format: entry.format,
        isDefaultVersion: entry.isDefaultVersion,
        skus,
      };
    });

    const deployments: DeploymentOptionExisting[] = [...context.deployments]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((deployment) => ({
        name: deployment.name,
        model: deployment.model,
        version: deployment.version,
        sku: deployment.sku,
        capacity: deployment.capacity,
        provisioningState: deployment.provisioningState,
        ...(deployment.versionUpgradeOption ? { versionUpgradeOption: deployment.versionUpgradeOption } : {}),
        ...(deployment.raiPolicyName ? { raiPolicyName: deployment.raiPolicyName } : {}),
        editableFields: computeEditableFields(deployment, context.compatibleModels, context.contentFilters),
      }));

    return {
      schemaVersion: 1,
      ...(context.region ? { region: context.region } : {}),
      models,
      ...(context.contentFilters !== undefined ? { contentFilters: context.contentFilters } : {}),
      deployments,
    };
  }

  function resolveCreateAgainstDiscovery(
    input: CreateModelDeploymentInput,
    mode: 'by_name' | 'detailed',
    context: Awaited<ReturnType<typeof readDiscoveryContext>>,
  ): NewModelDeployment {
    const rawMatches = context.accountModels.filter(
      (entry) => entry.model.toLowerCase() === input.model.toLowerCase(),
    );
    if (rawMatches.length === 0) {
      throw new ModelDeploymentError(
        422,
        `Model ${input.model} is not available on this Foundry account.`,
        'unsupported_model',
      );
    }
    const candidates = context.compatibleModels.filter(
      (entry) => entry.model.toLowerCase() === input.model.toLowerCase(),
    );
    if (candidates.length === 0) {
      throw new ModelDeploymentError(
        422,
        `Model ${input.model} has no supported non-deprecated version with compatible Jarvis capabilities.`,
        'unsupported_model',
      );
    }

    let chosenModel: ArmAccountModel;
    let chosenSku: ArmAccountModelSku;
    let chosenCapacity: number;
    let versionUpgradeOption: DeploymentVersionUpgradeOption | undefined;
    let raiPolicyName: string | undefined;

    if (mode === 'by_name') {
      const defaults = candidates.filter((entry) => entry.isDefaultVersion);
      if (defaults.length === 1) {
        chosenModel = defaults[0]!;
      } else if (defaults.length === 0 && candidates.length === 1) {
        chosenModel = candidates[0]!;
      } else {
        const versions = candidates.map((entry) => entry.version).sort().join(', ');
        throw new ModelDeploymentError(
          409,
          `Model ${candidates[0]!.model} has multiple supported versions (${versions}) and no single Azure default. Specify version, sku, and capacity.`,
          'ambiguous_version',
        );
      }

      if (chosenModel.skus.length === 0) {
        throw new ModelDeploymentError(
          422,
          `Model ${chosenModel.model} (${chosenModel.version}) advertises no deployable SKUs on this account.`,
          'unsupported_sku',
        );
      }

      const standardSkus = chosenModel.skus.filter((sku) => interactivePayGoSkus.has(sku.name.toLowerCase()));
      if (standardSkus.length === 0) {
        const advertised = chosenModel.skus.map((sku) => sku.name).join(', ');
        throw new ModelDeploymentError(
          409,
          `Model ${chosenModel.model} (${chosenModel.version}) has no standard pay-as-you-go SKU (${advertised}). Specify sku and capacity explicitly.`,
          'ambiguous_sku',
        );
      }

      const viableSkus = standardSkus.filter((sku) => {
        const meta = skuOptionalMetadata(
          chosenModel,
          sku,
          context.region,
          context.capacitiesByModelKey,
          context.usagesByName,
        );
        if (meta.availableCapacity === 0 || meta.quotaRemaining === 0) return false;
        return true;
      });
      if (viableSkus.length === 0) {
        throw new ModelDeploymentError(
          422,
          `No remaining capacity or quota is available for ${chosenModel.model} (${chosenModel.version}) on standard SKUs.`,
          'insufficient_capacity',
        );
      }
      if (viableSkus.length > 1) {
        const names = viableSkus.map((sku) => sku.name).sort().join(', ');
        throw new ModelDeploymentError(
          409,
          `Model ${chosenModel.model} (${chosenModel.version}) supports multiple SKUs (${names}). Specify sku and capacity explicitly.`,
          'ambiguous_sku',
        );
      }
      chosenSku = viableSkus[0]!;

      if (chosenSku.defaultCapacity === undefined) {
        throw new ModelDeploymentError(
          409,
          `Model ${chosenModel.model} (${chosenModel.version}, ${chosenSku.name}) does not advertise a default capacity. Specify capacity explicitly.`,
          'ambiguous_capacity',
        );
      }
      chosenCapacity = chosenSku.defaultCapacity;
      const meta = skuOptionalMetadata(
        chosenModel,
        chosenSku,
        context.region,
        context.capacitiesByModelKey,
        context.usagesByName,
      );
      validateCapacityAgainstSku(chosenCapacity, chosenSku, chosenCapacity, meta.availableCapacity, meta.quotaRemaining);
    } else {
      const matchedVersion = candidates.find((entry) => entry.version === input.version);
      if (!matchedVersion) {
        const versions = candidates.map((entry) => entry.version).sort().join(', ');
        throw new ModelDeploymentError(
          422,
          `Version ${input.version} is not supported for model ${candidates[0]!.model} (supported: ${versions}).`,
          'unsupported_version',
        );
      }
      chosenModel = matchedVersion;
      const matchedSku = chosenModel.skus.find((sku) => sku.name.toLowerCase() === input.sku!.toLowerCase());
      if (!matchedSku) {
        const skus = chosenModel.skus.map((sku) => sku.name).sort().join(', ');
        throw new ModelDeploymentError(
          422,
          `SKU ${input.sku} is not supported for ${chosenModel.model} (${chosenModel.version})${skus ? ` (supported: ${skus})` : ''}.`,
          'unsupported_sku',
        );
      }
      chosenSku = matchedSku;
      chosenCapacity = input.capacity!;
      const meta = skuOptionalMetadata(
        chosenModel,
        chosenSku,
        context.region,
        context.capacitiesByModelKey,
        context.usagesByName,
      );
      validateCapacityAgainstSku(chosenCapacity, chosenSku, chosenCapacity, meta.availableCapacity, meta.quotaRemaining);

      if (input.versionUpgradeOption !== undefined) {
        const supportedUpgrade = skuSupportsVersionUpgrade(chosenModel.format, context.deployments, chosenModel.model);
        if (!supportedUpgrade?.includes(input.versionUpgradeOption)) {
          throw new ModelDeploymentError(
            422,
            `versionUpgradeOption is not supported for ${chosenModel.model} (${chosenModel.format}).`,
            'unsupported_field',
          );
        }
        versionUpgradeOption = input.versionUpgradeOption;
      }

      if (input.raiPolicyName !== undefined) {
        const supportsFilter = skuSupportsContentFilter(
          chosenModel.format,
          context.contentFilters,
          context.deployments,
          chosenModel.model,
        );
        if (!supportsFilter || !context.contentFilters?.includes(input.raiPolicyName)) {
          throw new ModelDeploymentError(
            422,
            `Content filter ${input.raiPolicyName} is not supported or not available on this account.`,
            'unsupported_field',
          );
        }
        raiPolicyName = input.raiPolicyName;
      }
    }

    const name = deploymentNameFor(chosenModel.model, chosenModel.version);
    const sameName = context.deployments.find((d) => d.name.toLowerCase() === name.toLowerCase());
    if (sameName) {
      throw new ModelDeploymentError(
        409,
        `Deployment ${sameName.name} already exists (state: ${sameName.provisioningState}).`,
        'conflict',
      );
    }
    const sameModelVersion = context.deployments.find(
      (d) => d.model.toLowerCase() === chosenModel.model.toLowerCase() && d.version === chosenModel.version,
    );
    if (sameModelVersion) {
      throw new ModelDeploymentError(
        409,
        `A deployment for ${chosenModel.model} version ${chosenModel.version} already exists (${sameModelVersion.name}).`,
        'conflict',
      );
    }

    return {
      name,
      format: chosenModel.format,
      model: chosenModel.model,
      version: chosenModel.version,
      sku: chosenSku.name,
      capacity: chosenCapacity,
      ...(versionUpgradeOption !== undefined ? { versionUpgradeOption } : {}),
      ...(raiPolicyName !== undefined ? { raiPolicyName } : {}),
    };
  }

  function resolveUpdateAgainstDiscovery(
    name: string,
    patch: UpdateModelDeploymentInput,
    requestedFields: readonly EditableDeploymentField[],
    context: Awaited<ReturnType<typeof readDiscoveryContext>>,
  ): { readonly current: ArmDeploymentRecord; readonly target: ArmDeploymentUpdateRequest } {
    const current = context.deployments.find((d) => d.name === name);
    if (!current) {
      throw new ModelDeploymentError(404, 'Foundry model deployment not found.', 'not_found');
    }
    if (current.provisioningState !== 'Succeeded') {
      throw new ModelDeploymentError(
        409,
        `Deployment ${name} is in state ${current.provisioningState} and cannot be edited right now.`,
        'conflict',
      );
    }
    const editable = computeEditableFields(current, context.compatibleModels, context.contentFilters);
    for (const field of requestedFields) {
      if (!editable.includes(field)) {
        throw new ModelDeploymentError(
          422,
          `Field ${field} is not editable for deployment ${name}.`,
          'unsupported_field',
        );
      }
    }

    const targetVersion = patch.version ?? current.version;
    const targetCapacity = patch.capacity ?? current.capacity;
    const targetUpgrade = patch.versionUpgradeOption ?? current.versionUpgradeOption;
    const targetRaiPolicy = patch.raiPolicyName ?? current.raiPolicyName;

    if (targetVersion === current.version &&
        targetCapacity === current.capacity &&
        targetUpgrade === current.versionUpgradeOption &&
        targetRaiPolicy === current.raiPolicyName) {
      throw new ModelDeploymentError(
        400,
        'Requested values match the current deployment configuration.',
        'no_change',
      );
    }

    const matchingModel = context.compatibleModels.find((entry) =>
      entry.model.toLowerCase() === current.model.toLowerCase() &&
      (!current.format || entry.format.toLowerCase() === current.format.toLowerCase()) &&
      entry.version === targetVersion);
    const targetFormat = current.format ?? matchingModel?.format;
    if (!targetFormat) {
      throw new ModelDeploymentError(
        422,
        `Model format for deployment ${name} could not be verified.`,
        'unsupported_field',
      );
    }

    if (patch.version !== undefined || patch.capacity !== undefined) {
      if (!matchingModel) {
        throw new ModelDeploymentError(
          422,
          `Version ${targetVersion} is not supported for model ${current.model} on this account.`,
          'unsupported_version',
        );
      }
      const matchingSku = matchingModel.skus.find((sku) => sku.name.toLowerCase() === current.sku.toLowerCase());
      if (!matchingSku) {
        throw new ModelDeploymentError(
          422,
          `SKU ${current.sku} is not supported for ${current.model} version ${targetVersion}.`,
          'unsupported_sku',
        );
      }
      const meta = skuOptionalMetadata(
        matchingModel,
        matchingSku,
        context.region,
        context.capacitiesByModelKey,
        context.usagesByName,
      );
      const extraDelta = Math.max(0, targetCapacity - current.capacity);
      validateCapacityAgainstSku(targetCapacity, matchingSku, extraDelta, meta.availableCapacity, meta.quotaRemaining);
    }

    if (patch.versionUpgradeOption !== undefined) {
      const supportedUpgrade = skuSupportsVersionUpgrade(targetFormat, context.deployments, current.model);
      if (!supportedUpgrade?.includes(patch.versionUpgradeOption)) {
        throw new ModelDeploymentError(
          422,
          `versionUpgradeOption ${patch.versionUpgradeOption} is not supported for deployment ${name}.`,
          'unsupported_field',
        );
      }
    }

    if (patch.raiPolicyName !== undefined) {
      if (!context.contentFilters?.includes(patch.raiPolicyName)) {
        throw new ModelDeploymentError(
          422,
          `Content filter ${patch.raiPolicyName} is not available on this account.`,
          'unsupported_field',
        );
      }
    }

    const changesProperties = targetVersion !== current.version ||
      targetUpgrade !== current.versionUpgradeOption ||
      targetRaiPolicy !== current.raiPolicyName;

    return {
      current,
      target: {
        mode: changesProperties ? 'full_put' : 'sku_only',
        name: current.name,
        format: targetFormat,
        model: current.model,
        version: targetVersion,
        sku: current.sku,
        capacity: targetCapacity,
        ...(targetUpgrade !== undefined ? { versionUpgradeOption: targetUpgrade } : {}),
        ...(targetRaiPolicy !== undefined ? { raiPolicyName: targetRaiPolicy } : {}),
      },
    };
  }

  async function verifyDeploymentWrite(
    expected: {
      readonly name: string;
      readonly model: string;
      readonly version: string;
      readonly sku: string;
      readonly capacity: number;
      readonly versionUpgradeOption?: DeploymentVersionUpgradeOption;
      readonly raiPolicyName?: string;
    },
    receipt: ArmWriteReceipt | void,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!client.getDeployment) return;
    let asyncUrl = receipt?.asyncOperationUrl;
    let lastState = receipt?.deployment?.provisioningState ?? 'Pending';
    const initialWait = receipt?.retryAfterMs;

    for (let attempt = 0; attempt < maxReadbackAttempts; attempt += 1) {
      if (attempt > 0) {
        await sleep(attempt === 1 && initialWait !== undefined ? initialWait : pollIntervalMs, signal);
      }
      if (asyncUrl && client.getAsyncOperationStatus) {
        const op = await client.getAsyncOperationStatus(asyncUrl, signal);
        if (op.status === 'Failed' || op.status === 'Canceled') {
          catalogue.invalidate?.();
          throw new ModelDeploymentError(
            503,
            `Azure reported that deployment ${expected.name} ${op.status.toLowerCase()}.`,
            'arm_operation_failed',
          );
        }
        if (op.status === 'Succeeded' || op.status === 'Unknown') {
          asyncUrl = undefined;
        }
      }
      const live = await client.getDeployment(expected.name, signal);
      if (live) {
        lastState = live.provisioningState;
        if (terminalFailureStates.has(live.provisioningState)) {
          catalogue.invalidate?.();
          throw new ModelDeploymentError(
            503,
            `Deployment ${expected.name} ended in state ${live.provisioningState}.`,
            'arm_operation_failed',
          );
        }
        if (live.provisioningState === 'Succeeded' && deploymentMatchesExpected(live, expected) && !asyncUrl) {
          return;
        }
      }
    }
    catalogue.invalidate?.();
    throw new ModelDeploymentError(
      503,
      `Deployment ${expected.name} did not reach a matching Succeeded state within the verification window (last state: ${lastState}).`,
      'verification_pending',
    );
  }

  async function verifyDeploymentDelete(
    name: string,
    receipt: ArmWriteReceipt | void,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!client.getDeployment) return;
    let asyncUrl = receipt?.asyncOperationUrl;
    let lastState = 'Deleting';
    const initialWait = receipt?.retryAfterMs;

    for (let attempt = 0; attempt < maxReadbackAttempts; attempt += 1) {
      if (attempt > 0) {
        await sleep(attempt === 1 && initialWait !== undefined ? initialWait : pollIntervalMs, signal);
      }
      if (asyncUrl && client.getAsyncOperationStatus) {
        const op = await client.getAsyncOperationStatus(asyncUrl, signal);
        if (op.status === 'Failed' || op.status === 'Canceled') {
          catalogue.invalidate?.();
          throw new ModelDeploymentError(
            503,
            `Azure reported that deleting deployment ${name} ${op.status.toLowerCase()}.`,
            'arm_operation_failed',
          );
        }
        if (op.status === 'Succeeded' || op.status === 'Unknown') {
          asyncUrl = undefined;
        }
      }
      const live = await client.getDeployment(name, signal);
      if (live === null) return;
      lastState = live.provisioningState;
      if (live.provisioningState === 'Failed') {
        catalogue.invalidate?.();
        throw new ModelDeploymentError(
          503,
          `Deleting deployment ${name} failed in Azure.`,
          'arm_operation_failed',
        );
      }
    }
    catalogue.invalidate?.();
    throw new ModelDeploymentError(
      503,
      `Deployment ${name} was not confirmed deleted within the verification window (last state: ${lastState}).`,
      'verification_pending',
    );
  }

  async function startCreate(
    input: CreateModelDeploymentInput,
    signal?: AbortSignal,
  ): Promise<PendingModelDeployment<AcceptedModelDeployment>> {
    const mode = parseCreateInputMode(input);

    if (!supportsAccountDiscovery) {
      if (mode !== 'detailed') {
        throw new ModelDeploymentError(
          503,
          'By-name deployment resolution is unavailable; specify version, sku, and capacity.',
          'unavailable',
        );
      }
      const detailed: NewModelDeployment = {
        name: deploymentNameFor(input.model, input.version!),
        model: input.model,
        version: input.version!,
        sku: input.sku!,
        capacity: input.capacity!,
        ...(input.versionUpgradeOption !== undefined ? { versionUpgradeOption: input.versionUpgradeOption } : {}),
        ...(input.raiPolicyName !== undefined ? { raiPolicyName: input.raiPolicyName } : {}),
      };
      const initialCatalogue = await catalogue.read();
      requireLegacyModel(initialCatalogue, detailed.model);
      if (initialCatalogue.deployments.some((deployment) => deployment.name === detailed.name)) {
        throw new ModelDeploymentError(409, 'A deployment with this model and version already exists.', 'conflict');
      }
      return start(detailed.name, formatCreateSummary(detailed), signal, async () => {
        catalogue.invalidate?.();
        const currentCatalogue = await catalogue.read();
        requireLegacyModel(currentCatalogue, detailed.model);
        if (currentCatalogue.deployments.some((deployment) => deployment.name === detailed.name)) {
          throw new ModelDeploymentError(409, 'A deployment with this model and version already exists.', 'conflict');
        }
        const receipt = await client.create(detailed, signal);
        await verifyDeploymentWrite(detailed, receipt, signal);
        catalogue.invalidate?.();
        onChanged?.();
        return { ...detailed, status: 'accepted' };
      });
    }

    const preContext = await readDiscoveryContext(
      { model: input.model, ...(input.version ? { version: input.version } : {}) },
      signal,
      true,
    );
    const resolved = resolveCreateAgainstDiscovery(input, mode, preContext);

    return start(resolved.name, formatCreateSummary(resolved), signal, async () => {
      // Post-approval recheck validates the exact approved configuration against live ARM state.
      const postContext = await readDiscoveryContext(
        { model: resolved.model, version: resolved.version },
        signal,
        true,
      );
      const rechecked = resolveCreateAgainstDiscovery(
        {
          model: resolved.model,
          version: resolved.version,
          sku: resolved.sku,
          capacity: resolved.capacity,
          ...(resolved.versionUpgradeOption !== undefined
            ? { versionUpgradeOption: resolved.versionUpgradeOption }
            : {}),
          ...(resolved.raiPolicyName !== undefined ? { raiPolicyName: resolved.raiPolicyName } : {}),
        },
        'detailed',
        postContext,
      );
      if (rechecked.name !== resolved.name || rechecked.format !== resolved.format) {
        throw new ModelDeploymentError(
          409,
          'Resolved deployment configuration changed before approval completed. Refresh and try again.',
          'stale_state',
        );
      }
      const receipt = await client.create(resolved, signal);
      await verifyDeploymentWrite(resolved, receipt, signal);
      catalogue.invalidate?.();
      onChanged?.();
      return { ...resolved, status: 'accepted' };
    });
  }

  async function startUpdate(
    name: string,
    input: UpdateModelDeploymentInput,
    signal?: AbortSignal,
  ): Promise<PendingModelDeployment<AcceptedModelDeployment>> {
    if (!deploymentNamePattern.test(name)) {
      throw new ModelDeploymentError(400, 'Invalid deployment name.', 'invalid_request');
    }
    if (!supportsAccountDiscovery || !client.update) {
      throw new ModelDeploymentError(503, 'Model deployment updates are unavailable.', 'unavailable');
    }
    const requestedFields = validateUpdateInput(input);
    const liveInitial = client.getDeployment
      ? await client.getDeployment(name, signal).catch((error: unknown) => {
        if (error instanceof ModelDeploymentError) throw error;
        throw new ModelDeploymentError(503, 'Live Foundry deployment state is unavailable.', 'unavailable');
      })
      : undefined;
    if (liveInitial === null) {
      throw new ModelDeploymentError(404, 'Foundry model deployment not found.', 'not_found');
    }
    const preContext = await readDiscoveryContext(
      liveInitial ? { model: liveInitial.model } : undefined,
      signal,
      Boolean(liveInitial),
    );
    const { current: snapshot, target } = resolveUpdateAgainstDiscovery(name, input, requestedFields, preContext);
    const summary = formatUpdateSummary(snapshot, target, input);

    return start(name, summary, signal, async () => {
      const postContext = await readDiscoveryContext({ model: snapshot.model }, signal, true);
      const { current: liveCurrent, target: recheckedTarget } = resolveUpdateAgainstDiscovery(
        name,
        input,
        requestedFields,
        postContext,
      );
      if (deploymentDrifted(snapshot, liveCurrent)) {
        throw new ModelDeploymentError(
          409,
          `Deployment ${name} changed before approval completed. Refresh and try again.`,
          'stale_state',
        );
      }
      const receipt = await client.update!(recheckedTarget, signal);
      await verifyDeploymentWrite(recheckedTarget, receipt, signal);
      catalogue.invalidate?.();
      onChanged?.();
      return {
        name: recheckedTarget.name,
        format: recheckedTarget.format,
        model: recheckedTarget.model,
        version: recheckedTarget.version,
        sku: recheckedTarget.sku,
        capacity: recheckedTarget.capacity,
        ...(recheckedTarget.versionUpgradeOption !== undefined
          ? { versionUpgradeOption: recheckedTarget.versionUpgradeOption }
          : {}),
        ...(recheckedTarget.raiPolicyName !== undefined
          ? { raiPolicyName: recheckedTarget.raiPolicyName }
          : {}),
        status: 'accepted',
      };
    });
  }

  async function startDelete(
    name: string,
    signal?: AbortSignal,
    options?: { readonly alreadyConfirmed?: boolean },
  ): Promise<PendingModelDeployment<{ name: string; status: 'accepted' }>> {
    if (!deploymentNamePattern.test(name)) {
      throw new ModelDeploymentError(400, 'Invalid deployment name.', 'invalid_request');
    }

    if (!supportsAccountDiscovery) {
      const initialCatalogue = await catalogue.read();
      const deployment = requireUnusedDeploymentFromCatalogue(
        initialCatalogue,
        await readSettings(settings, initialCatalogue),
        name,
      );
      const summary = `Delete deployment ${deployment.name} (model ${deployment.model}, version ${deployment.version}, SKU ${deployment.sku}, capacity ${deployment.capacity}).`;
      return start(name, summary, signal, async () => {
        catalogue.invalidate?.();
        const currentCatalogue = await catalogue.read();
        requireUnusedDeploymentFromCatalogue(currentCatalogue, await readSettings(settings, currentCatalogue), name);
        const receipt = await client.delete(name, signal);
        await verifyDeploymentDelete(name, receipt, signal);
        catalogue.invalidate?.();
        onChanged?.();
        return { name, status: 'accepted' };
      }, options);
    }

    const initialDeployments = await client.listDeployments!(signal).catch(() => {
      throw new ModelDeploymentError(503, 'Live Foundry deployments are unavailable.', 'unavailable');
    });
    const initialCatalogue = await catalogue.read({ fresh: true });
    const deployment = requireUnusedDeploymentRecord(
      initialDeployments,
      await readSettings(settings, initialCatalogue),
      name,
    );
    const summary = `Delete deployment ${deployment.name} (model ${deployment.model}, version ${deployment.version}, SKU ${deployment.sku}, capacity ${deployment.capacity}).`;

    return start(name, summary, signal, async () => {
      const currentDeployments = await client.listDeployments!(signal).catch(() => {
        throw new ModelDeploymentError(503, 'Live Foundry deployments are unavailable.', 'unavailable');
      });
      catalogue.invalidate?.();
      const currentCatalogue = await catalogue.read({ fresh: true });
      requireUnusedDeploymentRecord(currentDeployments, await readSettings(settings, currentCatalogue), name);
      const receipt = await client.delete(name, signal);
      await verifyDeploymentDelete(name, receipt, signal);
      catalogue.invalidate?.();
      onChanged?.();
      return { name, status: 'accepted' };
    }, options);
  }

  return {
    readDeploymentOptions,
    startCreate,
    startUpdate,
    startDelete,
    async create(input, signal) {
      return (await startCreate(input, signal)).completion;
    },
    async update(name, input, signal) {
      return (await startUpdate(name, input, signal)).completion;
    },
    async delete(name, signal, options) {
      return (await startDelete(name, signal, options)).completion;
    },
  };
}

const createBodySchema = {
  type: 'object',
  properties: {
    model: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$', maxLength: 128 },
    version: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$', maxLength: 128 },
    sku: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$', maxLength: 64 },
    capacity: { type: 'integer', minimum: 1, maximum: 100_000 },
    versionUpgradeOption: { type: 'string', enum: [...deploymentVersionUpgradeOptions] },
    raiPolicyName: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$', maxLength: 128 },
  },
  required: ['model'],
  additionalProperties: false,
};

const updateBodySchema = {
  type: 'object',
  properties: {
    capacity: { type: 'integer', minimum: 1, maximum: 100_000 },
    version: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$', maxLength: 128 },
    versionUpgradeOption: { type: 'string', enum: [...deploymentVersionUpgradeOptions] },
    raiPolicyName: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$', maxLength: 128 },
  },
  minProperties: 1,
  additionalProperties: false,
};

const optionsQuerySchema = {
  type: 'object',
  properties: {
    model: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$', maxLength: 128 },
    version: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$', maxLength: 128 },
  },
  additionalProperties: false,
};

const deploymentNameSchema = {
  type: 'string',
  pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$',
  maxLength: 128,
};

function routeErrorStatus(error: unknown): number {
  return error instanceof ModelDeploymentError ? error.statusCode : 503;
}

function routeErrorPayload(error: unknown): { error: string; code?: string } {
  if (error instanceof ModelDeploymentError) {
    return error.code ? { error: error.message, code: error.code } : { error: error.message };
  }
  return { error: 'Model deployment management is unavailable.', code: 'unavailable' };
}

function reportPendingOperation(
  app: FastifyInstance,
  name: string,
  completion: Promise<unknown>,
): void {
  void completion.then(() => undefined, async (error: unknown) => {
    if (error instanceof ToolRefusal) {
      await app.ownerInteractions?.notify('warning', `Model deployment ${name} was not changed: ${error.message}`)
        .catch(() => undefined);
      return;
    }
    app.log.warn('models.deployment_operation_failed');
    const detail = error instanceof ModelDeploymentError
      ? error.message
      : 'The model deployment operation failed. No successful change was reported.';
    await app.ownerInteractions?.notify('error', detail).catch(() => undefined);
  }).catch(() => undefined);
}

export const manageModelDeploymentTool: JarvisTool = {
  name: 'manage_model_deployment',
  description: 'List live Foundry models and deployments, or create or delete a deployment when Dan requests it. After Azure accepts a change, list again to check it.',
  wakeRefusal: (input) => (input?.action === 'list' ? undefined : 'Model deployments can only be changed when Dan asks directly in Chat. Nothing was changed.'),
  // Tool-facing model APIs reject combinators on the root schema (L121); execute
  // enforces the per-action requirements instead.
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['list', 'create', 'delete'] },
      model: { type: 'string', minLength: 1, maxLength: 128, description: 'Model to deploy (create only).' },
      version: {
        type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$', maxLength: 128,
        description: 'Model version (create only).',
      },
      sku: {
        type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$', maxLength: 64,
        description: 'Deployment SKU, for example GlobalStandard (create only).',
      },
      capacity: { type: 'integer', minimum: 1, maximum: 100_000, description: 'Capacity units (create only).' },
      name: { ...deploymentNameSchema, description: 'Deployment to delete (delete only).' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  execute: async (input, request, signal) => {
    if ((input as { action: string }).action === 'list') {
      if (Object.keys(input as object).length !== 1) throw new ToolRefusal('Listing deployments takes only the action.');
      const reader = request.server.modelCatalogue;
      reader.invalidate?.();
      const catalogue = await reader.read();
      if (!isArmCatalogue(catalogue)) throw new ToolRefusal('The live Foundry deployment catalogue is unavailable.');
      return { deployments: catalogue.deployments };
    }
    const workflow = request.server.modelDeploymentWorkflow;
    if (!workflow) throw new ToolRefusal('Model deployment management is unavailable.');
    const value = input as {
      action: 'create' | 'delete';
      model?: string;
      version?: string;
      sku?: string;
      capacity?: number;
      name?: string;
    };
    const create = value.action === 'create';
    if (create && (value.name !== undefined || value.model === undefined || value.version === undefined ||
        value.sku === undefined || value.capacity === undefined)) {
      throw new ToolRefusal('Creating a deployment needs model, version, sku and capacity, and no name.');
    }
    if (!create && (value.name === undefined || value.model !== undefined || value.version !== undefined ||
        value.sku !== undefined || value.capacity !== undefined)) {
      throw new ToolRefusal('Deleting a deployment needs only its name.');
    }
    try {
      let alreadyConfirmed = false;
      if (!create && isPiCall(request)) {
        const owner = request.server.ownerInteractions;
        if (!owner) throw new ToolRefusal('Owner approval for deleting this deployment is unavailable.');
        await owner.requestConfirmation('delete', 'Delete the Foundry model deployment ' + value.name + '?', signal);
        alreadyConfirmed = true;
      }
      return create
        ? await workflow.create({
          model: value.model!, version: value.version!, sku: value.sku!, capacity: value.capacity!,
        }, signal)
        : alreadyConfirmed
          ? await workflow.delete(value.name!, signal, { alreadyConfirmed: true })
          : await workflow.delete(value.name!, signal);
    } catch (error) {
      if (error instanceof ToolRefusal) throw error;
      if (error instanceof ModelDeploymentError) throw new ToolRefusal(error.message);
      throw new ToolFailure('Model deployment operation failed.');
    }
  },
};

export function registerModelDeploymentRoutes(app: FastifyInstance): void {
  app.get<{ Querystring: DeploymentOptionsFilter }>('/models/deployment-options', {
    schema: { querystring: optionsQuerySchema },
  }, async (request, reply) => {
    if (!request.principal || request.principal.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
      return reply.code(403).send({ error: 'Forbidden', code: 'forbidden' });
    }
    const workflow = app.modelDeploymentWorkflow;
    if (!workflow?.readDeploymentOptions) {
      return reply.code(503).send({ error: 'Model deployment discovery is unavailable.', code: 'unavailable' });
    }
    try {
      const options = await workflow.readDeploymentOptions(request.query, AbortSignal.timeout(30_000));
      reply.header('Cache-Control', 'private, no-cache');
      return options;
    } catch (error) {
      if (!(error instanceof ModelDeploymentError)) app.log.warn('models.deployment_options_failed');
      return reply.code(routeErrorStatus(error)).send(routeErrorPayload(error));
    }
  });

  app.post<{ Body: CreateModelDeploymentInput }>('/models/deployments', {
    schema: { body: createBodySchema },
  }, async (request, reply) => {
    if (!request.principal || request.principal.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
      return reply.code(403).send({ error: 'Forbidden', code: 'forbidden' });
    }
    const workflow = app.modelDeploymentWorkflow;
    if (!workflow || !app.ownerInteractions) {
      return reply.code(503).send({ error: 'Model deployment management is unavailable.', code: 'unavailable' });
    }
    try {
      const pendingOperation = await workflow.startCreate(request.body, AbortSignal.timeout(6 * 60_000));
      reportPendingOperation(app, pendingOperation.name, pendingOperation.completion);
      return reply.code(202).send({ status: 'running', name: pendingOperation.name });
    } catch (error) {
      if (!(error instanceof ModelDeploymentError)) app.log.warn('models.deployment_request_failed');
      return reply.code(routeErrorStatus(error)).send(routeErrorPayload(error));
    }
  });

  app.patch<{ Params: { name: string }; Body: UpdateModelDeploymentInput }>('/models/deployments/:name', {
    schema: {
      params: {
        type: 'object',
        properties: { name: deploymentNameSchema },
        required: ['name'],
        additionalProperties: false,
      },
      body: updateBodySchema,
    },
  }, async (request, reply) => {
    if (!request.principal || request.principal.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
      return reply.code(403).send({ error: 'Forbidden', code: 'forbidden' });
    }
    const workflow = app.modelDeploymentWorkflow;
    if (!workflow?.startUpdate || !app.ownerInteractions) {
      return reply.code(503).send({ error: 'Model deployment updates are unavailable.', code: 'unavailable' });
    }
    try {
      const pendingOperation = await workflow.startUpdate(
        request.params.name,
        request.body,
        AbortSignal.timeout(6 * 60_000),
      );
      reportPendingOperation(app, pendingOperation.name, pendingOperation.completion);
      return reply.code(202).send({ status: 'running', name: pendingOperation.name });
    } catch (error) {
      if (!(error instanceof ModelDeploymentError)) app.log.warn('models.deployment_request_failed');
      return reply.code(routeErrorStatus(error)).send(routeErrorPayload(error));
    }
  });

  app.delete<{ Params: { name: string } }>('/models/deployments/:name', {
    schema: {
      params: {
        type: 'object',
        properties: { name: deploymentNameSchema },
        required: ['name'],
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    if (!request.principal || request.principal.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
      return reply.code(403).send({ error: 'Forbidden', code: 'forbidden' });
    }
    const workflow = app.modelDeploymentWorkflow;
    if (!workflow || !app.ownerInteractions) {
      return reply.code(503).send({ error: 'Model deployment management is unavailable.', code: 'unavailable' });
    }
    try {
      const pendingOperation = await workflow.startDelete(request.params.name, AbortSignal.timeout(6 * 60_000));
      reportPendingOperation(app, pendingOperation.name, pendingOperation.completion);
      return reply.code(202).send({ status: 'running', name: pendingOperation.name });
    } catch (error) {
      if (!(error instanceof ModelDeploymentError)) app.log.warn('models.deployment_request_failed');
      return reply.code(routeErrorStatus(error)).send(routeErrorPayload(error));
    }
  });
}
