import { listReadout } from '../core/list-readout.js';
import type { JarvisTool } from '../core/tool-registry.js';
import { RELEASE_LIST_LIMIT, type ReleaseRecord } from './release-view.js';

const states: Readonly<Record<ReleaseRecord['status'], Readonly<Record<'da' | 'en', string>>>> = {
  building: { en: 'building', da: 'bygges' },
  deploying: { en: 'deploying', da: 'udrulles' },
  released: { en: 'released', da: 'udgivet' },
  failed: { en: 'failed', da: 'fejlede' },
};

const releases = listReadout({
  items: 'releases',
  noun: { en: { one: 'Factory release', many: 'Factory releases' }, da: { one: 'Factory-udgivelse', many: 'Factory-udgivelser' } },
  describe: (release, language) => [
    release.version,
    typeof release.status === 'string' && Object.hasOwn(states, release.status) ? states[release.status as ReleaseRecord['status']][language] : undefined,
  ],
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
