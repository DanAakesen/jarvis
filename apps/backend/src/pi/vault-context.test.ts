import { describe, expect, it, vi } from 'vitest';
import type { VaultGraphFile, VaultSearchHit } from '../database/memory-store.js';
import { createVaultPiContext } from './vault-context.js';

const at = new Date('2026-12-06T12:00:00Z');

describe('shared PI Vault context', () => {
  it('uses exact indexed p0.md chunks and a bounded map refreshed from metadata only', async () => {
    const graphFiles = vi.fn(async () => [
      { path: 'Projects/Jarvis.md', blobSha: 'a', title: 'Jarvis', updatedAt: at },
      { path: 'p0.md', blobSha: 'b', title: 'P0', updatedAt: at },
      { path: '.obsidian/plugins/secrets.md', blobSha: 'c', title: 'Hidden', updatedAt: at },
      { path: 'PI/Log/current.md', blobSha: 'd', title: 'Decision log', updatedAt: at },
    ] satisfies VaultGraphFile[]);
    const searchByPath = vi.fn(async (path: string) => [
      { path, heading: 'P0', content: 'Prioritize Jarvis and personal context.' },
      { path: 'Other/p0.md', heading: 'Wrong path', content: 'Must not appear.' },
    ] satisfies VaultSearchHit[]);
    const context = createVaultPiContext({ graphFiles, searchByPath });
    const signal = new AbortController().signal;

    expect(await context.read(signal)).toContain('Prioritize Jarvis and personal context.');
    expect(await context.read(signal)).not.toContain('Projects/Jarvis.md');
    await expect(context.refreshMap(signal)).resolves.toMatchObject({ files: 2 });
    const rendered = await context.read(signal);
    expect(graphFiles).toHaveBeenCalledOnce();
    expect(searchByPath).toHaveBeenCalledWith('p0.md', 4, signal);
    expect(rendered).toContain('Prioritize Jarvis and personal context.');
    expect(rendered).toContain('Projects/Jarvis.md');
    expect(rendered).toContain('p0.md — P0');
    expect(rendered).not.toContain('Wrong path');
    expect(rendered).not.toContain('.obsidian');
    expect(rendered).not.toContain('Decision log');
  });

  it('excludes credential-shaped indexed content and never performs a Vault write or embedding', async () => {
    const searchByPath = vi.fn(async (path: string) => [{
      path, heading: 'Credentials', content: 'My password is hunter2 and must not enter the prompt.',
    }]);
    const context = createVaultPiContext({ graphFiles: vi.fn(async () => []), searchByPath });
    expect(await context.read(new AbortController().signal)).toBe('');
  });
});
