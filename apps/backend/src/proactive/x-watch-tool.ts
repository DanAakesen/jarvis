import { randomUUID } from 'node:crypto';
import { normalizeXWatches, type XWatch } from '@jarvis/contracts';
import { isPiCall } from '../core/pi-authority.js';
import { publishSettingsChanged, readSettings, XWatchlistConflict } from '../core/settings.js';
import { ToolRefusal, type JarvisTool } from '../core/tool-registry.js';
import { listReadout } from '../core/list-readout.js';
import { prioritizedWatches } from './source-priority.js';
import { canMatchXInterest } from './x-watch-interest.js';

const description = 'Use list to read the people and topics Dan follows on X. Use add when he asks to monitor a person or topic. ' +
  'For a named person without a supplied handle, find and verify their public X profile with search_web first. Never guess. ' +
  'Save a specific interest for every entry, never everything from a handle. Use inbox unless Dan asks for a phone notification (push). ' +
  'Report the entry and actual delivery from the result. If it already exists, say so. A search alone does not save an entry.';

export const proactiveXWatchTool: JarvisTool = {
  name: 'proactive_x_watch',
  description,
  sensitive: true,
  // Only a list read has the `watches` key; an add result names one `watch`, so it is not told here. Each entry is named by its handle (or "topic") and the interest Dan gave.
  readout: listReadout({
    items: 'watches',
    noun: { en: { one: 'person or topic on X', many: 'people and topics on X' }, da: { one: 'person eller emne på X', many: 'personer og emner på X' } },
    describe: (item, language) => [typeof item.handle === 'string' && item.handle ? `@${item.handle}` : language === 'da' ? 'emne' : 'topic', item.interest],
  }),
  wakeRefusal: (input) => (input?.operation === 'list' ? undefined : 'People and topics on X can only be added in a Chat or Voice turn. Nothing was changed.'),
  inputSchema: {
    type: 'object',
    properties: {
      operation: { type: 'string', enum: ['list', 'add'] },
      kind: { type: 'string', enum: ['person', 'topic'], description: 'Required for add.' },
      handle: { type: 'string', maxLength: 16, description: 'X handle for a person. Omit for a topic.' },
      interest: { type: 'string', description: 'The subjects, types of updates and exclusions Dan wants. Keep his instructions and line breaks.' },
      delivery: { type: 'string', enum: ['inbox', 'push'], description: 'Defaults to inbox. Push also requests a phone notification.' },
    },
    required: ['operation'],
    additionalProperties: false,
  },
  async execute(raw, request, signal) {
    if (!isPiCall(request)) {
      throw new ToolRefusal('Manage people and topics on X in a Chat or Voice turn.');
    }
    const store = request.server.settingsStore;
    if (!store) throw new ToolRefusal('People and topics on X are unavailable.');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ToolRefusal('Choose list or add.');
    const input = raw as Record<string, unknown>;
    signal.throwIfAborted();
    if (input.operation === 'list') {
      if (Object.keys(input).length !== 1) throw new ToolRefusal('List only takes the operation field.');
      return (await readSettings(store)).xWatchlist;
    }
    if (request.jarvisPi !== 'turn') throw new ToolRefusal('Add people and topics on X in a Chat or Voice turn.');
    const candidate = parseWatch(input);
    const matchingInterest = (interest: string) => interest.toLowerCase().replace(/\s+/gu, ' ');
    const candidateInterest = matchingInterest(candidate.interest);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const { watches } = (await readSettings(store)).xWatchlist;
      signal.throwIfAborted();
      const existing = watches.find(watch => watch.handle === candidate.handle &&
        matchingInterest(watch.interest) === candidateInterest);
      if (existing) return { status: 'already_exists', watch: existing };
      if (watches.length >= 50) throw new ToolRefusal('The X list is full. Remove one of its 50 entries before adding another.');
      try {
        const next = [...watches, candidate];
        const rows = watches.some(watch => 'priority' in watch) ? prioritizedWatches(next, watches) : next;
        await store.write({ xWatchlist: { watches: rows } }, undefined, watches);
      } catch (error) {
        if (error instanceof XWatchlistConflict) continue;
        throw error;
      }
      publishSettingsChanged(request.server);
      return { status: 'saved', watch: candidate };
    }
    throw new ToolRefusal('People and topics on X changed while saving. Try adding this entry again.');
  },
};

function parseWatch(input: Record<string, unknown>): XWatch {
  const person = input.kind === 'person';
  if (input.operation !== 'add' || (!person && input.kind !== 'topic') ||
      (person ? typeof input.handle !== 'string' : input.handle !== undefined)) {
    throw new ToolRefusal('To add a person provide their X handle. To add a topic omit the handle.');
  }
  const [watch] = normalizeXWatches([{
    id: randomUUID(), handle: person ? input.handle : null, interest: input.interest,
    delivery: input.delivery ?? 'inbox', enabled: true,
  }]) ?? [];
  if (!watch || !canMatchXInterest(watch.interest)) {
    throw new ToolRefusal('Use a valid X handle for a person and include a specific subject or phrase to look for.');
  }
  return watch;
}
