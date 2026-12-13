import { describe, expect, it, vi } from 'vitest';
import type { VaultIndexStore } from '../database/memory-store.js';
import { blobSha } from '../inbox/note.js';
import { createMemoryProactiveStore } from '../proactive/store.js';
import { readVaultTasks } from '../proactive/todo-discovery.js';
import { createWatchTaskCapture } from './watch-task-capture.js';
import { taskLineVersion } from '../proactive/todo-file.js';
import { createMemoryProactiveTodoReceiptStore } from '../proactive/todo-store.js';
import { createProactiveTodoWriter } from '../proactive/todo-writer.js';
import type { FindingsStoredContext } from '../proactive/types.js';
import { VaultWriteConflictError, type VaultMoveOptions } from './github-client.js';
import { createVaultModule, taskWriteHelpers, type VaultIndexChange, type VaultLogFields } from './index.js';
import { applyPreferenceOperations, emptyNotesPreferences } from './notes-preferences.js';
import { VAULT_TASK_LIST_PATHS, LEGACY_VAULT_TASK_LIST_PATHS } from './task-paths.js';
import { createTaskWriter } from './task-writes.js';

const signal = new AbortController().signal;

function memoryVault(initial: Record<string, string>) {
  const files = new Map(Object.entries(initial));
  const shaOf = (path: string) => {
    const content = files.get(path);
    return content === undefined ? undefined : blobSha(content);
  };
  return {
    files,
    tree: vi.fn(async () => [...files.entries()].map(([path, content]) => ({
      path, sha: blobSha(content), size: Buffer.byteLength(content),
    }))),
    read: vi.fn(async (path: string) => files.has(path) ? { path, sha: shaOf(path)!, content: files.get(path)! } : null),
    write: vi.fn(async (path: string, content: string) => { files.set(path, content); return 'c'.repeat(40); }),
    move: vi.fn(async (
      from: string,
      to: string,
      content: string,
      expectedSha: string,
      _message: string,
      _signal: AbortSignal,
      moveOptions?: VaultMoveOptions,
    ) => {
      const expectedTargetSha = moveOptions?.expectedTargetSha;
      const targetOk = expectedTargetSha === undefined ? !files.has(to) : shaOf(to) === expectedTargetSha.toLowerCase();
      if (shaOf(from) !== expectedSha.toLowerCase() || !targetOk) throw new VaultWriteConflictError();
      const next = moveOptions?.reuseSourceBlob ? files.get(from)! : content;
      files.delete(from);
      files.set(to, next);
      return 'd'.repeat(40);
    }),
  };
}

function indexStoreFake() {
  const rows = new Map<string, string>();
  const store = {
    files: vi.fn(async () => [...rows.entries()].map(([path, blobShaValue]) => ({ path, blobSha: blobShaValue }))),
    replaceFile: vi.fn(async (path: string, blobShaValue: string) => { rows.set(path, blobShaValue); }),
    deleteFiles: vi.fn(async (paths: readonly string[]) => { for (const path of paths) rows.delete(path); }),
    supportsVectorSearch: () => false,
  };
  return store as unknown as VaultIndexStore & typeof store;
}

describe('vault paths', () => {
  it('creates tasks in Personal tasks and Work tasks notes', async () => {
    const vault = memoryVault({ [VAULT_TASK_LIST_PATHS.personal]: '# Personal tasks\n\n- [ ] one\n' });
    const writer = createTaskWriter({ ...taskWriteHelpers, client: vault as never, onWrite: () => {}, log: () => {} });
    expect((await writer.create({ text: 'Buy milk' }, signal)).path).toBe(VAULT_TASK_LIST_PATHS.personal);
    expect((await writer.create({ text: 'Plan sprint', scope: 'work' }, signal)).path).toBe(VAULT_TASK_LIST_PATHS.work);
    expect(vault.files.get(VAULT_TASK_LIST_PATHS.work)).toBe('# Work tasks\n\n- [ ] Plan sprint\n');
    expect([...vault.files.keys()].sort()).toEqual([VAULT_TASK_LIST_PATHS.personal, VAULT_TASK_LIST_PATHS.work]);
  });

  it('adds proactive todos to the existing Personal tasks note', async () => {
    const vault = memoryVault({ [VAULT_TASK_LIST_PATHS.personal]: '# Personal tasks\n\n- [ ] one\n' });
    const writer = createProactiveTodoWriter({
      vault: vault as never, store: createMemoryProactiveStore(), receipts: createMemoryProactiveTodoReceiptStore(),
    });
    await writer({
      runId: 'run-1', trigger: 'manual', now: new Date('2026-11-15T12:00:00Z'), signal,
      findings: [{
        itemId: 'item-1', dedupeKey: 'key-1', evidenceRefs: ['f1'], category: 'prep', suggestionScope: 'personal',
        urgency: 'soon', dueAt: null, dueHasTime: false, highPriority: false, suggestedTodo: 'Pack the gym bag',
      }],
      facts: [{ ref: 'f1', identity: 'fact-1', taskScope: 'personal', source: 'calendar', kind: 'event', text: 'Gym session' }],
      sources: [],
    } as unknown as FindingsStoredContext);
    expect(vault.write.mock.calls[0]![0]).toBe(VAULT_TASK_LIST_PATHS.personal);
    expect(vault.files.get(VAULT_TASK_LIST_PATHS.personal)).toContain('(proactive) Pack the gym bag');
  });

  it('returns a saved Watch task after a lost reply even when the owner has since ticked it', async () => {
    const submissionId = '00000000-0000-4000-8000-000000000001';
    const client = memoryVault({ [VAULT_TASK_LIST_PATHS.personal]: '- [x] Modified 🆔 ' + submissionId + '\n' });
    const writer = createTaskWriter({ ...taskWriteHelpers, client, log: vi.fn(), onWrite: vi.fn() });
    const complete = vi.fn();
    const capture = createWatchTaskCapture({ writer, shouldRedact: () => false,
      store: { get: async () => null, reserve: async (_owner, _id, value) => value, complete } });
    await expect(capture('owner', { submissionId, submittedAt: '2026-11-20T10:00:00Z', timeZone: 'UTC', mode: 'manual',
      fields: { text: 'Original' } }, signal)).resolves.toMatchObject({ done: true, text: 'Modified', commit: null });
    expect(complete).toHaveBeenCalledOnce();
    expect(client.write).not.toHaveBeenCalled();
  });

  it('renames legacy Task inbox notes once on sync, preserves content, and migrates path-keyed state', async () => {
    const dentistLine = '- [ ] Call the dentist 📅 2026-11-20 🆔 abc123';
    const personalBody = `# Task inbox\n\n${dentistLine}\n`;
    const workBody = '# Task inbox\n\n- [ ] Prep Q4 deck ⏫\n';
    const version = taskLineVersion(dentistLine);
    const vault = memoryVault({
      [LEGACY_VAULT_TASK_LIST_PATHS.personal]: personalBody,
      [LEGACY_VAULT_TASK_LIST_PATHS.work]: workBody,
    });
    const indexStore = indexStoreFake();
    await indexStore.replaceFile(LEGACY_VAULT_TASK_LIST_PATHS.personal, blobSha(personalBody));
    await indexStore.replaceFile(LEGACY_VAULT_TASK_LIST_PATHS.work, blobSha(workBody));

    const prefs = {
      ...emptyNotesPreferences(),
      pinnedNotePaths: [LEGACY_VAULT_TASK_LIST_PATHS.personal],
      pinnedTaskIds: [`${LEGACY_VAULT_TASK_LIST_PATHS.personal}#${version}`],
      recentVisits: [{ path: LEGACY_VAULT_TASK_LIST_PATHS.personal, openedAt: '2026-11-14T10:00:00.000Z' }],
    };
    const proactiveStore = createMemoryProactiveStore();
    await proactiveStore.items.upsertFinding({
      dedupeKey: 'rem-1', title: 'Call the dentist', body: 'Due soon.', category: 'deadline', urgency: 'soon',
      dueAt: '2026-11-20T09:00:00Z', runId: 'run-1',
      evidence: [{ source: 'todos', title: 'Call the dentist', snippet: 'Due soon.', task: { path: LEGACY_VAULT_TASK_LIST_PATHS.personal, version, text: 'Call the dentist' } }],
    });
    const indexChanges: VaultIndexChange[] = [];

    const module = createVaultModule({
      client: vault as never,
      indexStore,
      memoryStore: { getSourceMessage: vi.fn() },
      onPreferenceChange: async operation => { applyPreferenceOperations(prefs, [operation]); },
      onTaskListRenamed: async moves => { await proactiveStore.items.renameEvidenceTaskPaths?.(moves); },
      onIndexChange: async change => { indexChanges.push(change); },
    });

    await module.synchronize(signal);

    expect(vault.move).toHaveBeenCalledTimes(2);
    expect(vault.move.mock.calls.every(call => call[6]?.reuseSourceBlob === true)).toBe(true);
    expect(vault.files.has(LEGACY_VAULT_TASK_LIST_PATHS.personal)).toBe(false);
    expect(vault.files.has(LEGACY_VAULT_TASK_LIST_PATHS.work)).toBe(false);
    expect(vault.files.get(VAULT_TASK_LIST_PATHS.personal)).toBe(personalBody);
    expect(vault.files.get(VAULT_TASK_LIST_PATHS.work)).toBe(workBody);
    expect(indexChanges.length).toBeGreaterThan(0);
    expect(indexChanges.every(change => change.jarvisMade)).toBe(true);
    expect(prefs.pinnedNotePaths).toEqual([VAULT_TASK_LIST_PATHS.personal]);
    expect(prefs.pinnedTaskIds).toEqual([`${VAULT_TASK_LIST_PATHS.personal}#${version}`]);
    expect(prefs.recentVisits).toEqual([{ path: VAULT_TASK_LIST_PATHS.personal, openedAt: '2026-11-14T10:00:00.000Z' }]);
    const [item] = await proactiveStore.items.list('all', 5, new Date('2026-11-15T09:00:00Z'));
    expect(item?.evidence[0]?.task).toEqual({ path: VAULT_TASK_LIST_PATHS.personal, version, text: 'Call the dentist' });

    // A second sync is a no-op for the rename.
    await module.synchronize(signal);
    expect(vault.move).toHaveBeenCalledTimes(2);
    expect(vault.files.get(VAULT_TASK_LIST_PATHS.personal)).toBe(personalBody);
  });

  it('merges a legacy Task inbox note into an existing Personal tasks note without overwriting or duplicating tasks', async () => {
    const sharedLine = '- [ ] Pay rent 📅 2026-11-20';
    const targetOnlyLine = '- [ ] Book flights';
    const vault = memoryVault({
      [LEGACY_VAULT_TASK_LIST_PATHS.personal]: `# Inbox\n\n${sharedLine}\nKeep receipt in folder.\n`,
      [VAULT_TASK_LIST_PATHS.personal]: `# Personal tasks\n\n${targetOnlyLine}\n${sharedLine}\n`,
    });
    const module = createVaultModule({
      client: vault as never,
      indexStore: indexStoreFake(),
      memoryStore: { getSourceMessage: vi.fn() },
    });

    await module.synchronize(signal);

    expect(vault.move).toHaveBeenCalledTimes(1);
    expect(vault.files.has(LEGACY_VAULT_TASK_LIST_PATHS.personal)).toBe(false);
    const merged = vault.files.get(VAULT_TASK_LIST_PATHS.personal)!;
    expect(merged.startsWith('# Personal tasks\n')).toBe(true);
    expect(merged).not.toContain('# Inbox');
    expect(merged).toContain(targetOnlyLine);
    expect(merged).toContain('Keep receipt in folder.');
    expect(merged.match(/Pay rent/gu)).toHaveLength(1);
  });

  it('leaves both notes untouched and logs once when the same stable id differs between legacy and target notes', async () => {
    const legacyBody = '# Task inbox\n\n- [x] Water balcony plants 🆔 t100 ✅ 2026-12-12\n';
    const targetBody = '# Personal tasks\n\n- [ ] Water balcony plants 🆔 t100\n';
    const vault = memoryVault({
      [LEGACY_VAULT_TASK_LIST_PATHS.personal]: legacyBody,
      [VAULT_TASK_LIST_PATHS.personal]: targetBody,
    });
    const logs: Array<{ event: string; fields: VaultLogFields }> = [];
    const notice = vi.fn(async () => {});
    const module = createVaultModule({
      client: vault as never,
      indexStore: indexStoreFake(),
      memoryStore: { getSourceMessage: vi.fn() },
      onTaskListConflict: notice,
      log: (event, fields) => { logs.push({ event, fields }); },
    });

    await module.synchronize(signal);
    const readsAfterFirstSync = vault.read.mock.calls.length;
    await module.synchronize(signal);

    expect(vault.move).not.toHaveBeenCalled();
    expect(vault.write).not.toHaveBeenCalled();
    expect(vault.read).toHaveBeenCalledTimes(readsAfterFirstSync);
    expect(vault.files.get(LEGACY_VAULT_TASK_LIST_PATHS.personal)).toBe(legacyBody);
    expect(vault.files.get(VAULT_TASK_LIST_PATHS.personal)).toBe(targetBody);
    const writeLogs = logs.filter(({ event }) => event === 'vault.write');
    expect(notice).toHaveBeenCalledOnce();
    expect(notice).toHaveBeenCalledWith(LEGACY_VAULT_TASK_LIST_PATHS.personal, VAULT_TASK_LIST_PATHS.personal, signal);
    expect(writeLogs).toEqual([{ event: 'vault.write', fields: { outcome: 'refused', folder: 'Personal', reason: 'unmatched_legacy_task' } }]);
  });

  it('bounds a failed legacy notice independently of the rename and changing current note', async () => {
    const vault = memoryVault({ [LEGACY_VAULT_TASK_LIST_PATHS.personal]: '- [ ] Old', [VAULT_TASK_LIST_PATHS.personal]: '# Current' });
    const notice = vi.fn(async () => { throw new Error('Offline'); });
    const reasons: unknown[] = [];
    const module = createVaultModule({
      client: vault as never, indexStore: indexStoreFake(), memoryStore: { getSourceMessage: vi.fn() },
      onTaskListConflict: notice, log: (_, fields) => { if (fields.outcome === 'error') reasons.push(fields.reason); },
    });
    for (let i = 0; i < 5; i++) {
      vault.files.set(VAULT_TASK_LIST_PATHS.personal, '# Current ' + i);
      await module.synchronize(signal);
    }
    expect(notice).toHaveBeenCalledTimes(3);
    expect(reasons).toEqual(Array(3).fill('notice_failed'));
    expect(vault.move).not.toHaveBeenCalled();
  });

  it('keeps stale and reparented lines in their old note, outside tasks and wake reads', async () => {
    const legacy = '# Inbox\n- [ ] Checked\n- [ ] Deleted\n- [ ] Parent\n  - [ ] Child\n';
    const current = '# Personal tasks\n- [x] Checked\n- [ ] Parent\n- [ ] Other\n';
    const vault = memoryVault({
      [LEGACY_VAULT_TASK_LIST_PATHS.personal]: legacy,
      [VAULT_TASK_LIST_PATHS.personal]: current,
    });
    const module = createVaultModule({ client: vault as never, indexStore: indexStoreFake(), memoryStore: { getSourceMessage: vi.fn() } });
    await module.synchronize(signal);
    expect(vault.move).not.toHaveBeenCalled();
    expect(vault.files.get(LEGACY_VAULT_TASK_LIST_PATHS.personal)).toBe(legacy);
    expect(vault.files.get(VAULT_TASK_LIST_PATHS.personal)).toBe(current);
    for (const all of [false, true]) {
      const tasks = await readVaultTasks(vault, signal, all);
      expect(tasks.filter(task => !task.done).map(task => task.text)).toEqual(['Parent', 'Other']);
    }
  });
});
