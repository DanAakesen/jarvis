/**
 * Read-only check of a local copy of the vault: how many names would pause uploads. Lists folders only, never opens
 * a file, and prints counts, no names.
 *
 *   node apps/vault-mirror/dist/preflight.js <vault folder> [excluded folder...]
 */
import { readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { namesAtRisk, noteName, synced } from './runner/names.js';

export interface NameCounts {
  readonly notes: number;
  readonly folders: number;
  readonly notesAtRisk: number;
  readonly foldersAtRisk: number;
  /** Notes whose name the CLI cannot tell from another's. */
  readonly twinNotes: number;
}

export async function preflight(root: string, excluded: readonly string[] = []): Promise<NameCounts> {
  const files: string[] = [];
  const folders: string[] = [];
  const walk = async (directory: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      // Obsidian does not sync hidden entries.
      if (entry.name.startsWith('.')) continue;
      const path = `${prefix}${entry.name}`;
      if (entry.isDirectory()) {
        folders.push(path);
        await walk(resolve(directory, entry.name), `${path}/`);
      } else if (entry.isFile()) files.push(path);
    }
  };
  await walk(root, '');
  const inSync = synced(excluded);
  const notes = files.filter(path => inSync(path) && /\.(?:md|canvas|base)$/iu.test(path));
  const risk = new Set(namesAtRisk({ files, folders, excluded, actions: [] }));
  const names = new Map<string, number>();
  for (const path of notes) names.set(noteName(path), (names.get(noteName(path)) ?? 0) + 1);
  return {
    notes: notes.length,
    folders: folders.filter(inSync).length,
    notesAtRisk: notes.filter(path => risk.has(path)).length,
    foldersAtRisk: folders.filter(path => risk.has(path)).length,
    twinNotes: notes.filter(path => names.get(noteName(path))! > 1).length,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [root, ...excluded] = process.argv.slice(2);
  if (!root) {
    console.error('Usage: preflight <vault folder> [excluded folder...]');
    process.exitCode = 2;
  } else {
    console.log(JSON.stringify(await preflight(root, excluded)));
  }
}
