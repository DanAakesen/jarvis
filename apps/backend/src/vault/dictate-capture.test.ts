import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import type { ApprovalModelPrompt } from '../core/approval-interpreter.js';
import type { VaultIndexStore } from '../database/memory-store.js';
import type { BackendModule } from '../modules.js';
import { parseTodosWithContext } from '../proactive/todo-file.js';
import { createVaultModule } from './index.js';
import type { createGitHubVaultClient } from './github-client.js';
import { dictateSystemPrompt, type DictateCaptureStore, type DictateReceipt } from './dictate-capture.js';

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const owner = config.auth.ownerObjectId;
const headers = { authorization: `${['Bear', 'er'].join('')} ${['a', 'b', 'c'].join('.')}` };
const taskList = 'Personal/Personal tasks.md';
const taskListContent = '# Personal tasks\n\n- [ ] Water the plants\n';
const firstId = '0f8c2d4e-1a2b-4c3d-8e9f-001122334455';
const secondId = '7a1b2c3d-4e5f-4a6b-9c8d-aabbccddeeff';
const parsedTask = JSON.stringify({ text: 'Buy coffee beans', due: '2026-12-13', time: '09:00', priority: null, notes: null });
const apps: ReturnType<typeof buildApp>[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

const blobSha = (content: string) => {
  const bytes = Buffer.from(content, 'utf8');
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
};

function fixture(decide: () => Promise<string | undefined>, parse: () => Promise<string | undefined> = async () => parsedTask) {
  const files = new Map<string, string>([[taskList, taskListContent]]);
  let commits = 0;
  const client = {
    read: vi.fn(async (path: string) => files.has(path) ? { path, sha: blobSha(files.get(path)!), content: files.get(path)! } : null),
    write: vi.fn(async (path: string, content: string) => { files.set(path, content); commits += 1; return commits.toString(16).padStart(40, '0'); }),
    delete: vi.fn(async (path: string) => { files.delete(path); commits += 1; return commits.toString(16).padStart(40, '0'); }),
    tree: vi.fn(async () => []),
  };
  // Mirrors the SQL store: the intent and the result are each stored only while none is stored.
  const receipts = new Map<string, DictateReceipt>();
  const failures = { complete: 0 };
  const update = (id: string, change: Partial<DictateReceipt>) => receipts.set(id, { ...receipts.get(id)!, ...change });
  const dictateCaptures: DictateCaptureStore = {
    get: async (_owner, id) => receipts.get(id) ?? null,
    reserve: async (_owner, id, value) => {
      if (!receipts.has(id)) receipts.set(id, { ...value, intent: null, result: null, undo: null });
      return receipts.get(id)!;
    },
    claimIntent: async (_owner, id, _hash, intent) => {
      const claimed = receipts.get(id)!.intent === null;
      if (claimed) update(id, { intent });
      return { receipt: receipts.get(id)!, claimed };
    },
    releaseOrder: async (_owner, id) => { if (!receipts.get(id)!.result) update(id, { intent: null }); },
    complete: async (_owner, id, _hash, result) => {
      if (failures.complete > 0) { failures.complete -= 1; throw new Error('database unavailable'); }
      if (!receipts.get(id)!.result) update(id, { result });
      return receipts.get(id)!;
    },
    setUndo: async (_owner, id, undo) => { update(id, { undo }); },
    forgetDetails: async () => 0,
  };
  const model = vi.fn(async (prompt: ApprovalModelPrompt) => prompt.system === dictateSystemPrompt ? decide() : parse());
  const module = createVaultModule({
    client: client as unknown as ReturnType<typeof createGitHubVaultClient>,
    indexStore: { files: vi.fn(async () => []), replaceFile: vi.fn(async () => {}), deleteFiles: vi.fn(async () => {}) } as unknown as VaultIndexStore,
    memoryStore: { getSourceMessage: vi.fn() },
    watchTaskModel: model, dictateCaptures,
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
  const capture = (text: string, id = firstId) => app.inject({
    method: 'POST', url: '/capture', headers, payload: { submissionId: id, text, timeZone: 'Europe/Copenhagen' },
  });
  const undo = (id = firstId) => app.inject({ method: 'DELETE', url: `/capture/${id}`, headers });
  const dictated = () => [...files.keys()].filter((path) => path.startsWith('Personal/Dictated/'));
  return { files, client, model, receipts, failures, capture, undo, dictated, turns, replies: () => replies };
}

describe('Dictate capture', () => {
  it('applies a retried submission once and returns the first result', async () => {
    const { capture, client, model } = fixture(async () => JSON.stringify({ kind: 'task', confidence: 0.92, title: 'Buy coffee beans' }));
    const first = await capture('remember to buy coffee beans tomorrow at nine');
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      kind: 'task', decidedBy: 'model', undoId: firstId, undoable: true,
      summary: 'Added to Personal tasks: Buy coffee beans, due 2026-12-13 09:00.',
    });
    const retry = await capture('remember to buy coffee beans tomorrow at nine');
    expect(retry.json()).toEqual(first.json());
    expect(client.write).toHaveBeenCalledOnce();
    expect(model).toHaveBeenCalledTimes(2); // one decision, one task parse; the retry calls neither
    expect((await capture('something else entirely')).json()).toMatchObject({ code: 'capture_conflict' });
  });

  it('gives every capture its own note and never undoes or re-files one that is not exactly its own', async () => {
    const notes = fixture(async () => JSON.stringify({ kind: 'note', confidence: 0.9, title: 'Hall paint colour' }));
    const first = (await notes.capture('the hall paint is a warm grey')).json() as { note: { path: string } };
    const second = (await notes.capture('the hall paint is a warm grey', secondId)).json() as { note: { path: string } };
    expect(first.note.path).toBe('Personal/Dictated/2026-12-12 1100 Hall paint colour 0f8c2d4e.md');
    expect(second.note.path).not.toBe(first.note.path);
    expect((await notes.undo(secondId)).json()).toMatchObject({ undone: true });
    expect(notes.dictated()).toEqual([first.note.path]);

    // The note is written but its receipt is not; the owner then edits it. The retry must neither adopt it nor pick another name.
    const lost = fixture(async () => JSON.stringify({ kind: 'note', confidence: 0.9, title: 'Hall paint colour' }));
    lost.failures.complete = 1;
    expect((await lost.capture('the hall paint is a warm grey')).statusCode).toBe(503);
    const [path] = lost.dictated();
    lost.files.set(path!, '# Hall paint colour\n\nThe hall paint is a warm grey, eggshell finish.\n');
    expect((await lost.capture('the hall paint is a warm grey')).json()).toMatchObject({ code: 'item_changed' });
    expect((await lost.undo()).json()).toMatchObject({ code: 'item_changed' });
    expect(lost.dictated()).toEqual([path]);
    expect(lost.client.delete).not.toHaveBeenCalled();
  });

  it('never adopts or undoes a task line that is not exactly the one it planned', async () => {
    // The task is written but its receipt is not; the owner then edits it before the retry.
    const edited = fixture(async () => JSON.stringify({ kind: 'task', confidence: 0.9, title: 'Buy coffee beans' }));
    edited.failures.complete = 1;
    expect((await edited.capture('buy coffee beans tomorrow at nine')).statusCode).toBe(503);
    const ownerEdit = edited.files.get(taskList)!.replace('Buy coffee beans', 'Buy decaf beans');
    edited.files.set(taskList, ownerEdit);
    expect((await edited.capture('buy coffee beans tomorrow at nine')).json()).toMatchObject({ code: 'item_changed' });
    expect((await edited.undo()).json()).toMatchObject({ code: 'item_changed' });
    expect(edited.files.get(taskList)).toBe(ownerEdit);

    // An unrelated line already carries this capture's identity: nothing is added, claimed or deleted.
    const unrelated = fixture(async () => JSON.stringify({ kind: 'task', confidence: 0.9, title: 'Buy coffee beans' }));
    const foreign = `${taskListContent}- [ ] Renew the passport 🆔 ${secondId}\n`;
    unrelated.files.set(taskList, foreign);
    expect((await unrelated.capture('buy coffee beans tomorrow at nine', secondId)).json()).toMatchObject({ code: 'item_changed' });
    expect((await unrelated.undo(secondId)).json()).toMatchObject({ code: 'item_changed' });
    expect(unrelated.files.get(taskList)).toBe(foreign);
    expect(unrelated.client.write).not.toHaveBeenCalled();
  });

  it('lets parallel attempts follow one stored choice, so a capture never becomes both a task and a note', async () => {
    let arrived = 0;
    let release!: () => void;
    const both = new Promise<void>((resolve) => { release = resolve; });
    const answers = [JSON.stringify({ error: 'no_task' }), parsedTask];
    const parallel = fixture(async () => JSON.stringify({ kind: 'task', confidence: 0.9, title: 'Buy coffee beans' }), async () => {
      const answer = answers[arrived]!;
      arrived += 1;
      if (arrived === 2) release();
      await both;
      return answer;
    });
    const [first, second] = await Promise.all([
      parallel.capture('buy coffee beans tomorrow at nine'), parallel.capture('buy coffee beans tomorrow at nine'),
    ]);
    expect(arrived).toBe(2);
    expect(first.json().kind).toBe(second.json().kind);
    const tasksAdded = parseTodosWithContext(parallel.files.get(taskList)!, taskList).length - 1;
    expect(tasksAdded + parallel.dictated().length).toBe(1);
  });

  it('keeps the words as a literal note and says so when the model is unsure or unavailable', async () => {
    const unsure = fixture(async () => JSON.stringify({ kind: 'order', confidence: 0.4, title: 'Garage door' }));
    const response = (await unsure.capture('the garage door thing')).json();
    expect(response).toMatchObject({ kind: 'note', decidedBy: 'fallback', fallbackReason: 'unsure', undoable: true });
    expect(response.summary).toContain('not sure');

    const down = fixture(async () => { throw new Error('model offline'); });
    const saved = await down.capture('50% off paint\n- [ ] buy milk');
    expect(saved.json()).toMatchObject({ kind: 'note', fallbackReason: 'model_unavailable' });
    const [path] = down.dictated();
    expect(path).toBe('Personal/Dictated/2026-12-12 1100 50 off paint 0f8c2d4e.md');
    expect(down.files.get(path!)).toContain('\\- [ ] buy milk');
    expect(parseTodosWithContext(down.files.get(path!)!, path!)).toEqual([]);

    const parserDown = fixture(async () => JSON.stringify({ kind: 'task', confidence: 0.9, title: 'Buy coffee beans' }),
      async () => { throw new Error('parser offline'); });
    expect((await parserDown.capture('buy coffee beans tomorrow')).json()).toMatchObject({ kind: 'note', fallbackReason: 'model_unavailable' });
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
