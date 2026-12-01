import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createMemoryVault, createVaultIndexFake } from '../pi/conformance/groups/notes-vault.testkit.js';
import { defaultProactiveSettings } from '../proactive/store.js';
import { createTodosSource } from '../proactive/sources/todos.js';
import { VaultWriteConflictError } from './github-client.js';
import { createVaultModule } from './index.js';
import { encodeTaskMetadata } from './task-metadata.js';

const config = { ...loadConfig({}), logLevel: 'silent' as const };
const headers = { authorization: ['Bearer', 'header.owner.signature'].join(' ') };

function fixture(path: string, content: string) {
  const vault = createMemoryVault();
  vault.seed(path, content);
  const onPreferenceChange = vi.fn(async () => {});
  const app = buildApp(config, undefined, {
    modules: [createVaultModule({ onPreferenceChange, client: vault, indexStore: createVaultIndexFake(), memoryStore: { getSourceMessage: vi.fn() } })],
    auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Fixture owner' }),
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
  return { app, vault, list, edit, onPreferenceChange };
}

describe('task scope edits', () => {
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
