import { listReadout, spokenInstantDay, type ReadoutLanguage } from './list-readout.js';

const memoryNoun = {
  en: { one: 'memory', many: 'memories' },
  da: { one: 'erindring', many: 'erindringer' },
} as const;

const label = (value: unknown): string | undefined => {
  const text = typeof value === 'string' ? value.replace(/[._-]+/gu, ' ').trim() : '';
  return text === '' ? undefined : `${text.charAt(0).toLocaleUpperCase()}${text.slice(1)}`;
};

/**
 * A memory is named by its key (a short label), never by what it says: the content is Dan's own text and a search or a list does not
 * show that any of it was read. A record the tool withheld because it looked like a credential is told as incomplete.
 */
const describeMemory = (item: Record<string, unknown>) => [label(item.key) ?? label(item.category)];
const withheldRecords = (result: Record<string, unknown>) =>
  typeof result.withheldCredentialRecords === 'number' && result.withheldCredentialRecords > 0;

/** A search never proves absence, so an empty search is "I can't say there are none". */
export const memorySearchReadout = listReadout({
  items: 'memories',
  noun: memoryNoun,
  describe: describeMemory,
  more: ['mayHaveMore'],
  incomplete: result => withheldRecords(result) || (Array.isArray(result.memories) && result.memories.length === 0),
});

export const memoryListReadout = listReadout({
  items: 'memories',
  noun: memoryNoun,
  describe: describeMemory,
  more: ['hasMore'],
  incomplete: withheldRecords,
});

const versionWords: Record<ReadoutLanguage, { version: string; changed: string }> = {
  en: { version: 'Version', changed: 'changed' },
  da: { version: 'Version', changed: 'ændret' },
};

/** The versions of one memory by number and day; what each one said is not told. */
export const memoryHistoryReadout = listReadout({
  items: 'versions',
  noun: { en: { one: 'version', many: 'versions' }, da: { one: 'version', many: 'versioner' } },
  describe: (item, language) => {
    const words = versionWords[language];
    const day = spokenInstantDay(item.changedAt, language);
    return [
      typeof item.revision === 'number' && Number.isSafeInteger(item.revision) ? `${words.version} ${item.revision}` : undefined,
      day === undefined ? undefined : `${words.changed} ${day}`,
    ];
  },
  more: ['mayHaveMore'],
  incomplete: result => typeof result.withheldCredentialVersions === 'number' && result.withheldCredentialVersions > 0,
});
