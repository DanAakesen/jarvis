import { expect, it } from 'vitest';
import { blobSha } from '../inbox/note.js';
import type { VaultTreeFile, VaultTreeSnapshot } from '../vault/github-client.js';
import {
  activateOperationalDocuments,
  operationalDocumentInventory,
  operationalDocumentManifestHash,
  operationalDocumentPaths,
  verifyOperationalDocuments,
  type OperationalDocumentRow,
} from './operational-documents-cutover.js';

const signal = new AbortController().signal;
const unrelated: VaultTreeFile = { path: 'Work/Work tasks.md', sha: 'a'.repeat(40) };

function fixture(entries: Array<{ path: string; content: string }>) {
  let treeVersion = '1'.repeat(40);
  let unrelatedFile = unrelated;
  const contents = new Map<string, string>();
  const files = entries.map(({ path, content }) => {
    contents.set(path, content);
    return { path, sha: blobSha(content), size: Buffer.byteLength(content) };
  });
  const source = {
    async snapshot(): Promise<VaultTreeSnapshot> {
      return { treeSha: treeVersion, files: [...files.map(file => ({ ...file })), { ...unrelatedFile }] };
    },
    async readBlob(sha: string): Promise<string> {
      const file = files.find(item => item.sha === sha);
      if (!file) throw new Error('missing blob');
      return contents.get(file.path)!;
    },
    moveTree() {
      treeVersion = '2'.repeat(40);
      unrelatedFile = { ...unrelated, sha: 'f'.repeat(40) };
    },
    changeContent(path: string, content: string) {
      const file = files.find(item => item.path === path)!;
      file.sha = blobSha(content);
      file.size = Buffer.byteLength(content);
      contents.set(path, content);
      treeVersion = '2'.repeat(40);
    },
  };
  let active = false;
  let hash: string | null = null;
  let rows: OperationalDocumentRow[] = [];
  let calls = 0;
  const store = {
    cutover: {
      async status() { return { active, manifestHash: hash, fileCount: rows.length }; },
      async manifest() { return rows.map(({ path, sha }) => ({ path, sha })); },
      async activate(next: readonly OperationalDocumentRow[], manifestHash: string) {
        calls += 1;
        if (active && hash !== manifestHash) throw new Error('manifest conflict');
        active = true;
        hash = manifestHash;
        rows = [...next];
      },
    },
  };
  return { source, store, rows: () => rows, calls: () => calls };
}

it('imports only operational paths, verifies Git blob SHAs, and is repeat-safe', async () => {
  const fx = fixture([
    { path: 'Inbox/2026-01-02 Idea.md', content: '# Idea\n\nØresund  👋\n' },
    { path: 'PI/Log/Decision.md', content: '# Decision\r\n' },
    { path: 'PI/Watches/Closed/Old.md', content: '# Old watch\n' },
    { path: 'PI/Notes/Vault map.md', content: '# Excluded managed map\n' },
    { path: 'Work/Local.md', content: '# Excluded work content\n' },
    { path: 'PI/Notes/Nested/Owner.md', content: '# Excluded non operational path\n' },
  ]);
  const result = await activateOperationalDocuments({ ...fx, signal });
  expect(result.outcome).toBe('activated');
  expect(fx.rows().map(({ path }) => path)).toEqual([
    'Inbox/2026-01-02 Idea.md', 'PI/Log/Decision.md', 'PI/Watches/Closed/Old.md',
  ]);
  expect(await activateOperationalDocuments({ ...fx, signal })).toMatchObject({ outcome: 'already-active' });
  expect(fx.calls()).toBe(1);
  expect(await verifyOperationalDocuments({ ...fx, signal })).toMatchObject({ outcome: 'verified', fileCount: 3 });
});

it('rejects duplicate or malformed source paths and detects a branch move before activation', async () => {
  const collision = fixture([
    { path: 'PI/Notes/A.md', content: 'one' }, { path: 'PI/Notes/A.md', content: 'two' },
  ]);
  await expect(activateOperationalDocuments({ ...collision, signal })).rejects.toMatchObject({ code: 'duplicate_path' });

  const moving = fixture([{ path: 'PI/Notes/A.md', content: 'one' }]);
  const originalRead = moving.source.readBlob;
  moving.source.readBlob = async sha => {
    const body = await originalRead(sha);
    moving.source.changeContent('PI/Notes/A.md', 'changed');
    return body;
  };
  await expect(activateOperationalDocuments({ ...moving, signal })).rejects.toMatchObject({ code: 'source_changed' });
  expect(moving.calls()).toBe(0);
});

it('detects an import that finishes after master moves and refuses a mismatched stored version', async () => {
  const moving = fixture([{ path: 'PI/Notes/A.md', content: 'one' }]);
  const originalActivate = moving.store.cutover.activate;
  moving.store.cutover.activate = async (...args) => {
    await originalActivate(...args);
    moving.source.changeContent('PI/Notes/A.md', 'changed');
  };
  await expect(activateOperationalDocuments({ ...moving, signal })).rejects.toMatchObject({ code: 'source_changed' });

  const other = fixture([{ path: 'PI/Notes/A.md', content: 'one' }]);
  await activateOperationalDocuments({ ...other, signal });
  await expect(activateOperationalDocuments({
    ...other,
    source: { ...other.source, snapshot: async () => ({ treeSha: '2'.repeat(40), files: [{ path: 'PI/Notes/A.md', sha: blobSha('two') }] }) },
    signal,
  })).rejects.toMatchObject({ code: 'cutover_manifest_conflict' });
});

it('does not abort when unrelated Vault records change around a stable operational source set', async () => {
  const stable = fixture([{ path: 'PI/Notes/A.md', content: 'one' }]);
  const originalRead = stable.source.readBlob;
  stable.source.readBlob = async sha => {
    const body = await originalRead(sha);
    stable.source.moveTree();
    return body;
  };
  await expect(activateOperationalDocuments({ ...stable, signal })).resolves.toMatchObject({ outcome: 'activated' });
});

it('allows verified source removal after cleanup but flags changed or newly added operational files', async () => {
  const cleaned = fixture([{ path: 'PI/Notes/A.md', content: 'one' }]);
  await activateOperationalDocuments({ ...cleaned, signal });
  const imported = cleaned.rows()[0]!;
  const cleanedSource = {
    snapshot: async () => ({ treeSha: '2'.repeat(40), files: [unrelated] }),
    readBlob: cleaned.source.readBlob,
  };
  await expect(verifyOperationalDocuments({ source: cleanedSource, store: cleaned.store, signal }))
    .resolves.toMatchObject({ outcome: 'verified', fileCount: 1 });

  const changedSource = {
    snapshot: async () => ({ treeSha: '3'.repeat(40), files: [{ path: imported.path, sha: blobSha('changed') }] }),
    readBlob: cleaned.source.readBlob,
  };
  await expect(verifyOperationalDocuments({ source: changedSource, store: cleaned.store, signal }))
    .rejects.toMatchObject({ code: 'cutover_manifest_conflict' });

  const newSource = {
    snapshot: async () => ({ treeSha: '4'.repeat(40), files: [{ path: 'PI/Notes/New.md', sha: blobSha('new') }] }),
    readBlob: cleaned.source.readBlob,
  };
  await expect(verifyOperationalDocuments({ source: newSource, store: cleaned.store, signal }))
    .rejects.toMatchObject({ code: 'cutover_manifest_conflict' });
});

it('produces a stable path and blob manifest hash', () => {
  const files = [
    { path: 'PI/Notes/B.md', sha: blobSha('B') },
    { path: 'PI/Notes/A.md', sha: blobSha('A') },
  ];
  expect(operationalDocumentManifestHash(files)).toBe(operationalDocumentManifestHash([...files].reverse()));
  expect(operationalDocumentPaths([...files, unrelated])).toEqual(files.sort((a, b) => a.path.localeCompare(b.path)));
  expect(operationalDocumentInventory([...files, unrelated])).toContainEqual({
    path: unrelated.path, sha: unrelated.sha, classification: 'excluded', reason: 'owner_task_inbox',
  });
});
