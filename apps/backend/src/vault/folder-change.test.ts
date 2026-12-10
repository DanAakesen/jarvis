import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createMemoryVault, createVaultIndexFake } from '../pi/conformance/groups/notes-vault.testkit.js';
import { isWindowsCompatiblePath as mirrorIsWindowsCompatiblePath } from '../../../vault-mirror/src/engine/normalize.js';
import { FolderChangeError, isWindowsCompatiblePath, maxMirrorableFiles, planFolderDelete, planFolderRename } from './folder-change.js';
import type { VaultTreeEntry } from './github-client.js';
import { VaultWriteConflictError } from './github-client.js';
import { createVaultModule } from './index.js';

const config = { ...loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' }), logLevel: 'silent' as const };
const headers = { authorization: `${['Bear', 'er'].join('')} ${['a', 'b', 'c'].join('.')}` };
const signal = new AbortController().signal;
const apps: ReturnType<typeof buildApp>[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function fixture() {
  const vault = createMemoryVault();
  vault.seed('Personal/Garden/Beds.md', '# Beds\n\nRaised beds.');
  vault.seed('Personal/Garden/Tools/Shed.md', '# Shed\n\nSpades.');
  vault.seed('Personal/Garden/Tools/.gitkeep', '');
  vault.seed('Personal/Garden/plan.png', 'not-really-a-png');
  vault.seed('Personal/Kitchen/Menu.md', '# Menu');
  vault.seed('Personal/Other.md', '# Other');
  vault.seed('Personal/Beta/A.md', '# A');
  vault.seed('Personal/Betamax/B.md', '# B');
  // The mirror moves only a small share of the vault in one go, so the vault needs enough notes around the folder.
  for (let number = 0; number < 120; number += 1) vault.seed(`Work/Filler/Note ${number}.md`, `# Filler ${number}`);
  const index = createVaultIndexFake();
  const deleteFiles = vi.spyOn(index, 'deleteFiles');
  const renameLinkTargets = vi.spyOn(index as Required<typeof index>, 'renameLinkTargets');
  const onPreferenceChange = vi.fn(async () => {});
  const onFolderChange = vi.fn(async () => {});
  const module = createVaultModule({
    onPreferenceChange, onFolderChange, client: vault, indexStore: index,
    memoryStore: { getSourceMessage: async () => undefined },
  });
  await module.synchronize(signal);
  const app = buildApp(config, undefined, {
    modules: [module],
    auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' }),
  });
  apps.push(app);
  const realRewrite = vault.rewriteTree.bind(vault);
  const rewrite = vi.spyOn(vault, 'rewriteTree');
  const send = (method: 'PATCH' | 'DELETE', payload: unknown) => app.inject({ method, url: '/notes/folders', headers, payload: payload as object });
  const snapshot = () => JSON.stringify([...vault.files]);
  return { vault, deleteFiles, renameLinkTargets, onPreferenceChange, onFolderChange, rewrite, realRewrite, send, snapshot };
}

describe('owner folder rename', () => {
  it('moves every file below the folder in one commit and carries pins, order, links and the index along', async () => {
    const { vault, send, rewrite, deleteFiles, renameLinkTargets, onPreferenceChange, onFolderChange } = await fixture();
    const response = await send('PATCH', { path: 'Personal/Garden', destination: 'Personal/Allotment', noteCount: 2 });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ path: 'Personal/Allotment', noteCount: 2, fileCount: 4 });
    expect(response.json().commit).toMatch(/^[\da-f]{40}$/u);
    expect(rewrite).toHaveBeenCalledOnce();
    expect([...vault.files.keys()].filter((path) => !path.startsWith('Work/')).sort()).toEqual([
      'Personal/Allotment/Beds.md', 'Personal/Allotment/Tools/.gitkeep', 'Personal/Allotment/Tools/Shed.md', 'Personal/Allotment/plan.png',
      'Personal/Beta/A.md', 'Personal/Betamax/B.md', 'Personal/Kitchen/Menu.md', 'Personal/Other.md',
    ]);
    expect(vault.files.get('Personal/Allotment/plan.png')).toBe('not-really-a-png');
    const moves = [
      { from: 'Personal/Garden/Beds.md', to: 'Personal/Allotment/Beds.md' },
      { from: 'Personal/Garden/Tools/Shed.md', to: 'Personal/Allotment/Tools/Shed.md' },
    ];
    expect(onPreferenceChange).toHaveBeenCalledWith({ op: 'renameNotes', moves });
    expect(renameLinkTargets).toHaveBeenCalledWith(moves, expect.any(AbortSignal));
    expect(onFolderChange).toHaveBeenCalledWith({ op: 'rename', from: 'Personal/Garden', to: 'Personal/Allotment' });
    expect(deleteFiles).toHaveBeenCalledWith(['Personal/Garden/Beds.md', 'Personal/Garden/Tools/Shed.md'], expect.any(AbortSignal));
  });

  it('moves only the named folder, never a sibling that shares its prefix', async () => {
    const { vault, send } = await fixture();
    expect((await send('PATCH', { path: 'Personal/Beta', destination: 'Personal/Gamma', noteCount: 1 })).statusCode).toBe(200);
    expect(vault.files.has('Personal/Gamma/A.md')).toBe(true);
    expect(vault.files.has('Personal/Betamax/B.md')).toBe(true);
    expect([...vault.files.keys()].some((path) => path.startsWith('Personal/Beta/'))).toBe(false);
  });

  it('answers 409 and writes nothing when the vault head moved while the rename was planned', async () => {
    const { send, snapshot, rewrite, realRewrite, onPreferenceChange, onFolderChange } = await fixture();
    const before = snapshot();
    rewrite.mockImplementationOnce((plan, message, abort) => realRewrite((entries) => {
      plan(entries);
      throw new VaultWriteConflictError();
    }, message, abort));
    expect((await send('PATCH', { path: 'Personal/Garden', destination: 'Personal/Allotment', noteCount: 2 })).statusCode).toBe(409);
    expect(snapshot()).toBe(before);
    expect(onPreferenceChange).not.toHaveBeenCalled();
    expect(onFolderChange).not.toHaveBeenCalled();
  });

  it('finishes the follow-up on a retry when the commit landed but its answer was lost', async () => {
    const { vault, send, rewrite, realRewrite, onPreferenceChange, onFolderChange, snapshot } = await fixture();
    rewrite.mockImplementationOnce(async (plan, message, abort) => {
      await realRewrite(plan, message, abort);
      throw new Error('connection lost');
    });
    const body = { path: 'Personal/Garden', destination: 'Personal/Allotment', noteCount: 2 };
    expect((await send('PATCH', body)).statusCode).toBe(503);
    expect(onPreferenceChange).not.toHaveBeenCalled();
    const committed = snapshot();
    const retry = await send('PATCH', body);
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ path: 'Personal/Allotment', noteCount: 2, fileCount: 4 });
    expect(snapshot()).toBe(committed);
    expect(vault.files.has('Personal/Allotment/Beds.md')).toBe(true);
    expect(onPreferenceChange).toHaveBeenCalledWith({
      op: 'renameNotes',
      moves: [
        { from: 'Personal/Garden/Beds.md', to: 'Personal/Allotment/Beds.md' },
        { from: 'Personal/Garden/Tools/Shed.md', to: 'Personal/Allotment/Tools/Shed.md' },
      ],
    });
    expect(onFolderChange).toHaveBeenCalledWith({ op: 'rename', from: 'Personal/Garden', to: 'Personal/Allotment' });
  });

  it.each([
    ['an existing folder', { path: 'Personal/Garden', destination: 'Personal/Kitchen', noteCount: 2 }, 422],
    ['an existing folder in other capital letters', { path: 'Personal/Garden', destination: 'Personal/kitchen', noteCount: 2 }, 422],
    ['an existing file', { path: 'Personal/Garden', destination: 'Personal/Other.md', noteCount: 2 }, 422],
    ['a parent that is a file', { path: 'Personal/Garden', destination: 'Personal/Other.md/Garden', noteCount: 2 }, 422],
    ['only a case change', { path: 'Personal/Garden', destination: 'Personal/garden', noteCount: 2 }, 422],
    ['a folder that does not exist', { path: 'Personal/Missing', destination: 'Personal/Elsewhere', noteCount: 0 }, 404],
    ['a stale note count', { path: 'Personal/Garden', destination: 'Personal/Allotment', noteCount: 3 }, 409],
    ['a move into itself', { path: 'Personal/Garden', destination: 'Personal/Garden/Inner', noteCount: 2 }, 400],
    ['the root', { path: '', destination: 'Personal/Allotment', noteCount: 0 }, 400],
    ['a top-level scope folder', { path: 'Personal', destination: 'Private', noteCount: 4 }, 400],
    ['a traversing destination', { path: 'Personal/Garden', destination: 'Personal/../Escape', noteCount: 2 }, 400],
    ['a hidden destination', { path: 'Personal/Garden', destination: 'Personal/.hidden', noteCount: 2 }, 400],
    ['a tool folder destination', { path: 'Personal/Garden', destination: '.obsidian/Garden', noteCount: 2 }, 400],
    ['an absolute destination', { path: 'Personal/Garden', destination: '/Garden', noteCount: 2 }, 400],
    ['a backslash destination', { path: 'Personal/Garden', destination: 'Personal\\Garden2', noteCount: 2 }, 400],
    ['the same path', { path: 'Personal/Garden', destination: 'Personal/Garden', noteCount: 2 }, 400],
    ['a destination with a character Windows rejects', { path: 'Personal/Garden', destination: 'Personal/Ga:rden', noteCount: 2 }, 422],
    ['a destination ending in a dot', { path: 'Personal/Garden', destination: 'Personal/Garden.', noteCount: 2 }, 422],
    ['a reserved Windows name', { path: 'Personal/Garden', destination: 'Personal/CON', noteCount: 2 }, 422],
    ['another top-level folder', { path: 'Personal/Garden', destination: 'Work/Garden', noteCount: 2 }, 422],
    ['a destination in Inbox', { path: 'Personal/Garden', destination: 'Inbox/Sub', noteCount: 2 }, 400],
    ['a destination in PI in other capital letters', { path: 'Personal/Garden', destination: 'pi/Notes/Sub', noteCount: 2 }, 400],
    ['a source in PI', { path: 'PI/Notes/sub', destination: 'PI/Notes/other', noteCount: 0 }, 400],
  ])('refuses %s and writes nothing', async (_name, payload, status) => {
    const { send, snapshot, onPreferenceChange, onFolderChange } = await fixture();
    const before = snapshot();
    expect((await send('PATCH', payload)).statusCode).toBe(status);
    expect(snapshot()).toBe(before);
    expect(onPreferenceChange).not.toHaveBeenCalled();
    expect(onFolderChange).not.toHaveBeenCalled();
  });
});

describe('owner folder deletion', () => {
  it('deletes every file below the folder in one commit and forgets what pointed into it', async () => {
    const { vault, send, rewrite, deleteFiles, onPreferenceChange, onFolderChange } = await fixture();
    const response = await send('DELETE', { path: 'Personal/Garden', noteCount: 2, fileCount: 4 });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ path: 'Personal/Garden', noteCount: 2, fileCount: 4 });
    expect(rewrite).toHaveBeenCalledOnce();
    expect([...vault.files.keys()].filter((path) => !path.startsWith('Work/')).sort())
      .toEqual(['Personal/Beta/A.md', 'Personal/Betamax/B.md', 'Personal/Kitchen/Menu.md', 'Personal/Other.md']);
    expect(onPreferenceChange).toHaveBeenCalledWith({
      op: 'removeNotes', paths: ['Personal/Garden/Beds.md', 'Personal/Garden/Tools/Shed.md'],
    });
    expect(onFolderChange).toHaveBeenCalledWith({ op: 'remove', path: 'Personal/Garden' });
    expect(deleteFiles).toHaveBeenCalledWith(['Personal/Garden/Beds.md', 'Personal/Garden/Tools/Shed.md'], expect.any(AbortSignal));
  });

  it('deletes only the named folder, never a sibling that shares its prefix', async () => {
    const { vault, send } = await fixture();
    expect((await send('DELETE', { path: 'Personal/Beta', noteCount: 1, fileCount: 1 })).statusCode).toBe(200);
    expect(vault.files.has('Personal/Beta/A.md')).toBe(false);
    expect(vault.files.has('Personal/Betamax/B.md')).toBe(true);
  });

  it('cleans up what still points into a folder that a lost answer already deleted', async () => {
    const { send, onPreferenceChange, onFolderChange } = await fixture();
    const missing = await send('DELETE', { path: 'Personal/Missing', noteCount: 0, fileCount: 1 });
    expect(missing.statusCode).toBe(404);
    expect(onPreferenceChange).toHaveBeenCalledWith({ op: 'removeUnder', folder: 'Personal/Missing' });
    expect(onFolderChange).toHaveBeenCalledWith({ op: 'remove', path: 'Personal/Missing' });
  });

  it.each([
    ['a stale note count', { path: 'Personal/Garden', noteCount: 1, fileCount: 4 }, 409],
    ['a stale file count', { path: 'Personal/Garden', noteCount: 2, fileCount: 3 }, 409],
    ['the root', { path: '', noteCount: 0, fileCount: 1 }, 400],
    ['a top-level scope folder', { path: 'Personal', noteCount: 4, fileCount: 9 }, 400],
    ['a traversing path', { path: 'Personal/../Work', noteCount: 0, fileCount: 1 }, 400],
    ['a hidden folder', { path: '.git', noteCount: 0, fileCount: 1 }, 400],
    ['a folder below PI', { path: 'PI/Notes/sub', noteCount: 0, fileCount: 1 }, 400],
    ['a folder below Inbox in other capital letters', { path: 'inbox/Sub', noteCount: 0, fileCount: 1 }, 400],
  ])('refuses %s and deletes nothing', async (_name, payload, status) => {
    const { send, snapshot, onPreferenceChange, onFolderChange } = await fixture();
    const before = snapshot();
    expect((await send('DELETE', payload)).statusCode).toBe(status);
    expect(snapshot()).toBe(before);
    expect(onPreferenceChange).not.toHaveBeenCalled();
    expect(onFolderChange).not.toHaveBeenCalled();
  });
});

describe('mirror-safe size', () => {
  const rules = { isNote: (path: string) => path.endsWith('.md'), visibleSegment: (segment: string) => !segment.startsWith('.') };
  const tree = (folderNotes: number, otherNotes: number): VaultTreeEntry[] => [
    ...Array.from({ length: folderNotes }, (_, number) => `Work/Big/Note ${number}.md`),
    'Work/Big/image.png',
    ...Array.from({ length: otherNotes }, (_, number) => `Work/Rest/Note ${number}.md`),
  ].map((path) => ({ path, type: 'blob', mode: '100644', sha: 'a'.repeat(40) }));

  it('refuses more than the file limit, however large the vault is', () => {
    const entries = tree(maxMirrorableFiles + 1, 2_000);
    expect(() => planFolderDelete(entries, 'Work/Big', maxMirrorableFiles + 1, maxMirrorableFiles + 2, rules)).toThrow(/too large .* 26 synced notes and the limit is 25/u);
    expect(() => planFolderRename(entries, 'Work/Big', 'Work/Huge', maxMirrorableFiles + 1, rules)).toThrow(FolderChangeError);
    expect(planFolderDelete(tree(maxMirrorableFiles, 2_000), 'Work/Big', maxMirrorableFiles, maxMirrorableFiles + 1, rules).changes).toHaveLength(maxMirrorableFiles + 1);
  });

  it('refuses more than 5% of the notes in the vault', () => {
    const entries = tree(10, 90);
    expect(() => planFolderDelete(entries, 'Work/Big', 10, 11, rules)).toThrow(/limit is 5 .*5% of the 100 notes/u);
    expect(() => planFolderRename(entries, 'Work/Big', 'Work/Huge', 10, rules)).toThrow(FolderChangeError);
    expect(planFolderDelete(tree(5, 95), 'Work/Big', 5, 6, rules).changes).toHaveLength(6);
  });
});

describe('Windows-compatible names', () => {
  it('follows the mirror rule', () => {
    const names = [
      'Work/Ok', 'Work/Ga:rden', 'Work/a<b', 'Work/a"b', 'Work/a|b', 'Work/a?b', 'Work/a*b', 'Work/trail.', 'Work/trail ', 'Work/CON', 'Work/con.txt',
      'Work/aux', 'Work/NUL.x', 'Work/COM1', 'Work/lpt9.md', 'Work/COM¹', 'Work/conin$', 'Work/Console', 'Work/a\u0001b', 'Work/a\u007fb', 'Work/ünï/cödé', 'Work/.hidden',
    ];
    for (const name of names) expect(isWindowsCompatiblePath(name), name).toBe(mirrorIsWindowsCompatiblePath(name));
  });
});
