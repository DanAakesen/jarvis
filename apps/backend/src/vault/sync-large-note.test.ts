import { describe, expect, it, vi } from 'vitest';
import type { VaultIndexStore } from '../database/memory-store.js';
import { MAX_VAULT_FILE_BYTES } from './github-client.js';
import { createVaultModule } from './index.js';

const sha = (digit: string) => digit.repeat(40);

describe('vault index synchronization', () => {
  it('records each changed note and verifies the Jarvis write against its signed push commit', async () => {
    const first = 'Projects/Example.md';
    const own = 'Projects/Jarvis draft.md';
    const commit = sha('e');
    const onIndexChange = vi.fn(async () => {});
    const client = {
      tree: vi.fn(async () => [
        { path: first, sha: sha('b') },
        { path: own, sha: sha('c') },
      ]),
      read: vi.fn(async (path: string) => ({
        path, sha: path === first ? sha('b') : sha('c'), content: '# Example\n\nA project note.',
      })),
    };
    const index = {
      files: vi.fn(async () => [
        { path: first, blobSha: sha('a') },
        { path: own, blobSha: sha('a') },
      ]),
      replaceFile: vi.fn(async () => {}),
      deleteFiles: vi.fn(async () => {}),
      supportsVectorSearch: () => false,
    };
    const module = createVaultModule({
      client: client as never, indexStore: index as unknown as VaultIndexStore, memoryStore: { getSourceMessage: vi.fn() },
      onIndexChange,
    });
    await expect(module.queueSynchronization({ commit, jarvisPaths: [own] })).resolves.toEqual({ added: 0, changed: 2, removed: 0 });
    expect(client.read).toHaveBeenCalledWith(own, expect.any(AbortSignal), commit);
    expect(onIndexChange.mock.calls).toEqual([
      [{ path: first, kind: 'changed', blob: sha('b'), triggerCommit: commit, jarvisMade: false, baseline: false }],
      [{ path: own, kind: 'changed', blob: sha('c'), triggerCommit: commit, jarvisMade: true, baseline: false }],
    ]);
  });

  it('leaves a note above the size limit out of the index instead of failing every synchronization', async () => {
    const client = {
      tree: vi.fn(async () => [
        { path: 'Personal/small.md', sha: sha('a'), size: 24 },
        { path: 'General/huge.md', sha: sha('b'), size: MAX_VAULT_FILE_BYTES + 1 },
      ]),
      // The real client cannot read a note this large in one contents response and fails with a plain error.
      read: vi.fn(async (path: string) => {
        if (path === 'General/huge.md') throw new Error('GitHub response is too large');
        return { path, sha: sha('a'), content: '# Small\n\nA short note.' };
      }),
    };
    const indexed: string[] = [];
    const index = {
      files: vi.fn(async () => []),
      replaceFile: vi.fn(async (path: string) => { indexed.push(path); }),
      deleteFiles: vi.fn(async () => {}),
      supportsVectorSearch: () => false,
    };
    const module = createVaultModule({
      client: client as never, indexStore: index as unknown as VaultIndexStore, memoryStore: { getSourceMessage: vi.fn() },
    });

    await expect(module.synchronize(AbortSignal.timeout(5_000))).resolves.toEqual({ added: 1, changed: 0, removed: 1 });
    expect(indexed).toEqual(['Personal/small.md']);
    expect(client.read).not.toHaveBeenCalledWith('General/huge.md', expect.anything());
  });
});
