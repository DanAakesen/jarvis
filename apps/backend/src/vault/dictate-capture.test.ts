import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import type { ApprovalModelPrompt } from '../core/approval-interpreter.js';
import type { VaultIndexStore } from '../database/memory-store.js';
import type { BackendModule } from '../modules.js';
import { createVaultModule } from './index.js';
import type { createGitHubVaultClient } from './github-client.js';
import { dictateSystemPrompt, type DictateCaptureStore, type DictateReceipt } from './dictate-capture.js';
import type { WatchTaskReceipt, WatchTaskSubmissionStore } from './watch-task-capture.js';

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const owner = config.auth.ownerObjectId;
const headers = { authorization: `${['Bear', 'er'].join('')} ${['a', 'b', 'c'].join('.')}` };
const taskList = 'Personal/Personal tasks.md';
const submissionId = '0f8c2d4e-1a2b-4c3d-8e9f-001122334455';
const apps: ReturnType<typeof buildApp>[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

const blobSha = (content: string) => {
  const bytes = Buffer.from(content, 'utf8');
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
};

function fixture(decide: () => Promise<string | undefined>) {
  const files = new Map<string, string>([[taskList, '# Personal tasks\n\n- [ ] Water the plants\n']]);
  let commits = 0;
  const client = {
    read: vi.fn(async (path: string) => files.has(path) ? { path, sha: blobSha(files.get(path)!), content: files.get(path)! } : null),
    write: vi.fn(async (path: string, content: string) => { files.set(path, content); commits += 1; return commits.toString(16).padStart(40, '0'); }),
    delete: vi.fn(async (path: string) => { files.delete(path); commits += 1; return commits.toString(16).padStart(40, '0'); }),
    tree: vi.fn(async () => []),
  };
  const receipts = new Map<string, DictateReceipt>();
  const dictateCaptures: DictateCaptureStore = {
    get: async (_owner, id) => receipts.get(id) ?? null,
    reserve: async (_owner, id, value) => {
      if (!receipts.has(id)) receipts.set(id, { ...value, applied: null, undo: null });
      return receipts.get(id)!;
    },
    record: async (_owner, id, _hash, applied) => { receipts.set(id, { ...receipts.get(id)!, applied }); },
    claimOrder: async (_owner, id) => {
      if (receipts.get(id)!.applied) return false;
      receipts.set(id, { ...receipts.get(id)!, applied: { kind: 'order', state: 'starting' } });
      return true;
    },
    setUndo: async (_owner, id, undo) => { receipts.set(id, { ...receipts.get(id)!, undo }); },
  };
  const taskReceipts = new Map<string, WatchTaskReceipt>();
  const watchTaskSubmissions: WatchTaskSubmissionStore = {
    get: async (_owner, id) => taskReceipts.get(id) ?? null,
    reserve: async (_owner, id, value) => { if (!taskReceipts.has(id)) taskReceipts.set(id, value); return taskReceipts.get(id)!; },
    complete: async (_owner, id, _hash, result) => { taskReceipts.set(id, { ...taskReceipts.get(id)!, result }); },
  };
  const model = vi.fn(async (prompt: ApprovalModelPrompt) => prompt.system === dictateSystemPrompt ? decide()
    : JSON.stringify({ text: 'Buy coffee beans', due: '2026-12-13', time: '09:00', priority: null, notes: null }));
  const module = createVaultModule({
    client: client as unknown as ReturnType<typeof createGitHubVaultClient>,
    indexStore: { files: vi.fn(async () => []), replaceFile: vi.fn(async () => {}), deleteFiles: vi.fn(async () => {}) } as unknown as VaultIndexStore,
    memoryStore: { getSourceMessage: vi.fn() },
    watchTaskModel: model, watchTaskSubmissions, dictateCaptures,
    now: () => new Date('2026-12-12T10:00:00.000Z'),
  });
  // A stand-in for the chat turn route: it saves the owner message first, then the reply arrives later on the same stream.
  const turns: string[] = [];
  let replies = 0;
  const chat: BackendModule = {
    id: 'chat-stand-in', tools: [],
    registerRoutes: async (instance) => {
      instance.post('/conversation/sessions', async (_request, reply) => reply.code(201).send({ id: '12' }));
      instance.post<{ Body: { text: string } }>('/conversation/sessions/:sessionId/turns', async (request, reply) => {
        turns.push(request.body.text);
        const stream = new Readable({ read() {} });
        stream.push(`event: user\ndata: ${JSON.stringify({ id: '34', text: request.body.text })}\n\n`);
        setImmediate(() => { stream.push('event: done\ndata: {}\n\n'); stream.push(null); replies += 1; });
        return reply.header('Content-Type', 'text/event-stream').send(stream);
      });
    },
  };
  const app = buildApp(config, undefined, {
    modules: [module, chat],
    auth: async () => ({ objectId: owner, tenantId: config.auth.tenantId, displayName: 'Owner' }),
  });
  apps.push(app);
  const capture = (text: string, id = submissionId) => app.inject({
    method: 'POST', url: '/capture', headers, payload: { submissionId: id, text, timeZone: 'Europe/Copenhagen' },
  });
  const undo = (id = submissionId) => app.inject({ method: 'DELETE', url: `/capture/${id}`, headers });
  return { files, client, model, receipts, capture, undo, turns, replies: () => replies };
}

describe('Dictate capture', () => {
  it('applies a retried submission once and returns the first result', async () => {
    const { capture, client, model } = fixture(async () => JSON.stringify({ kind: 'task', confidence: 0.92, title: 'Buy coffee beans' }));
    const first = await capture('remember to buy coffee beans tomorrow at nine');
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      kind: 'task', decidedBy: 'model', undoId: submissionId, undoable: true,
      summary: 'Added to Personal tasks: Buy coffee beans, due 2026-12-13 09:00.',
    });
    const retry = await capture('remember to buy coffee beans tomorrow at nine');
    expect(retry.json()).toEqual(first.json());
    expect(client.write).toHaveBeenCalledOnce();
    expect(model).toHaveBeenCalledTimes(2); // one decision, one task parse; the retry calls neither
    expect((await capture('something else entirely')).json()).toMatchObject({ code: 'capture_conflict' });
  });

  it('undoes exactly the task it made, and nothing once the item has changed', async () => {
    const task = fixture(async () => JSON.stringify({ kind: 'task', confidence: 0.9, title: 'Buy coffee beans' }));
    await task.capture('buy coffee beans tomorrow at nine');
    const undone = await task.undo();
    expect(undone.statusCode).toBe(200);
    expect(undone.json()).toMatchObject({ kind: 'task', undone: true });
    expect(task.files.get(taskList)).toBe('# Personal tasks\n\n- [ ] Water the plants\n');
    expect((await task.undo()).json()).toMatchObject({ undone: true });

    const note = fixture(async () => JSON.stringify({ kind: 'note', confidence: 0.9, title: 'Hall paint colour' }));
    const saved = (await note.capture('the hall paint is a warm grey')).json() as { note: { path: string } };
    expect(saved.note.path).toBe('Personal/Dictated/2026-12-12 1100 Hall paint colour.md');
    note.files.set(saved.note.path, '# Hall paint colour\n\nThe hall paint is a warm grey, eggshell finish.\n');
    const refused = await note.undo();
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'item_changed' });
    expect(note.files.has(saved.note.path)).toBe(true);
    expect(note.client.delete).not.toHaveBeenCalled();
  });

  it('keeps the words as a note and says so when the model is unsure or unavailable', async () => {
    const unsure = fixture(async () => JSON.stringify({ kind: 'order', confidence: 0.4, title: 'Garage door' }));
    const response = (await unsure.capture('the garage door thing')).json();
    expect(response).toMatchObject({ kind: 'note', decidedBy: 'fallback', fallbackReason: 'unsure', undoable: true });
    expect(response.summary).toContain('not sure');

    const down = fixture(async () => { throw new Error('model offline'); });
    expect((await down.capture('the garage door thing')).json()).toMatchObject({ kind: 'note', fallbackReason: 'model_unavailable' });
  });

  it('sends an order once as a chat turn and says it cannot be undone', async () => {
    const order = fixture(async () => JSON.stringify({ kind: 'order', confidence: 0.95, title: 'Weekend forecast' }));
    const sent = await order.capture('check the weekend forecast for me');
    expect(sent.json()).toMatchObject({ kind: 'order', undoable: false, order: { status: 'started', sessionId: '12', messageId: '34' } });
    expect((await order.capture('check the weekend forecast for me')).json()).toEqual(sent.json());
    expect(order.turns).toEqual(['check the weekend forecast for me']);
    await vi.waitFor(() => expect(order.replies()).toBe(1));
    const response = await order.undo();
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'order_started', retryable: false });
  });
});
