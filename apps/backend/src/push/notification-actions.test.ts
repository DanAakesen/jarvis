import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { registerNowRoutes } from '../core/now.js';
import { createOwnerInteractionService, withConfirmationTurn } from '../core/owner-interactions.js';
import { createMemoryVault, createVaultIndexFake } from '../pi/conformance/groups/notes-vault.testkit.js';
import { readVaultTasks } from '../proactive/todo-discovery.js';
import { VaultWriteConflictError } from '../vault/github-client.js';
import { createVaultModule } from '../vault/index.js';
import { approvalNotificationPayload } from './approval-notifications.js';
import { accepts, notificationMask } from './notification-kind.js';
import { createdTaskTarget, registerNotificationUndo, type UndoState } from './notification-undo.js';
import { replyNotificationPayload } from './reply-notifications.js';

const owner = randomUUID();
function server() {
  const app = Fastify();
  app.decorate('ownerObjectId', owner);
  app.addHook('preHandler', async request => {
    request.principal = { objectId: request.headers['x-owner'] ?? owner } as never;
  });
  return app;
}

describe('notification actions', () => {
  it('only offers a real action to a compatible, visible, opted-in device', () => {
    const approval = { id: 'a'.repeat(43), summary: 'Review', actionKind: 'other' as const, canChange: true as const,
      expiresAt: new Date(Date.now() + 60_000).toISOString(), showActions: true, timeZone: 'UTC' };
    const category = (values: object) => JSON.parse(approvalNotificationPayload({ ...approval, ...values }).toString()).aps.category;
    expect(category({})).toBe('jarvis.approval');
    expect(category({ interactive: true })).toBe('jarvis.approval.edit');
    expect(category({ interactive: true, showActions: false })).toBe('jarvis.approval.private');
    const questionId = randomUUID();
    const undoId = randomUUID();
    const payload = (values: object) => JSON.parse(replyNotificationPayload({
      sessionId: '44', messageId: '31', interactive: true, proactiveText: 'Lunch tomorrow?', preview: 'Lunch', ...values,
    }).toString());
    expect(payload({ questionId })).toMatchObject({ aps: { category: 'jarvis.question' }, questionID: questionId, sessionID: '44', messageID: '31' });
    expect(payload({ undoId })).toMatchObject({ aps: { category: 'jarvis.done' }, undoID: undoId });
    for (const extra of [{ factory: true }, { interactive: false }, { proactiveText: null }, { proactiveText: 'password: 12345678' }]) {
      const result = payload({ questionId, undoId, ...extra });
      expect(result.aps.category).toBe('jarvis.reply');
      expect(result).not.toHaveProperty('questionID');
      expect(result).not.toHaveProperty('undoID');
    }
  });

  it('groups a proactive question with approvals without raising its Focus level or changing sound', () => {
    for (const flags of [{}, { reminderActions: true }, { reminderActions: true, morningCheckIn: true }]) {
      const input = { sessionId: '44', messageId: '31', interactive: true, proactiveText: 'When?', ...flags };
      const previous = JSON.parse(replyNotificationPayload(input).toString()).aps;
      const question = JSON.parse(replyNotificationPayload({ ...input, questionId: randomUUID() }).toString()).aps;
      expect(question).toMatchObject({ category: 'jarvis.question', 'thread-id': 'jarvis.approval' });
      expect(question['interruption-level']).toBe(previous['interruption-level']);
      expect(question.sound).toBe(previous.sound);
    }
  });

  it('keeps preferences independent, including disabled-all, with previous defaults for old installs', () => {
    const device = { notificationKinds: notificationMask(['reminder', 'needsYou'])! };
    expect(accepts(device, 'reminder')).toBe(true);
    expect(accepts(device, 'reply')).toBe(false);
    expect(accepts({}, 'reply')).toBe(true);
    expect(notificationMask([])).toBe(0);
    for (const invalid of [['bad'], ['reply', 'reply'], ['constructor'], [true], 'reply']) expect(notificationMask(invalid)).toBeUndefined();
  });

  it('rejects the exact waiting proposal once and returns the correction without executing the original', async () => {
    const app = server();
    const ready = Promise.withResolvers<string>();
    const consume = vi.fn(async () => true);
    const resolve = vi.fn(async () => 'rejected' as const);
    const interactions = createOwnerInteractionService({
      ownerObjectId: owner,
      store: { createConfirmation: vi.fn(), cancelConfirmation: vi.fn(async () => {}), expireConfirmation: vi.fn(),
        expirePendingConfirmations: vi.fn(), consumeApproval: consume, resolveConfirmation: resolve },
      onConfirmationPending: card => ready.resolve(card.id),
    });
    app.decorate('ownerInteractions', interactions);
    registerNowRoutes(app);
    const waiting = withConfirmationTurn('42', () => interactions.requestConfirmation('delete', 'Delete the draft?'))
      .catch((error: Error) => error.message);
    const id = await ready.promise;
    expect(interactions.pendingBrowserConfirmations()).toMatchObject([{ id, canChange: true }]);
    const change = (text: string, caller = owner) => app.inject({ method: 'POST', url: '/now/confirmations/' + id,
      payload: { decision: 'change', text }, headers: { 'x-owner': caller } });
    expect((await change('Keep it', randomUUID())).statusCode).toBe(403);
    expect((await change('  ')).statusCode).toBe(400);
    expect((await change('Archive instead')).statusCode).toBe(204);
    expect(await waiting).toContain('Archive instead');
    expect((await change('Again')).statusCode).toBe(404);
    expect(resolve).toHaveBeenCalledExactlyOnceWith(id, owner, 'browser', 'reject',
      { turnMessageId: '42', text: 'Archive instead' });
    expect(consume).not.toHaveBeenCalled();
    await app.close();
  });

  async function fixture(prefix = '') {
    const app = server();
    const vault = createMemoryVault();
    const path = 'Personal/Tasks.md';
    const line = '- [ ] Review draft ⏫ 🆔 abc123';
    vault.seed(path, prefix + line);
    const [task] = await readVaultTasks(vault, AbortSignal.timeout(1000), true);
    const target = createdTaskTarget('vault_task_create', { ...task, commit: 'created' })!;
    expect(target).toMatch(/^[a-f0-9]{64}$/u);
    expect(createdTaskTarget('vault_task_create', { ...task, commit: null })).toBeUndefined();
    expect(createdTaskTarget('vault_task_edit', { ...task, commit: 'created' })).toBeUndefined();
    const remove = vi.fn(createVaultModule({ client: vault, indexStore: createVaultIndexFake(),
      memoryStore: { getSourceMessage: vi.fn() } }).removeNotificationTask);
    const id = randomUUID();
    let state: UndoState | 'running' | undefined;
    registerNotificationUndo(app, { vault, remove, receipts: {
      async lookup(key, session, message, claim) {
        if (key !== id || session !== '44' || message !== '31') return { status: 'gone' };
        if (state) return { status: state };
        if (claim) state = 'running';
        return { target };
      },
      async finish(_id, result) { state = result ?? undefined; },
    } });
    const post = (operation: string, messageId = '31', caller = owner) => app.inject({ method: 'POST',
      url: '/now/actions/' + id + '/undo', payload: { sessionId: '44', messageId, operation }, headers: { 'x-owner': caller } });
    return { app, post, vault, remove, path, line };
  }

  it('previews without a write and removes exactly one creation across devices and retries', async () => {
    const { app, post, remove, vault } = await fixture();
    expect((await post('delete', '31', randomUUID())).statusCode).toBe(403);
    expect((await post('delete', '32')).statusCode).toBe(404);
    expect((await post('undo')).statusCode).toBe(400);
    expect((await post('preview')).json()).toEqual({ status: 'ready', task: 'Review draft' });
    expect(remove).not.toHaveBeenCalled();
    await Promise.all([post('delete'), post('delete')]);
    expect((await post('delete')).json()).toEqual({ status: 'undone' });
    expect(remove).toHaveBeenCalledTimes(1);
    expect(await readVaultTasks(vault, AbortSignal.timeout(1000), true)).toEqual([]);
    await app.close();
  });

  it('leaves a replacement with the same title and a different identity alone', async () => {
    const { app, post, vault, remove, path, line } = await fixture();
    expect((await post('preview')).statusCode).toBe(200);
    vault.seed(path, line.replace('abc123', 'xyz987'));
    expect((await post('delete')).json()).toEqual({ status: 'changed' });
    expect(remove).not.toHaveBeenCalled();
    await app.close();
  });

  it('releases the claim after a read failure and retries through a fresh preview', async () => {
    const { app, post, vault, remove } = await fixture();
    const tree = vi.spyOn(vault, 'tree');
    for (const op of ['preview', 'delete']) {
      tree.mockRejectedValueOnce(new Error('temporarily offline'));
      const failed = await post(op);
      expect(failed.statusCode).toBe(503);
      expect(failed.json()).toEqual({ status: 'retry' });
      expect(remove).not.toHaveBeenCalled();
      expect((await post('preview')).json()).toEqual({ status: 'ready', task: 'Review draft' });
    }
    expect((await post('delete')).json()).toEqual({ status: 'undone' });
    expect(remove).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it.each([false, true])('releases the claim if the writer cannot reread the task (after conflict: %s)', async conflict => {
    const { app, post, vault, remove } = await fixture();
    expect((await post('preview')).json()).toEqual({ status: 'ready', task: 'Review draft' });
    // The scan has a current parse by blob SHA. Fail only the writer's mandatory read of the note.
    const read = vi.spyOn(vault, 'read');
    const write = vi.spyOn(vault, 'write');
    if (conflict) {
      write.mockImplementationOnce(async () => {
        read.mockRejectedValueOnce(new Error('offline'));
        throw new VaultWriteConflictError();
      });
    } else read.mockRejectedValueOnce(new Error('offline'));
    const failed = await post('delete');
    expect(remove).toHaveBeenCalledTimes(1);
    expect(failed.statusCode).toBe(503);
    expect(failed.json()).toEqual({ status: 'retry' });
    expect(write).toHaveBeenCalledTimes(conflict ? 1 : 0);
    expect((await post('preview')).json()).toEqual({ status: 'ready', task: 'Review draft' });
    await Promise.all([post('delete'), post('delete')]);
    expect((await post('delete')).json()).toEqual({ status: 'undone' });
    expect(write).toHaveBeenCalledTimes(conflict ? 2 : 1);
    await app.close();
  });

  it('will not delete a replacement after losing the reply to a committed write', async () => {
    const { app, post, vault, path, line } = await fixture();
    const commit = vault.write.bind(vault);
    const write = vi.spyOn(vault, 'write').mockImplementationOnce(async (...args) => {
      await commit(...args);
      throw new Error('reply lost');
    });
    expect((await post('delete')).json()).toEqual({ status: 'unverified' });
    expect(vault.files.get(path)).not.toContain('Review draft');
    vault.seed(path, line);
    expect((await post('preview')).json()).toEqual({ status: 'unverified' });
    expect((await post('delete')).json()).toEqual({ status: 'unverified' });
    expect(write).toHaveBeenCalledTimes(1);
    expect(vault.files.get(path)).toBe(line);
    await app.close();
  });

  it('locates an unchanged creation after another line is removed and deletes only the current match', async () => {
    const { app, post, vault, remove, path, line } = await fixture('Older line\n');
    expect((await post('preview')).statusCode).toBe(200);
    vault.seed(path, line + '\n- [ ] Keep this 🆔 xyz987');
    expect((await post('delete')).json()).toEqual({ status: 'undone' });
    expect(remove).toHaveBeenCalledTimes(1);
    expect((await readVaultTasks(vault, AbortSignal.timeout(1000), true)).map(task => task.text)).toEqual(['Keep this']);
    await app.close();
  });

  it('refuses duplicate task revisions instead of using a line number to choose', async () => {
    const { app, post, vault, remove, path, line } = await fixture();
    vault.seed(path, line + '\n' + line);
    expect((await post('delete')).json()).toEqual({ status: 'changed' });
    expect(remove).not.toHaveBeenCalled();
    await app.close();
  });

  it('never retries a write whose result could not be verified', async () => {
    const { app, post, remove } = await fixture();
    remove.mockRejectedValueOnce(new Error('offline'));
    expect((await post('delete')).statusCode).toBe(502);
    expect((await post('delete')).json()).toEqual({ status: 'unverified' });
    expect(remove).toHaveBeenCalledTimes(1);
    await app.close();
  });
});
