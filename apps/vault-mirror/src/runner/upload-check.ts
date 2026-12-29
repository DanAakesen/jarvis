import type { Action } from '../engine/types.js';
import { noteName } from './names.js';
import type { ServerSnapshot } from './types.js';

type Copies = Pick<ServerSnapshot, 'files' | 'revisions'>;

// Each name's server entries, spelled exactly, with their content and revision.
function copiesByName({ files, revisions }: Copies): Map<string, string> {
  const entries = new Map<string, string[]>();
  for (const [path, hash] of files) {
    const name = noteName(path);
    entries.set(name, [...entries.get(name) ?? [], `${path}\0${hash}\0${revisions.get(path)}`]);
  }
  return new Map([...entries].map(([name, held]) => [name, held.sort().join('\n')]));
}

/** Planned notes whose server copy is no longer the one the plan was made from. */
export function changedSince(actions: readonly Action[], planned: Copies, now: Copies): string[] {
  const before = copiesByName(planned);
  const after = copiesByName(now);
  return actions.map(action => action.path).filter(path => before.get(noteName(path)) !== after.get(noteName(path)));
}

// The pinned CLI logs every change it receives from another device and every file it merges, writes or deletes.
const received = /^Push: (.+) \((updated|deleted)\)$/u;
const merged = /^Merge successful (.+)$/u;
const sent = /^(Uploading file|Deleting remote file|Deleting remote folder) (.+)$/u;

/** Planned changes another device's save arrived under, without the CLI merging that save in. */
export function replacedSaves(lines: readonly string[], actions: readonly Action[]): Action[] {
  return actions.filter(action => {
    const name = noteName(action.path);
    const after = lines.reduce((last, line, at) => noteName(merged.exec(line)?.[1] ?? '') === name ? at + 1 : last, 0);
    return uploadSurprises(lines.slice(after), [action]).some(path => noteName(path) === name);
  });
}

/**
 * What an upload did that the run did not plan: a file or folder the CLI changed on the server without being asked,
 * or a planned note another device changed meanwhile, which the CLI may have replaced.
 */
export function uploadSurprises(lines: readonly string[], actions: readonly Action[]): string[] {
  const writes = new Set(actions.flatMap(action =>
    action.kind === 'createOnO' || action.kind === 'updateOnO' ? [action.path] : []));
  const writtenNames = new Set([...writes].map(noteName));
  const deletedNames = new Set(actions.flatMap(action => action.kind === 'deleteOnO' ? [noteName(action.path)] : []));
  const found = new Set<string>();
  for (const line of lines) {
    const [, path, change] = received.exec(line) ?? [];
    if (path !== undefined) {
      // A deletion another device made of a note this run deletes too lost nothing.
      if (writtenNames.has(noteName(path)) || change === 'updated' && deletedNames.has(noteName(path))) found.add(path);
      continue;
    }
    const [, what, target] = sent.exec(line) ?? [];
    if (target === undefined) continue;
    const planned = what === 'Uploading file' ? writes.has(target) :
      what === 'Deleting remote file' && deletedNames.has(noteName(target));
    if (!planned) found.add(target);
  }
  return [...found];
}
