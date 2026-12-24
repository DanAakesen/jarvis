import { listReadout, spokenDay, spokenInstantDay, type ReadoutLanguage } from '../../core/list-readout.js';
import type { JarvisTool } from '../../core/tool-registry.js';

const muscleGroupWords: Record<ReadoutLanguage, Readonly<Record<string, string>>> = {
  en: {},
  da: {
    Chest: 'bryst', Back: 'ryg', Shoulders: 'skuldre', Forearms: 'underarme', Glutes: 'baller',
    Quads: 'forlår', Hamstrings: 'baglår', Calves: 'lægge',
  },
};
const repsWord: Record<ReadoutLanguage, string> = { en: 'reps', da: 'gentagelser' };
const setsWord: Record<ReadoutLanguage, string> = { en: 'sets', da: 'sæt' };
const localDateTime = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}$/u;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? String(value) : undefined;
const capitalised = (text: string) => text.charAt(0).toLocaleUpperCase() + text.slice(1);

/** The day an entry was logged. An older iPhone note already carries its local date; a saved entry carries an instant. */
function loggedDay(item: Record<string, unknown>, field: string, language: ReadoutLanguage): string | undefined {
  const local = typeof item.localDateTime === 'string' ? localDateTime.exec(item.localDateTime)?.[1] : undefined;
  return local ? spokenDay(local, language) : spokenInstantDay(item[field], language);
}

/** A logged entry is told by its title, or by its muscle groups when it has none; its note is never read out. */
export const gymSessionsReadout = listReadout({
  items: 'items',
  noun: { en: { one: 'training log entry', many: 'training log entries' }, da: { one: 'træningsregistrering', many: 'træningsregistreringer' } },
  describe: (item, language) => {
    const groups = Array.isArray(item.muscleGroups) ? item.muscleGroups : [];
    const named = typeof item.title === 'string' && item.title.trim() ? item.title
      : capitalised(groups.map(group => typeof group === 'string' ? muscleGroupWords[language][group] ?? group.toLowerCase() : '').filter(Boolean).join(' + '));
    return [named, loggedDay(item, 'startedAt', language)];
  },
  more: ['hasMore'],
});

const liftsReadout = listReadout({
  items: 'items',
  noun: { en: { one: 'max lift', many: 'max lifts' }, da: { one: 'maks-løft', many: 'maks-løft' } },
  describe: (item, language) => {
    const weight = count(item.weightKg);
    const reps = count(item.reps);
    const sets = count(item.sets);
    return [
      item.exerciseName,
      weight && `${weight} kg`,
      reps && `${reps} ${repsWord[language]}`,
      sets && sets !== '1' && `${sets} ${setsWord[language]}`,
      loggedDay(item, 'performedAt', language),
    ];
  },
  more: ['next'],
  // The first page also carries the older iPhone notes that were never imported: a note that could not be read in full is told as incomplete.
  incomplete: result => {
    const phone = result.phoneLogs;
    return isRecord(phone) && (phone.partial === true || phone.status === 'unavailable');
  },
});

/** The saved max lifts and the older iPhone notes are both lifts Dan logged, so they are counted and told together. */
export const gymLiftsReadout: NonNullable<JarvisTool['readout']> = (result, input, language) => {
  if (!isRecord(result) || !Array.isArray(result.items)) return undefined;
  const phone = isRecord(result.phoneLogs) && Array.isArray(result.phoneLogs.items) ? result.phoneLogs.items : [];
  return liftsReadout({ ...result, items: [...result.items, ...phone] }, input, language);
};
