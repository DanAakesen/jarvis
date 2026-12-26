import { createHash } from 'node:crypto';
import { reasoningEfforts, type PiBackgroundSettings, type PiSettingsUpdate } from '@jarvis/contracts';
import { piModelOptions, type ModelCatalogueReader, type PiModelOptions } from '../core/model-catalog.js';
import type { SettingsStore } from '../core/settings.js';
import { brainHealth } from './brain/health.js';
import { BRAIN_ROUTE_KEY, parseBrainRoute, type BrainRoutePin } from './brain/route.js';
import type { PiBrainSelection } from './gateway.js';
import { hasVerifiedPiPricing } from './pricing.js';
import { PiSettingsError } from './settings.js';
import { brainTurnKinds, type PiStore } from './store.js';

/** PI's own model on the direct route. Chat keeps its own selection in the Foundry agent; neither is ever copied to the other. */
export const PI_BACKGROUND_MODEL_KEY = 'pi.background_model.v1';

export type PiBackgroundSettingsRead = Extract<PiBackgroundSettings, { readonly available: true }>;

export interface PiBackgroundSettingsService {
  /** As last read or saved here. Undefined means PI holds its work: Chat's model is never used instead. */
  selection(): PiBrainSelection | undefined;
  refresh(fresh?: boolean): Promise<PiBrainSelection | undefined>;
  read(options?: { readonly fresh?: boolean }): Promise<PiBackgroundSettingsRead>;
  /** Saves only while `route` is still the stored route at the same epoch, checked in the write's own transaction. */
  update(input: PiSettingsUpdate, route: BrainRoutePin): Promise<PiBackgroundSettingsRead>;
}

interface StoredSelection {
  readonly model: string;
  readonly reasoningEffort: string;
}

/** The stored deployment name, for readers that only need to know which deployment is in use. */
export function parsePiBackgroundSelection(raw: string | undefined): StoredSelection | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as Partial<Record<keyof StoredSelection, unknown>> | null;
    const { model, reasoningEffort } = value ?? {};
    return typeof model === 'string' && model && typeof reasoningEffort === 'string' &&
      (reasoningEfforts as readonly string[]).includes(reasoningEffort) ? { model, reasoningEffort } : undefined;
  } catch {
    return undefined;
  }
}

const revision = (raw: string | undefined): string => createHash('sha256').update(raw ?? '').digest('hex');

/** The version of a choice nobody has saved: a save against it fails once one exists. */
export const UNSAVED_PI_MODEL_VERSION = revision(undefined);

const unavailable = (message: string) => new PiSettingsError(503, 'unavailable', message);
const conflict = () => new PiSettingsError(409, 'conflict', 'PI settings changed. Refresh and try again.');

function resolve(stored: StoredSelection | undefined, options: PiModelOptions): PiBrainSelection | undefined {
  if (!stored || !Object.hasOwn(options.reasoningEffortsByModel, stored.model) ||
      !options.reasoningEffortsByModel[stored.model]!.includes(stored.reasoningEffort)) return undefined;
  return {
    model: stored.model,
    underlyingModel: options.underlyingModelByDeployment[stored.model.toLowerCase()] ?? null,
    effort: stored.reasoningEffort,
  };
}

export function createPiBackgroundSettings(input: {
  readonly settingsStore: SettingsStore;
  readonly modelCatalogue: ModelCatalogueReader;
  readonly turns?: Pick<PiStore, 'recentTurns'> | undefined;
  readonly screeningFailures?: (() => number) | undefined;
  /** Whether PI's other judgments could run on this deployment too. */
  readonly canJudge?: ((deployment: string, expected?: PiBrainSelection) => Promise<boolean>) | undefined;
  readonly onChanged?: () => void;
  readonly now?: () => Date;
}): PiBackgroundSettingsService {
  const { settingsStore, modelCatalogue } = input;
  const canJudge = input.canJudge ?? (async () => true);
  const now = input.now ?? (() => new Date());
  let cached: PiBrainSelection | undefined;
  // Reads finish in any order, so one that started before an already applied read must not change what PI runs.
  let started = 0;
  let applied = 0;
  const apply = (order: number, selection: PiBrainSelection | undefined) => {
    if (order < applied) return;
    applied = order;
    cached = selection;
  };

  async function readRaw(key = PI_BACKGROUND_MODEL_KEY): Promise<string | undefined> {
    if (!settingsStore.readInternal) throw unavailable('PI settings are unavailable.');
    try {
      return await settingsStore.readInternal(key);
    } catch {
      throw unavailable('PI settings are unavailable.');
    }
  }

  async function readOptions(fresh = false): Promise<PiModelOptions> {
    let options: PiModelOptions | null;
    try {
      options = piModelOptions(await modelCatalogue.read({ fresh }));
    } catch {
      options = null;
    }
    if (!options) throw unavailable('Live Foundry model deployments are unavailable.');
    return options;
  }

  async function load(fresh = false) {
    const order = ++started;
    try {
      const raw = await readRaw();
      const options = await readOptions(fresh);
      const stored = parsePiBackgroundSelection(raw);
      apply(order, resolve(stored, options));
      return { raw, stored, options };
    } catch (error) {
      apply(order, undefined);
      throw error;
    }
  }

  async function health() {
    try {
      const turns = await input.turns?.recentTurns(10, brainTurnKinds, AbortSignal.timeout(5_000)) ?? [];
      return brainHealth(turns, cached, true, input.screeningFailures?.() ?? 0);
    } catch {
      return { status: 'unknown' as const, consecutiveFailures: 0, lastSuccessAt: null, lastFailureAt: null };
    }
  }

  /**
   * Only deployments that have a verified price, because PI never spends at an unknown rate, and that can serve PI's
   * other judgments can be chosen. A saved one that no longer can is reported as not offered.
   */
  async function read(options?: { readonly fresh?: boolean }): Promise<PiBackgroundSettingsRead> {
    const { raw, stored, options: all } = await load(options?.fresh);
    const priced = all.models.filter(model => hasVerifiedPiPricing(all.underlyingModelByDeployment[model.toLowerCase()]));
    const capable = await Promise.all(priced.map(model => canJudge(model)));
    const models = priced.filter((_, index) => capable[index]);
    const measured = await health();
    const drifted = cached && measured.reason !== 'model_not_priced' && !await canJudge(cached.model);
    return {
      available: true,
      model: stored?.model ?? null,
      reasoningEffort: stored?.reasoningEffort ?? null,
      version: revision(raw),
      models,
      reasoningEffortsByModel: Object.fromEntries(models.map(model => [model, all.reasoningEffortsByModel[model]!])),
      health: drifted ? { ...measured, status: 'degraded', reason: 'no_model' } : measured,
    };
  }

  return {
    selection: () => cached,
    async refresh(fresh = false) {
      // Return the result of this read, even if a concurrent settings read updates the display cache.
      return load(fresh).then(({ stored, options }) => resolve(stored, options), () => undefined);
    },
    read,
    async update({ model, reasoningEffort, expectedVersion }, route) {
      const raw = await readRaw();
      if (expectedVersion !== revision(raw)) throw conflict();
      const routeRaw = await readRaw(BRAIN_ROUTE_KEY);
      const pin = parseBrainRoute(routeRaw);
      if (pin?.route !== route.route || pin.epoch !== route.epoch) throw conflict();
      const options = await readOptions(true);
      const underlying = options.underlyingModelByDeployment[model.toLowerCase()];
      if (!resolve({ model, reasoningEffort }, options) || !hasVerifiedPiPricing(underlying)) {
        throw new PiSettingsError(400, 'invalid_selection', 'That model and reasoning effort cannot run PI.');
      }
      if (!await canJudge(model, { model, underlyingModel: underlying ?? null, effort: reasoningEffort })) {
        throw new PiSettingsError(400, 'invalid_selection',
          'That model cannot run PI’s reflection and inbox review. Choose another one.');
      }
      if (!settingsStore.compareAndWriteInternal) throw unavailable('PI settings are unavailable.');
      let written: boolean;
      try {
        ({ ok: written } = await settingsStore.compareAndWriteInternal(
          PI_BACKGROUND_MODEL_KEY, raw, JSON.stringify({ model, reasoningEffort, updatedAt: now().toISOString() }),
          [{ key: BRAIN_ROUTE_KEY, expected: routeRaw }],
        ));
      } catch {
        throw unavailable('PI settings could not be saved.');
      }
      if (!written) throw conflict();
      const saved = await read();
      input.onChanged?.();
      return saved;
    },
  };
}
