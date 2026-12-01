import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import {
  applyNotesPreferences, createNotesPreferencesModule, emptyNotesPreferences, publicNotesPreferences,
  type NotesPreferenceBatch, type NotesPreferencesStore,
} from './notes-preferences.js';

const a = '00000000-0000-4000-8000-000000000001';
const b = '00000000-0000-4000-8000-000000000002';
const config = loadConfig({});
const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.close())); });
function fixture(owner = config.auth.ownerObjectId) {
  const state = emptyNotesPreferences();
  const store: NotesPreferencesStore = {
    read: async () => publicNotesPreferences(state),
    apply: async (_owner, change) => {
      applyNotesPreferences(state, change);
      return { ...publicNotesPreferences(state), appliedSequence: state.cursors[change.clientId]! };
    },
  };
  const app = buildApp(config, undefined, { modules: [createNotesPreferencesModule(store)],
    auth: async () => ({ objectId: owner, tenantId: config.auth.tenantId, displayName: 'Owner' }) });
  apps.push(app);
  const headers = { authorization: 'Bearer a.b.c' };
  const url = '/notes/preferences';
  return {
    get: (etag?: string) => app.inject({ method: 'GET', url, headers: { ...headers, ...(etag ? { 'if-none-match': etag } : {}) } }),
    patch: (clientId: string, sequence: number, operations: object[]) =>
      app.inject({ method: 'PATCH', url, headers, payload: { clientId, sequence, operations } }),
  };
}
describe('owner Notes preferences', () => {
  it('merges legacy data behind current pins, keeps removals, and never executes a retry twice', async () => {
    const { get, patch } = fixture();
    const first = await get();
    expect(first.json()).toEqual({ pinnedNotePaths: [], pinnedTaskIds: [], recentVisits: [], noteSort: 'updated', taskSort: 'due' });
    expect((await get(String(first.headers.etag))).statusCode).toBe(304);
    const one = await patch(a, 1, [{ op: 'pinNote', path: 'Work/A.md' }, { op: 'unpinNote', path: 'Work/Old.md' },
      { op: 'removeNote', path: 'Removed.md' }, { op: 'taskSort', value: 'priority' }]);
    expect(one.json()).toMatchObject({ appliedSequence: 1, taskSort: 'priority' });
    const importData = { op: 'initialize', pinnedNotePaths: ['Work/B.md', 'Work/Old.md'], pinnedTaskIds: ['Work/B.md#b4', 'Removed.md#r'],
      recentVisits: [{ path: 'Removed.md', openedAt: '2026-01-03T00:00:00Z' }], taskSort: 'due', noteSort: 'title' };
    const installed = await patch(b, 1, [importData]);
    expect(installed.json()).toMatchObject({ pinnedNotePaths: ['Work/A.md', 'Work/B.md'], pinnedTaskIds: ['Work/B.md#b4'],
      recentVisits: [], noteSort: 'title', taskSort: 'priority' });
    await patch(a, 2, [{ op: 'pinNote', path: 'New.md' }]);
    await patch(b, 2, [{ op: 'orderNotes', paths: ['Work/B.md', 'Work/A.md'] }]);
    const replay = await patch(b, 1, [importData]);
    expect(replay.json()).toMatchObject({ appliedSequence: 2, pinnedNotePaths: ['New.md', 'Work/B.md', 'Work/A.md'] });
    const gap = await patch(a, 4, [{ op: 'noteSort', value: 'manual' }]);
    expect(gap.statusCode).toBe(409);
    expect(gap.json()).toMatchObject({ expectedSequence: 3 });
    expect((await get(String(first.headers.etag))).json().noteSort).toBe('title');
  });

  it('reconciles visits by actual opening time, renames notes and tasks, and caps the history at 50', () => {
    const state = emptyNotesPreferences();
    const operations: NotesPreferenceBatch['operations'] = [
      { op: 'pinNote', path: 'A.md' }, { op: 'pinTask', id: 'A.md#v1' }, { op: 'pinTask', id: 'B.md#v2' },
      { op: 'orderTasks', ids: ['A.md#v1', 'B.md#v2'] }, { op: 'replaceTask', from: 'A.md#v1', to: 'A.md#v3' },
      ...Array.from({ length: 60 }, (_, i) => ({ op: 'visit' as const, path: `N${i}.md`, openedAt: new Date(i * 1_000).toISOString() })),
      { op: 'visit', path: 'A.md', openedAt: '2026-01-02T00:00:00Z' }, { op: 'visit', path: 'A.md', openedAt: '2026-01-01T00:00:00Z' },
      { op: 'renameNote', from: 'A.md', to: 'C.md' },
    ];
    applyNotesPreferences(state, { clientId: a, sequence: 1, operations });
    expect(state.recentVisits).toHaveLength(50);
    expect(state.recentVisits[0]).toEqual({ path: 'C.md', openedAt: '2026-01-02T00:00:00.000Z' });
    expect(state.pinnedNotePaths).toEqual(['C.md']);
    expect(state.pinnedTaskIds).toEqual(['C.md#v3', 'B.md#v2']);
    applyNotesPreferences(state, { clientId: a, sequence: 2, operations: [{ op: 'removeNote', path: 'C.md' }] });
    expect(state.pinnedTaskIds).toEqual(['B.md#v2']);
    expect(state.recentVisits.some(v => v.path === 'C.md')).toBe(false);
  });

  it('rejects invalid batches atomically and restricts reads and writes to the owner', async () => {
    const own = fixture();
    const invalid = await own.patch(a, 1, [{ op: 'pinNote', path: 'Good.md' }, { op: 'pinNote', path: '../Unsafe.md' }]);
    expect(invalid.statusCode).toBe(400);
    expect((await own.get()).json().pinnedNotePaths).toEqual([]);
    const other = fixture('not-owner');
    expect((await other.get()).statusCode).toBe(403);
    expect((await other.patch(a, 1, [{ op: 'pinNote', path: 'A.md' }])).statusCode).toBe(403);
  });
});
