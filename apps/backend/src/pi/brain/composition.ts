import { readFile } from 'node:fs/promises';
import type { ModelCatalogueReader } from '../../core/model-catalog.js';
import type { SettingsStore } from '../../core/settings.js';
import type { PriorityServiceOptions } from '../../proactive/events/priority/service.js';
import { createPiBackgroundSettings, type PiBackgroundSettingsService } from '../background-settings.js';
import type { PiBrainTransport } from '../gateway.js';
import type { PiSettingsService } from '../settings.js';
import type { PiStore } from '../store.js';
import { createDirectBrain, type PiBrainSkill } from './direct.js';
import type { PiDoorFactory } from './door.js';
import { createBrainRouteGate, readBrainRoute, type BrainRoute, type BrainRouteGate } from './route.js';
import { createPiPriorityScorer } from './scorer.js';

export interface PiBrainCompositionSources {
  /** The routes this build can run. Production passes only `legacy`, which builds and reads nothing for the direct route. */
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
  /** PI's own model setting. Clients use it on either route; nothing is read until something asks. */
  readonly background: PiBackgroundSettingsService | undefined;
  readonly route: BrainRouteGate;
  readonly directBrain: PiBrainTransport | undefined;
  /** Hands the tool door to the direct transport. */
  readonly onDoor: ((door: PiDoorFactory) => void) | undefined;
  readonly priority: PriorityServiceOptions['pi'];
  /**
   * Background judgment that still asks a non-PI model (reflection, the inbox review): it runs on the legacy route and
   * gives `held` on any other, so it never stands in for PI.
   */
  legacyModelWork<A extends unknown[], R>(run: (...args: A) => Promise<R>, held: R): (...args: A) => Promise<R>;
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

/** Builds every part of PI's background route, so the same code serves production and a direct build. */
export function composePiBrain(sources: PiBrainCompositionSources): PiBrainComposition {
  const { settingsStore, modelCatalogue, projectEndpoint, getToken, piSettings, fetcher } = sources;
  const backgroundSettings = (screeningFailures?: () => number) => settingsStore
    ? createPiBackgroundSettings({
      settingsStore, modelCatalogue, turns: sources.turns, screeningFailures,
      ...(sources.onSettingsChanged ? { onChanged: sources.onSettingsChanged } : {}),
    })
    : undefined;

  if (!sources.supported.includes('direct') || !settingsStore || !projectEndpoint || !getToken || !piSettings) {
    return {
      background: backgroundSettings(),
      route: createBrainRouteGate(settingsStore, sources.supported.filter((route) => route !== 'direct')),
      directBrain: undefined,
      onDoor: undefined,
      priority: undefined,
      legacyModelWork: (run) => run,
    };
  }

  let door: PiDoorFactory | undefined;
  const selection = () => background.selection();
  const scorer = createPiPriorityScorer({ projectEndpoint, getToken, selection, ...(fetcher ? { fetcher } : {}) });
  const background = backgroundSettings(() => scorer.consecutiveFailures())!;
  const gate = createBrainRouteGate(settingsStore, sources.supported);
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
    legacyModelWork: (run, held) => async (...args) =>
      (await readBrainRoute(settingsStore))?.route === 'legacy' ? run(...args) : held,
  };
}
