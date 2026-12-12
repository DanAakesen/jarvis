import { posix } from 'node:path';
import { isWindowsCompatiblePath } from './folder-change.js';
import type { VaultTreeEntry, VaultTreeRewrite } from './github-client.js';

/**
 * Files beside a note: an image or PDF stored in the note's own folder, so `![[name]]` embeds it in Jarvis and Obsidian alike.
 *
 * Limits, for a vault that is a Git repository where every version is kept forever and the whole repository is cloned:
 * - 5 MiB per upload: a full-size phone JPEG or a typical PDF fits, and a client that scales photos to 2048 px sends well under
 *   1 MiB. GitHub warns from 50 MiB; this keeps a year of daily photos in the low gigabytes rather than tens.
 * - 20 attachments per folder: attachments live beside the note, so the folder is the unit. A folder rename or delete moves at
 *   most 25 files in one go (the mirror-safe cap), so a folder with more attachments than that could no longer be renamed.
 * - PNG, JPEG, GIF, WebP and PDF only, recognised by their first bytes, never by the name. HEIC is refused because browsers
 *   and Obsidian on Windows cannot show it; clients convert to JPEG. SVG and HTML are refused because they can run script.
 * Reads allow up to 10 MiB so a picture added on the PC still opens.
 */
export const maxAttachmentUploadBytes = 5 * 1024 * 1024;
export const maxAttachmentReadBytes = 10 * 1024 * 1024;
export const maxAttachmentsPerFolder = 20;
const maxNameLength = 100;
const maxPathLength = 180;

const types = {
  png: 'image/png',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  pdf: 'application/pdf',
} as const;
export type AttachmentExtension = keyof typeof types;

/** The type of a file from its first bytes; undefined for anything that is not an accepted attachment. */
export function sniffAttachment(bytes: Uint8Array): { readonly extension: AttachmentExtension; readonly contentType: string } | undefined {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const found: AttachmentExtension | undefined =
    buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? 'png'
      : buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff ? 'jpg'
        : buffer.length >= 6 && /^GIF8[79]a$/u.test(buffer.toString('latin1', 0, 6)) ? 'gif'
          : buffer.length >= 12 && buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP' ? 'webp'
            : buffer.length >= 5 && buffer.toString('latin1', 0, 5) === '%PDF-' ? 'pdf'
              : undefined;
  return found && { extension: found, contentType: types[found] };
}

/** The accepted type a file name claims, for listing; the bytes still decide when the file is read. */
export function attachmentTypeByName(name: string): string | undefined {
  const extension = name.split('.').at(-1)?.toLowerCase();
  if (!extension || name.startsWith('.') || !name.includes('.')) return undefined;
  return extension === 'jpeg' ? types.jpg : (types as Record<string, string>)[extension];
}

/** A plain file name for an attachment: no folder, nothing a wiki link, Markdown or Windows cannot carry, and the real extension. */
export function attachmentFileName(requested: string, extension: AttachmentExtension): string {
  const base = posix.basename(requested.replaceAll('\\', '/')).normalize('NFC');
  const stem = base.replace(/\.[^.]*$/u, '')
    .replace(/[\p{Cc}/\\:*?"<>|#%[\]^]/gu, '-')
    .replace(/\s+/gu, ' ')
    .replace(/^[\s.-]+|[\s.]+$/gu, '')
    .slice(0, maxNameLength - 10)
    .trim();
  const name = `${stem || 'Attachment'}.${extension}`;
  return isWindowsCompatiblePath(name) ? name : `File ${name}`;
}

/** Checks a requested attachment name for a read: one plain file name with an accepted type. */
export function isAttachmentName(name: string): boolean {
  return name.length <= maxNameLength && !name.includes('/') && !name.includes('\\') && !name.startsWith('.') &&
    !/[\p{Cc}?#%]/u.test(name) && isWindowsCompatiblePath(name) && attachmentTypeByName(name) !== undefined;
}

/** The folder a note's attachments live in: the note's own folder, '' at the vault root. */
export function attachmentFolder(notePath: string): string {
  const directory = posix.dirname(notePath);
  return directory === '.' ? '' : directory;
}

function inFolder(path: string, folder: string): boolean {
  return folder ? path.startsWith(`${folder}/`) && !path.slice(folder.length + 1).includes('/') : !path.includes('/');
}

/** The attachments directly in a note's folder, by name. */
export function folderAttachments<T extends { readonly path: string }>(files: readonly T[], notePath: string): T[] {
  const folder = attachmentFolder(notePath);
  return files.filter((file) => inFolder(file.path, folder) && isAttachmentName(posix.basename(file.path)))
    .sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
}

/** A refusal with the status the route answers. */
export class AttachmentError extends Error {
  constructor(readonly status: 404 | 413 | 415 | 422, message: string) {
    super(message);
    this.name = 'AttachmentError';
  }
}

/** A stored attachment and the embed that opens it from the note. */
export interface PlacedAttachment {
  readonly path: string;
  /** `![[target]]`, checked to resolve from the note to exactly this file. */
  readonly embed: string;
}

/** The same bytes are already beside the note: an upload whose answer was lost and was sent again. */
export class AttachmentAlreadyStored extends Error {
  constructor(readonly placed: PlacedAttachment) {
    super('The attachment is already stored');
    this.name = 'AttachmentAlreadyStored';
  }
}

// Match both decomposed filenames and case variants on the mirror.
export const foldVaultPath = (path: string): string => path.normalize('NFC').toLowerCase();

const schemePattern = /^[a-z][a-z\d+.-]*:/iu;
const isNote = (path: string): boolean => path.toLowerCase().endsWith('.md');

/** The files an embed can point at, by lower-case file name: every file outside dot-prefixed folders (Obsidian ignores those). */
export interface VaultFileSet {
  readonly paths: ReadonlySet<string>;
  readonly folded?: ReadonlyMap<string, string>;
  readonly byName: ReadonlyMap<string, readonly string[]>;
}

export function vaultFileSet(paths: Iterable<string>, mode: 'attachments' | 'notes' = 'attachments'): VaultFileSet {
  const kept = [...paths].filter((path) => !path.split('/').some((segment) => segment.startsWith('.'))).sort();
  const byName = new Map<string, string[]>();
  for (const path of kept) {
    const key = mode === 'notes' ? foldVaultPath(posix.basename(path)) : posix.basename(path).toLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), path]);
  }
  // Preserve the attachment reader's exact paths. For note links, a folded lookup must
  // never break a tie by the order of the Git listing.
  const files = { paths: new Set(kept), byName };
  if (mode === 'attachments') return files;
  const folded = new Map<string, string>();
  for (const path of kept) {
    const key = foldVaultPath(path);
    folded.set(key, folded.has(key) ? '' : path);
  }
  return { ...files, folded };
}

/**
 * Obsidian's rule for an embed target written in a note: the vault path, the path relative to the note (each first with `.md`
 * added, then as written), then the only file whose path ends with the target. Two or more such files make it ambiguous.
 */
export function resolveVaultLink(
  source: string, rawTarget: string, files: VaultFileSet,
): { readonly path?: string; readonly ambiguous?: readonly string[] } {
  const target = rawTarget.replace(/[?#].*$/u, '').replace(/^\/+/u, '');
  if (!target || target.startsWith('//') || schemePattern.test(target) || target.includes('\\')) return {};
  const forms = isNote(target) ? [target] : [`${target}.md`, target];
  for (const form of forms) {
    const candidates = [form, posix.normalize(posix.join(posix.dirname(source), form))]
      .filter((candidate) => candidate !== '.' && !candidate.startsWith('../') && !candidate.startsWith('/'));
    for (const candidate of candidates) if (files.paths.has(candidate)) return { path: candidate };
    for (const candidate of candidates) {
      const match = files.folded?.get(foldVaultPath(candidate));
      if (match) return { path: match };
    }
  }
  for (const form of forms) {
    const lower = files.folded ? foldVaultPath(form) : form.toLowerCase();
    const matches = (files.byName.get(posix.basename(lower)) ?? []).filter((path) => {
      const folded = files.folded ? foldVaultPath(path) : path.toLowerCase();
      return folded === lower || folded.endsWith(`/${lower}`);
    });
    if (matches.length === 1) return { path: matches[0]! };
    if (matches.length > 1) return { ambiguous: matches };
  }
  return {};
}

/** The embed that opens a file from the note: its bare name, else its vault path; undefined when neither reaches it. */
function embedFor(notePath: string, path: string, files: VaultFileSet): string | undefined {
  const target = [posix.basename(path), path].find((candidate) =>
    !/[[\]|#^]/u.test(candidate) && resolveVaultLink(notePath, candidate, files).path === path);
  return target === undefined ? undefined : `![[${target}]]`;
}

/**
 * Plans adding one stored blob beside a note, on the tree at the branch head. The same bytes already in the folder are reused
 * when an embed from the note reaches them; otherwise the name is made unique across the vault (ignoring capital letters) and
 * the returned embed is checked to open this file, not a note named like it (`photo.png.md`) or a file elsewhere.
 */
export function planAttachmentUpload(
  entries: readonly VaultTreeEntry[], notePath: string, name: string, sha: string,
): VaultTreeRewrite<PlacedAttachment> {
  const blobs = entries.filter((entry) => entry.type === 'blob');
  if (!blobs.some((entry) => entry.path === notePath)) throw new AttachmentError(404, 'Vault note not found');
  const paths = blobs.map((entry) => entry.path);
  const files = vaultFileSet(paths);
  const siblings = folderAttachments(blobs, notePath);
  for (const same of siblings.filter((entry) => entry.sha === sha)) {
    const embed = embedFor(notePath, same.path, files);
    if (embed) throw new AttachmentAlreadyStored({ path: same.path, embed });
  }
  if (siblings.length >= maxAttachmentsPerFolder) {
    throw new AttachmentError(422, `This folder already holds ${siblings.length} attachments, the limit. Remove one first.`);
  }
  const taken = new Set(entries.map((entry) => posix.basename(entry.path).normalize('NFC').toLowerCase()));
  const folder = attachmentFolder(notePath);
  const dot = name.lastIndexOf('.');
  for (let number = 1; number <= 1000; number += 1) {
    const candidate = number === 1 ? name : `${name.slice(0, dot)} ${number}${name.slice(dot)}`;
    if (taken.has(candidate.toLowerCase())) continue;
    const path = folder ? `${folder}/${candidate}` : candidate;
    if (path.length > maxPathLength) throw new AttachmentError(422, 'The folder path is too long for an attachment.');
    const embed = embedFor(notePath, path, vaultFileSet([...paths, path]));
    if (embed === `![[${candidate}]]`) return { changes: [{ path, sha }], result: { path, embed } };
  }
  throw new AttachmentError(422, 'Choose a different file name.');
}

