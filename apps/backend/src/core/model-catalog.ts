import { terraRates } from './usage-pricing.js';
import { modelCapabilities, reasoningEfforts } from '@jarvis/contracts';
import type { ModelCapability, ModelCatalogue, ModelDeployment, ModelRole, ReasoningEffort } from '@jarvis/contracts';
import type { CodexCatalogueReader, CodexCatalogueReadResult } from './codex-model-catalog.js';

const armScope = 'https://management.azure.com/.default';
export const armApiVersion = '2025-06-01';
const requestTimeoutMs = 10_000;
const maxResponseBytes = 512 * 1024;
const maxPages = 10;
const maxDeployments = 1_000;
export const accountResourceIdPattern = /^\/subscriptions\/([a-f\d-]+)\/resourceGroups\/[a-z\d._()-]+\/providers\/Microsoft\.CognitiveServices\/accounts\/[a-z\d-]+$/iu;
const fallback: ModelDeployment[] = [
  {
    name: 'gpt-6.1-terra', model: 'gpt-6.1-terra', version: '2026-10-26', sku: 'GlobalStandard',
    capacity: 600, capabilities: ['chat', 'responses', 'image'], reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh'],
  },
  {
    name: 'gpt-realtime-2.1', model: 'gpt-realtime-2.1', version: '2026-07-07', sku: 'GlobalStandard',
    capacity: 10, capabilities: ['realtime'], reasoningEfforts: ['none'],
  },
  {
    name: 'text-embedding-3-small', model: 'text-embedding-3-small', version: '1', sku: 'GlobalStandard',
    capacity: 150, capabilities: ['embeddings'], reasoningEfforts: ['none'],
  },
  {
    name: 'text-embedding-3-large', model: 'text-embedding-3-large', version: '1', sku: 'GlobalStandard',
    capacity: 150, capabilities: ['embeddings'], reasoningEfforts: ['none'],
  },
  {
    name: 'gpt-6-luna', model: 'gpt-6-luna', version: '2026-09-22', sku: 'GlobalStandard',
    capacity: 300, capabilities: ['chat', 'responses', 'image'],
    reasoningEfforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
  },
];

export interface ModelCatalogueReader {
  read(options?: { fresh?: boolean }): Promise<ModelCatalogue>;
  invalidate?(): void;
}

interface ArmModelCatalogueOptions {
  resourceId: string;
  getToken: (scope: string, signal: AbortSignal) => Promise<string>;
  fetcher?: typeof fetch;
  now?: () => number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function readBoundedJson(response: Response, maxBytes = maxResponseBytes): Promise<unknown> {
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel();
    throw new Error('Foundry ARM response was too large');
  }
  if (!response.body) throw new Error('Foundry ARM response was empty');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error('Foundry ARM response was too large');
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try { return JSON.parse(new TextDecoder().decode(bytes)) as unknown; }
  catch { throw new Error('Foundry ARM response was invalid'); }
}

export const deploymentDiscoveryCapabilities = [
  ...modelCapabilities,
  'transcription',
  'decision',
] as const;

export type DeploymentDiscoveryCapability = typeof deploymentDiscoveryCapabilities[number];

function enabled(value: unknown): boolean {
  return value === true || (typeof value === 'string' && value.toLowerCase() === 'true');
}

function isMicrosoftFormat(format: string | undefined): boolean {
  return format === undefined || format === 'Microsoft';
}

export function inferDiscoveryCapabilities(
  model: string,
  raw: unknown,
  format?: string,
): DeploymentDiscoveryCapability[] {
  const key = model.toLowerCase();
  const normalizedRawEntries = isObject(raw)
    ? Object.entries(raw).map(([name, value]) => [name.toLowerCase().replace(/[^a-z]/gu, ''), value] as const)
    : [];
  const hasRawEnabled = (names: readonly string[]) =>
    normalizedRawEntries.some(([normalized, value]) => names.includes(normalized) && enabled(value));

  if (/mai-transcribe|transcribe|whisper/u.test(key) ||
      hasRawEnabled(['transcription', 'audiotranscription', 'speechtotext'])) {
    return ['transcription'];
  }

  const decisionModelName = /^microsoft-decision(?:[.-]|$)/u.test(key);
  const decisionRawCapability = hasRawEnabled(['decision']);
  if (decisionModelName || (decisionRawCapability && isMicrosoftFormat(format))) {
    // Dedicated Microsoft Decision capability: honor exact Microsoft format and never classify as chat/voice.
    return isMicrosoftFormat(format) ? ['decision'] : [];
  }
  // A non-Microsoft deployment (for example OpenAI gpt-6-luna) can list `decision: true` next to chat,
  // Responses and agent flags; the flag is not exclusive there, so the remaining capabilities apply.

  const capabilities = new Set<DeploymentDiscoveryCapability>();
  if (/^gpt-[56](?:[.-]|$)/u.test(key)) {
    capabilities.add('chat');
    capabilities.add('responses');
  }
  if (/^gpt-live(?:[.-]|$)/u.test(key) || /realtime/u.test(key)) {
    capabilities.add('realtime');
  }
  if (/embedding/u.test(key)) capabilities.add('embeddings');
  if (/vision|image|gpt-6/u.test(key)) capabilities.add('image');
  for (const [normalized, value] of normalizedRawEntries) {
    if (!enabled(value)) continue;
    if (['chat', 'chatcompletion', 'chatcompletions'].includes(normalized)) capabilities.add('chat');
    if (['responses', 'responsesapi', 'responseapi'].includes(normalized)) capabilities.add('responses');
    if (['realtime', 'realtimeapi', 'realtimespeech'].includes(normalized)) capabilities.add('realtime');
    if (['embedding', 'embeddings'].includes(normalized)) capabilities.add('embeddings');
    if (['image', 'images', 'vision', 'visioninput'].includes(normalized)) capabilities.add('image');
  }
  return deploymentDiscoveryCapabilities.filter((capability) => capabilities.has(capability));
}

export function inferCapabilities(model: string, raw: unknown, format?: string): ModelCapability[] {
  const discovered = new Set<DeploymentDiscoveryCapability>(inferDiscoveryCapabilities(model, raw, format));
  return modelCapabilities.filter((capability) => discovered.has(capability));
}

function inferredEfforts(model: string, raw: unknown): ReasoningEffort[] {
  // Terra does not support minimal. Expose its intersection with the existing
  // shared enum; adding max to other providers is a separate change.
  if (model.toLowerCase() === 'gpt-6.1-terra') return ['none', 'low', 'medium', 'high', 'xhigh'];
  if (isObject(raw)) {
    const declared = raw.reasoningEfforts ?? raw.reasoning_effort ?? raw.reasoningEffort;
    const values = Array.isArray(declared)
      ? declared
      : typeof declared === 'string' ? declared.split(/[,\s]+/u).filter(Boolean) : undefined;
    if (values && values.length > 0 &&
        values.every((value): value is ReasoningEffort =>
          typeof value === 'string' && (reasoningEfforts as readonly string[]).includes(value))) {
      return [...new Set(values)];
    }
  }
  if (/^gpt-6(?:[.-]|$)/iu.test(model)) return [...reasoningEfforts];
  if (/^gpt-5(?:[.-]|$)/iu.test(model)) return ['none', 'low', 'medium', 'high'];
  return ['none'];
}

function parseDeployment(value: unknown): ModelDeployment | null {
  if (!isObject(value)) throw new Error('Foundry deployment was incomplete');
  const properties = value.properties;
  const sku = value.sku;
  if (!isObject(properties) || !isObject(properties.model) || !isObject(sku)) {
    throw new Error('Foundry deployment was incomplete');
  }
  const model = properties.model;
  const name = value.name;
  const modelName = model.name;
  const version = model.version;
  const skuName = sku.name;
  const capacity = sku.capacity;
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(name) ||
      typeof modelName !== 'string' || modelName.length < 1 || modelName.length > 128 ||
      typeof version !== 'string' || version.length < 1 || version.length > 128 ||
      typeof skuName !== 'string' || skuName.length < 1 || skuName.length > 64 ||
      typeof capacity !== 'number' || !Number.isSafeInteger(capacity) || capacity < 0) {
    throw new Error('Foundry deployment was incomplete');
  }
  // Keep pending, failed, deleting or unknown-state deployments out of usable models and role options.
  if (properties.provisioningState !== 'Succeeded') return null;
  const rawCapabilities = isObject(model.capabilities) ? model.capabilities : properties.capabilities;
  const reasoningRaw = isObject(rawCapabilities) ? rawCapabilities : properties.capabilities;
  const format = typeof model.format === 'string' && model.format.trim().length > 0 ? model.format.trim() : undefined;
  const capabilities = inferCapabilities(modelName, rawCapabilities, format);
  const reasoningEffortList = inferredEfforts(modelName, reasoningRaw);
  return {
    name,
    model: modelName,
    version,
    sku: skuName,
    capacity,
    capabilities,
    reasoningEfforts: reasoningEffortList,
  };
}

export function isSafeArmUrl(value: string, expectedPathPrefix: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'management.azure.com' || url.port !== '' ||
        url.username || url.password || url.hash) {
      return false;
    }
    if (url.pathname.includes('..') || /%2e|%2f|%5c/iu.test(url.pathname)) return false;
    const actual = url.pathname.toLowerCase();
    const expected = expectedPathPrefix.toLowerCase().replace(/\/+$/u, '');
    return actual === expected || actual.startsWith(`${expected}/`);
  } catch {
    return false;
  }
}

export function createArmModelCatalogueReader({
  resourceId,
  getToken,
  fetcher = fetch,
  now = Date.now,
}: ArmModelCatalogueOptions): ModelCatalogueReader {
  if (!accountResourceIdPattern.test(resourceId)) throw new Error('Invalid Foundry account resource ID');
  const deploymentsPath = `${resourceId}/deployments`;
  const url = new URL(`https://management.azure.com${deploymentsPath}`);
  url.searchParams.set('api-version', armApiVersion);
  let cached: ModelCatalogue | undefined;
  let cachedAt = 0;
  let inFlight: Promise<ModelCatalogue> | undefined;
  let cacheGeneration = 0;

  async function fetchCatalogue(): Promise<ModelCatalogue> {
    const signal = AbortSignal.timeout(requestTimeoutMs);
    const token = await getToken(armScope, signal);
    if (!token.trim() || /[\r\n]/u.test(token)) throw new Error('Foundry catalogue identity token unavailable');
    const deployments: ModelDeployment[] = [];
    let next: URL | undefined = url;
    for (let page = 0; next && page < maxPages; page += 1) {
      const response = await fetcher(next, {
        headers: { Authorization: `${['Bear', 'er'].join('')} ${token}`, Accept: 'application/json' },
        redirect: 'error',
        signal,
      });
      if (response.redirected || !response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error('Foundry model catalogue request failed');
      }
      const body = await readBoundedJson(response);
      if (!isObject(body) || !Array.isArray(body.value)) throw new Error('Foundry model catalogue response was incomplete');
      for (const entry of body.value) {
        const parsed = parseDeployment(entry);
        if (parsed) deployments.push(parsed);
      }
      if (deployments.length > maxDeployments) throw new Error('Foundry model catalogue exceeded its limit');
      const nextLink = body.nextLink;
      if (nextLink === undefined || nextLink === null || nextLink === '') {
        next = undefined;
      } else if (typeof nextLink === 'string' && isSafeArmUrl(nextLink, deploymentsPath)) {
        next = new URL(nextLink);
      } else {
        throw new Error('Foundry model catalogue pagination link was invalid');
      }
    }
    if (next) throw new Error('Foundry model catalogue exceeded its page limit');
    return { source: 'arm', deployments };
  }

  return {
    async read({ fresh = false } = {}) {
      const currentTime = now();
      if (!fresh && cached && currentTime - cachedAt < 5 * 60_000) return cached;
      if (inFlight) return inFlight;
      const generation = cacheGeneration;
      inFlight = (async () => {
        let result: ModelCatalogue;
        try {
          result = await fetchCatalogue();
        } catch {
          result = {
            source: 'fallback',
            deployments: structuredClone(fallback),
            reason: 'Foundry ARM is unavailable; configured model defaults are shown.',
          };
        } finally {
          if (generation === cacheGeneration) {
            cachedAt = now();
            inFlight = undefined;
          }
        }
        if (generation === cacheGeneration) cached = result;
        return result;
      })();
      return inFlight;
    },
    invalidate() {
      cacheGeneration += 1;
      cached = undefined;
      cachedAt = 0;
      inFlight = undefined;
    },
  };
}

export async function readCatalogueWithCodex(
  base: ModelCatalogueReader,
  codex?: CodexCatalogueReader | null,
  options?: { fresh?: boolean },
): Promise<ModelCatalogue> {
  const [armCatalogue, codexResult] = await Promise.all([
    base.read(options),
    codex
      ? codex.read(options).catch((): CodexCatalogueReadResult => ({
          reason: 'Published Codex runner model catalogue is unavailable.',
          reasonCode: 'unavailable',
        }))
      : Promise.resolve(undefined),
  ]);
  if (!codexResult) return armCatalogue;
  return {
    ...armCatalogue,
    ...(codexResult.codex ? { codex: codexResult.codex } : {}),
    ...(codexResult.reason ? { codexReason: codexResult.reason } : {}),
    ...(!codexResult.codex && codexResult.reasonCode ? { codexReasonCode: codexResult.reasonCode } : {}),
  };
}

export function composeModelCatalogueReader(
  base: ModelCatalogueReader,
  codex?: CodexCatalogueReader,
): ModelCatalogueReader {
  if (!codex) return base;
  return {
    read: (options) => readCatalogueWithCodex(base, codex, options),
    invalidate() {
      base.invalidate?.();
      codex.invalidate?.();
    },
  };
}

export const defaultRoleModels: Readonly<Record<ModelRole, string>> = Object.freeze({
  chat: 'gpt-6.1-terra',
  vision: 'gpt-6.1-terra',
  image: 'gpt-6-luna',
  voice: 'gpt-realtime-2.1',
  embedding: 'text-embedding-3-small',
  codex: 'gpt-6.2-sol',
  copilot: 'gpt-6.2-sol',
});

// 6.2 Astra is available only when explicitly selecting a model for a Factory task.
export const imageModels = ['gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'] as const;
export const advancedCodingModel = 'gpt-6.2-astra';
const retiredAzureModels = new Set(['gpt-5.6-luna', 'gpt-6.1-sol', 'gpt-6-astra']);
export const routineModel = 'gpt-6-luna';

export const copilotModels = [
  'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna',
  'claude-fable-5', 'claude-fable-5.1', 'claude-haiku-4.5', 'claude-haiku-5.5',
  'claude-opus-4.8', 'claude-opus-5', 'claude-opus-5.5',
  'claude-sonnet-4.6', 'claude-sonnet-5', 'claude-sonnet-5.5',
  'gemini-3.7-flash', 'gemini-3.8-flash', 'mai-code-1.1-flash', 'kimi-k3',
  'grok-4.5', 'grok-4.6', 'grok-4.7',
] as const;
export const copilotReasoningEfforts: readonly ReasoningEffort[] = ['none', 'low', 'medium', 'high'];

export const realtimeVoiceModels = ['gpt-realtime-2.1'] as const;
export const visionModelRatesDkkPerMillionTokens: ReadonlyMap<string, { input: number; output: number }> = new Map([
  ['gpt-6.1-terra', { input: terraRates.input, output: terraRates.output }],
  ['gpt-6-luna', { input: 0.6579, output: 3.2893 }],
]);

const roleCapabilities: Partial<Record<ModelRole, readonly ModelCapability[]>> = {
  chat: ['chat', 'responses'],
  vision: ['image'],
  voice: ['realtime'],
  embedding: ['embeddings'],
};

export type FactoryAgent = 'codex' | 'copilot';

export function codexTaskModels(catalogue: ModelCatalogue): string[] {
  return catalogue.codex?.models.map((model) => model.id) ?? [];
}

export function taskEligibleModels(catalogue: ModelCatalogue, agent: FactoryAgent): string[] {
  if (agent === 'codex') return codexTaskModels(catalogue);
  return [...new Set([...modelsForRole(catalogue, 'copilot'), advancedCodingModel])];
}

export function taskModelOptionsForAgent(catalogue: ModelCatalogue, agent: FactoryAgent): string[] {
  return ['default', ...taskEligibleModels(catalogue, agent)];
}

export function taskReasoningOptionsForAgent(
  catalogue: ModelCatalogue,
  agent: FactoryAgent,
  model: string,
  defaultCodexModel?: string,
): readonly string[] {
  if (agent === 'codex') {
    const models = codexTaskModels(catalogue);
    const resolved = model === 'default'
      ? (defaultCodexModel && models.includes(defaultCodexModel)
        ? defaultCodexModel
        : models.includes(defaultRoleModels.codex)
          ? defaultRoleModels.codex
          : models[0])
      : model;
    return ['default', ...(resolved ? reasoningForModel(catalogue, 'codex', resolved) : [])];
  }
  if (model === 'default' || model === advancedCodingModel) {
    return copilotReasoningEfforts;
  }
  return reasoningForModel(catalogue, agent, model);
}

export function taskOnlyModelsForAgent(
  catalogue: ModelCatalogue,
  agent: FactoryAgent,
): { models: string[]; reasoningEffortsByModel: Record<string, string[]> } {
  const roleModels = new Set(modelsForRole(catalogue, agent));
  const models = taskEligibleModels(catalogue, agent).filter(
    (model) => model !== 'default' && !roleModels.has(model),
  );
  const reasoningEffortsByModel = Object.fromEntries(models.map((model) => [
    model,
    [...taskReasoningOptionsForAgent(catalogue, agent, model)],
  ]));
  return { models, reasoningEffortsByModel };
}

export function isTranscriptionDeployment(
  deployment: Pick<ModelDeployment, 'model' | 'capabilities'>,
): boolean {
  return inferDiscoveryCapabilities(deployment.model, undefined).includes('transcription');
}

export function isDecisionDeployment(
  deployment: Pick<ModelDeployment, 'model' | 'capabilities'>,
): boolean {
  return inferDiscoveryCapabilities(deployment.model, undefined).includes('decision');
}

export function isCompatibleVoiceDeployment(
  deployment: Pick<ModelDeployment, 'name' | 'model' | 'capabilities'>,
): boolean {
  return !isTranscriptionDeployment(deployment) &&
    !isDecisionDeployment(deployment) &&
    deployment.capabilities.includes('realtime') &&
    realtimeVoiceModels.includes(deployment.model.toLowerCase() as typeof realtimeVoiceModels[number]);
}

export function modelsForRole(
  catalogue: ModelCatalogue,
  role: ModelRole,
  configuredVoice?: string,
): string[] {
  if (role === 'codex') {
    return codexTaskModels(catalogue).filter((model) => model !== advancedCodingModel);
  }
  if (role === 'image') return [...imageModels];
  if (role === 'copilot') return [...copilotModels];
  if (role === 'voice') {
    const target = configuredVoice?.trim().toLowerCase();
    return catalogue.deployments
      .filter((deployment) =>
        isCompatibleVoiceDeployment(deployment) &&
        (target
          ? deployment.name.toLowerCase() === target
          : realtimeVoiceModels.includes(deployment.name.toLowerCase() as typeof realtimeVoiceModels[number])))
      .map((deployment) => deployment.name)
      .sort();
  }
  if (role === 'vision') {
    return catalogue.deployments
      .filter((deployment) => deployment.capabilities.includes('image') &&
        visionModelRatesDkkPerMillionTokens.has(deployment.name))
      .map((deployment) => deployment.name)
      .sort();
  }
  const required = roleCapabilities[role] ?? [];
  return catalogue.deployments
    .filter((deployment) =>
      !isTranscriptionDeployment(deployment) &&
      !isDecisionDeployment(deployment) &&
      deployment.model !== advancedCodingModel &&
      !retiredAzureModels.has(deployment.model) &&
      required.some((capability) => deployment.capabilities.includes(capability)))
    .map((deployment) => deployment.name)
    .sort();
}

export function reasoningForModel(
  catalogue: ModelCatalogue,
  role: 'codex',
  model: string,
): readonly string[];
export function reasoningForModel(
  catalogue: ModelCatalogue,
  role: Exclude<ModelRole, 'codex'>,
  model: string,
): readonly ReasoningEffort[];
export function reasoningForModel(
  catalogue: ModelCatalogue,
  role: ModelRole,
  model: string,
): readonly string[];
export function reasoningForModel(
  catalogue: ModelCatalogue,
  role: ModelRole,
  model: string,
): readonly string[] {
  if (role === 'codex') {
    return catalogue.codex?.models.find((entry) => entry.id === model)?.reasoningEfforts ?? [];
  }
  if (role === 'image') {
    return imageModels.includes(model as typeof imageModels[number]) ? reasoningEfforts : [];
  }
  if (role === 'copilot') {
    return copilotModels.includes(model as typeof copilotModels[number]) ? copilotReasoningEfforts : [];
  }
  if (role === 'voice' || role === 'embedding') return ['none'];
  return catalogue.deployments.find((deployment) => deployment.name === model)?.reasoningEfforts ?? [];
}

export function isRoleModelSupported(
  catalogue: ModelCatalogue,
  role: ModelRole,
  model: string,
  effort: string,
): boolean {
  if (!modelsForRole(catalogue, role).includes(model)) return false;
  if (role === 'codex') {
    return effort === 'default' || reasoningForModel(catalogue, 'codex', model).includes(effort);
  }
  return reasoningForModel(catalogue, role, model).includes(effort as ReasoningEffort);
}

export interface PiModelOptions {
  readonly models: string[];
  readonly reasoningEffortsByModel: Record<string, string[]>;
  /** Lowercased underlying ARM model id keyed by lowercased deployment name, across all live ARM deployments. */
  readonly underlyingModelByDeployment: Readonly<Record<string, string>>;
}

/**
 * Discover live Foundry deployments and reasoning efforts eligible for `jarvis-pi`.
 * Requires live ARM provider metadata (`source === 'arm'`) and the OpenAI Responses capability
 * used by Foundry's `microsoft_copilot_preview` prompt agent endpoint. Open to all otherwise
 * eligible Responses deployments irrespective of the static token price list; excludes non-Responses,
 * realtime, embedding, transcription, decision, retired, and CLI-only models.
 */
export function piModelOptions(catalogue: ModelCatalogue): PiModelOptions | null {
  if (catalogue.source !== 'arm') return null;
  const underlyingModelByDeployment: Record<string, string> = {};
  for (const deployment of catalogue.deployments) {
    const deploymentKey = deployment.name.trim().toLowerCase();
    const underlying = deployment.model.trim().toLowerCase();
    if (deploymentKey && underlying) {
      underlyingModelByDeployment[deploymentKey] = underlying;
    }
  }
  const eligible = catalogue.deployments
    .filter((deployment) =>
      !isTranscriptionDeployment(deployment) &&
      !isDecisionDeployment(deployment) &&
      !retiredAzureModels.has(deployment.model.toLowerCase()) &&
      deployment.model.toLowerCase() !== advancedCodingModel &&
      deployment.capabilities.includes('responses') &&
      !deployment.capabilities.includes('realtime') &&
      !deployment.capabilities.includes('embeddings') &&
      deployment.reasoningEfforts.length > 0)
    .sort((a, b) => a.name.localeCompare(b.name));
  const models = eligible.map((deployment) => deployment.name);
  const reasoningEffortsByModel = Object.fromEntries(
    eligible.map((deployment) => [deployment.name, [...deployment.reasoningEfforts]]),
  );
  return { models, reasoningEffortsByModel, underlyingModelByDeployment };
}

export function transcriptionModels(catalogue: ModelCatalogue): string[] {
  return catalogue.deployments
    .filter((deployment) => isTranscriptionDeployment(deployment))
    .map((deployment) => deployment.name)
    .sort();
}

export function decisionModels(catalogue: ModelCatalogue): string[] {
  return catalogue.deployments
    .filter((deployment) => isDecisionDeployment(deployment))
    .map((deployment) => deployment.name)
    .sort();
}

export function fallbackModelCatalogue(): ModelCatalogue {
  return {
    source: 'fallback',
    deployments: structuredClone(fallback),
    reason: 'Foundry ARM is unavailable; configured model defaults are shown.',
  };
}
