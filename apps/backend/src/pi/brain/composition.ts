import { readFile } from 'node:fs/promises';
import { type ApprovalModelSelection, chooseApprovalModel } from '../../core/approval-interpreter-foundry.js';
import { piModelOptions, type ModelCatalogueReader } from '../../core/model-catalog.js';
import type { SettingsStore } from '../../core/settings.js';
import type { PriorityServiceOptions } from '../../proactive/events/priority/service.js';
import { createPiBackgroundSettings, type PiBackgroundSettingsService } from '../background-settings.js';
import type { PiBrainSelection, PiBrainTransport } from '../gateway.js';
import { verifiedPiWakePreflightDkk } from '../pricing.js';
import type { PiSettingsService } from '../settings.js';
import type { PiStore } from '../store.js';
import { createDirectBrain, servedSelectedModel, type PiBrainSkill } from './direct.js';
import type { PiDoorFactory } from './door.js';
import { createBrainRouteGate, readBrainRoute, type BrainRoute, type BrainRouteGate } from './route.js';
import { createPiPriorityScorer } from './scorer.js';

export interface PiBrainCompositionSources {
  /** The routes this build can run. The stored epoch selects exactly one route. */
  readonly supported: readonly BrainRoute[];
  readonly settingsStore: SettingsStore | undefined;
  readonly modelCatalogue: ModelCatalogueReader;
  readonly turns?: Pick<PiStore, 'recentTurns'> | undefined;
  readonly onSettingsChanged?: (() => void) | undefined;
  /** The direct route needs all three of these; without one it stays unsupported and claims nothing. */
  readonly projectEndpoint?: string | undefined;
  readonly getToken?: ((scope: string, signal: AbortSignal) => Promise<string>) | undefined;
  readonly piSettings?: Pick<PiSettingsService, 'readServingInstructions'> | undefined;
  readonly fetcher?: typeof fetch | undefined;
}

export interface PiBrainComposition {
  /**
   * PI's own model setting, only where this build composes the direct route, so a stored direct route alone enables no
   * controls. Nothing is read until something asks.
   */
  readonly background: PiBackgroundSettingsService | undefined;
  readonly route: BrainRouteGate;
  readonly directBrain: PiBrainTransport | undefined;
  /** Hands the tool door to the direct transport. */
  readonly onDoor: ((door: PiDoorFactory) => void) | undefined;
  readonly priority: PriorityServiceOptions['pi'];
  /**
   * The Chat Completions model for PI's other judgments (reflection, the inbox review): `configured` on the legacy
   * route; on the direct route PI's own priced deployment, confirmed by the live catalogue, whose replies must come from
   * that model. Both run at the model's lowest effort. Undefined means PI holds the work; another model never stands in.
   */
  judgment(configured: string): Promise<ApprovalModelSelection | undefined>;
  /** Runs work that needs `judgment`, or gives `held` while PI has none. */
  judgmentWork<A extends unknown[], R>(run: (...args: A) => Promise<R>, held: R): (...args: A) => Promise<R>;
  /**
   * Whether every work wrapped by `judgmentWork` could run on this PI deployment on the direct route, so a switch never
   * strands reflection or the inbox review. True while nothing is wrapped.
   */
  canJudge(deployment: string, expected?: PiBrainSelection): Promise<boolean>;
  /** The worst case of one PI wake on the active route; `legacyModel` names what prices it on the legacy route. */
  wakePreflightDkk(legacyModel: () => string | null | undefined): Promise<number | null>;
}

const bundledSkills = new URL('../../../../../agents/pi/skills/', import.meta.url);

/** The served version only names its skills; their text is code-owned, so it comes from this build. */
export async function readBundledSkill(name: string, signal?: AbortSignal): Promise<PiBrainSkill> {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name)) throw new Error('Invalid PI skill name');
  const text = await readFile(new URL(`${name}/SKILL.md`, bundledSkills), { encoding: 'utf8', signal });
  const [, header = '', body = ''] = /^---\n(.*?)\n---\n(.*)$/su.exec(text.replace(/\r\n/gu, '\n')) ?? [];
  const field = (key: string) => new RegExp(`^${key}: (.*)$`, 'mu').exec(header)?.[1]?.trim() ?? '';
  const description = field('description');
  if (field('name') !== name || !description || !body.trim()) throw new Error(`Invalid PI skill file: ${name}`);
  return { name, description, instructions: `${body.trim()}\n` };
}

/** Every condition is checked against the same fresh snapshot. An earlier selection
 * is only the expected identity, never evidence of current price or capabilities. */
export async function verifyPiDeployment(reader: ModelCatalogueReader, deployment: string,
  expected: PiBrainSelection | undefined, judgments: boolean): Promise<boolean> {
  const snapshot = await reader.read({ fresh: true });
  if (snapshot.source !== 'arm' || snapshot.deployments.filter(d => d.name === deployment).length !== 1) return false;
  if (expected) {
    const options = piModelOptions(snapshot);
    const underlying = options?.underlyingModelByDeployment[deployment.toLowerCase()];
    if (expected.model !== deployment || !underlying || underlying !== expected.underlyingModel ||
        !options?.reasoningEffortsByModel[deployment]?.includes(expected.effort) ||
        verifiedPiWakePreflightDkk(underlying) === null) return false;
  }
  return !judgments || !!chooseApprovalModel(snapshot, deployment);
}

/** Builds every part of PI's background route, so the same code serves production and a direct build. */
export function composePiBrain(sources: PiBrainCompositionSources): PiBrainComposition {
  const { settingsStore, modelCatalogue, projectEndpoint, getToken, piSettings, fetcher } = sources;

  if (!sources.supported.includes('direct') || !settingsStore || !projectEndpoint || !getToken || !piSettings) {
    return {
      background: undefined,
      route: createBrainRouteGate(settingsStore, sources.supported.filter((route) => route !== 'direct')),
      directBrain: undefined,
      onDoor: undefined,
      priority: undefined,
      judgment: async (configured) => chooseApprovalModel(await modelCatalogue.read(), configured),
      judgmentWork: (run) => run,
      canJudge: async () => false,
      wakePreflightDkk: async (legacyModel) => verifiedPiWakePreflightDkk(legacyModel()),
    };
  }

  let door: PiDoorFactory | undefined;
  const selection = () => background.selection();
  const scorer = createPiPriorityScorer({ projectEndpoint, getToken, selection, ...(fetcher ? { fetcher } : {}) });
  let judges = false;
  /** A deployment at its lowest Chat Completions effort. Only the live catalogue counts: the static list cannot confirm it. */
  const lowEffort = async (deployment: string, fresh = false) => {
    const catalogue = await modelCatalogue.read({ fresh });
    return catalogue.source === 'arm' ? chooseApprovalModel(catalogue, deployment) : undefined;
  };
  const canJudge = async (deployment: string, expected?: PiBrainSelection) =>
    expected ? verifyPiDeployment(modelCatalogue, deployment, expected, judges) : !judges || await lowEffort(deployment) !== undefined;
  const background = createPiBackgroundSettings({
    settingsStore, modelCatalogue, turns: sources.turns, screeningFailures: () => scorer.consecutiveFailures(), canJudge,
    ...(sources.onSettingsChanged ? { onChanged: sources.onSettingsChanged } : {}),
  });
  const gate = createBrainRouteGate(settingsStore, sources.supported);
  /** PI's deployment for direct work, read fresh: null on the legacy route, undefined while PI has none it can price. */
  const piDeployment = async () => {
    const record = await readBrainRoute(settingsStore);
    if (record?.route === 'legacy') return null;
    const selected = record && await background.refresh();
    const underlyingModel = selected?.underlyingModel;
    return selected && underlyingModel && verifiedPiWakePreflightDkk(underlyingModel) !== null
      ? { ...selected, underlyingModel } : undefined;
  };
  const completionModel = async (selected: PiBrainSelection & { readonly underlyingModel: string }) => {
    const chosen = await lowEffort(selected.model);
    return chosen && {
      ...chosen, pricingModel: selected.underlyingModel,
      servedBy: (served: unknown) => servedSelectedModel(selected, served),
    };
  };
  return {
    background,
    route: {
      async claimable() {
        const claimable = await gate.claimable();
        // Read PI's deployment before direct work is priced or sent, so a saved change takes effect on the next claim.
        if ('pin' in claimable && claimable.pin.route === 'direct') await background.refresh();
        return claimable;
      },
      holds: (pin) => gate.holds(pin),
    },
    directBrain: createDirectBrain({
      projectEndpoint, getToken, selection, door: () => door, ...(fetcher ? { fetcher } : {}),
      instructions: async (signal) => {
        const served = await piSettings.readServingInstructions(signal);
        return {
          instructions: served.instructions,
          skills: await Promise.all(served.skills.map((name) => readBundledSkill(name, signal))),
        };
      },
    }),
    onDoor: (factory) => { door = factory; },
    priority: { model: () => selection()?.model, scorer },
    async judgment(configured) {
      const selected = await piDeployment();
      if (selected === null) return chooseApprovalModel(await modelCatalogue.read(), configured);
      return selected && completionModel(selected);
    },
    judgmentWork: (run, held) => {
      judges = true;
      return async (...args) => {
        try {
          const selected = await piDeployment();
          if (selected !== null && (!selected || !await completionModel(selected))) return held;
        } catch { return held; }
        // Once entered, a thrown callback may already have applied a change.
        return run(...args);
      };
    },
    canJudge: async (deployment, expected) => !expected && !judges ||
      verifyPiDeployment(modelCatalogue, deployment, expected, judges),
    async wakePreflightDkk(legacyModel) {
      const selected = await piDeployment();
      if (selected === null) return verifiedPiWakePreflightDkk(legacyModel());
      return selected ? verifiedPiWakePreflightDkk(selected.underlyingModel) : null;
    },
  };
}
