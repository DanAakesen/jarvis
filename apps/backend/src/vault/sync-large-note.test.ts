import { describe, expect, it, vi } from 'vitest';
import type { VaultIndexStore } from '../database/memory-store.js';
import { MAX_VAULT_FILE_BYTES } from './github-client.js';
import { createVaultModule } from './index.js';
import { mapGithubWebhook } from '../github/webhook-mapping.js';
import { vaultChangeEvent } from '../proactive/events/digest.js';
import { contextOnlyReason } from '../proactive/events/types.js';
import { defaultBrainInstructions } from '../proactive/brain-instructions.js';
import { formatWake } from '../pi/brain/wake.js';
import type { VaultIndexChange } from './index.js';

const sha = (digit: string) => digit.repeat(40);

describe('vault index synchronization', () => {
  it('retires operational index copies without reading them again or waking PI', async () => {
    const retired = ['PI/Log/Decisions.md', 'Inbox/Example.md', 'PI/Watches/Closed/Example.md'];
    const retained = ['Personal/Personal tasks.md', 'Work/Work tasks.md', 'PI/Notes/Vault map.md', 'PI/Notes/PrivateFolder/Document.md'];
    const paths = [...retired, ...retained];
    const client = {
      tree: async () => paths.map(path => ({ path, sha: sha('b') })),
      read: vi.fn(async (path: string) => ({ path, sha: sha('b'), content: '# Example' })),
    };
    const index = {
      files: async () => paths.map(path => ({ path, blobSha: sha('b') })),
      deleteFiles: vi.fn(async () => {}), supportsVectorSearch: () => false,
    };
    const onIndexChange = vi.fn(async () => {});
    const module = createVaultModule({ client: client as never, indexStore: index as unknown as VaultIndexStore,
      memoryStore: { getSourceMessage: vi.fn() }, onIndexChange });
    await expect(module.synchronize(AbortSignal.timeout(5_000))).resolves.toEqual({ added: 0, changed: 0, removed: 3 });
    expect(index.deleteFiles).toHaveBeenCalledWith(retired, expect.any(AbortSignal));
    expect(client.read).not.toHaveBeenCalled();
    expect(onIndexChange).not.toHaveBeenCalled();
  });

  it('wakes on a mirrored owner edit using the previous Git blob, even during startup catch-up', async () => {
    const now = new Date('2026-12-06T16:20:00Z');
    const commit = sha('e');
    const repository = { full_name: 'DanAakesen/vault', pushed_at: now.getTime() / 1000 };
    const mapping = mapGithubWebhook('push', { repository, ref: 'refs/heads/master', after: commit,
      sender: { type: 'Bot', login: 'jarvis-software-factory[bot]' },
      head_commit: { id: commit, message: 'Update vault mirror', modified: ['p0.md'] } });
    expect(mapping).toMatchObject({ kind: 'push', at: now.toISOString() });
    expect(mapping).not.toHaveProperty('jarvisPaths');
    const previous = '# P0\n' + 'Existing priority. '.repeat(60) + 'Compare commute options.';
    const current = previous + ' Prefer a direct train.';
    const client = {
      tree: async () => [{ path: 'p0.md', sha: sha('b') }],
      read: async () => ({ path: 'p0.md', sha: sha('b'), content: current }),
      readBlob: vi.fn(async () => previous),
    };
    let indexed = sha('a');
    const index = {
      files: async () => [{ path: 'p0.md', blobSha: indexed }],
      replaceFile: async (_path: string, blob: string) => { indexed = blob; },
      deleteFiles: async () => {}, supportsVectorSearch: () => false,
    };
    const changes: VaultIndexChange[] = [];
    const module = createVaultModule({ client: client as never, indexStore: index as unknown as VaultIndexStore,
      memoryStore: { getSourceMessage: vi.fn() }, onIndexChange: async change => { changes.push(change); } });
    await module.synchronize(AbortSignal.timeout(5_000));
    await module.queueSynchronization({ commit });
    expect(changes).toHaveLength(1);
    expect(client.readBlob).toHaveBeenCalledWith(sha('a'), expect.any(AbortSignal));
    const event = vaultChangeEvent(changes[0]!, now);
    expect(event.detail?.after).toContain('Prefer a direct train.');
    expect(event.detail?.before).not.toContain('direct train');
    expect(event).toMatchObject({ source: 'notes', kind: 'vault.priority_changed' });
    expect(event.notBeforeAt).toBeUndefined();
    expect(contextOnlyReason(event)).toBeUndefined();
    const queued = { ...event, detail: event.detail!, id: 'priority-event', receivedAt: now, attempts: 0 };
    const wake = { runId: 'fixture', now, timeZone: 'Europe/Copenhagen', events: [queued] };
    const prompt = formatWake(wake);
    expect(prompt).toContain(`- ${queued.id} | notes:vault.priority_changed`);
    expect(prompt).toContain('Prefer a direct train.');
    expect(prompt).toContain(defaultBrainInstructions);
    const morning = formatWake({ ...wake, morningCheckIn: true, brainInstructions: 'Investigate the updated priority.' });
    expect(morning).toContain('Investigate the updated priority.');
    expect(morning).toContain('Prefer a direct train.');
    expect(morning).toContain('The server delivers your final answer once.');
    expect(morning).not.toContain(defaultBrainInstructions);
  });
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
