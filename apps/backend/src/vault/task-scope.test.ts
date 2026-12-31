import type { FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { ToolRefusal } from '../core/tool-registry.js';
import { createMemoryVault, createVaultIndexFake } from '../pi/conformance/groups/notes-vault.testkit.js';
import { defaultProactiveSettings } from '../proactive/store.js';
import { createTodosSource } from '../proactive/sources/todos.js';
import { readVaultTasks } from '../proactive/todo-discovery.js';
import { VaultWriteConflictError } from './github-client.js';
import { createVaultModule } from './index.js';
import { applyPreferenceOperations, emptyNotesPreferences, type VaultPreferenceChange } from './notes-preferences.js';
import { encodeTaskMetadata } from './task-metadata.js';

const config = { ...loadConfig({}), logLevel: 'silent' as const };
const headers = { authorization: ['Bearer', 'header.owner.signature'].join(' ') };

function fixture(path: string, content: string, options: { now?: () => Date; objectId?: string } = {}) {
  const vault = createMemoryVault();
  vault.seed(path, content);
  const preferences = emptyNotesPreferences();
  const onPreferenceChange = vi.fn(async (change: VaultPreferenceChange) => { applyPreferenceOperations(preferences, [change]); });
  const ownerMessage = { id: '101', sessionId: '7', role: 'dan' as const, text: 'Complete that task.', model: null, at: new Date('2026-05-05T08:00:00Z') };
  const vaultModule = createVaultModule({
    onPreferenceChange,
    client: vault,
    indexStore: createVaultIndexFake(),
    memoryStore: { getSourceMessage: vi.fn(async () => ownerMessage) },
    ...(options.now ? { now: options.now } : {}),
  });
  const app = buildApp(config, undefined, {
    modules: [vaultModule],
    auth: async () => ({ objectId: options.objectId ?? config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Fixture owner' }),
  });
  const list = async () => {
    const response = await app.inject({ url: '/vault/tasks?state=all', headers });
    expect(response.statusCode).toBe(200);
    return response.json().items;
  };
  const edit = (task: { line: number; text: string; version: string }, fields: Record<string, unknown>) =>
    app.inject({ url: '/vault/tasks', method: 'PUT', headers, payload: {
      path, line: task.line, text: task.text, newText: task.text, version: task.version, ...fields,
    } });
  const completeRoute = (task: { line: number; text: string; version: string }, done: boolean) =>
    app.inject({ url: '/vault/tasks', method: 'PATCH', headers, payload: {
      path, line: task.line, text: task.text, version: task.version, done,
    } });
  const completeTool = (task: { line: number; text: string; version: string }, done: boolean) => {
    const tool = vaultModule.tools.find((candidate) => candidate.name === 'vault_task_complete')!;
    const request = {
      headers: { 'x-jarvis-message-id': ownerMessage.id },
      principal: { objectId: config.auth.ownerObjectId },
      agentPrincipal: { objectId: 'pi' },
      jarvisPi: 'turn',
      server: {
        ownerObjectId: config.auth.ownerObjectId,
        conversationStore: { getSession: async () => ({ id: ownerMessage.sessionId, channel: 'chat' }) },
      },
      log: { error() {} },
      jarvisConversationMessage: ownerMessage,
    } as unknown as FastifyRequest;
    return tool.execute({ path, line: task.line, text: task.text, version: task.version, done }, request, AbortSignal.timeout(5_000));
  };
  return { app, vault, vaultModule, list, edit, completeRoute, completeTool, onPreferenceChange, preferences };
}

describe('task reads after a write', () => {
  const path = 'Personal/Check.md';

  it.each(['edit', 'complete', 'create'] as const)('never hands a scan begun before a task %s to a later reader', async operation => {
    const { app, vault, list, edit, completeRoute, preferences } = fixture(path, '# Example\n- [ ] Read book\n');
    let release = () => {};
    try {
      const [task] = await list();
      preferences.pinnedTaskIds = [path + '#' + task.version];
      vault.seed(path, '# Changed heading\n- [ ] Read book\n'); // The next list has to read the note again.
      const read = vault.read;
      const held = new Promise<void>(resolve => { release = resolve; });
      let captured = () => {};
      const oldContentRead = new Promise<void>(resolve => { captured = resolve; });
      vi.spyOn(vault, 'read').mockImplementationOnce(async (...args) => {
        const file = await read(...args);
        captured();
        await held;
        return file;
      });
      const older = list();
      await oldContentRead;

      const write = operation === 'edit' ? await edit(task, { newText: 'Read another book' })
        : operation === 'complete' ? await completeRoute(task, true)
          : await app.inject({ url: '/vault/tasks', method: 'POST', headers, payload: { text: 'Read another book' } });
      expect(write.statusCode).toBe(200);

      const newer = list();
      // Its own scan finishes while the older one is still held; a joined scan cannot.
      await Promise.race([newer, new Promise(resolve => setTimeout(resolve, 500))]);
      release();
      const items = await newer;
      expect(items).toEqual(expect.arrayContaining([expect.objectContaining(
        operation === 'complete' ? { text: 'Read book', done: true } : { text: 'Read another book', done: false })]));
      expect(items).toHaveLength(operation === 'create' ? 2 : 1);
      if (operation === 'edit') expect(preferences.pinnedTaskIds).toEqual([path + '#' + items[0].version]);

      await older;
      const reads = vi.mocked(vault.read).mock.calls.length;
      expect(await list()).toEqual(items);
      expect(vault.read).toHaveBeenCalledTimes(reads); // The older scan did not replace the newer parsed notes.
    } finally {
      release();
      await app.close();
    }
  });

  it('still shares one scan between readers when nothing was written', async () => {
    const vault = createMemoryVault();
    vault.seed(path, '- [ ] Read book\n');
    const signal = AbortSignal.timeout(5_000);
    const first = readVaultTasks(vault, signal);
    expect(readVaultTasks(vault, signal)).toBe(first);
    await first;
  });
});

describe('today task summary', () => {
  const summary = (app: ReturnType<typeof fixture>['app']) => app.inject({ url: '/vault/tasks/today-summary', headers });

  it('counts every task for the Copenhagen day, past the list limit, and rolls over at midnight', async () => {
    let clock = new Date('2026-05-05T21:59:00Z'); // 23:59 in Copenhagen
    const { app } = fixture('Tasks.md', [
      '# Personal',
      '- [ ] Due today 📅 2026-05-05',
      '- [ ] Due tomorrow 📅 2026-05-06',
      '- [ ] Someday',
      '- [ ] Unticked by hand ✅ 2026-05-05',
      '- [x] Done early 📅 2026-06-01 ✅ 2026-05-05',
      '- [x] Done on an unknown day 📅 2026-05-05',
      '- [x] Done yesterday ✅ 2026-05-04',
      ...Array.from({ length: 501 }, (_, index) => `- [ ] Backlog ${index} 📅 2026-05-01`),
    ].join('\n'), { now: () => clock });
    try {
      const before = await summary(app);
      expect(before.statusCode).toBe(200);
      expect(before.json()).toEqual({ date: '2026-05-05', dueToday: 1, overdue: 501, completedToday: 1 });
      clock = new Date('2026-05-05T22:00:00Z');
      expect((await summary(app)).json()).toEqual({ date: '2026-05-06', dueToday: 1, overdue: 502, completedToday: 0 });
    } finally { await app.close(); }
  });

  it('follows an ordinary tick and its undo from the task route', async () => {
    const content = '# Personal\n- [ ] Pay rent 📅 2026-05-05 ^rent\n';
    const { app, vault, list, completeRoute } = fixture('Tasks.md', content, { now: () => new Date('2026-05-05T08:00:00Z') });
    try {
      const completed = await completeRoute((await list())[0], true);
      expect(completed.statusCode).toBe(200);
      expect(vault.files.get('Tasks.md')).toBe('# Personal\n- [x] Pay rent 📅 2026-05-05 ✅ 2026-05-05 ^rent\n');
      expect((await summary(app)).json()).toMatchObject({ dueToday: 0, completedToday: 1 });

      expect((await completeRoute((await list())[0], false)).statusCode).toBe(200);
      expect(vault.files.get('Tasks.md')).toBe(content);
      expect((await summary(app)).json()).toMatchObject({ dueToday: 1, completedToday: 0 });
    } finally { await app.close(); }
  });

  it('changes only the checkbox and the real done date through a tick, reread and undo', async () => {
    const cases: [open: string, ticked: string][] = [
      ['- [ ] See [[✅ 2026-05-05]] ^abc', '- [x] See [[✅ 2026-05-05]] ✅ 2026-05-05 ^abc'],
      ['- [ ] Keep `✅ 2025-01-02` example 📅 2026-05-01', '- [x] Keep `✅ 2025-01-02` example 📅 2026-05-01 ✅ 2026-05-05'],
      ['- [ ] Review   ', '- [x] Review ✅ 2026-05-05   '],
      ['- [ ] Break the line\\', '- [x] Break the line ✅ 2026-05-05\\'],
      ['- [ ] Say \\✅ 2025-01-02  [why](https://example.com/✅) <!-- ✅ 2025-01-02 -->',
        '- [x] Say \\✅ 2025-01-02  [why](https://example.com/✅) <!-- ✅ 2025-01-02 --> ✅ 2026-05-05'],
    ];
    const lines = ['# Personal', ...cases.map(([open]) => open), '- [x] Literal only `✅ 2026-05-05`', '- [x] No date  ', ''];
    const content = lines.join('\r\n');
    let clock = new Date('2026-05-05T08:00:00Z');
    const { app, vault, list, completeRoute } = fixture('Tasks.md', content, { now: () => clock });
    const taskAt = async (line: number) => (await list()).find((task: { line: number }) => task.line === line);
    const open = { date: '2026-05-05', dueToday: 0, overdue: 1, completedToday: 0 };
    try {
      expect((await summary(app)).json()).toEqual(open);
      for (const [index, [, ticked]] of cases.entries()) {
        expect((await completeRoute(await taskAt(index + 2), true)).statusCode).toBe(200);
        expect(vault.files.get('Tasks.md')).toBe(lines.with(index + 1, ticked).join('\r\n'));
        expect((await summary(app)).json()).toMatchObject({ completedToday: 1 });
        expect((await completeRoute(await taskAt(index + 2), false)).statusCode).toBe(200);
        expect(vault.files.get('Tasks.md')).toBe(content);
        expect((await summary(app)).json()).toEqual(open);
      }

      await completeRoute(await taskAt(3), true); // the overdue one
      expect((await summary(app)).json()).toEqual({ ...open, overdue: 0, completedToday: 1 });
      clock = new Date('2026-05-06T08:00:00Z');
      expect((await summary(app)).json()).toEqual({ ...open, date: '2026-05-06', overdue: 0 });
      await completeRoute(await taskAt(3), false);
      expect(vault.files.get('Tasks.md')).toBe(content);

      const undated = lines.length - 1;
      await completeRoute(await taskAt(undated), false);
      expect(vault.files.get('Tasks.md')).toBe(lines.with(undated - 1, '- [ ] No date  ').join('\r\n'));
    } finally { await app.close(); }
  });

  it('keeps literals and spacing when a repeating task is completed, undone and completed again', async () => {
    const original = '- [ ] Water [[✅ 2026-01-01]] 🔁 every week 📅 2026-05-04  ';
    const next = '- [ ] Water [[✅ 2026-01-01]] 🔁 every week 📅 2026-05-11  ';
    const completed = '- [x] Water [[✅ 2026-01-01]] 🔁 every week 📅 2026-05-04 ✅ 2026-05-05  ';
    const { app, vault, list, completeRoute } = fixture('Tasks.md', `${original}\n- [ ] Other  \n`, { now: () => new Date('2026-05-05T08:00:00Z') });
    try {
      await completeRoute((await list())[0], true);
      expect(vault.files.get('Tasks.md')).toBe(`${next}\n${completed}\n- [ ] Other  \n`);
      expect((await summary(app)).json()).toMatchObject({ overdue: 0, completedToday: 1 });
      await completeRoute((await list())[1], false);
      expect(vault.files.get('Tasks.md')).toBe(`${next}\n${original}\n- [ ] Other  \n`);
      expect((await summary(app)).json()).toMatchObject({ overdue: 1, completedToday: 0 });
      await completeRoute((await list())[1], true);
      expect(vault.files.get('Tasks.md')).toBe(`${next}\n${completed}\n- [ ] Other  \n`);
    } finally { await app.close(); }
  });

  it('reports an unreadable Vault instead of zeros, and refuses anyone but the owner', async () => {
    const owner = fixture('Tasks.md', '- [ ] Read book\n');
    const stranger = fixture('Tasks.md', '- [ ] Read book\n', { objectId: 'someone-else' });
    try {
      vi.spyOn(owner.vault, 'tree').mockRejectedValueOnce(new Error('offline'));
      const failed = await summary(owner.app);
      expect(failed.statusCode).toBe(503);
      expect(failed.json()).toEqual({ error: expect.any(String), reason: 'read_failed' });
      expect((await summary(stranger.app)).statusCode).toBe(403);
    } finally {
      await owner.app.close();
      await stranger.app.close();
    }
  });
});

describe('task scope edits', () => {
  it('unpins completion and reopens without reviving either stored version', async () => {
    const path = 'Tasks.md';
    const { app, list, preferences, onPreferenceChange } = fixture(path, '# Personal\n- [ ] Call the dentist\n');
    const toggle = (task: { line: number; text: string; version: string }, done: boolean) => app.inject({
      method: 'PATCH', url: '/vault/tasks', headers, payload: { path, line: task.line, text: task.text, version: task.version, done },
    });
    try {
      const [original] = await list();
      const openKey = path + '#' + original.version;
      preferences.pinnedTaskIds = ['another task', openKey];
      const completed = await toggle(original, true);
      expect(completed.statusCode).toBe(200);
      expect(preferences.pinnedTaskIds).toEqual(['another task']);
      const closed = completed.json();
      const closedKey = path + '#' + closed.version;
      expect(closedKey).not.toBe(openKey);
      // An older device may already have left copies against either form of the line.
      preferences.pinnedTaskIds.push(closedKey, openKey);
      const reopened = await toggle(closed, false);
      expect(reopened.statusCode).toBe(200);
      expect(reopened.json().version).toBe(original.version);
      expect(preferences.pinnedTaskIds).toEqual(['another task']);
      expect(onPreferenceChange.mock.calls.every(([change]) => change.op === 'unpinTask')).toBe(true);
      // Retrying reopen after a deliberate re-pin of the open task should keep the new choice.
      preferences.pinnedTaskIds.push(openKey);
      expect((await toggle(reopened.json(), false)).statusCode).toBe(200);
      expect(preferences.pinnedTaskIds).toContain(openKey);
    } finally { await app.close(); }
  });

  it('switches both ways on the same line and preserves sibling tasks, raw Markdown, reminder and identity', async () => {
    const path = 'Personal/Projects/Review.md';
    const metadata = encodeTaskMetadata({ notes: 'Keep my note', timeZone: 'Europe/Copenhagen', dueAt: '2026-12-03T11:00:00.000Z' });
    const text = `# Notes\r\n\r\n  * [ ]  [Review](plan.md)  ⏫ 📅 2026-12-03 12:00 [reminder:: at_due_time] 🆔 a1  ${metadata} ^review\r\n    - [ ] Child\r\n`;
    const { app, vault, list, edit, onPreferenceChange } = fixture(path, text);
    try {
      const [original, child] = await list();
      expect(original.scope).toBe('personal');
      const changed = await edit(original, { scope: 'work' });
      expect(changed.statusCode).toBe(200);
      expect(onPreferenceChange).toHaveBeenCalledWith({ op: 'replaceTask', from: path + '#' + original.version, to: path + '#' + changed.json().version });
      expect(changed.json()).toMatchObject({ scope: 'work', path, id: original.id, line: original.line });
      const [work, other] = await list();
      expect(work).toEqual({ ...original, scope: 'work', version: changed.json().version });
      expect(other).toEqual(child);
      expect([...vault.files.keys()]).toEqual([path]);
      const facts = await createTodosSource(vault).read({
        now: new Date('2026-12-03T10:00:00Z'), signal: new AbortController().signal, settings: defaultProactiveSettings(),
      });
      expect(facts.facts).toContainEqual(expect.objectContaining({ taskScope: 'work', projectRelated: true }));
      expect((await edit(original, { scope: 'work' })).statusCode).toBe(409);
      expect((await edit(work, { scope: 'invalid' })).statusCode).toBe(400);
      expect((await edit(work, { scope: 'personal' })).json().scope).toBe('personal');
      expect(vault.files.get(path)).toBe(text);
      expect(await list()).toEqual([original, child]);
    } finally { await app.close(); }
  });

  it('inherits root headings and retains scope through a combined edit, an unrelated concurrent write and later title edit', async () => {
    const path = 'Tasks.md';
    const original = '# Work this week\n- [ ] Prepare draft 🆔 task1\n# Personal\n- [ ] X\n';
    const { app, vault, list, edit } = fixture(path, original);
    try {
      const [work, personal] = await list();
      expect(work.scope).toBe('work');
      expect(personal.scope).toBe('personal');
      const writer = vi.spyOn(vault, 'write').mockImplementationOnce(async () => {
        vault.seed(path, original + '\nA paragraph from another editor.\n');
        throw new VaultWriteConflictError();
      });
      const changed = await edit(work, { scope: 'personal', newText: 'Prepare agenda', priority: 'medium', due: '2026-12-04' });
      expect(changed.statusCode).toBe(200);
      expect(writer).toHaveBeenCalledTimes(2);
      const [current, sibling] = await list();
      expect(current).toMatchObject({ id: work.id, scope: 'personal', text: 'Prepare agenda', priority: 'medium', dueDate: '2026-12-04' });
      expect(sibling).toEqual(personal);
      expect((await edit(current, { newText: 'Finish agenda' })).json().scope).toBe('personal');
      expect(vault.files.get(path)).toContain('🆔 task1');
      expect(vault.files.get(path)).toContain('A paragraph from another editor.');
      const before = vault.files.get(path);
      expect((await edit(sibling, { scope: 'work' })).json().scope).toBe('work');
      const reclassified = (await list()).find((task: { id: string }) => task.id === sibling.id);
      expect((await edit(reclassified, { scope: 'personal' })).json().scope).toBe('personal');
      expect(vault.files.get(path)).toBe(before);
    } finally { await app.close(); }
  });
});

describe('repeating tasks (#2422)', () => {
  // 2026-05-04T22:30Z is 2026-05-05 00:30 in Europe/Copenhagen (CEST), ensuring home timezone is used instead of UTC.
  const copenhagenMidnight = () => new Date('2026-05-04T22:30:00.000Z');

  it('writes the next weekly occurrence directly above the completed line in one write and returns additive nextTask', async () => {
    const path = 'Tasks.md';
    const content = '# Personal\n- [ ] Water plants ⏫ #home 🔁 every week 📅 2026-05-04\n';
    const { app, vault, list, completeRoute } = fixture(path, content, { now: copenhagenMidnight });
    const writeSpy = vi.spyOn(vault, 'write');
    try {
      const [original] = await list();
      const response = await completeRoute(original, true);
      expect(response.statusCode).toBe(200);
      expect(writeSpy).toHaveBeenCalledTimes(1);
      expect(vault.files.get(path)).toBe([
        '# Personal',
        '- [ ] Water plants ⏫ #home 🔁 every week 📅 2026-05-11',
        '- [x] Water plants ⏫ #home 🔁 every week 📅 2026-05-04 ✅ 2026-05-05',
        '',
      ].join('\n'));
      const body = response.json();
      expect(body).toMatchObject({
        path,
        line: 3,
        text: 'Water plants #home',
        done: true,
        dueDate: '2026-05-04',
        priority: 'high',
        nextTask: {
          path,
          line: 2,
          text: 'Water plants #home',
          scope: 'personal',
          done: false,
          dueDate: '2026-05-11',
          priority: 'high',
          heading: 'Personal',
        },
      });
      const [nextFromList, completedFromList] = await list();
      expect(body.nextTask.version).toBe(nextFromList.version);
      expect(body.version).toBe(completedFromList.version);
      // Stale version from before completion is still rejected without writing.
      expect((await completeRoute(original, true)).statusCode).toBe(409);
      expect(writeSpy).toHaveBeenCalledTimes(1);
    } finally { await app.close(); }
  });

  it('handles every N days, weekday, when-done, scheduled-only, and undated tasks through route and Chat tool', async () => {
    const path = 'Tasks.md';
    const content = [
      '# Personal',
      '- [ ] Review notes 🔁 every 3 days 📅 2026-05-04',
      '- [ ] Sync ledger 🔁 every week on Monday 📅 2026-05-06',
      '- [ ] Tidy desk 🔁 every 2 days when done 📅 2026-05-01',
      '- [ ] Backup check 🔁 every week ⏳ 2026-05-02',
      '- [ ] Stretch break 🔁 every day',
      '',
    ].join('\n');
    const { app, vault, list, completeRoute, completeTool } = fixture(path, content, { now: copenhagenMidnight });
    try {
      const find = async (text: string) => (await list()).find((item: { text: string; done: boolean }) => item.text === text && !item.done);

      // Complete the first repeating task via the Chat tool to prove both entrypoints share one path.
      const toolResult = await completeTool(await find('Review notes'), true) as Record<string, unknown>;
      expect(toolResult).toMatchObject({
        done: true,
        dueDate: '2026-05-04',
        nextTask: { done: false, dueDate: '2026-05-07' },
      });

      for (const name of ['Sync ledger', 'Tidy desk', 'Backup check', 'Stretch break']) {
        const res = await completeRoute(await find(name), true);
        expect(res.statusCode).toBe(200);
      }

      expect(vault.files.get(path)).toBe([
        '# Personal',
        '- [ ] Review notes 🔁 every 3 days 📅 2026-05-07',
        '- [x] Review notes 🔁 every 3 days 📅 2026-05-04 ✅ 2026-05-05',
        '- [ ] Sync ledger 🔁 every week on Monday 📅 2026-05-11',
        '- [x] Sync ledger 🔁 every week on Monday 📅 2026-05-06 ✅ 2026-05-05',
        '- [ ] Tidy desk 🔁 every 2 days when done 📅 2026-05-07',
        '- [x] Tidy desk 🔁 every 2 days when done 📅 2026-05-01 ✅ 2026-05-05',
        '- [ ] Backup check 🔁 every week ⏳ 2026-05-09',
        '- [x] Backup check 🔁 every week ⏳ 2026-05-02 ✅ 2026-05-05',
        '- [ ] Stretch break 🔁 every day 📅 2026-05-06',
        '- [x] Stretch break 🔁 every day ✅ 2026-05-05',
        '',
      ].join('\n'));
    } finally { await app.close(); }
  });

  it('clamps month-end and leap-year dates and restores the original anchor day on later occurrences', async () => {
    const path = 'Tasks.md';
    const content = [
      '# Personal',
      '- [ ] Pay invoice 🔁 every month 📅 2026-01-31',
      '- [ ] Close books 🔁 every month on the 31st 📅 2026-03-31',
      '- [ ] Leap check 🔁 every year 📅 2024-02-29',
      '',
    ].join('\n');
    const { app, vault, list, completeRoute } = fixture(path, content, { now: copenhagenMidnight });
    try {
      const find = async (text: string) => (await list()).find((item: { text: string; done: boolean }) => item.text === text && !item.done);
      const feb = (await completeRoute(await find('Pay invoice'), true)).json();
      expect(feb.nextTask.dueDate).toBe('2026-02-28');
      const mar = (await completeRoute(feb.nextTask, true)).json();
      expect(mar.nextTask.dueDate).toBe('2026-03-31');

      const april = (await completeRoute(await find('Close books'), true)).json();
      expect(april.nextTask.dueDate).toBe('2026-04-30');
      const may = (await completeRoute(april.nextTask, true)).json();
      expect(may.nextTask.dueDate).toBe('2026-05-31');

      let leap = await find('Leap check');
      const leapDates: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        const res = (await completeRoute(leap, true)).json();
        leapDates.push(res.nextTask.dueDate);
        leap = res.nextTask;
      }
      expect(leapDates).toEqual(['2025-02-28', '2026-02-28', '2027-02-28', '2028-02-29']);
      expect(vault.files.get(path)).toContain('- [ ] Pay invoice 🔁 every month 📅 2026-03-31\n');
    } finally { await app.close(); }
  });

  it('refuses unsupported repeat patterns and invalid dates without changing the note', async () => {
    const path = 'Tasks.md';
    const content = [
      '# Personal',
      '- [ ] Quarterly audit 🔁 every 2nd Tuesday 📅 2026-05-12',
      '- [ ] Broken date 🔁 every month 📅 2026-02-30',
      '',
    ].join('\n');
    const { app, vault, list, completeRoute, completeTool } = fixture(path, content, { now: copenhagenMidnight });
    const writeSpy = vi.spyOn(vault, 'write');
    try {
      const [unsupported, badDate] = await list();
      const response = await completeRoute(unsupported, true);
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toContain('every 2nd Tuesday');
      await expect(completeTool(unsupported, true)).rejects.toThrow(ToolRefusal);
      await expect(completeTool(unsupported, true)).rejects.toThrow(/every 2nd Tuesday/u);

      const badDateResponse = await completeRoute(badDate, true);
      expect(badDateResponse.statusCode).toBe(400);
      expect(badDateResponse.json().error).toContain('2026-02-30');
      expect(writeSpy).not.toHaveBeenCalled();
      expect(vault.files.get(path)).toBe(content);
    } finally { await app.close(); }
  });

  it('does not duplicate the next line on tick, untick, tick, and preserves spacing while keeping block ids on the completed line', async () => {
    const path = 'Tasks.md';
    const content = '# Personal\n- [ ] Water  plants 🔁 every week 📅 2026-05-04 ^plant-id <!-- note -->\n';
    const { app, vault, list, completeRoute } = fixture(path, content, { now: copenhagenMidnight });
    try {
      const [original] = await list();
      const firstTick = (await completeRoute(original, true)).json();
      expect(firstTick.nextTask).toMatchObject({ line: 2, dueDate: '2026-05-11', done: false });
      expect(vault.files.get(path)).toBe([
        '# Personal',
        '- [ ] Water  plants 🔁 every week 📅 2026-05-11 <!-- note -->',
        '- [x] Water  plants 🔁 every week 📅 2026-05-04 ^plant-id <!-- note --> ✅ 2026-05-05',
        '',
      ].join('\n'));

      const reopened = await completeRoute(firstTick, false);
      expect(reopened.statusCode).toBe(200);
      expect(reopened.json().nextTask).toBeUndefined();

      const secondTick = await completeRoute(reopened.json(), true);
      expect(secondTick.statusCode).toBe(200);
      expect(secondTick.json().nextTask).toBeUndefined();
      expect(vault.files.get(path)).toBe([
        '# Personal',
        '- [ ] Water  plants 🔁 every week 📅 2026-05-11 <!-- note -->',
        '- [x] Water  plants 🔁 every week 📅 2026-05-04 ^plant-id <!-- note --> ✅ 2026-05-05',
        '',
      ].join('\n'));
    } finally { await app.close(); }
  });

  it('accepts k and a query up to 500 chars on vault_search kind tasks instead of refusing', async () => {
    const path = 'Tasks.md';
    const content = '# Personal\n- [ ] Task one\n- [ ] Task two\n- [ ] Task three\n';
    const { app, vaultModule } = fixture(path, content);
    const searchTool = vaultModule.tools.find((candidate) => candidate.name === 'vault_search')!;
    const request = { log: { error() {} } } as unknown as FastifyRequest;
    try {
      const limited = await searchTool.execute(
        { kind: 'tasks', state: 'open', k: 2 },
        request,
        AbortSignal.timeout(5_000),
      ) as { total: number; items: unknown[]; truncated: boolean };
      expect(limited.total).toBe(3);
      expect(limited.items).toHaveLength(2);
      expect(limited.truncated).toBe(true);

      const longQuery = await searchTool.execute(
        { kind: 'tasks', query: 'x'.repeat(250), k: 4 },
        request,
        AbortSignal.timeout(5_000),
      ) as { total: number; items: unknown[] };
      expect(longQuery.total).toBe(0);
      expect(longQuery.items).toEqual([]);

      await expect(searchTool.execute(
        { kind: 'tasks', k: 0 },
        request,
        AbortSignal.timeout(5_000),
      )).rejects.toThrow(ToolRefusal);
    } finally { await app.close(); }
  });

  it('never reads a date window as an empty day while open tasks are already overdue', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-05-05T08:00:00Z') });
    const content = '# Personal\n- [ ] Pay rent 📅 2026-05-01\n- [x] Book flights 📅 2026-05-02\n- [ ] Plan trip 📅 2026-06-01\n- [ ] Someday\n# Work\n- [ ] Send report 📅 2026-05-04\n';
    const { app, vaultModule } = fixture('Tasks.md', content);
    const searchTool = vaultModule.tools.find((candidate) => candidate.name === 'vault_search')!;
    const read = (filters: Record<string, unknown>) => searchTool.execute(
      { kind: 'tasks', ...filters }, { log: { error() {} } } as unknown as FastifyRequest, AbortSignal.timeout(5_000),
    ) as Promise<Record<string, unknown>>;
    const told = (result: unknown, language: 'en' | 'da') => searchTool.readout!(result, { kind: 'tasks' }, language);
    try {
      const today = await read({ dueWindowDays: 0 });
      expect(today).toMatchObject({
        items: [], total: 0, overdueNotListed: 2,
        confirmation: '0 open tasks found. 2 overdue open tasks are outside this date window and not listed.',
      });
      expect(told(today, 'en')).toBe('Nothing is due in that period, but 2 overdue tasks are still open.');
      expect(told(today, 'da')).toBe('Der er ingen opgaver med frist i den periode, men 2 forfaldne opgaver er stadig åbne.');

      const later = await read({ dueWindowDays: 30, query: 'r' });
      expect(later).toMatchObject({ total: 1, overdueNotListed: 2 });
      expect(told(later, 'da')).toContain('Plan trip');
      expect(told(later, 'da')).toContain('Derudover er 2 forfaldne opgaver stadig åbne.');
      const rent = await read({ dueWindowDays: 0, query: 'rent' });
      expect(told(rent, 'da')).toBe('Der er ingen opgaver med frist i den periode, men 1 forfalden opgave er stadig åben.');

      expect(await read({})).not.toHaveProperty('overdueNotListed');
      expect(await read({ state: 'done', dueWindowDays: 0 })).not.toHaveProperty('overdueNotListed');
      expect(told(await read({ dueWindowDays: 0, query: 'someday' }), 'en')).toBe('I found no tasks.');
    } finally {
      vi.useRealTimers();
      await app.close();
    }
  });
});
