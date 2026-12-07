import { describe, expect, it, vi } from 'vitest';
import type { VaultIndexStore } from '../database/memory-store.js';
import { contextOnlyReason } from '../proactive/events/types.js';
import { vaultChangeEvent } from '../proactive/events/digest.js';
import { createVaultModule, noteEdit, type VaultIndexChange } from './index.js';

const sha = (digit: string) => digit.repeat(40);
const now = new Date('2026-12-07T08:30:00Z');

describe('Vault note change events', () => {
  it('records bounded before and after evidence for changed, added and removed notes', async () => {
    const unchanged = 'General/Stable.md';
    const changed = 'Projects/Launch.md';
    const added = 'Projects/New idea.md';
    const removed = 'Projects/Archived.md';
    const previousByBlob = new Map([
      [sha('b'), '# Launch\n\nOld rollout approach.'],
      [sha('d'), '# Archived\n\nRemove the old rollout plan.'],
    ]);
    const contents = new Map([
      [changed, { path: changed, sha: sha('c'), content: '# Launch\n\nNew rollout approach.' }],
      [added, { path: added, sha: sha('e'), content: '# New idea\n\nReview the launch plan.' }],
    ]);
    const client = {
      tree: async () => [
        { path: unchanged, sha: sha('a') },
        { path: changed, sha: sha('c') },
        { path: added, sha: sha('e') },
      ],
      read: async (path: string) => contents.get(path) ?? null,
      readBlob: async (blob: string) => {
        const content = previousByBlob.get(blob);
        if (!content) throw new Error('unknown fixture blob');
        return content;
      },
    };
    const changes: VaultIndexChange[] = [];
    const index = {
      files: async () => [
        { path: unchanged, blobSha: sha('a') },
        { path: changed, blobSha: sha('b') },
        { path: removed, blobSha: sha('d') },
      ],
      replaceFile: vi.fn(async () => {}),
      deleteFiles: vi.fn(async () => {}),
      supportsVectorSearch: () => false,
    };
    const module = createVaultModule({
      client: client as never, indexStore: index as unknown as VaultIndexStore, memoryStore: { getSourceMessage: vi.fn() },
      onIndexChange: async change => { changes.push(change); },
    });

    await expect(module.synchronize(AbortSignal.timeout(5_000))).resolves.toEqual({ added: 1, changed: 1, removed: 1 });
    expect(changes.map(({ path, kind }) => [path, kind])).toEqual([
      [changed, 'changed'], [added, 'added'], [removed, 'removed'],
    ]);
    const events = changes.map(change => vaultChangeEvent(change, now));
    expect(events.map(event => event.kind)).toEqual(['vault.changed', 'vault.added', 'vault.removed']);
    expect(events.every(event => event.notBeforeAt === undefined && contextOnlyReason(event) === undefined)).toBe(true);
    expect(events[0]?.detail).toMatchObject({ ref: changed, before: '# Launch Old rollout approach.', after: '# Launch New rollout approach.' });
    expect(events[1]?.detail).toMatchObject({ ref: added, before: '', after: '# New idea Review the launch plan.' });
    expect(events[2]?.detail).toMatchObject({ ref: removed, before: '# Archived Remove the old rollout plan.', after: '' });
  });

  it('keeps credential text and self-authored edits out of event evidence', () => {
    const secret = 'api key: abcdefghijklmnopqrstuvwxyz';
    const secretEdit = noteEdit('A normal value.', secret);
    expect(secretEdit).toBeUndefined();
    const secretEvent = vaultChangeEvent({
      path: 'Projects/Secrets.md', kind: 'changed', blob: sha('a'), jarvisMade: false, baseline: false,
      edit: secretEdit,
    }, now);
    expect(JSON.stringify(secretEvent)).not.toContain(secret);

    const selfWrite = vaultChangeEvent({
      path: 'Projects/Jarvis draft.md', kind: 'changed', blob: sha('b'), jarvisMade: true, baseline: false,
      edit: { before: 'old content', after: 'new content' },
    }, now);
    expect(selfWrite.baseline).toBe(true);
    expect(selfWrite.detail).not.toHaveProperty('before');
    expect(selfWrite.detail).not.toHaveProperty('after');
  });
});
