import { createHash } from 'node:crypto';
import type { VaultGraphFile, VaultSearchHit } from '../database/memory-store.js';
import { hasCredentialMarker, hasSensitiveMarker } from '../core/memory-policy.js';
import { isInboxPath } from '../inbox/note.js';
import { createPiArea, type PiVault } from './area.js';

export const MANAGED_VAULT_MAP_PATH = 'PI/Notes/Vault map.md';
export const MANAGED_VAULT_MAP_MAX_CHARACTERS = 2_400;

/** Reflection can maintain one navigation file in the owner's Vault. */
export function createManagedVaultMapStore(vault: PiVault) {
  const area = createPiArea({ vault });
  return {
    async readCurrent(signal: AbortSignal) {
      return (await area.read(MANAGED_VAULT_MAP_PATH, signal))?.content ?? null;
    },
    async update(expected: string, existed: boolean, sourceHash: string, links: string, signal: AbortSignal) {
      let refused = false;
      const result = await area.transform(MANAGED_VAULT_MAP_PATH, signal, 'PI: curate Vault map', current => {
        const next = updateManagedVaultMap(current, expected, existed, sourceHash, links);
        refused = next === null;
        return next;
      });
      return { ...result, refused };
    },
  };
}

const startMarker = '<!-- jarvis-managed-vault-map:start -->';
const endMarker = '<!-- jarvis-managed-vault-map:end -->';

function mapTarget(path: string) {
  return '../../' + path.split('/').map(part => encodeURIComponent(part).replaceAll('(', '%28').replaceAll(')', '%29')).join('/');
}

/** Only generated destinations inside the single managed block may change during note rename. */
export function isManagedMapDestination(content: string, start: number, end: number, path: string): boolean {
  if (parseManagedVaultMap(content) === undefined || start < content.indexOf(startMarker) + startMarker.length ||
      end > content.indexOf(endMarker)) return false;
  return content.slice(start, end) === mapTarget(path);
}

const maxSources = 80;
const maxSourceCharacters = 8_000;

export interface VaultMapSource {
  readonly path: string;
  readonly title: string;
}

export function vaultMapSources(files: readonly VaultGraphFile[]): VaultMapSource[] {
  const selected = files.filter(({ path, title }) => path && !path.startsWith('PI/') && !isInboxPath(path) && !path.startsWith('.') &&
    !/(?:^|\/)\.(?:github|obsidian|codex|vscode)(?:\/|$)/iu.test(path) &&
    !hasCredentialMarker(path) && !hasCredentialMarker(title ?? ''))
    .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime() || a.path.localeCompare(b.path))
    .slice(0, maxSources)
    .map(({ path, title }) => ({ path, title: (title ?? path).slice(0, 200) }));

  let remaining = maxSourceCharacters;
  return selected.filter(source => {
    const size = source.path.length + source.title.length + 16;
    if (size > remaining) return false;
    remaining -= size;
    return true;
  });
}

export function vaultMapSourceHash(sources: readonly VaultMapSource[]): string {
  return createHash('sha256').update(JSON.stringify(sources)).digest('hex');
}

/** Render references only to indexed Vault files. Reflection can select entries but cannot author Git content. */
export function renderVaultMapSelection(sources: readonly VaultMapSource[], selected: readonly number[]): string {
  const links: string[] = [];
  let remaining = MANAGED_VAULT_MAP_MAX_CHARACTERS;
  for (const index of new Set(selected)) {
    const source = sources[index];
    if (!source || hasSensitiveMarker(source.path) || hasSensitiveMarker(source.title)) continue;
    const path = mapTarget(source.path);
    const label = source.title.replace(/[\r\n]/gu, ' ').replace(/[\\[\]<>]/gu, '\\$&');
    const line = `- [${label}](${path})`;
    if (line.length > remaining) continue;
    remaining -= line.length + 1;
    links.push(line);
  }
  return links.join('\n');
}

/** Promote the bounded managed block to the first lexical chunk, away from arbitrary owner headings. */
export function splitManagedVaultMapForIndex(content: string): {
  readonly mapChunk: { readonly heading: string; readonly content: string } | undefined;
  readonly remainingContent: string;
} {
  const starts = content.split(startMarker).length - 1;
  const ends = content.split(endMarker).length - 1;
  if (starts !== 1 || ends !== 1) return { mapChunk: undefined, remainingContent: content };
  const start = content.indexOf(startMarker);
  const end = content.indexOf(endMarker);
  if (end < start) return { mapChunk: undefined, remainingContent: content };

  const prefix = content.slice(0, start);
  const headingStack: Array<{ level: number; title: string }> = [];
  for (const line of prefix.split(/\r?\n/u)) {
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(line);
    if (!match) continue;
    const level = match[1]!.length;
    while (headingStack.length && headingStack.at(-1)!.level >= level) headingStack.pop();
    headingStack.push({ level, title: match[2]!.trim() });
  }
  const between = content.slice(start + startMarker.length, end);
  const sourceHash = /^\s*<!--\s*source-index-sha256:([0-9a-f]{64})\s*-->/u.exec(between)?.[1];
  const body = between.replace(/^\s*<!--\s*source-index-sha256:[0-9a-f]{64}\s*-->\s*/u, '').trim();
  if (!body) return { mapChunk: undefined, remainingContent: content };
  const bounded = body.slice(0, MANAGED_VAULT_MAP_MAX_CHARACTERS);
  const chunkContent = `${startMarker}\n${sourceHash ? `<!-- source-index-sha256:${sourceHash} -->\n` : ''}${bounded}\n${endMarker}`;
  return {
    mapChunk: { heading: headingStack.map(({ title }) => title).join(' > ') || 'Vault map', content: chunkContent },
    remainingContent: `${prefix}${content.slice(end + endMarker.length)}`,
  };
}

export function parseManagedVaultMap(content: string): string | undefined {
  const starts = content.split(startMarker).length - 1;
  const ends = content.split(endMarker).length - 1;
  if (starts === 0 && ends === 0) return undefined;
  if (starts !== 1 || ends !== 1) return undefined;
  const start = content.indexOf(startMarker) + startMarker.length;
  const end = content.indexOf(endMarker);
  if (end < start) return undefined;
  return content.slice(start, end).trim().replace(/^<!-- source-index-sha256:[0-9a-f]{64} -->\s*/u, '');
}

export function indexedManagedVaultMap(hits: readonly VaultSearchHit[]): string {
  const content = hits.find(hit => hit.path === MANAGED_VAULT_MAP_PATH)?.content;
  if (!content) return '';
  const map = parseManagedVaultMap(content);
  return map !== undefined && !hasCredentialMarker(map) ? map.slice(0, MANAGED_VAULT_MAP_MAX_CHARACTERS) : '';
}

/** Preserves unmarked owner prose and refuses to replace a managed section edited since it was read. */
export function updateManagedVaultMap(
  current: string | null,
  expectedManaged: string,
  expectedNoteExists: boolean,
  sourceHash: string,
  next: string,
): string | null {
  const clean = next.trim();
  if (!clean || clean.length > MANAGED_VAULT_MAP_MAX_CHARACTERS || hasCredentialMarker(clean) || hasSensitiveMarker(clean) ||
      clean.includes(startMarker) || clean.includes(endMarker) || /<!--\s*source-index-sha256:/iu.test(clean)) return null;
  const section = `${startMarker}\n<!-- source-index-sha256:${sourceHash} -->\n${clean}\n${endMarker}`;
  if (current === null) return expectedNoteExists ? null : `# Vault map\n\n## Curated map\n\n${section}\n`;

  const existing = parseManagedVaultMap(current);
  const starts = current.split(startMarker).length - 1;
  const ends = current.split(endMarker).length - 1;
  if (starts !== ends || starts > 1 || (starts === 1 && existing === undefined)) return null;
  if (existing === undefined) return expectedManaged ? null : `${current.trimEnd()}\n\n## Curated map\n\n${section}\n`;
  if (existing !== expectedManaged) return null;
  const start = current.indexOf(startMarker);
  const end = current.indexOf(endMarker) + endMarker.length;
  return `${current.slice(0, start)}${section}${current.slice(end)}`;
}
