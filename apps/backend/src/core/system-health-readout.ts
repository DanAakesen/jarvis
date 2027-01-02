/** What Dan is told from a finished health lookup when the model wrote no answer. See `JarvisTool.readout`. */
import { readoutText, type ReadoutLanguage } from './list-readout.js';
import type { JarvisTool } from './tool-registry.js';

const shown = 6;

const states: Readonly<Record<string, Readonly<Record<ReadoutLanguage, string>>>> = {
  down: { en: 'down', da: 'nede' },
  degraded: { en: 'degraded', da: 'forringet' },
  unknown: { en: 'unknown', da: 'ukendt' },
};
const order = Object.keys(states);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Names the checks that are not OK by their fixed ids. A check's own detail text is not said. */
export const systemHealthReadout: NonNullable<JarvisTool['readout']> = (result, _input, language = 'en') => {
  const components = isRecord(result) ? result.components : undefined;
  if (!Array.isArray(components) || components.length === 0 || !components.every(isRecord)) return undefined;
  if (!components.every(item => item.status === 'ok' || (typeof item.status === 'string' && Object.hasOwn(states, item.status)))) {
    return undefined;
  }
  const da = language === 'da';
  const total = components.length;
  const failing = components.filter(item => item.status !== 'ok')
    .sort((a, b) => order.indexOf(String(a.status)) - order.indexOf(String(b.status)));
  if (failing.length === 0) return da ? `Alle ${total} systemtjek er OK.` : `All ${total} system checks are OK.`;
  const named = failing.slice(0, shown).map(item =>
    `${readoutText(typeof item.id === 'string' ? item.id.replace(/[._]/gu, ' ') : undefined, da ? 'uden navn' : 'unnamed')} ${states[String(item.status)]![language]}`);
  const rest = failing.length - named.length;
  return [
    da ? `${failing.length} af ${total} systemtjek er ikke OK: ${named.join(', ')}.`
      : `${failing.length} of ${total} system checks are not OK: ${named.join(', ')}.`,
    rest > 0 ? (da ? `${rest} mere er ikke nævnt.` : `${rest} more are not listed.`) : '',
  ].filter(Boolean).join(' ');
};
