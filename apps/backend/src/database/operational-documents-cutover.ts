import { createHash } from 'node:crypto';
import { MAX_VAULT_FILE_BYTES, type VaultTreeFile, type VaultTreeSnapshot } from '../vault/github-client.js';
import { blobSha } from '../inbox/note.js';
import { isVaultTaskListPath } from '../vault/task-paths.js';
import { operationalDocumentKind } from './operational-paths.js';

export interface OperationalDocumentSource {
  snapshot(signal: AbortSignal): Promise<VaultTreeSnapshot>;
  readBlob(sha: string, signal: AbortSignal): Promise<string>;
}

export interface OperationalDocumentRow {
  readonly path: string;
  readonly sha: string;
  readonly content: string;
}

export interface OperationalDocumentManifestEntry {
  readonly path: string;
  readonly sha: string;
}

export interface OperationalDocumentCutoverStore {
  readonly cutover: {
    status(signal: AbortSignal): Promise<{ active: boolean; manifestHash: string | null; fileCount: number }>;
    activate(files: readonly OperationalDocumentRow[], manifestHash: string, signal: AbortSignal): Promise<void>;
    manifest(signal: AbortSignal): Promise<OperationalDocumentManifestEntry[]>;
  };
}

export type OperationalCutoverOutcome =
  | 'activated'
  | 'already-active'
  | 'verified'
  | 'inactive';

export interface OperationalCutoverResult {
  readonly outcome: OperationalCutoverOutcome;
  readonly fileCount: number;
  readonly manifestHash: string;
  readonly treeSha: string;
}

export class OperationalDocumentCutoverError extends Error {
  constructor(readonly code:
    | 'invalid_tree'
    | 'duplicate_path'
    | 'invalid_blob_sha'
    | 'blob_mismatch'
    | 'source_changed'
    | 'cutover_inactive_with_rows'
    | 'cutover_manifest_conflict'
    | 'cutover_verification_failed') {
    super(`Operational document cutover failed: ${code}`);
    this.name = 'OperationalDocumentCutoverError';
  }
}

const gitShaPattern = /^[\da-f]{40}$/u;

function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function operationalDocumentManifestHash(files: readonly OperationalDocumentManifestEntry[]): string {
  const sorted = [...files]
    .map(({ path, sha }) => [path, sha.toLowerCase()] as const)
    .sort(([a], [b]) => comparePaths(a, b));
  return createHash('sha256').update(JSON.stringify(sorted), 'utf8').digest('hex');
}

function validatePath(path: string): void {
  if (!path || path.length > 512 || path !== path.normalize('NFC') || path.includes('\\') ||
      path.startsWith('/') || path.endsWith('/') || /\p{Cc}/u.test(path) ||
      path.split('/').some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new OperationalDocumentCutoverError('invalid_tree');
  }
}

function sortedTree(files: readonly VaultTreeFile[]): VaultTreeFile[] {
  const sorted = [...files].sort((a, b) => comparePaths(a.path, b.path));
  for (const file of sorted) {
    if (!gitShaPattern.test(file.sha)) throw new OperationalDocumentCutoverError('invalid_blob_sha');
  }
  return sorted;
}

export interface OperationalDocumentInventoryEntry extends OperationalDocumentManifestEntry {
  readonly classification: 'included' | 'excluded';
  readonly reason?: 'outside_operational_path_scope' | 'managed_vault_map' | 'owner_task_inbox';
}

export function operationalDocumentInventory(treeFiles: readonly VaultTreeFile[]): readonly OperationalDocumentInventoryEntry[] {
  const files = sortedTree(treeFiles);
  const selected = files.filter(({ path }) => operationalDocumentKind(path) !== undefined);
  const exactPaths = new Set<string>();
  const foldedPaths = new Set<string>();
  for (const { path } of selected) {
    validatePath(path);
    const folded = path.toLocaleLowerCase('en-US');
    if (exactPaths.has(path) || foldedPaths.has(folded)) throw new OperationalDocumentCutoverError('duplicate_path');
    exactPaths.add(path);
    foldedPaths.add(folded);
  }
  const selectedPaths = new Set(selected.map(({ path }) => path));
  const excluded: OperationalDocumentInventoryEntry[] = files.flatMap(({ path, sha }) => {
    const reason = path === 'PI/Notes/Vault map.md'
      ? 'managed_vault_map'
      : isVaultTaskListPath(path)
        ? 'owner_task_inbox'
        : path.startsWith('Inbox/') || path.startsWith('PI/')
          ? 'outside_operational_path_scope'
          : undefined;
    return !selectedPaths.has(path) && reason ? [{ path, sha: sha.toLowerCase(), classification: 'excluded', reason }] : [];
  });
  return [
    ...selected.map(({ path, sha }) => ({ path, sha: sha.toLowerCase(), classification: 'included' as const })),
    ...excluded,
  ].sort((a, b) => comparePaths(a.path, b.path));
}

function selectFiles(treeFiles: readonly VaultTreeFile[]): VaultTreeFile[] {
  const included = new Set(operationalDocumentInventory(treeFiles)
    .filter(({ classification }) => classification === 'included')
    .map(({ path }) => path));
  return sortedTree(treeFiles).filter(({ path }) => included.has(path));
}

function manifestOf(files: readonly OperationalDocumentManifestEntry[]): OperationalDocumentManifestEntry[] {
  return [...files]
    .map(({ path, sha }) => ({ path, sha: sha.toLowerCase() }))
    .sort((a, b) => comparePaths(a.path, b.path));
}

function sameManifest(
  left: readonly OperationalDocumentManifestEntry[],
  right: readonly OperationalDocumentManifestEntry[],
): boolean {
  const a = manifestOf(left);
  const b = manifestOf(right);
  return a.length === b.length && a.every((entry, index) => entry.path === b[index]?.path && entry.sha === b[index]?.sha);
}

function sameSnapshot(a: VaultTreeSnapshot, b: VaultTreeSnapshot): boolean {
  return sameManifest(selectFiles(a.files), selectFiles(b.files));
}

function assertTree(snapshot: VaultTreeSnapshot): void {
  if (!gitShaPattern.test(snapshot.treeSha)) throw new OperationalDocumentCutoverError('invalid_tree');
  if (!Array.isArray(snapshot.files)) throw new OperationalDocumentCutoverError('invalid_tree');
}

async function loadDocuments(
  selected: readonly VaultTreeFile[],
  source: OperationalDocumentSource,
  signal: AbortSignal,
): Promise<OperationalDocumentRow[]> {
  const result: OperationalDocumentRow[] = [];
  for (const file of selected) {
    if (signal.aborted) throw signal.reason;
    if (file.size !== undefined && file.size > MAX_VAULT_FILE_BYTES) throw new OperationalDocumentCutoverError('invalid_tree');
    const content = await source.readBlob(file.sha, signal);
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_VAULT_FILE_BYTES || (file.size !== undefined && bytes !== file.size)) {
      throw new OperationalDocumentCutoverError('invalid_tree');
    }
    if (blobSha(content) !== file.sha.toLowerCase()) throw new OperationalDocumentCutoverError('blob_mismatch');
    result.push({ path: file.path, sha: file.sha.toLowerCase(), content });
  }
  return result;
}

async function checkStoreState(
  store: OperationalDocumentCutoverStore,
  manifest: readonly OperationalDocumentManifestEntry[],
  manifestHash: string,
  signal: AbortSignal,
): Promise<'active-match' | 'inactive-empty'> {
  const status = await store.cutover.status(signal);
  const stored = await store.cutover.manifest(signal);
  if (!status.active) {
    if (status.manifestHash !== null || status.fileCount !== 0 || stored.length !== 0) {
      throw new OperationalDocumentCutoverError('cutover_inactive_with_rows');
    }
    return 'inactive-empty';
  }
  if (status.manifestHash !== manifestHash || status.fileCount !== manifest.length || !sameManifest(stored, manifest)) {
    throw new OperationalDocumentCutoverError('cutover_manifest_conflict');
  }
  return 'active-match';
}

export async function activateOperationalDocuments(options: {
  source: OperationalDocumentSource;
  store: OperationalDocumentCutoverStore;
  signal: AbortSignal;
}): Promise<OperationalCutoverResult> {
  const initial = await options.source.snapshot(options.signal);
  assertTree(initial);
  const selected = selectFiles(initial.files);
  const manifest = manifestOf(selected);
  const manifestHash = operationalDocumentManifestHash(manifest);
  const existing = await checkStoreState(options.store, manifest, manifestHash, options.signal);
  if (existing === 'active-match') {
    const current = await options.source.snapshot(options.signal);
    assertTree(current);
    if (!sameSnapshot(initial, current)) throw new OperationalDocumentCutoverError('source_changed');
    return { outcome: 'already-active', fileCount: manifest.length, manifestHash, treeSha: initial.treeSha.toLowerCase() };
  }

  const documents = await loadDocuments(selected, options.source, options.signal);
  const beforeActivation = await options.source.snapshot(options.signal);
  assertTree(beforeActivation);
  if (!sameSnapshot(initial, beforeActivation)) throw new OperationalDocumentCutoverError('source_changed');
  await checkStoreState(options.store, manifest, manifestHash, options.signal);
  await options.store.cutover.activate(documents, manifestHash, options.signal);

  const afterActivation = await options.source.snapshot(options.signal);
  assertTree(afterActivation);
  if (!sameSnapshot(initial, afterActivation)) throw new OperationalDocumentCutoverError('source_changed');
  await checkStoreState(options.store, manifest, manifestHash, options.signal);
  return { outcome: 'activated', fileCount: manifest.length, manifestHash, treeSha: initial.treeSha.toLowerCase() };
}

export async function verifyOperationalDocuments(options: {
  source: OperationalDocumentSource;
  store: OperationalDocumentCutoverStore;
  signal: AbortSignal;
}): Promise<OperationalCutoverResult> {
  const initial = await options.source.snapshot(options.signal);
  assertTree(initial);
  const sourceManifest = manifestOf(selectFiles(initial.files));
  const status = await options.store.cutover.status(options.signal);
  if (!status.active) {
    return {
      outcome: 'inactive', fileCount: sourceManifest.length,
      manifestHash: operationalDocumentManifestHash(sourceManifest), treeSha: initial.treeSha.toLowerCase(),
    };
  }
  const storedManifest = manifestOf(await options.store.cutover.manifest(options.signal));
  if (!status.manifestHash || status.fileCount !== storedManifest.length ||
      status.manifestHash !== operationalDocumentManifestHash(storedManifest)) {
    throw new OperationalDocumentCutoverError('cutover_verification_failed');
  }
  const storedByPath = new Map(storedManifest.map((entry) => [entry.path, entry.sha]));
  if (sourceManifest.some(({ path, sha }) => storedByPath.get(path) !== sha)) {
    throw new OperationalDocumentCutoverError('cutover_manifest_conflict');
  }
  const after = await options.source.snapshot(options.signal);
  assertTree(after);
  if (!sameSnapshot(initial, after)) throw new OperationalDocumentCutoverError('source_changed');
  return {
    outcome: 'verified', fileCount: storedManifest.length, manifestHash: status.manifestHash,
    treeSha: initial.treeSha.toLowerCase(),
  };
}

export function operationalDocumentPaths(
  treeFiles: readonly VaultTreeFile[],
): readonly OperationalDocumentManifestEntry[] {
  return manifestOf(operationalDocumentInventory(treeFiles)
    .filter(({ classification }) => classification === 'included'));
}
