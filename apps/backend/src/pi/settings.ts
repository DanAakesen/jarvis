import { isDeepStrictEqual } from 'node:util';
import { reasoningEfforts, type PiSettings, type PiSettingsUpdate, type ReasoningEffort } from '@jarvis/contracts';
import { FOUNDRY_AGENT_SCOPE } from '../core/chat-agent.js';
import {
  foundryAgentIdPattern,
  isFoundryVersionReadyForPin,
  parseFoundryVersionId,
  readFoundryProtectedBlock,
  readFoundrySelection,
} from '../core/foundry-agents.js';
import { readFoundryObject } from '../core/managed-target-reader.js';
import { piModelOptions, type ModelCatalogueReader, type PiModelOptions } from '../core/model-catalog.js';
import { normalizeFoundryProjectEndpoint } from '../voice/realtime-protocol.js';
import { PI_MODEL, PI_PREVIEW_HEADER, PI_REASONING_EFFORT } from './definition.js';

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Fields : {};

// Kept below the Windows desktop 25 s HTTP client timeout with margin for ingress and response encoding.
export const PI_SETTINGS_TOTAL_TIMEOUT_MS = 22_000;
export const PI_SETTINGS_POLL_TIMEOUT_MS = 15_000;
const defaultPollIntervalMs = 500;
const defaultStartupSyncMaxAttempts = 4;
const defaultStartupSyncBaseDelayMs = 2_000;
const defaultStartupSyncRecoveryBaseDelayMs = 30_000;
const defaultStartupSyncRecoveryMaxDelayMs = 300_000;
const terminalUnreadyStatuses = new Set(['failed', 'deleted', 'cancelled', 'canceled']);

export type PiSettingsErrorStatus = 400 | 409 | 503;
export const piSettingsSyncFailureReasons = ['invalid_selection', 'conflict', 'unavailable', 'unexpected'] as const;

export class PiSettingsError extends Error {
  constructor(
    readonly statusCode: PiSettingsErrorStatus,
    readonly code: 'invalid_selection' | 'conflict' | 'unavailable',
    message: string,
  ) {
    super(message);
    this.name = 'PiSettingsError';
  }
}

export interface PiActiveSelection {
  readonly model: string;
  readonly underlyingModel: string | null;
  readonly effort: string;
  readonly version: string | null;
}

export interface PiActiveSelectionObservation {
  readonly model: string;
  readonly underlyingModel?: string | null;
  readonly effort: string;
  readonly version: string | null;
}

export interface PiLiveServingState {
  readonly model: string;
  readonly underlyingModel: string | null;
  readonly effort: string;
  readonly version: string;
  readonly pinned: boolean;
}

export interface PiServingInstructions {
  readonly version: string;
  readonly instructions: string;
  /** Names of the skills the served version references. */
  readonly skills: readonly string[];
}

export interface PiSettingsReadOptions {
  readonly fresh?: boolean;
  readonly signal?: AbortSignal;
}

export interface PiSettingsSyncOptions {
  readonly fresh?: boolean;
}

export interface PiSettingsService {
  read(signalOrOptions?: AbortSignal | PiSettingsReadOptions): Promise<PiSettings>;
  update(input: PiSettingsUpdate, signal?: AbortSignal): Promise<PiSettings>;
  readLiveServing(signal?: AbortSignal): Promise<PiLiveServingState>;
  /** The served version's own instructions, read without changing the active selection. */
  readServingInstructions(signal?: AbortSignal): Promise<PiServingInstructions>;
  activeSelection(): PiActiveSelection;
  observeActiveSelection(selection: PiActiveSelectionObservation): void;
  invalidateForResync?(hint?: { readonly model?: string }): void;
  syncFromFoundry(signal?: AbortSignal, syncOptions?: PiSettingsSyncOptions): Promise<boolean>;
  syncFromFoundryWithRetry(signal?: AbortSignal): Promise<boolean>;
}

export interface PiSettingsServiceOptions {
  readonly projectEndpoint: string;
  readonly agentName: string;
  readonly getToken: (scope: string, signal: AbortSignal) => Promise<string>;
  readonly modelCatalogue: ModelCatalogueReader;
  readonly busy?: Set<string>;
  readonly fetch?: typeof fetch;
  readonly totalTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly pollTimeoutMs?: number;
  readonly startupSyncMaxAttempts?: number;
  readonly startupSyncBaseDelayMs?: number;
  readonly startupSyncRecoveryBaseDelayMs?: number;
  readonly startupSyncRecoveryMaxDelayMs?: number;
  readonly startupSyncMaxRecoveryAttempts?: number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly onChanged?: () => void;
  readonly log?: (event: string, fields: Record<string, unknown>) => void;
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) {
    signal.throwIfAborted();
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function readDefinitionSelection(definition: Fields): { readonly model: string; readonly effort: ReasoningEffort } {
  const model = typeof definition.model === 'string' ? definition.model.trim() : '';
  if (!model || !foundryAgentIdPattern.test(model)) {
    throw new PiSettingsError(503, 'unavailable', 'Live PI model could not be read from Foundry.');
  }
  const effort = fields(definition.reasoning).effort;
  if (typeof effort !== 'string' || !(reasoningEfforts as readonly string[]).includes(effort)) {
    throw new PiSettingsError(503, 'unavailable', 'Live PI reasoning effort could not be read from Foundry.');
  }
  return { model, effort: effort as ReasoningEffort };
}

function readProtectedBlockStrict(instructions: unknown): string | null {
  try {
    return readFoundryProtectedBlock(instructions);
  } catch {
    throw new PiSettingsError(
      503,
      'unavailable',
      'Live PI instructions have an invalid protected backend tool contract.',
    );
  }
}

export function createPiSettingsService(options: PiSettingsServiceOptions): PiSettingsService {
  const endpoint = normalizeFoundryProjectEndpoint(options.projectEndpoint);
  const agentName = options.agentName.trim();
  if (!foundryAgentIdPattern.test(agentName)) {
    throw new Error('Invalid Foundry PI agent name.');
  }
  const fetcher = options.fetch ?? fetch;
  const busy = options.busy ?? new Set<string>();
  const totalTimeoutMs = options.totalTimeoutMs ?? PI_SETTINGS_TOTAL_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? defaultPollIntervalMs;
  const pollTimeoutMs = Math.min(options.pollTimeoutMs ?? PI_SETTINGS_POLL_TIMEOUT_MS, totalTimeoutMs);
  const startupSyncMaxAttempts = Math.max(1, options.startupSyncMaxAttempts ?? defaultStartupSyncMaxAttempts);
  const startupSyncBaseDelayMs = Math.max(0, options.startupSyncBaseDelayMs ?? defaultStartupSyncBaseDelayMs);
  const startupSyncRecoveryBaseDelayMs = Math.max(
    0,
    options.startupSyncRecoveryBaseDelayMs ?? defaultStartupSyncRecoveryBaseDelayMs,
  );
  const startupSyncRecoveryMaxDelayMs = Math.max(
    startupSyncRecoveryBaseDelayMs,
    options.startupSyncRecoveryMaxDelayMs ?? defaultStartupSyncRecoveryMaxDelayMs,
  );
  const sleep = options.sleep ?? defaultSleep;
  const basePath = `/agents/${encodeURIComponent(agentName)}`;
  const versionsPath = `${basePath}/versions`;

  // Before initial confirmed Foundry+ARM sync (`version: null`), underlyingModel stays null so
  // interactive turns never silently seed verified Terra billing.
  let active: PiActiveSelection = {
    model: PI_MODEL,
    underlyingModel: null,
    effort: PI_REASONING_EFFORT,
    version: null,
  };
  let lastUnderlyingModels: Readonly<Record<string, string>> = {};
  let startupSynced = false;
  let selectionEpoch = 0;

  function resolveUnderlyingModel(
    deploymentName: string,
    map: Readonly<Record<string, string>> = lastUnderlyingModels,
  ): string | null {
    const key = deploymentName.trim().toLowerCase();
    if (!key) return null;
    // Never guess pricing from a deployment name on an unresolved alias; require confirmed ARM metadata.
    return map[key] ?? null;
  }

  function observeActiveSelection(selection: PiActiveSelectionObservation): void {
    const model = selection.model.trim();
    const effort = selection.effort.trim();
    if (!model || !effort) return;
    const underlyingModel = selection.underlyingModel !== undefined
      ? (typeof selection.underlyingModel === 'string' && selection.underlyingModel.trim()
        ? selection.underlyingModel.trim().toLowerCase()
        : null)
      : resolveUnderlyingModel(model);
    selectionEpoch += 1;
    active = { model, underlyingModel, effort, version: selection.version };
    if (selection.version !== null && underlyingModel !== null) {
      startupSynced = true;
    }
  }

  function invalidateForResync(hint?: { readonly model?: string }): void {
    selectionEpoch += 1;
    startupSynced = false;
    const nextModel = hint?.model?.trim();
    active = {
      model: nextModel || active.model,
      underlyingModel: null,
      effort: PI_REASONING_EFFORT,
      version: null,
    };
  }

  function boundSignal(callerSignal?: AbortSignal): AbortSignal {
    const timeout = AbortSignal.timeout(totalTimeoutMs);
    return callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
  }

  async function acquireToken(signal: AbortSignal): Promise<string> {
    let token: string;
    try {
      token = await options.getToken(FOUNDRY_AGENT_SCOPE, signal);
    } catch {
      throw new PiSettingsError(503, 'unavailable', 'Foundry identity is unavailable.');
    }
    if (!token || /[\r\n]/u.test(token)) {
      throw new PiSettingsError(503, 'unavailable', 'Foundry identity is unavailable.');
    }
    return token;
  }

  async function request(
    token: string,
    path: string,
    signal: AbortSignal,
    method: 'GET' | 'POST' | 'PATCH' = 'GET',
    body?: Fields,
    requestOptions?: { readonly invalidSelectionOnClientError?: boolean },
  ): Promise<Fields> {
    const url = new URL(endpoint + path);
    url.searchParams.set('api-version', 'v1');
    signal.throwIfAborted();
    let response: Response;
    try {
      response = await fetcher(url, {
        method,
        signal,
        redirect: 'error',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          'Foundry-Features': `${PI_PREVIEW_HEADER},AgentEndpoints=V1Preview`,
          ...(body ? { 'Content-Type': method === 'PATCH' ? 'application/merge-patch+json' : 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      if (error instanceof PiSettingsError) throw error;
      throw new PiSettingsError(503, 'unavailable', 'Foundry is unavailable.');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (requestOptions?.invalidSelectionOnClientError && (response.status === 400 || response.status === 422)) {
        throw new PiSettingsError(
          400,
          'invalid_selection',
          'Foundry rejected the requested PI model or reasoning effort.',
        );
      }
      throw new PiSettingsError(
        503,
        'unavailable',
        `Foundry returned HTTP ${response.status}; refresh PI settings to verify the active version.`,
      );
    }
    try {
      return await readFoundryObject(response, signal);
    } catch {
      throw new PiSettingsError(503, 'unavailable', 'Foundry returned an unreadable response.');
    }
  }

  async function readVersion(token: string, key: string, signal: AbortSignal): Promise<Fields> {
    const entry = await request(token, `${versionsPath}/${encodeURIComponent(key)}`, signal);
    if (entry.name !== agentName || parseFoundryVersionId(entry.version) !== key || !Object.keys(fields(entry.definition)).length) {
      throw new PiSettingsError(503, 'unavailable', 'Foundry version readback did not match the requested PI version.');
    }
    return entry;
  }

  async function pinVersion(token: string, key: string, signal: AbortSignal): Promise<void> {
    await request(
      token,
      basePath,
      signal,
      'PATCH',
      {
        agent_endpoint: {
          version_selector: {
            version_selection_rules: [{ type: 'FixedRatio', agent_version: key, traffic_percentage: 100 }],
          },
        },
      },
    );
    const verified = readFoundrySelection(await request(token, basePath, signal));
    if (!verified.pinned || verified.servingVersion !== key) {
      throw new PiSettingsError(503, 'unavailable', 'Foundry did not verify the requested PI version pin.');
    }
  }

  async function waitUntilReady(token: string, key: string, signal: AbortSignal): Promise<Fields> {
    const deadline = Date.now() + pollTimeoutMs;
    while (true) {
      const item = await readVersion(token, key, signal);
      if (isFoundryVersionReadyForPin(item)) return item;
      const status = typeof item.status === 'string' ? item.status.toLowerCase() : '';
      if (item.draft === true || terminalUnreadyStatuses.has(status)) {
        throw new PiSettingsError(503, 'unavailable', `Created PI version ${key} is not activatable (${status || 'draft'}).`);
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new PiSettingsError(503, 'unavailable', `Created PI version ${key} did not become active before timeout.`);
      }
      try {
        await sleep(Math.min(pollIntervalMs, remainingMs), signal);
      } catch {
        throw new PiSettingsError(503, 'unavailable', `Interrupted while waiting for PI version ${key} to become active.`);
      }
    }
  }

  async function readLiveOptions(fresh: boolean, signal: AbortSignal): Promise<PiModelOptions> {
    let catalogue;
    try {
      catalogue = await awaitWithSignal(options.modelCatalogue.read({ fresh }), signal);
      if (!fresh && catalogue.source !== 'arm') {
        catalogue = await awaitWithSignal(options.modelCatalogue.read({ fresh: true }), signal);
      }
    } catch {
      throw new PiSettingsError(503, 'unavailable', 'Live Foundry model deployments are unavailable.');
    }
    const discovered = piModelOptions(catalogue);
    if (!discovered) {
      throw new PiSettingsError(503, 'unavailable', 'Live Foundry model deployments are unavailable.');
    }
    return discovered;
  }

  async function readLiveServingWithToken(
    token: string,
    signal: AbortSignal,
    underlyingModels: Readonly<Record<string, string>> | undefined,
    guardEpoch: number,
  ): Promise<PiLiveServingState & { readonly applied: boolean }> {
    const state = readFoundrySelection(await request(token, basePath, signal));
    if (!state.servingVersion) {
      throw new PiSettingsError(503, 'unavailable', 'PI uses split or unknown serving traffic in Foundry.');
    }
    const item = await readVersion(token, state.servingVersion, signal);
    const definition = fields(item.definition);
    if (definition.kind !== 'prompt') {
      throw new PiSettingsError(503, 'unavailable', 'PI serving version is not a prompt agent definition.');
    }
    readProtectedBlockStrict(definition.instructions);
    const selection = readDefinitionSelection(definition);
    const underlyingModel = resolveUnderlyingModel(selection.model, underlyingModels ?? lastUnderlyingModels);
    const applied = guardEpoch === selectionEpoch;
    if (applied) {
      if (underlyingModels) {
        lastUnderlyingModels = underlyingModels;
      }
      observeActiveSelection({
        model: selection.model,
        underlyingModel,
        effort: selection.effort,
        version: state.servingVersion,
      });
    }
    return {
      model: selection.model,
      underlyingModel,
      effort: selection.effort,
      version: state.servingVersion,
      pinned: state.pinned,
      applied,
    };
  }

  function requireCurrentRead(serving: PiLiveServingState & { readonly applied: boolean }): void {
    // Returning an obsolete version could leave the newly active deployment unprotected.
    if (!serving.applied && serving.version !== active.version) {
      throw new PiSettingsError(503, 'unavailable', 'PI changed during the read. Refresh and try again.');
    }
  }

  async function readLiveServing(callerSignal?: AbortSignal): Promise<PiLiveServingState> {
    const startEpoch = selectionEpoch;
    const signal = boundSignal(callerSignal);
    const token = await acquireToken(signal);
    const serving = await readLiveServingWithToken(token, signal, undefined, startEpoch);
    requireCurrentRead(serving);
    return serving;
  }

  async function readServingInstructions(callerSignal?: AbortSignal): Promise<PiServingInstructions> {
    const signal = boundSignal(callerSignal);
    const token = await acquireToken(signal);
    const state = readFoundrySelection(await request(token, basePath, signal));
    if (!state.servingVersion) {
      throw new PiSettingsError(503, 'unavailable', 'PI uses split or unknown serving traffic in Foundry.');
    }
    const definition = fields((await readVersion(token, state.servingVersion, signal)).definition);
    const instructions = typeof definition.instructions === 'string' ? definition.instructions : '';
    if (definition.kind !== 'prompt' || !instructions.trim()) {
      throw new PiSettingsError(503, 'unavailable', 'PI serving version has no readable instructions.');
    }
    readProtectedBlockStrict(instructions);
    const skills = (Array.isArray(definition.skills) ? definition.skills : [])
      .map((skill) => fields(skill).name)
      .filter((name): name is string => typeof name === 'string');
    return { version: state.servingVersion, instructions, skills };
  }

  async function read(signalOrOptions?: AbortSignal | PiSettingsReadOptions): Promise<PiSettings> {
    const startEpoch = selectionEpoch;
    const isSignal = signalOrOptions instanceof AbortSignal;
    const fresh = isSignal ? false : Boolean(signalOrOptions?.fresh);
    const callerSignal = isSignal ? signalOrOptions : signalOrOptions?.signal;
    const signal = boundSignal(callerSignal);
    const [token, discovered] = await Promise.all([
      acquireToken(signal),
      readLiveOptions(fresh, signal),
    ]);
    const serving = await readLiveServingWithToken(token, signal, discovered.underlyingModelByDeployment, startEpoch);
    requireCurrentRead(serving);
    return {
      model: serving.model,
      reasoningEffort: serving.effort,
      version: serving.version,
      models: discovered.models,
      reasoningEffortsByModel: discovered.reasoningEffortsByModel,
    };
  }

  async function update(input: PiSettingsUpdate, callerSignal?: AbortSignal): Promise<PiSettings> {
    if (busy.has(agentName)) {
      throw new PiSettingsError(409, 'conflict', 'A PI version change is already running. Refresh and try again.');
    }
    busy.add(agentName);
    try {
      const signal = boundSignal(callerSignal);
      const [token, discovered] = await Promise.all([
        acquireToken(signal),
        readLiveOptions(true, signal),
      ]);
      const state = readFoundrySelection(await request(token, basePath, signal));
      if (!state.servingVersion) {
        throw new PiSettingsError(409, 'conflict', 'PI uses split or unknown serving traffic. Refresh before changing it.');
      }
      if (state.servingVersion !== input.expectedVersion) {
        throw new PiSettingsError(409, 'conflict', 'PI serving version changed. Refresh and try again.');
      }
      const supportedEfforts = discovered.reasoningEffortsByModel[input.model];
      if (!discovered.models.includes(input.model) || !supportedEfforts?.includes(input.reasoningEffort)) {
        throw new PiSettingsError(
          400,
          'invalid_selection',
          'The requested model or reasoning effort is not supported by live PI deployments.',
        );
      }

      const source = await readVersion(token, state.servingVersion, signal);
      const definition = fields(source.definition);
      if (definition.kind !== 'prompt') {
        throw new PiSettingsError(503, 'unavailable', 'PI serving version is not a prompt agent definition.');
      }
      const protectedContract = readProtectedBlockStrict(definition.instructions);
      const current = readDefinitionSelection(definition);
      const description = typeof source.description === 'string' ? source.description : undefined;

      if (current.model === input.model && current.effort === input.reasoningEffort) {
        if (!isFoundryVersionReadyForPin(source)) {
          throw new PiSettingsError(503, 'unavailable', 'The serving PI version is not active in Foundry.');
        }
        if (!state.pinned) {
          const recheck = readFoundrySelection(await request(token, basePath, signal));
          if (!isDeepStrictEqual(recheck, state)) {
            throw new PiSettingsError(409, 'conflict', 'PI serving routing changed. Refresh and try again.');
          }
          await pinVersion(token, state.servingVersion, signal);
        }
        lastUnderlyingModels = discovered.underlyingModelByDeployment;
        observeActiveSelection({
          model: current.model,
          underlyingModel: resolveUnderlyingModel(current.model, discovered.underlyingModelByDeployment),
          effort: current.effort,
          version: state.servingVersion,
        });
        return {
          model: current.model,
          reasoningEffort: current.effort,
          version: state.servingVersion,
          models: discovered.models,
          reasoningEffortsByModel: discovered.reasoningEffortsByModel,
        };
      }

      const nextDefinition: Fields = {
        ...definition,
        model: input.model,
        reasoning: {
          ...fields(definition.reasoning),
          effort: input.reasoningEffort,
        },
      };
      if (readProtectedBlockStrict(nextDefinition.instructions) !== protectedContract) {
        throw new PiSettingsError(503, 'unavailable', 'Unable to preserve the protected PI tool contract.');
      }

      const preWrite = readFoundrySelection(await request(token, basePath, signal));
      if (!isDeepStrictEqual(preWrite, state)) {
        throw new PiSettingsError(409, 'conflict', 'PI serving routing changed. Refresh and try again.');
      }
      // Keep the current version serving while creating and verifying the new version.
      if (!state.pinned) {
        if (!isFoundryVersionReadyForPin(source)) {
          throw new PiSettingsError(503, 'unavailable', 'The current PI serving version cannot be pinned safely.');
        }
        await pinVersion(token, state.servingVersion, signal);
      }

      const metadata = Object.keys(fields(source.metadata)).length > 0 ? fields(source.metadata) : undefined;
      const created = await request(
        token,
        versionsPath,
        signal,
        'POST',
        {
          definition: nextDefinition,
          ...(metadata ? { metadata } : {}),
          ...(description !== undefined ? { description } : {}),
        },
        { invalidSelectionOnClientError: true },
      );
      const createdId = parseFoundryVersionId(created.version);
      if (!createdId) {
        throw new PiSettingsError(503, 'unavailable', 'Foundry created a PI version without a readable version id.');
      }

      const readyItem = await waitUntilReady(token, createdId, signal);
      if (!isDeepStrictEqual(readyItem.definition, nextDefinition)) {
        throw new PiSettingsError(503, 'unavailable', 'Created PI version did not preserve the full agent definition.');
      }
      if (metadata && !isDeepStrictEqual(fields(readyItem.metadata), metadata)) {
        throw new PiSettingsError(503, 'unavailable', 'Created PI version did not preserve agent metadata.');
      }
      if (description !== undefined && readyItem.description !== description) {
        throw new PiSettingsError(503, 'unavailable', 'Created PI version did not preserve agent description.');
      }

      const prePin = readFoundrySelection(await request(token, basePath, signal));
      if (prePin.servingVersion !== state.servingVersion) {
        throw new PiSettingsError(409, 'conflict', 'PI serving version changed before activation. Refresh and try again.');
      }

      await pinVersion(token, createdId, signal);

      // Final readback verification of both endpoint pin and serving version definition.
      const verifiedState = readFoundrySelection(await request(token, basePath, signal));
      if (!verifiedState.pinned || verifiedState.servingVersion !== createdId) {
        throw new PiSettingsError(503, 'unavailable', 'Foundry did not confirm the new PI serving version.');
      }
      const verifiedVersion = await readVersion(token, createdId, signal);
      if (!isFoundryVersionReadyForPin(verifiedVersion)) {
        throw new PiSettingsError(503, 'unavailable', 'Verified PI serving version is not active.');
      }
      const verifiedDefinition = fields(verifiedVersion.definition);
      const verifiedSelection = readDefinitionSelection(verifiedDefinition);
      if (
        verifiedSelection.model !== input.model ||
        verifiedSelection.effort !== input.reasoningEffort ||
        readProtectedBlockStrict(verifiedDefinition.instructions) !== protectedContract ||
        (description !== undefined && verifiedVersion.description !== description)
      ) {
        throw new PiSettingsError(503, 'unavailable', 'Verified PI serving version did not match the requested settings.');
      }

      lastUnderlyingModels = discovered.underlyingModelByDeployment;
      observeActiveSelection({
        model: verifiedSelection.model,
        underlyingModel: resolveUnderlyingModel(verifiedSelection.model, discovered.underlyingModelByDeployment),
        effort: verifiedSelection.effort,
        version: createdId,
      });
      options.onChanged?.();
      options.log?.('pi.settings_updated', {
        agent: agentName,
        previousVersion: state.servingVersion,
        version: createdId,
        model: verifiedSelection.model,
        reasoningEffort: verifiedSelection.effort,
      });
      return {
        model: verifiedSelection.model,
        reasoningEffort: verifiedSelection.effort,
        version: createdId,
        models: discovered.models,
        reasoningEffortsByModel: discovered.reasoningEffortsByModel,
      };
    } finally {
      busy.delete(agentName);
    }
  }

  async function syncFromFoundry(
    callerSignal?: AbortSignal,
    syncOptions?: PiSettingsSyncOptions,
  ): Promise<boolean> {
    const startEpoch = selectionEpoch;
    try {
      const signal = boundSignal(callerSignal);
      const [token, discovered] = await Promise.all([
        acquireToken(signal),
        readLiveOptions(Boolean(syncOptions?.fresh), signal).catch(() => null),
      ]);
      if (selectionEpoch !== startEpoch) {
        return startupSynced;
      }
      const serving = await readLiveServingWithToken(
        token,
        signal,
        discovered?.underlyingModelByDeployment,
        startEpoch,
      );
      if (!serving.applied) {
        return startupSynced;
      }
      const armResolved = discovered !== null && serving.underlyingModel !== null;
      if (armResolved) {
        startupSynced = true;
      }
      options.log?.('pi.settings_synced', {
        agent: agentName,
        version: serving.version,
        model: serving.model,
        reasoningEffort: serving.effort,
      });
      return armResolved;
    } catch (error) {
      options.log?.('pi.settings_sync_failed', {
        agent: agentName,
        reason: error instanceof PiSettingsError ? error.code : 'unexpected',
      });
      return false;
    }
  }

  async function syncFromFoundryWithRetry(callerSignal?: AbortSignal): Promise<boolean> {
    const sleepSignal = callerSignal ?? new AbortController().signal;
    for (let attempt = 1; attempt <= startupSyncMaxAttempts; attempt += 1) {
      if (callerSignal?.aborted || startupSynced) return startupSynced;
      if (await syncFromFoundry(callerSignal, { fresh: attempt > 1 })) return true;
      if (attempt >= startupSyncMaxAttempts || callerSignal?.aborted || startupSynced) break;
      const delayMs = startupSyncBaseDelayMs * (2 ** (attempt - 1));
      try {
        await sleep(delayMs, sleepSignal);
      } catch {
        return startupSynced;
      }
    }
    const maxRecoveryAttempts = options.startupSyncMaxRecoveryAttempts
      ?? (callerSignal ? Number.POSITIVE_INFINITY : 0);
    for (let recovery = 1; recovery <= maxRecoveryAttempts; recovery += 1) {
      if (callerSignal?.aborted || startupSynced) return startupSynced;
      const delayMs = Math.min(
        startupSyncRecoveryMaxDelayMs,
        startupSyncRecoveryBaseDelayMs * (2 ** Math.min(recovery - 1, 10)),
      );
      try {
        await sleep(delayMs, sleepSignal);
      } catch {
        return startupSynced;
      }
      if (callerSignal?.aborted || startupSynced) return startupSynced;
      if (await syncFromFoundry(callerSignal, { fresh: true })) return true;
    }
    return startupSynced;
  }

  return {
    read,
    update,
    readLiveServing,
    readServingInstructions,
    activeSelection: () => active,
    observeActiveSelection,
    invalidateForResync,
    syncFromFoundry,
    syncFromFoundryWithRetry,
  };
}

export interface FoundryAgentActivationNotice {
  readonly agent: string;
  readonly version: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
}

/**
 * Keeps runtime PI selection and subscribed clients synchronized when `manage_foundry_agent`
 * activates a version of `jarvis-pi` (including partial activation callbacks missing model or effort).
 */
export function handlePiFoundryActivation(
  piSettings: PiSettingsService,
  piAgentName: string | undefined,
  activated: FoundryAgentActivationNotice,
  onSettingsChanged?: () => void,
): Promise<boolean> | undefined {
  if (!piAgentName || activated.agent !== piAgentName) return undefined;
  if (activated.model && activated.reasoningEffort) {
    piSettings.observeActiveSelection({
      model: activated.model,
      effort: activated.reasoningEffort,
      version: activated.version,
    });
    onSettingsChanged?.();
    if (piSettings.activeSelection().underlyingModel === null) {
      return piSettings.syncFromFoundry(AbortSignal.timeout(15_000), { fresh: true });
    }
    return undefined;
  }
  // Partial activation notice (missing model or effort): do not reuse stale effort/model as synced.
  // Clear verified pricing/sync state, resync live Foundry+ARM state, and notify clients.
  piSettings.invalidateForResync?.({ ...(activated.model ? { model: activated.model } : {}) });
  return piSettings.syncFromFoundry(AbortSignal.timeout(15_000), { fresh: true }).finally(() => {
    onSettingsChanged?.();
  });
}
