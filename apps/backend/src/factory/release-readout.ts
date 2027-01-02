import { listReadout, readoutText, spokenInstantDay } from '../core/list-readout.js';
import type { JarvisTool } from '../core/tool-registry.js';
import type { ReleaseState } from './release-delivery.js';
import { RELEASE_LIST_LIMIT } from './release-view.js';

const states: Readonly<Record<ReleaseState, Readonly<Record<'da' | 'en', string>>>> = {
  current: { en: 'live now', da: 'i drift nu' },
  released: { en: 'released', da: 'udgivet' },
  superseded: { en: 'included in a later release', da: 'med i en senere udgivelse' },
  deploying: { en: 'deploying', da: 'udrulles' },
  failed: { en: 'failed', da: 'fejlede' },
  cancelled: { en: 'cancelled', da: 'annulleret' },
  unconfirmed: { en: 'unconfirmed', da: 'ubekræftet' },
  merged: { en: 'merged, no deployment recorded', da: 'flettet, ingen udrulning registreret' },
};

/**
 * What Dan is told from one finished release lookup when the model wrote no answer: its project, its name and its recorded state.
 * A commit hash is never read aloud.
 */
export const factoryReleaseReadout: NonNullable<JarvisTool['readout']> = (result, _input, language = 'en') => {
  const { project, release } = (result ?? {}) as { project?: { name?: unknown } | null; release?: Record<string, unknown> | null };
  if (!release || typeof release !== 'object') return undefined;
  const name = readoutText(project?.name);
  const day = spokenInstantDay(release.createdAt, language);
  const label = readoutText(release.title) || (day && (language === 'da' ? `fra ${day}` : `from ${day}`));
  const state = typeof release.state === 'string' && Object.hasOwn(states, release.state) ? states[release.state as ReleaseState][language] : undefined;
  if (!name || !label || !state) return undefined;
  return language === 'da' ? `${name}-udgivelsen ${label}: ${state}.` : `${name} release ${label}: ${state}.`;
};

const releases = listReadout({
  items: 'releases',
  noun: { en: { one: 'Factory release', many: 'Factory releases' }, da: { one: 'Factory-udgivelse', many: 'Factory-udgivelser' } },
  describe: (release, language) => {
    const day = spokenInstantDay(release.createdAt, language);
    return [
      // Without a title the date names the release; a commit hash is never read aloud.
      release.title ?? (day && (language === 'da' ? `udgivelsen fra ${day}` : `the release from ${day}`)),
      typeof release.state === 'string' && Object.hasOwn(states, release.state) ? states[release.state as ReleaseState][language] : undefined,
    ];
  },
});

/**
 * What Dan is told from a finished list of a Software Factory project's releases when the model wrote no answer. The read returns the
 * newest releases up to a fixed limit, so a list that came back full may have older ones behind it, and is said to.
 */
export const factoryReleasesReadout: NonNullable<JarvisTool['readout']> = (result, input, language) => {
  const list = result !== null && typeof result === 'object' ? result as { releases?: unknown } : {};
  const full = Array.isArray(list.releases) && list.releases.length >= RELEASE_LIST_LIMIT;
  return releases(full ? { ...list, truncated: true } : result, input, language);
};
