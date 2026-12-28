import { describe, expect, it } from 'vitest';
import { VaultWriteConflictError, type VaultFile, type VaultTreeFile } from '../vault/github-client.js';
import { createInboxCapture } from './capture.js';
import { createInboxIndex, type InboxIndexRow, type InboxIndexStore } from './item-index.js';
import { blobSha, captureNoteId } from './note.js';
import { createInboxStore, type InboxVault } from './store.js';

const signal = new AbortController().signal;
const now = new Date('2026-11-15T10:00:00Z');
const captureId = 'key-0123456789abcdef';
const firstId = captureNoteId(captureId, 0);
const thought = { captureId, text: 'a thought about padel' };

function setup(reservedAgoMs?: number) {
  const files = new Map<string, string>();
  const vault: InboxVault = {
    async tree(): Promise<VaultTreeFile[]> { return [...files.keys()].map((path) => ({ path, sha: blobSha(files.get(path)!) })); },
    async read(path: string): Promise<VaultFile | null> { const content = files.get(path); return content === undefined ? null : { path, sha: blobSha(content), content }; },
    async write(path: string, content: string, _message: string, expected: string | undefined) {
      if (files.has(path) ? expected !== blobSha(files.get(path)!) : expected !== undefined) throw new VaultWriteConflictError();
      files.set(path, content);
      return 'c'.repeat(40);
    },
    async move() { throw new Error('not used'); },
  };
  const rows = new Map<string, InboxIndexRow>();
  const base = { lastNudgedAt: null, lastNudgeItemId: null, lastFeedback: null, lastFeedbackAt: null, createdAt: now };
  if (reservedAgoMs !== undefined) {
    rows.set(firstId, { ...base, itemId: firstId, path: null, sha: null, createdAt: new Date(now.getTime() - reservedAgoMs) });
  }
  const indexStore: InboxIndexStore = {
    async all() { return [...rows.values()]; },
    async get(id) { return rows.get(id) ?? null; },
    async reserve(id) { const existing = rows.get(id); if (existing) return { row: existing, inserted: false }; const row = { ...base, itemId: id, path: null, sha: null }; rows.set(id, row); return { row, inserted: true }; },
    async upsert(value) { rows.set(value.itemId, { ...(rows.get(value.itemId) ?? base), itemId: value.itemId, path: value.path, sha: value.sha }); },
    async upsertMany() {},
    async remove(ids) { for (const id of ids) rows.delete(id); },
    async releaseReservation(id, createdAt) {
      const row = rows.get(id);
      if (!row || row.path || row.lastNudgedAt || row.lastNudgeItemId || row.lastFeedback ||
          row.createdAt.getTime() !== createdAt.getTime()) return false;
      return rows.delete(id);
    },
    async markNudged() { return true; },
    async setFeedback() { return true; },
  };
  const store = createInboxStore({ vault, now: () => now });
  const index = createInboxIndex({ store: indexStore, inbox: store, now: () => now });
  return { files, rows, vault, capture: createInboxCapture({ store, index, now: () => now }) };
}

describe('capture reservations across replicas', () => {
  it('asks the caller to retry while another attempt with the same key is still running', async () => {
    const { capture, files } = setup(5_000);
    await expect(capture(thought, signal)).rejects.toMatchObject({ code: 'conflict' });
    expect(files.size).toBe(0);
  });

  it('treats an old reservation as an unknown outcome: the vault is checked, then the capture is written once', async () => {
    const { capture, files } = setup(120_000);
    expect(await capture(thought, signal)).toMatchObject({ repeated: false });
    expect(await capture(thought, signal)).toMatchObject({ repeated: true });
    expect(files.size).toBe(1);
  });
});

describe('capture reservation release', () => {
  it.each([
    ['gained a location and a thumb', { path: 'Inbox/moved.md', sha: 'a'.repeat(40), lastFeedback: 'up' as const, lastFeedbackAt: now }],
    ['was reserved again', { createdAt: new Date(now.getTime() + 1_000) }],
  ])('keeps a row that %s while the attempt was failing', async (_case, change) => {
    const { capture, rows, vault } = setup();
    vault.tree = async () => {
      rows.set(firstId, { ...rows.get(firstId)!, ...change });
      throw new Error('store down');
    };
    await expect(capture(thought, signal)).rejects.toThrow('store down');
    expect(rows.get(firstId)).toMatchObject(change);
  });

  it('drops its own empty reservation after a failed save, so an immediate retry writes once', async () => {
    const { capture, rows, files, vault } = setup();
    const write = vault.write;
    vault.write = async () => { vault.write = write; throw new Error('store down'); };
    await expect(capture(thought, signal)).rejects.toThrow('store down');
    expect(rows.size).toBe(0);
    expect(await capture(thought, signal)).toMatchObject({ repeated: false });
    expect(files.size).toBe(1);
    expect(rows.get(firstId)?.path).toBe([...files.keys()][0]);
  });

  it('leaves no placeholder behind when it replays a capture whose first note is closed', async () => {
    const { capture, rows, files } = setup();
    await capture(thought, signal);
    const [path, content] = [...files][0]!;
    files.delete(path);
    files.set(path.replace('Inbox/', 'Inbox/Closed/'), content);
    rows.clear(); // closing a note drops its index row
    expect(await capture(thought, signal)).toMatchObject({ repeated: true, items: [{ id: firstId }] });
    expect(rows.size).toBe(0);
    expect(files.size).toBe(1);
  });
});
