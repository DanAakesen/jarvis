import { describe, expect, it, vi } from 'vitest';
import type { VaultGraphFile, VaultSearchHit } from '../database/memory-store.js';
import { createVaultPiContext } from './vault-context.js';

const at = new Date('2026-12-06T12:00:00Z');

describe('shared PI Vault context', () => {
  it('uses exact indexed p0.md chunks and a bounded map refreshed from metadata only', async () => {
    const mapFiles = vi.fn(async () => [
      { path: 'Projects/Jarvis.md', blobSha: 'a', title: 'Jarvis', updatedAt: at },
      { path: 'p0.md', blobSha: 'b', title: 'P0', updatedAt: at },
      { path: '.obsidian/plugins/secrets.md', blobSha: 'c', title: 'Hidden', updatedAt: at },
      { path: 'PI/Log/current.md', blobSha: 'd', title: 'Decision log', updatedAt: at },
      { path: 'PI/Watches/deploy.md', blobSha: 'e', title: 'Deploy watch', updatedAt: at },
      { path: 'PI/Notes/Personal/owner.md', blobSha: 'f', title: 'Owner-authored nested note', updatedAt: at },
    ] satisfies VaultGraphFile[]);
    const searchByPath = vi.fn(async (path: string) => path === 'PI/Notes/Vault map.md' ? [
      { path, heading: 'Vault map > Curated map', content: '<!-- jarvis-managed-vault-map:start -->\n## Repositories\nProjects/Jarvis.md is the active project.\n<!-- jarvis-managed-vault-map:end -->' },
    ] satisfies VaultSearchHit[] : [
      { path, heading: 'P0', content: 'Prioritize Jarvis and personal context.' },
      { path: 'Other/p0.md', heading: 'Wrong path', content: 'Must not appear.' },
    ] satisfies VaultSearchHit[]);
    const context = createVaultPiContext({ mapFiles, searchByPath });
    const signal = new AbortController().signal;

    await expect(context.refreshMap(signal)).resolves.toBeUndefined();
    const rendered = await context.read(signal);
    expect(mapFiles).toHaveBeenCalledOnce();
    expect(mapFiles).toHaveBeenLastCalledWith(80, signal);
    expect(searchByPath).toHaveBeenCalledWith('p0.md', 4, signal);
    expect(searchByPath).toHaveBeenCalledWith('PI/Notes/Vault map.md', 1, expect.any(AbortSignal));
    expect(rendered.indexOf('Projects/Jarvis.md')).toBeLessThan(rendered.indexOf('Prioritize Jarvis'));
    expect(rendered).toContain('Repositories');
    expect(rendered).toContain('Prioritize Jarvis and personal context.');
    expect(rendered).toContain('Projects/Jarvis.md');
    expect(rendered).toContain('p0.md — P0');
    expect(rendered).not.toContain('Wrong path');
    expect(rendered).not.toContain('.obsidian');
    expect(rendered).not.toContain('Decision log');
    expect(rendered).not.toContain('Deploy watch');
    expect(rendered).not.toContain('Owner-authored nested note');

    // The brain's wake reads p0.md directly and must not grow, so its copy keeps only the rolling index map (#2502).
    searchByPath.mockClear();
    const brain = await context.read(signal, { priorities: false, curatedMap: false });
    expect(searchByPath).not.toHaveBeenCalled();
    expect(brain).not.toContain('Repositories');
    expect(brain).toContain('p0.md — P0');
    expect(brain).not.toContain('Prioritize Jarvis and personal context.');
  });

  it('excludes credential-shaped indexed content and never performs a Vault write or embedding', async () => {
    const searchByPath = vi.fn(async (path: string) => [{
      path, heading: 'Credentials', content: 'My password is hunter2 and must not enter the prompt.',
    }]);
    const context = createVaultPiContext({ mapFiles: vi.fn(async () => []), searchByPath });
    expect(await context.read(new AbortController().signal)).toBe('');
  });
});
