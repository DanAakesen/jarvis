import { describe, expect, it } from 'vitest';
import { createManagedVaultMapStore, indexedManagedVaultMap, MANAGED_VAULT_MAP_PATH, parseManagedVaultMap, splitManagedVaultMapForIndex, updateManagedVaultMap, vaultMapSourceHash, vaultMapSources } from './managed-vault-map.js';
import { memoryVault } from './brain/brain.testkit.js';

const at = new Date('2026-12-06T12:00:00Z');

describe('managed PI Vault map', () => {
  it('updates only the navigation file through the dedicated Vault connection', async () => {
    const vault = memoryVault();
    const signal = new AbortController().signal;
    const map = createManagedVaultMapStore(vault);
    const note = '# Navigation\n\nOwner text.';
    vault.files.set(MANAGED_VAULT_MAP_PATH, note);
    expect(await map.readCurrent(signal)).toBe(note);
    await map.update('', true, 'e'.repeat(64), '- [Project](../../Work/Project.md)', signal);
    expect([...vault.files.keys()]).toEqual([MANAGED_VAULT_MAP_PATH]);
    expect(await map.readCurrent(signal)).toContain(note);
    expect(parseManagedVaultMap((await map.readCurrent(signal))!)).toContain('../../Work/Project.md');
  });
  it('curates bounded safe SQL metadata and ignores PI-private and credential-shaped paths', () => {
    expect(vaultMapSources([
      { path: 'Projects/Jarvis.md', blobSha: 'a', title: 'Jarvis', updatedAt: at },
      { path: 'PI/Notes/Private.md', blobSha: 'b', title: 'Private', updatedAt: at },
      { path: 'Inbox/Closed/Previous record.md', blobSha: 'e', title: 'Operational', updatedAt: at },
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

  it('promotes a multi-heading managed block ahead of more than twenty owner headings', () => {
    const ownerSections = Array.from({ length: 25 }, (_, index) => `## Manual section ${index + 1}\nOwner prose ${index + 1}.`).join('\n\n');
    const managed = '<!-- jarvis-managed-vault-map:start -->\n<!-- source-index-sha256:' + 'b'.repeat(64) + ' -->\n## Repositories\nProjects/Jarvis.md\n### Active\nDecisions live here.\n<!-- jarvis-managed-vault-map:end -->';
    const { mapChunk, remainingContent } = splitManagedVaultMapForIndex(`# Vault map\n\n${ownerSections}\n\n## Curated map\n\n${managed}`);

    expect(mapChunk?.heading).toBe('Vault map > Curated map');
    expect(mapChunk?.content).toContain('## Repositories\nProjects/Jarvis.md\n### Active');
    expect(indexedManagedVaultMap([{ path: 'PI/Notes/Vault map.md', heading: mapChunk!.heading, content: mapChunk!.content }]))
      .toContain('Decisions live here.');
    expect(remainingContent).toContain('Owner prose 25.');
    expect(remainingContent).not.toContain('jarvis-managed-vault-map:start');
  });

  it('bounds the indexed managed excerpt while retaining valid marker boundaries', () => {
    const longMap = 'x'.repeat(5_000);
    const { mapChunk } = splitManagedVaultMapForIndex(
      `## Curated map\n<!-- jarvis-managed-vault-map:start -->\n${longMap}\n<!-- jarvis-managed-vault-map:end -->`,
    );
    expect(mapChunk?.content.length).toBeLessThan(2_600);
    expect(parseManagedVaultMap(mapChunk!.content)).toHaveLength(2_400);
  });
});
