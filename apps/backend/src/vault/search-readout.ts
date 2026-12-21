import { listReadout } from '../core/list-readout.js';
import type { JarvisTool } from '../core/tool-registry.js';
import { vaultTasksReadout } from './task-readout.js';

const isTaskList = (input: unknown): boolean =>
  input !== null && typeof input === 'object' && (input as { kind?: unknown }).kind === 'tasks';

const notes = listReadout({
  items: 'results',
  noun: { en: { one: 'matching note', many: 'matching notes' }, da: { one: 'matchende note', many: 'matchende noter' } },
  // A note's file name and heading only. The snippet is the note's own text, so it is never spoken.
  describe: (hit) => {
    const path = typeof hit.path === 'string' ? hit.path.replace(/\.md$/iu, '') : undefined;
    const name = path?.split('/').pop();
    const heading = typeof hit.heading === 'string' ? hit.heading.trim() : undefined;
    // A heading that only repeats the file name, or the path it sits in, says nothing more.
    const repeats = heading === undefined || heading === 'Introduction' ||
      [name, path].some(known => known !== undefined && known.toLowerCase() === heading.toLowerCase());
    return [name, repeats ? undefined : heading];
  },
});

/** What Dan is told from a finished vault search when the model wrote no answer: his tasks, or which notes matched. */
export const vaultSearchReadout: NonNullable<JarvisTool['readout']> = (result, input, language) =>
  isTaskList(input) ? vaultTasksReadout(result, input, language) : notes(result, input, language);

/** A list of notes says which notes matched a search, never what they say, so it is evidence of the search and not the answer. */
export const vaultSearchIsEvidence: NonNullable<JarvisTool['searchEvidence']> = (_result, input) => !isTaskList(input);
