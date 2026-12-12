import { posix } from 'node:path';
import { isWindowsCompatiblePath } from './folder-change.js';
import type { VaultTreeEntry, VaultTreeRewrite } from './github-client.js';
import { resolveVaultLink, vaultFileSet } from './note-rename.js';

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

/** The same bytes are already beside the note: an upload whose answer was lost and was sent again. */
export class AttachmentAlreadyStored extends Error {
  constructor(readonly path: string) {
    super('The attachment is already stored');
    this.name = 'AttachmentAlreadyStored';
  }
}

/**
 * Plans adding one stored blob beside a note, on the tree at the branch head. The name is made unique across the vault
 * (ignoring capital letters) so `![[name]]` can only mean this file.
 */
export function planAttachmentUpload(
  entries: readonly VaultTreeEntry[], notePath: string, name: string, sha: string,
): VaultTreeRewrite<{ readonly path: string }> {
  const blobs = entries.filter((entry) => entry.type === 'blob');
  if (!blobs.some((entry) => entry.path === notePath)) throw new AttachmentError(404, 'Vault note not found');
  const siblings = folderAttachments(blobs, notePath);
  const same = siblings.find((entry) => entry.sha === sha);
  if (same) throw new AttachmentAlreadyStored(same.path);
  if (siblings.length >= maxAttachmentsPerFolder) {
    throw new AttachmentError(422, `This folder already holds ${siblings.length} attachments, the limit. Remove one first.`);
  }
  const taken = new Set(entries.map((entry) => posix.basename(entry.path).normalize('NFC').toLowerCase()));
  const paths = blobs.map((entry) => entry.path);
  const folder = attachmentFolder(notePath);
  const dot = name.lastIndexOf('.');
  for (let number = 1; number <= 1000; number += 1) {
    const candidate = number === 1 ? name : `${name.slice(0, dot)} ${number}${name.slice(dot)}`;
    if (taken.has(candidate.toLowerCase())) continue;
    const path = folder ? `${folder}/${candidate}` : candidate;
    if (path.length > maxPathLength) throw new AttachmentError(422, 'The folder path is too long for an attachment.');
    // The embed the client inserts must open this file, not a note named like it (`photo.png.md`) or a file elsewhere.
    if (resolveVaultLink(notePath, candidate, vaultFileSet([...paths, path])).path !== path) continue;
    return { changes: [{ path, sha }], result: { path } };
  }
  throw new AttachmentError(422, 'Choose a different file name.');
}
