import { createHash } from 'node:crypto';

export const normalizePath = (path: string): string => path.normalize('NFC');
/** Original spellings by note identity (NFC). More than one under an identity is a collision. */
export function spellingsByIdentity(paths: Iterable<string>): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const path of paths) {
    const identity = normalizePath(path);
    result.set(identity, [...(result.get(identity) ?? []), path]);
  }
  return result;
}
/** Every folder above these files, in its own spelling. */
export function foldersOf(paths: Iterable<string>): Set<string> {
  const folders = new Set<string>();
  for (const path of paths) {
    for (let end = path.indexOf('/'); end >= 0; end = path.indexOf('/', end + 1)) folders.add(path.slice(0, end));
  }
  return folders;
}
/**
 * Where a new note goes on a side that already has some of its folders: their spelling is kept at every level.
 * Undefined when a folder on the way has two spellings. `folders` is indexed by `spellingsByIdentity`.
 */
export function placeInFolders(path: string, folders: ReadonlyMap<string, readonly string[]>): string | undefined {
  const segments = normalizePath(path).split('/');
  let parent: string | undefined;
  let depth = 0;
  for (; depth < segments.length - 1; depth++) {
    const spellings = folders.get(segments.slice(0, depth + 1).join('/'));
    if (spellings === undefined) break;
    if (spellings.length > 1) return undefined;
    parent = spellings[0];
  }
  return [...(parent === undefined ? [] : [parent]), ...segments.slice(depth)].join('/');
}
export const foldPath = (path: string): string => normalizePath(path).toUpperCase().toLowerCase().normalize('NFC');
export const normalizeContent = (text: string): string => text.replace(/\r\n/g, '\n');
export const contentHash = (text: string): string =>
  createHash('sha256').update(normalizeContent(text), 'utf8').digest('hex');
export const contentSize = (text: string): number => new TextEncoder().encode(text).byteLength;

export function isWindowsCompatiblePath(path: string): boolean {
  const reserved = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu;
  return !/[<>:"\\|?*]/u.test(path) &&
    ![...path].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) &&
    path.split('/').every(segment => {
      const base = segment.trimEnd().split('.')[0]?.trimEnd() ?? '';
      return !/[. ]$/u.test(segment) && !reserved.test(base);
    });
}

export function isSafePathShape(path: string): boolean {
    return path.length > 0 && !/[\\:]/u.test(path) &&
      ![...path].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) &&
      path.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..');
}

export function isSafePath(path: string): boolean {
    return isSafePathShape(path) && isWindowsCompatiblePath(path);
}
