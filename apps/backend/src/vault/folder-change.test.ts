import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createMemoryVault, createVaultIndexFake } from '../pi/conformance/groups/notes-vault.testkit.js';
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
  const index = createVaultIndexFake();
  const deleteFiles = vi.spyOn(index, 'deleteFiles');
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
  const rewrite = vi.spyOn(vault, 'rewriteTree');
  const send = (method: 'PATCH' | 'DELETE', payload: unknown) => app.inject({ method, url: '/notes/folders', headers, payload: payload as object });
  const snapshot = () => JSON.stringify([...vault.files]);
  return { vault, deleteFiles, onPreferenceChange, onFolderChange, rewrite, send, snapshot };
}

describe('owner folder rename', () => {
  it('moves every file below the folder in one commit and carries pins, order and the index along', async () => {
    const { vault, send, rewrite, deleteFiles, onPreferenceChange, onFolderChange } = await fixture();
    const response = await send('PATCH', { path: 'Personal/Garden', destination: 'Personal/Allotment', noteCount: 2 });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ path: 'Personal/Allotment', noteCount: 2, fileCount: 4 });
    expect(response.json().commit).toMatch(/^[\da-f]{40}$/u);
    expect(rewrite).toHaveBeenCalledOnce();
    expect([...vault.files.keys()].sort()).toEqual([
      'Personal/Allotment/Beds.md', 'Personal/Allotment/Tools/.gitkeep', 'Personal/Allotment/Tools/Shed.md', 'Personal/Allotment/plan.png',
      'Personal/Kitchen/Menu.md', 'Personal/Other.md',
    ]);
    expect(vault.files.get('Personal/Allotment/plan.png')).toBe('not-really-a-png');
    expect(onPreferenceChange).toHaveBeenCalledWith({
      op: 'renameNotes',
      moves: [
        { from: 'Personal/Garden/Beds.md', to: 'Personal/Allotment/Beds.md' },
        { from: 'Personal/Garden/Tools/Shed.md', to: 'Personal/Allotment/Tools/Shed.md' },
      ],
    });
    expect(onFolderChange).toHaveBeenCalledWith({ op: 'rename', from: 'Personal/Garden', to: 'Personal/Allotment' });
    expect(deleteFiles).toHaveBeenCalledWith(['Personal/Garden/Beds.md', 'Personal/Garden/Tools/Shed.md'], expect.any(AbortSignal));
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
    const response = await send('DELETE', { path: 'Personal/Garden', noteCount: 2 });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ path: 'Personal/Garden', noteCount: 2, fileCount: 4 });
    expect(rewrite).toHaveBeenCalledOnce();
    expect([...vault.files.keys()].sort()).toEqual(['Personal/Kitchen/Menu.md', 'Personal/Other.md']);
    expect(onPreferenceChange).toHaveBeenCalledWith({
      op: 'removeNotes', paths: ['Personal/Garden/Beds.md', 'Personal/Garden/Tools/Shed.md'],
    });
    expect(onFolderChange).toHaveBeenCalledWith({ op: 'remove', path: 'Personal/Garden' });
    expect(deleteFiles).toHaveBeenCalledWith(['Personal/Garden/Beds.md', 'Personal/Garden/Tools/Shed.md'], expect.any(AbortSignal));
  });

  it.each([
    ['a stale note count', { path: 'Personal/Garden', noteCount: 1 }, 409],
    ['a folder that does not exist', { path: 'Personal/Missing', noteCount: 0 }, 404],
    ['the root', { path: '', noteCount: 0 }, 400],
    ['a top-level scope folder', { path: 'Personal', noteCount: 4 }, 400],
    ['a traversing path', { path: 'Personal/../Work', noteCount: 0 }, 400],
    ['a hidden folder', { path: '.git', noteCount: 0 }, 400],
  ])('refuses %s and deletes nothing', async (_name, payload, status) => {
    const { send, snapshot, onPreferenceChange, onFolderChange } = await fixture();
    const before = snapshot();
    expect((await send('DELETE', payload)).statusCode).toBe(status);
    expect(snapshot()).toBe(before);
    expect(onPreferenceChange).not.toHaveBeenCalled();
    expect(onFolderChange).not.toHaveBeenCalled();
  });
});
