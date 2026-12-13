import { randomUUID } from 'node:crypto';
import sql from 'mssql';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { blobSha, withId } from '../inbox/note.js';
import { createInboxStore } from '../inbox/store.js';
import { VaultWriteConflictError } from '../vault/github-client.js';
import { loadDatabaseConfig } from './config.js';
import { applyMigrations, readMigrations } from './migrations.js';
import { createSqlOperationalDocuments } from './operational-documents.js';
import { operationalDocumentManifestHash, activateOperationalDocuments, verifyOperationalDocuments } from './operational-documents-cutover.js';

const configuration = loadDatabaseConfig();
if (!configuration || process.env.NODE_ENV !== 'test' || configuration.server !== '127.0.0.1') {
  throw new Error('Database integration tests require an isolated loopback SQL Server test configuration');
}
const name = `jarvis_operational_${randomUUID().replaceAll('-', '')}`;
const administrator = new sql.ConnectionPool({ ...configuration, database: 'master' });
const pool = new sql.ConnectionPool({ ...configuration, database: name });
const signal = new AbortController().signal;

beforeAll(async () => {
  await administrator.connect();
  await administrator.request().batch(`CREATE DATABASE [${name}];`);
  await administrator.request().batch(`ALTER DATABASE [${name}] SET AUTO_CLOSE OFF;`);
  await pool.connect();
  await applyMigrations(pool, await readMigrations());
});
afterAll(async () => {
  await pool.close();
  if (administrator.connected) {
    await administrator.request().batch(`IF DB_ID(N'${name}') IS NOT NULL BEGIN
      ALTER DATABASE [${name}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
      DROP DATABASE [${name}]; END;`);
  }
  await administrator.close();
});

it('imports legacy identities and exact Unicode content once, atomically, without replaying delivery', async () => {
  const owner = randomUUID();
  const storage = createSqlOperationalDocuments(pool, owner);
  const old = [
    { path: 'Inbox/2025-01-02 Nord.md', content: withId('# Nord\n\nØresund   \n', 'aaaa1001') },
    { path: 'Inbox/Closed/2025-01-02 Closed.md', content: withId('# Closed', 'aaaa1002') },
    { path: 'PI/Notes/Example.md', content: '# 示例\r\n\r\nExample 👋  \r\n' },
  ].map(item => ({ ...item, sha: blobSha(item.content) }));
  const hash = operationalDocumentManifestHash(old);
  await pool.request().query(`INSERT dbo.inbox_items(item_id,last_nudged_at,last_feedback,last_feedback_at)
    VALUES('aaaa1001','2025-01-03T08:30:00','up','2025-01-03T08:31:00')`);
  const duplicate = { ...old[0]!, path: 'Inbox/Another.md' };
  await expect(storage.cutover.activate([...old, duplicate], hash, signal)).rejects.toThrow(/Duplicate/);
  await expect(storage.cutover.status(signal)).resolves.toMatchObject({ active: false });
  await expect(storage.inbox.tree(signal)).rejects.toThrow(/activated/);
  await Promise.all([storage.cutover.activate(old, hash, signal), storage.cutover.activate(old, hash, signal)]);
  expect(await storage.cutover.status(signal)).toEqual({ active: true, fileCount: 3, manifestHash: hash });
  expect(await storage.pi.read(old[2]!.path, signal)).toEqual(old[2]);
  const inbox = createInboxStore({ vault: storage.inbox, lookup: storage });
  const result = await inbox.list({ includeClosed: true }, signal);
  expect(result.items.map(item => [item.id, item.closed])).toEqual([['aaaa1001', false], ['aaaa1002', true]]);
  expect(result.items.some(item => item.scope)).toBe(false);
  await expect(inbox.list({ scope: 'work' }, signal)).resolves.toEqual({ items: [], truncated: false });
  const receipt = await pool.request().query("SELECT path,last_nudged_at,last_feedback FROM dbo.inbox_items WHERE item_id='aaaa1001'");
  expect(receipt.recordset[0]).toMatchObject({
    path: old[0]!.path, last_nudged_at: new Date('2025-01-03T08:30:00Z'), last_feedback: 'up',
  });

  const changed = await inbox.close(old[0]!.path, 'Synthetic close', signal, old[0]!.sha);
  expect(changed.id).toBe('aaaa1001');
  expect(changed.closed).toBe(true);
  await storage.cutover.activate(old, hash, signal);
  expect((await inbox.find('aaaa1001', signal))?.path).toBe(changed.path);
  expect(await storage.cutover.manifest(signal)).toEqual(expect.arrayContaining(old.map(({ path, sha }) => ({ path, sha }))));
  await expect(storage.cutover.activate(old, 'b'.repeat(64), signal)).rejects.toThrow(/checksum mismatch/);
  await expect(storage.cutover.activate([], operationalDocumentManifestHash([]), signal)).rejects.toThrow(/another manifest/);
  expect(await storage.pi.tree(signal)).toHaveLength(1);
  await expect(storage.pi.write('PI/Notes/Vault map.md', 'test', '', undefined, signal)).rejects.toThrow(/Invalid/);
  await expect(storage.inbox.read('Work/Work tasks.md', signal)).rejects.toThrow(/Invalid/);
});

it('keeps owner isolation, exact-version concurrency, scope and retried capture under normal entry points', async () => {
  const one = createSqlOperationalDocuments(pool, randomUUID());
  const two = createSqlOperationalDocuments(pool, randomUUID());
  await Promise.all([one, two].map(store => store.cutover.activate([], operationalDocumentManifestHash([]), signal)));
  const inbox = createInboxStore({ vault: one.inbox, lookup: one });
  const draft = { id: 'bbbb2001', title: 'Planning', note: 'Synthetic note', scope: 'work' as const };
  const writes = await Promise.all([inbox.create(draft, signal), inbox.create({ ...draft, title: 'Alternate' }, signal)]);
  expect(writes.filter(write => write.created)).toHaveLength(1);
  const original = writes[0]!.item;
  expect(original.scope).toBe('work');
  expect((await two.findInboxItems([draft.id], signal))).toEqual([]);
  expect((await inbox.list({ scope: 'work' }, signal)).items.map(item => item.id)).toEqual([draft.id]);
  expect((await inbox.list({ scope: 'personal' }, signal)).items).toEqual([]);
  const changed = await inbox.replace(original.path, '# Planning\n\nChanged.', original.sha, signal);
  expect(changed.scope).toBe('work');
  await expect(one.inbox.move(original.path, 'Inbox/Closed/Old.md', 'stale', original.sha, '', signal))
    .rejects.toBeInstanceOf(VaultWriteConflictError);
  const closed = await inbox.close(changed.path, 'Finished', signal, changed.sha);
  expect(closed.scope).toBe('work');
  expect((await inbox.list({}, signal)).items).toEqual([]);
  expect((await inbox.list({ includeClosed: true, scope: 'work' }, signal)).items[0]?.id).toBe(draft.id);
});

it('imports from a pinned source to SQL and keeps the owner task lists in Obsidian', async () => {
  const store = createSqlOperationalDocuments(pool, randomUUID());
  const sourceFiles = [
    { path: 'PI/Notes/Example.md', content: '# Example private working note\r\n' },
    { path: 'Inbox/2025-01-03 Captured.md', content: '# Older loose end\n' },
    { path: 'Personal/Personal tasks.md', content: '# Personal tasks\n' },
    { path: 'Work/Work tasks.md', content: '# Work tasks\n' },
    { path: 'PI/Notes/Vault map.md', content: '# Document navigation\n' },
  ].map(item => ({ ...item, sha: blobSha(item.content) }));
  const blobs = new Map(sourceFiles.slice(0, 2).map(item => [item.sha, item.content]));
  const source = {
    snapshot: async () => ({ treeSha: '7'.repeat(40), files: sourceFiles }),
    readBlob: async (sha: string) => {
      const body = blobs.get(sha);
      if (body === undefined) throw new Error('Attempted to import owner-authored material');
      return body;
    },
  };
  expect(await activateOperationalDocuments({ store, source, signal })).toMatchObject({ outcome: 'activated', fileCount: 2 });
  expect(await verifyOperationalDocuments({ store, source, signal })).toMatchObject({ outcome: 'verified', fileCount: 2 });
  const inbox = createInboxStore({ vault: store.inbox, lookup: store });
  expect((await inbox.list({}, signal)).items[0]?.title).toBe('Older loose end');
  expect(await store.pi.read(sourceFiles[0]!.path, signal)).toEqual(sourceFiles[0]);
});
