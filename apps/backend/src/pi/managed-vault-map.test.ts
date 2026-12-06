import { describe, expect, it } from 'vitest';
import { indexedManagedVaultMap, parseManagedVaultMap, updateManagedVaultMap, vaultMapSourceHash, vaultMapSources } from './managed-vault-map.js';

const at = new Date('2026-12-06T12:00:00Z');

describe('managed PI Vault map', () => {
  it('curates bounded safe SQL metadata and ignores PI-private and credential-shaped paths', () => {
    expect(vaultMapSources([
      { path: 'Projects/Jarvis.md', blobSha: 'a', title: 'Jarvis', updatedAt: at },
      { path: 'PI/Notes/Private.md', blobSha: 'b', title: 'Private', updatedAt: at },
      { path: '.obsidian/secret.md', blobSha: 'c', title: 'Hidden', updatedAt: at },
      { path: 'Personal/password vault.md', blobSha: 'd', title: 'Credentials', updatedAt: at },
    ])).toEqual([{ path: 'Projects/Jarvis.md', title: 'Jarvis' }]);
    expect(vaultMapSourceHash([{ path: 'Projects/Jarvis.md', title: 'Jarvis' }])).toMatch(/^[a-f0-9]{64}$/u);
  });

  it('preserves owner-authored prose and refuses to replace a manually changed managed section', () => {
    const first = updateManagedVaultMap(null, '', false, 'a'.repeat(64), 'Projects/Jarvis.md contains current priorities.');
    expect(first).toContain('<!-- source-index-sha256:' + 'a'.repeat(64) + ' -->');
    const ownerNote = `# Vault map\n\nOwner notes stay here.\n\n${first!.split('## Curated map\n\n')[1]}`;
    const updated = updateManagedVaultMap(ownerNote, 'Projects/Jarvis.md contains current priorities.', true, 'b'.repeat(64), 'Projects/Jarvis.md contains current priorities and decisions.');
    expect(updated).toContain('Owner notes stay here.');
    expect(updated).toContain('current priorities and decisions');
    expect(updateManagedVaultMap(updated, 'manually edited section', true, 'c'.repeat(64), 'Replacement')).toBeNull();
    expect(updateManagedVaultMap(ownerNote, '', true, 'd'.repeat(64), 'My password is hunter2')).toBeNull();
  });

  it('refuses injected or malformed markers and does not recreate a deleted managed note', () => {
    expect(updateManagedVaultMap(null, 'Old map', true, 'a'.repeat(64), 'New map')).toBeNull();
    expect(updateManagedVaultMap(null, '', false, 'a'.repeat(64), 'Text <!-- jarvis-managed-vault-map:start -->')).toBeNull();
    expect(updateManagedVaultMap(
      '<!-- jarvis-managed-vault-map:end -->\n<!-- jarvis-managed-vault-map:start -->\nold',
      '', true, 'a'.repeat(64), 'New map',
    )).toBeNull();
    expect(updateManagedVaultMap(
      '<!-- jarvis-managed-vault-map:start -->\nowner edit removed end marker',
      'owner edit removed end marker', true, 'a'.repeat(64), 'New map',
    )).toBeNull();
  });

  it('reads only the managed section from the exact indexed map path', () => {
    const content = '<!-- jarvis-managed-vault-map:start -->\n<!-- source-index-sha256:' + 'a'.repeat(64) + ' -->\nProjects/Jarvis.md\n<!-- jarvis-managed-vault-map:end -->';
    expect(parseManagedVaultMap(content)).toBe('Projects/Jarvis.md');
    expect(indexedManagedVaultMap([{ path: 'Other.md', heading: 'Other', content }, {
      path: 'PI/Notes/Vault map.md', heading: 'Vault map > Curated map', content,
    }])).toBe('Projects/Jarvis.md');
  });
});
