import { generateKeyPairSync } from 'node:crypto';
import { connect, createServer, type IncomingHttpHeaders } from 'node:http2';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { coreModule } from '../core/index.js';
import { classifyResultStatus } from '../pi/action-outcome.js';
import { createLogger } from '../logging.js';
import { coreGroup } from '../pi/conformance/groups/core.testkit.js';
import { buildConformanceWorld } from '../pi/conformance/world.testkit.js';
import { createApprovalNotificationSender, type ApprovalNotificationSender } from '../push/approval-notifications.js';
import { createMemoryGroceryStore } from './groceries.testkit.js';
import { createGroceriesModule, groceryPhoneBodyLimit, groceryWakePayload } from './index.js';
import type { GroceryChange, GroceryItem, GroceryState } from './state.js';
import { createGroceryStore } from './store.js';
import { createGroceryTool } from './tool.js';

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const ownerToken = `${['Bear', 'er'].join('')} ${['a', 'b', 'c'].join('.')}`;
const owner = { objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' };
const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.close())); });

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const linkA = id(1);
const linkB = id(2);
const keyA = 'a'.repeat(43);
const keyB = 'b'.repeat(43);
const token = 'ab'.repeat(32);
const item = (n: number, title: string, completed = false, revision = 'r0'): GroceryItem => ({ id: id(100 + n), title, completed, revision });
const milk = item(1, 'Milk');

function fixture(options: { principal?: typeof owner; sender?: ApprovalNotificationSender; dispatch?: boolean } = {}) {
  const memory = createMemoryGroceryStore(config.auth.ownerObjectId);
  const sent: { token: string; payload: Buffer; delivery: string | undefined }[] = [];
  const logs: string[] = [];
  const recorded: Record<string, unknown>[] = [];
  const sender: ApprovalNotificationSender = options.sender ?? {
    async send(deviceToken, payload, _expiresAt, _signal, _id, delivery) {
      sent.push({ token: deviceToken, payload, delivery });
      return { accepted: true, invalidToken: false };
    },
  };
  const module = createGroceriesModule({ store: memory.store, sender });
  const logger = createLogger(config, undefined, new Writable({ write(chunk, _encoding, done) { logs.push(String(chunk)); done(); } }));
  const app = buildApp(config, logger, {
    modules: [...(options.dispatch ? [coreModule] : []), module],
    auth: async () => options.principal ?? owner,
    ...(options.dispatch ? {
      toolCallStore: { record: async (call: Record<string, unknown>) => { recorded.push(call); } } as never,
    } : {}),
  });
  apps.push(app);
  const call = async (method: 'GET' | 'POST', url: string, payload?: unknown, headers: Record<string, string> = {}) => {
    const response = await app.inject({
      method, url, headers: { authorization: ownerToken, ...headers },
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
    return { status: response.statusCode, body: response.json() as GroceryState & { error?: string }, raw: response.body, headers: response.headers };
  };
  const get = async () => (await call('GET', '/groceries')).body;
  const link = (input: { linkId?: string; previousLinkId?: string | null; items?: GroceryItem[]; key?: string; apnsToken?: string } = {}) =>
    call('POST', '/groceries/link', {
      linkId: input.linkId ?? linkA, previousLinkId: input.previousLinkId ?? null, name: 'Groceries',
      items: input.items ?? [milk], ...(input.apnsToken ? { apnsToken: input.apnsToken } : {}),
    }, { 'x-grocery-key': input.key ?? keyA });
  const sync = (input: {
    items: GroceryItem[]; receipts?: { requestId: string; status: string }[]; status?: string; linkId?: string; key?: string; apnsToken?: string;
  }) => call('POST', '/groceries/sync', {
    linkId: input.linkId ?? linkA, name: 'Groceries', status: input.status ?? 'linked', items: input.items, receipts: input.receipts ?? [],
    ...(input.apnsToken ? { apnsToken: input.apnsToken } : {}),
  }, { 'x-grocery-key': input.key ?? keyA });
  const change = (body: Record<string, unknown>) => call('POST', '/groceries/changes', { linkId: linkA, ...body });
  const tool = async (args: Record<string, unknown>, messageId = '7') => {
    const registered = app.jarvisTools.get('grocery_list')!;
    return await registered.execute(args, { headers: { 'x-jarvis-message-id': messageId } } as never, new AbortController().signal) as Record<string, unknown>;
  };
  const raw = () => memory.rows.get(`grocery.list.${config.auth.ownerObjectId.toLowerCase()}`)!;
  return { app, call, get, link, sync, change, tool, sent, logs, recorded, memory, raw };
}

/** The linked iPhone's side of the contract, against a fake Apple list that collaborators can edit. */
function fakePhone(f: ReturnType<typeof fixture>, start: GroceryItem[]) {
  const apple = new Map(start.map(entry => [entry.id, entry]));
  const saved = new Map<string, string>();
  let revision = 0;
  const write = (entry: GroceryItem, patch: Partial<GroceryItem>) => {
    const next = { ...entry, ...patch, revision: `apple-${++revision}` };
    apple.set(next.id, next);
    return next.revision;
  };
  return {
    apple,
    collaborator: (itemId: string, patch: Partial<GroceryItem>) => write(apple.get(itemId)!, patch),
    async drain(afterWrite?: () => void) {
      const receipts: { requestId: string; status: string }[] = [];
      for (const change of (await f.get()).changes.filter(entry => entry.status === 'pending')) {
        const current = change.itemId ? apple.get(change.itemId) : undefined;
        const expected = change.afterRequestId ? saved.get(change.afterRequestId) : change.expectedRevision;
        if (change.kind === 'add') {
          const added = item(500 + revision, change.title!);
          saved.set(change.requestId, write(added, {}));
        } else if (!current || expected === undefined || current.revision !== expected) {
          receipts.push({ requestId: change.requestId, status: 'conflict' });
          continue;
        } else {
          saved.set(change.requestId, write(current,
            change.kind === 'rename' ? { title: change.title! } : { completed: change.kind === 'complete' }));
        }
        receipts.push({ requestId: change.requestId, status: 'confirmed' });
        afterWrite?.();
        afterWrite = undefined;
      }
      return f.sync({ items: [...apple.values()], receipts });
    },
  };
}

const statuses = (state: GroceryState) => state.changes.map((change: GroceryChange) => change.status);

/** Other devices keep editing until anything older has left the history: queued through the route, confirmed by the phone. */
async function otherEdits(f: ReturnType<typeof fixture>, count: number) {
  for (let start = 0; start < count; start += 100) {
    const batch = Array.from({ length: Math.min(100, count - start) }, (_, n) => id(4000 + start + n));
    for (const requestId of batch) await f.change({ requestId, kind: 'complete', itemId: milk.id, expectedRevision: 'r0' });
    await f.sync({ items: [milk], receipts: batch.map(requestId => ({ requestId, status: 'confirmed' })) });
  }
}

describe('delayed replays after the histories have rolled over', () => {
  const add = { requestId: id(3000), kind: 'add', title: 'Eggs' };
  const outcomesOf = (state: GroceryState, requestId: string) =>
    state.changes.filter(change => change.requestId === requestId).map(change => change.status);

  it.each(['confirmed', 'uncertain', 'failed', 'conflict'])('never queues a %s add again, and reports what became of it', async status => {
    const f = fixture();
    await f.link();
    await f.change(add); // The answer never reaches the PC.
    await f.sync({ items: [milk], receipts: [{ requestId: add.requestId, status }] });
    await otherEdits(f, 501);
    // Only what Apple confirmed leaves the list; anything else is still there on the next read.
    const listed = status === 'confirmed' ? [] : [status];
    expect(outcomesOf(await f.get(), add.requestId)).toEqual(listed);

    const replay = await f.change(add);
    expect(replay.status).toBe(200);
    expect(replay.body.changes.filter(change => change.requestId === add.requestId)).toEqual([{ ...add, status }]);
    const after = await f.get();
    expect(outcomesOf(after, add.requestId)).toEqual(listed);
    expect(statuses(after)).not.toContain('pending');
    // The phone has forgotten it as well, so only the server's memory keeps it off the list.
    const phone = fakePhone(f, [milk]);
    await phone.drain();
    expect([...phone.apple.values()].map(entry => entry.title)).toEqual(['Milk']);

    expect((await f.change({ ...add, title: 'Bacon' })).body.error).toBe('grocery_request_reused');
  });

  it('keeps warning about and guarding a possibly saved add until Apple confirms that title', async () => {
    const f = fixture();
    await f.link();
    await f.tool({ operation: 'add', titles: ['Eggs'] }, '40');
    const [queued] = (await f.get()).changes;
    await f.sync({ items: [milk], receipts: [{ requestId: queued!.requestId, status: 'uncertain' }] });
    await otherEdits(f, 501);
    const read = await f.tool({ operation: 'read' });
    expect(read.unconfirmed).toEqual([expect.objectContaining({ title: 'Eggs', status: 'uncertain' })]);
    const spoken = f.app.jarvisTools.get('grocery_list')!.readout!(read, { operation: 'read' }, 'en');
    expect(spoken).toContain('Could not confirm: Eggs.');
    // The same turn again, and a new request for the same title.
    expect(await f.tool({ operation: 'add', titles: ['Eggs'] }, '40')).toMatchObject({ status: 'unverified', replayed: true });
    expect(await f.tool({ operation: 'add', titles: ['eggs'] }, '41')).toMatchObject({ status: 'unverified' });
    expect(statuses(await f.get())).not.toContain('pending');

    await f.change({ requestId: id(3001), kind: 'add', title: 'Eggs' });
    await f.sync({ items: [milk, item(2, 'Eggs')], receipts: [{ requestId: id(3001), status: 'confirmed' }] });
    const settled = await f.get();
    expect(outcomesOf(settled, queued!.requestId)).toEqual([]);
    expect(outcomesOf(settled, id(3001))).toEqual(['confirmed']);
    // Settled is not forgotten: the first request still reports what is known about it, until the phone says more.
    const first = { requestId: queued!.requestId, kind: 'add', title: 'Eggs' };
    expect((await f.change(first)).body.changes).toContainEqual({ ...first, status: 'uncertain', superseded: true });
    await f.sync({ items: [milk, item(2, 'Eggs')], receipts: [{ requestId: queued!.requestId, status: 'failed' }] });
    expect((await f.change(first)).body.changes).toContainEqual({ ...first, status: 'failed', superseded: true });
  });

  it.each(['uncertain', 'failed', 'conflict'])('marks a %s add that a later confirmed one settled, without calling it saved', async status => {
    const f = fixture();
    await f.link();
    await f.change(add); // The reply is lost.
    await f.sync({ items: [milk], receipts: [{ requestId: add.requestId, status }] });
    // Still unresolved: listed, and a replay carries no mark.
    expect((await f.change(add)).body.changes).toEqual([{ ...add, status }]);
    await f.change({ requestId: id(3001), kind: 'add', title: 'eggs' });
    await f.sync({ items: [milk, item(2, 'eggs')], receipts: [{ requestId: id(3001), status: 'confirmed' }] });
    expect((await f.get()).changes.map(change => change.requestId)).toEqual([id(3001)]);
    await otherEdits(f, 201);

    const replayed = async () => (await f.change(add)).body.changes.filter(change => change.requestId === add.requestId);
    expect(await replayed()).toEqual([{ ...add, status, superseded: true }]);
    expect(await replayed()).toEqual([{ ...add, status, superseded: true }]);
    const after = await f.get();
    expect(outcomesOf(after, add.requestId)).toEqual([]);
    expect(statuses(after)).not.toContain('pending');
    expect(f.raw()).not.toContain('"title":"Eggs"');
    expect((await f.change({ ...add, title: 'Bacon' })).body.error).toBe('grocery_request_reused');
    await f.link({ linkId: linkB, previousLinkId: linkA, key: keyB });
    expect((await f.change(add)).body.error).toBe('grocery_link_changed');
  });

  it('marks only what a later edit settled, not what lost its row or merely aged out', async () => {
    const f = fixture();
    const bread = item(2, 'Bread');
    await f.link({ items: [milk, bread] });
    const tick = { requestId: id(3002), kind: 'complete', itemId: milk.id, expectedRevision: 'r0' };
    const gone = { requestId: id(3003), kind: 'rename', itemId: bread.id, expectedRevision: 'r0', title: 'Rye bread' };
    const untick = { requestId: id(3004), kind: 'reopen', itemId: milk.id, expectedRevision: 'r0' };
    await f.change(tick);
    await f.change(gone);
    await f.sync({ items: [milk, bread], receipts: [tick, gone].map(({ requestId }) => ({ requestId, status: 'uncertain' })) });
    await f.change(untick);
    await f.sync({ items: [milk, bread], receipts: [{ requestId: untick.requestId, status: 'confirmed' }] });
    await f.sync({ items: [milk] });
    await otherEdits(f, 201);
    const replayed = async (request: typeof tick | typeof gone) =>
      (await f.change(request)).body.changes.find(change => change.requestId === request.requestId);
    expect(await replayed(tick)).toEqual({ ...tick, status: 'uncertain', superseded: true });
    expect(await replayed(gone)).toEqual({ ...gone, status: 'uncertain' });
    expect(await replayed(untick)).toEqual({ ...untick, status: 'confirmed' });
  });

  it('tells a repeated turn that a later edit settled it, without calling the first one saved', async () => {
    const f = fixture();
    await f.link();
    const args = { operation: 'add', titles: ['Eggs', 'Jam'] };
    await f.tool(args, '40');
    await f.tool({ operation: 'complete', item: 'Milk' }, '41');
    const [eggs, jam, tick] = (await f.get()).changes;
    await f.sync({ items: [milk], receipts: [
      { requestId: eggs!.requestId, status: 'uncertain' }, { requestId: jam!.requestId, status: 'failed' },
      { requestId: tick!.requestId, status: 'uncertain' },
    ] });
    await f.change({ requestId: id(3001), kind: 'add', title: 'Eggs' });
    await f.change({ requestId: id(3005), kind: 'add', title: 'Jam' });
    await f.change({ requestId: id(3006), kind: 'reopen', itemId: milk.id, expectedRevision: 'r0' });
    await f.sync({ items: [milk], receipts: [3001, 3005, 3006].map(n => ({ requestId: id(n), status: 'confirmed' })) });

    expect(await f.tool({ operation: 'complete', item: 'Milk' }, '41')).toEqual({
      status: 'unchanged', replayed: true, superseded: true,
      confirmation: 'I could not confirm the earlier change to "Milk", but a later one was saved on "Groceries" in Apple Reminders.',
    });
    expect(await f.tool(args, '40')).toEqual({
      status: 'unchanged', list: 'Groceries',
      outcomes: [{ title: 'Eggs', status: 'unchanged', superseded: true }, { title: 'Jam', status: 'unchanged', superseded: true }],
      confirmation: 'Later requests saved "Eggs", "Jam" on "Groceries"; the earlier ones were not confirmed.',
    });
    expect((await f.tool({ operation: 'read' })).unconfirmed).toEqual([]);
    expect(statuses(await f.get())).not.toContain('pending');
  });

  it('takes later phone evidence for a listed edit instead of repeating the doubt', async () => {
    const f = fixture();
    await f.link();
    await f.change(add);
    await f.sync({ items: [milk], receipts: [{ requestId: add.requestId, status: 'uncertain' }] });
    await otherEdits(f, 501);
    await f.sync({ items: [milk, item(2, 'Eggs')], receipts: [{ requestId: add.requestId, status: 'confirmed' }] });
    expect(statuses(await f.get())).not.toContain('uncertain');
    expect(outcomesOf((await f.change(add)).body, add.requestId)).toEqual(['confirmed']);
    expect(statuses(await f.get())).not.toContain('pending');
  });

  it('settles an unconfirmed row edit after a later confirmed one, or when its row has left the list', async () => {
    const f = fixture();
    const bread = item(2, 'Bread');
    await f.link({ items: [milk, bread] });
    const edit = (n: number, kind: string, itemId: string, title?: string) =>
      f.change({ requestId: id(n), kind, itemId, expectedRevision: 'r0', ...(title ? { title } : {}) });
    await edit(3002, 'complete', milk.id);
    await edit(3003, 'rename', milk.id, 'Oat milk');
    await edit(3004, 'rename', bread.id, 'Rye bread');
    const refused = [3002, 3003, 3004].map(n => ({ requestId: id(n), status: 'failed' }));
    await f.sync({ items: [milk, bread], receipts: refused });
    // Unticking settles the failed tick, not the failed rename.
    await edit(3005, 'reopen', milk.id);
    await f.sync({ items: [milk, bread], receipts: [{ requestId: id(3005), status: 'confirmed' }] });
    expect((await f.get()).changes.map(change => change.requestId)).toEqual([id(3003), id(3004), id(3005)]);
    // The bread row is deleted in Apple: there is nothing left to redo, and its new name is not kept.
    await f.sync({ items: [milk] });
    expect((await f.get()).changes.map(change => change.requestId)).toEqual([id(3003), id(3005)]);
    expect(f.raw()).not.toMatch(/bread/iu);
  });

  it('shows an edit of a deleted row as not applied before letting it go', async () => {
    const f = fixture();
    const bread = item(2, 'Bread');
    await f.link({ items: [milk, bread] });
    await f.change({ requestId: id(3006), kind: 'complete', itemId: bread.id, expectedRevision: 'r0' });
    const reported = await f.sync({ items: [milk], receipts: [{ requestId: id(3006), status: 'conflict' }] });
    expect(statuses(reported.body)).toEqual(['conflict']);
    expect(statuses((await f.sync({ items: [milk] })).body)).toEqual([]);
  });

  it('reports each item of a repeated turn as it stands', async () => {
    const f = fixture();
    await f.link();
    const args = { operation: 'add', titles: ['Eggs', 'Jam', 'Tea', 'Rice', 'Oats'] };
    await f.tool(args, '50');
    const ids = Object.fromEntries((await f.get()).changes.map(change => [change.title, change.requestId]));
    await f.sync({ items: [milk, item(2, 'Rice')], receipts: [
      { requestId: ids.Eggs!, status: 'failed' }, { requestId: ids.Jam!, status: 'uncertain' },
      { requestId: ids.Tea!, status: 'conflict' }, { requestId: ids.Rice!, status: 'confirmed' },
    ] });
    const repeat = await f.tool(args, '50');
    expect(repeat).toMatchObject({ status: 'unverified', outcomes: [
      { title: 'Eggs', status: 'failed' }, { title: 'Jam', status: 'unverified' }, { title: 'Tea', status: 'conflict' },
      { title: 'Rice', status: 'already_saved' }, { title: 'Oats', status: 'pending' },
    ] });
    // None of them reads as a write this call completed.
    for (const { status } of repeat.outcomes as { status: string }[]) {
      expect(['requested_or_queued', 'unverified', 'not_done', 'unchanged']).toContain(classifyResultStatus(status));
    }
    expect(repeat).not.toHaveProperty('queued');
    expect(repeat.confirmation).toBe('I could not confirm whether "Jam" was saved; check "Groceries" before adding again. ' +
      '"Eggs" was not saved in Apple Reminders. "Tea" was not added because the list changed meanwhile. ' +
      '"Oats" already waiting to be added. "Rice" already saved on "Groceries" in Apple Reminders.');
  });

  it('never brings a replaced link back after more than fifty others, and keeps no titles', async () => {
    const f = fixture();
    await f.link();
    await f.change(add);
    await f.sync({ items: [milk], receipts: [{ requestId: add.requestId, status: 'uncertain' }] });
    let previous = linkA;
    for (let n = 1; n <= 51; n += 1) {
      const relinked = await f.link({ linkId: id(5000 + n), previousLinkId: previous, key: keyB });
      expect(relinked.body.changes).toEqual([]);
      previous = id(5000 + n);
    }
    await f.call('POST', '/groceries/unlink', { linkId: previous }, { 'x-grocery-key': keyB });
    expect(f.raw()).not.toMatch(/Milk|Eggs/u);
    expect((await f.link()).body.error).toBe('grocery_link_changed');
    expect((await f.change(add)).body.error).toBe('grocery_link_changed');
    expect(await f.get()).toEqual({ link: null, items: [], changes: [] });
  });
});

describe('shared grocery list routes', () => {
  it('is empty without a link and never returns or logs the phone key or wake token', async () => {
    const f = fixture();
    const empty = await f.call('GET', '/groceries');
    expect(empty.body).toEqual({ link: null, items: [], changes: [] });
    expect(empty.headers['cache-control']).toContain('no-store');
    const linked = await f.link({ apnsToken: token.toUpperCase() });
    expect(linked.status).toBe(200);
    expect(linked.body.link).toMatchObject({ id: linkA, name: 'Groceries', status: 'linked' });
    expect(Date.parse(linked.body.link!.syncedAt)).not.toBeNaN();
    const read = await f.call('GET', '/groceries');
    for (const text of [linked.raw, read.raw, f.logs.join('')]) {
      expect(text).not.toContain(keyA);
      expect(text).not.toContain(token);
      expect(text).not.toContain('keyHash');
      expect(text).not.toContain('apnsToken');
    }
    expect(f.raw()).not.toContain(keyA);
  });

  it('answers only the owner, and proves phone calls with the current link key', async () => {
    const stranger = fixture({ principal: { ...owner, objectId: id(9) } });
    expect((await stranger.call('GET', '/groceries')).status).toBe(403);
    expect((await stranger.link()).status).toBe(403);
    const f = fixture();
    expect((await f.call('POST', '/groceries/link', { linkId: linkA, previousLinkId: null, name: 'G', items: [] })).body.error).toBe('grocery_key_rejected');
    await f.link();
    for (const response of [await f.sync({ items: [], key: keyB }), await f.link({ key: keyB }),
      await f.call('POST', '/groceries/unlink', { linkId: linkA }, { 'x-grocery-key': keyB })]) {
      expect(response).toMatchObject({ status: 409, body: { error: 'grocery_key_rejected' } });
    }
    expect((await f.get()).items).toEqual([milk]);
  });

  it('queues an edit until the linked phone confirms it, and repeats never add it twice', async () => {
    const f = fixture();
    await f.link();
    const add = { requestId: id(20), kind: 'add', title: 'Eggs' };
    const [first, second] = await Promise.all([f.change(add), f.change(add)]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect((await f.change(add)).body.changes).toEqual([{ requestId: id(20), kind: 'add', title: 'Eggs', status: 'pending' }]);
    expect((await f.change({ ...add, title: 'Bacon' })).body.error).toBe('grocery_request_reused');
    // Delayed confirmation: a sync without the receipt keeps it pending, and Apple's items stay authoritative.
    expect(statuses((await f.sync({ items: [milk] })).body)).toEqual(['pending']);
    expect(statuses((await f.sync({ items: [milk], receipts: [{ requestId: id(20), status: 'uncertain' }] })).body)).toEqual(['uncertain']);
    const eggs = item(2, 'Eggs');
    const confirmed = await f.sync({ items: [milk, eggs], receipts: [{ requestId: id(20), status: 'confirmed' }] });
    expect(statuses(confirmed.body)).toEqual(['confirmed']);
    expect(confirmed.body.items).toEqual([milk, eggs]);
    const late = await f.sync({ items: [milk, eggs], receipts: [{ requestId: id(20), status: 'failed' }, { requestId: id(99), status: 'confirmed' }] });
    expect(statuses(late.body)).toEqual(['confirmed']);
    expect(statuses((await f.change(add)).body)).toEqual(['confirmed']);
  });

  it('serialises concurrent edits and syncs without losing any of them', async () => {
    const f = fixture();
    await f.link();
    const results = await Promise.all([
      ...[1, 2, 3, 4, 5].map(n => f.change({ requestId: id(30 + n), kind: 'add', title: `Item ${n}` })),
      f.sync({ items: [milk, item(3, 'Bread')] }),
    ]);
    expect(results.map(result => result.status)).toEqual([200, 200, 200, 200, 200, 200]);
    const state = await f.get();
    expect(state.changes.map(change => change.title).sort()).toEqual(['Item 1', 'Item 2', 'Item 3', 'Item 4', 'Item 5']);
    expect(state.items.map(entry => entry.title)).toEqual(['Milk', 'Bread']);
  });

  it('keeps same-name items apart, preserves blank titles and reports a stale edit as a conflict', async () => {
    const f = fixture();
    const twin = item(2, 'Milk');
    const blank = item(3, '', true);
    await f.link({ items: [milk, twin, blank] });
    await f.change({ requestId: id(40), kind: 'complete', itemId: twin.id, expectedRevision: 'r0' });
    await f.change({ requestId: id(41), kind: 'rename', itemId: milk.id, expectedRevision: 'older', title: 'Oat milk' });
    const state = await f.get();
    expect(statuses(state)).toEqual(['pending', 'conflict']);
    expect(state.changes[0]).toMatchObject({ itemId: twin.id });
    expect(state.items[2]).toEqual(blank);
    expect((await f.change({ requestId: id(42), kind: 'add', title: '  ' })).status).toBe(400);
    expect((await f.change({ requestId: id(43), kind: 'complete', itemId: milk.id })).body.error).toBe('grocery_change_invalid');
    expect((await f.change({ requestId: id(44), kind: 'add', title: 'X', afterRequestId: id(40) })).body.error).toBe('grocery_change_invalid');
  });

  it('applies a check then reopen made while the phone slept, and conflicts both after a collaborator edit', async () => {
    const run = async (collaboratorEdit: 'none' | 'before' | 'between') => {
      const f = fixture();
      await f.link();
      const phone = fakePhone(f, [milk]);
      await f.change({ requestId: id(50), kind: 'complete', itemId: milk.id, expectedRevision: 'r0' });
      if (collaboratorEdit === 'before') phone.collaborator(milk.id, { title: 'Whole milk' });
      // The user sees "ticking off" and changes their mind: same confirmed revision, built on the waiting edit.
      const reopen = await f.change({ requestId: id(51), kind: 'reopen', itemId: milk.id, expectedRevision: 'r0', afterRequestId: id(50) });
      expect(statuses(reopen.body)).toEqual(['pending', 'pending']);
      expect(reopen.body.changes[1]).toMatchObject({ afterRequestId: id(50) });
      await phone.drain(collaboratorEdit === 'between' ? () => phone.collaborator(milk.id, { title: 'Whole milk' }) : undefined);
      return { state: await f.get(), apple: phone.apple.get(milk.id)! };
    };
    const clean = await run('none');
    expect(statuses(clean.state)).toEqual(['confirmed', 'confirmed']);
    expect(clean.apple).toMatchObject({ completed: false, title: 'Milk' });
    const before = await run('before');
    expect(statuses(before.state)).toEqual(['conflict', 'conflict']);
    expect(before.apple).toMatchObject({ completed: false, title: 'Whole milk' });
    const between = await run('between');
    expect(statuses(between.state)).toEqual(['confirmed', 'conflict']);
    expect(between.apple).toMatchObject({ completed: true, title: 'Whole milk' });
  });

  it('accepts only an exact chain: the latest edit of the same item, in this link', async () => {
    const f = fixture();
    const bread = item(2, 'Bread');
    await f.link({ items: [milk, bread] });
    const edit = (n: number, extra: Record<string, unknown>) =>
      f.change({ requestId: id(n), kind: 'reopen', itemId: milk.id, expectedRevision: 'r0', ...extra });
    await f.change({ requestId: id(60), kind: 'complete', itemId: milk.id, expectedRevision: 'r0' });
    await edit(61, { afterRequestId: id(60) });
    const branches = [
      await edit(62, { kind: 'rename', title: 'Oat', afterRequestId: id(60) }), // a second branch from the same edit
      await edit(63, { itemId: bread.id, afterRequestId: id(61) }), // another item
      await edit(64, { afterRequestId: id(98) }), // unknown
      await edit(65, { expectedRevision: 'older', afterRequestId: id(61) }),
    ];
    expect(branches.map(result => result.body.changes.at(-1)!.status)).toEqual(['conflict', 'conflict', 'conflict', 'conflict']);
    const third = await edit(66, { kind: 'complete', afterRequestId: id(61) });
    expect(third.body.changes.at(-1)!.status).toBe('pending');
    // An independent write is never chained for the caller.
    expect((await edit(67, { kind: 'complete' })).body.changes.at(-1)).not.toHaveProperty('afterRequestId');
    const refused = await f.sync({ items: [milk, bread], receipts: [{ requestId: id(60), status: 'conflict' }] });
    expect(Object.fromEntries(refused.body.changes.map(change => [change.requestId, change.status])))
      .toMatchObject({ [id(60)]: 'conflict', [id(61)]: 'conflict', [id(66)]: 'conflict', [id(67)]: 'pending' });
  });

  it('never moves an edit or a phone to another link', async () => {
    const f = fixture();
    await f.link();
    await f.change({ requestId: id(70), kind: 'add', title: 'Eggs' });
    expect((await f.link({ linkId: linkB, key: keyB })).body.error).toBe('grocery_link_changed');
    expect((await f.link({ linkId: linkB, previousLinkId: id(3), key: keyB })).status).toBe(409);
    const relinked = await f.link({ linkId: linkB, previousLinkId: linkA, key: keyB, items: [item(9, 'Soap')] });
    expect(relinked.body).toMatchObject({ link: { id: linkB }, changes: [] });
    expect((await f.change({ requestId: id(71), kind: 'add', title: 'Eggs' })).body.error).toBe('grocery_link_changed');
    expect((await f.sync({ items: [milk] })).body.error).toBe('grocery_link_changed');
    expect((await f.call('POST', '/groceries/refresh', { linkId: linkA })).status).toBe(409);
    // A delayed replay of the first link request cannot bring the old list back.
    expect((await f.link({ previousLinkId: linkB })).body.error).toBe('grocery_link_changed');
    expect((await f.call('POST', '/groceries/unlink', { linkId: linkA }, { 'x-grocery-key': keyA })).body.link).toMatchObject({ id: linkB });
  });

  it('drops the cached list on revoked access and unlink, and keeps queued edits only while linked', async () => {
    const f = fixture();
    const first = (await f.link()).body.link!.syncedAt;
    await f.change({ requestId: id(80), kind: 'add', title: 'Eggs' });
    const revoked = await f.sync({ items: [milk], status: 'needsAccess' });
    expect(revoked.body).toMatchObject({ link: { status: 'needsAccess', syncedAt: first }, items: [] });
    expect(statuses(revoked.body)).toEqual(['pending']);
    expect(f.raw()).not.toContain('Milk');
    expect((await f.sync({ items: [milk] })).body.items).toEqual([milk]);
    const unlink = () => f.call('POST', '/groceries/unlink', { linkId: linkA }, { 'x-grocery-key': keyA });
    expect((await unlink()).body).toEqual({ link: null, items: [], changes: [] });
    expect((await unlink()).status).toBe(200);
    expect(f.raw()).not.toMatch(/Milk|Eggs/u);
    expect((await f.change({ requestId: id(81), kind: 'add', title: 'Eggs' })).status).toBe(409);
    expect((await f.sync({ items: [milk] })).status).toBe(409);
    expect((await f.link({ linkId: linkB, key: keyB })).status).toBe(200);
  });

  it('refuses malformed or oversized syncs explicitly and keeps the last complete list', async () => {
    const f = fixture();
    await f.link();
    const big = Array.from({ length: 2_200 }, (_, n) => item(n + 1, 'x'.repeat(4_000)));
    expect(JSON.stringify(big).length).toBeGreaterThan(groceryPhoneBodyLimit);
    expect((await f.sync({ items: big })).body.error).toBe('grocery_payload_too_large');
    expect((await f.sync({ items: [item(1, 'Eggs', false, 'r'.repeat(501))] })).body.error).toBe('grocery_payload_invalid');
    expect((await f.sync({ items: [milk, milk] })).body.error).toBe('grocery_change_invalid');
    expect((await f.call('POST', '/groceries/link', { linkId: linkB, name: 'G', items: [] }, { 'x-grocery-key': keyB })).body.error)
      .toBe('grocery_payload_invalid');
    expect((await f.change({ requestId: id(90).toUpperCase().replace('0000', 'ABCD'), kind: 'add', title: 'Eggs' })).body.error)
      .toBe('grocery_payload_invalid');
    expect(await f.get()).toMatchObject({ items: [milk], changes: [] });
    const many = Array.from({ length: 3_000 }, (_, n) => item(n + 1, `Thing ${n}`, n > 5));
    expect((await f.sync({ items: many })).body.items).toHaveLength(3_000);
    expect((await f.tool({ operation: 'read' })).items).toHaveLength(3_000);
  });

  it('keeps long rows whole and editable from Apple, the client route and PI', async () => {
    const f = fixture();
    const long = `Dinner:\nfresh pasta  ${'p'.repeat(60_000)}`;
    const other = `Breakfast ${'o'.repeat(5_000)}`;
    const rows = [item(1, long), item(2, other)];
    const linked = await f.link({ items: rows });
    expect(linked.body.items.map(entry => entry.title)).toEqual([long, other]);
    const phone = fakePhone(f, rows);
    const [first, second] = rows.map(entry => entry.id);

    // The client route (Windows): rename and tick off, well past any earlier title cap.
    const renamed = `${long} (two packs)`;
    expect((await f.change({ requestId: id(95), kind: 'rename', itemId: first, expectedRevision: 'r0', title: renamed })).status).toBe(200);
    expect((await f.change({ requestId: id(96), kind: 'complete', itemId: second, expectedRevision: 'r0' })).status).toBe(200);
    await phone.drain();
    expect(phone.apple.get(first!)).toMatchObject({ title: renamed, completed: false });
    expect(phone.apple.get(second!)).toMatchObject({ title: other, completed: true });

    // PI: read them whole, rename by id and by the exact long name, tick off by name.
    const read = await f.tool({ operation: 'read' }) as { items: { title: string }[] };
    expect(read.items.map(entry => entry.title)).toEqual([renamed, other]);
    const again = `${renamed}\n${'q'.repeat(2_000)}`;
    expect(await f.tool({ operation: 'rename', itemId: first, title: `  ${again}  ` }, '20')).toMatchObject({ queued: true, title: again });
    expect(await f.tool({ operation: 'reopen', item: other }, '21')).toMatchObject({ queued: true });
    expect(await f.tool({ operation: 'add', titles: [long] }, '22')).toMatchObject({ queued: true, outcomes: [{ title: long, status: 'queued' }] });
    await phone.drain();
    expect(phone.apple.get(first!)!.title).toBe(again);
    expect(phone.apple.get(second!)!.completed).toBe(false);
    expect((await f.get()).items.map(entry => entry.title)).toEqual([again, other, long]);
  });

  it('reaches PI whole through the tool door, however long the rows are', async () => {
    const world = await buildConformanceWorld({ groups: [coreGroup] });
    const turn = world.client.openTurn();
    try {
      await world.client.find(turn, 'grocery list');
      const long = `Milk ${'x'.repeat(40_000)}`;
      expect((await world.client.call(turn, 'grocery_list', { operation: 'rename', item: 'Milk', title: long })).outcome).toBe('ok');
      const read = await world.client.call(turn, 'grocery_list', { operation: 'read' });
      expect(read.truncated).toBe(false);
      expect(read.result).toMatchObject({ unconfirmed: [{ kind: 'rename', title: long }] });
    } finally {
      turn.close();
      await world.close();
    }
  });

  it('sends a silent hint only to the linked phone token and forgets a rejected one', async () => {
    const f = fixture();
    await f.link();
    await f.change({ requestId: id(91), kind: 'add', title: 'Eggs' });
    expect(f.sent).toEqual([]);
    await f.sync({ items: [milk], apnsToken: token });
    await f.change({ requestId: id(92), kind: 'add', title: 'Jam' });
    expect((await f.call('POST', '/groceries/refresh', { linkId: linkA })).status).toBe(200);
    await expect.poll(() => f.sent.length).toBe(2);
    expect(f.sent[0]).toEqual({ token, payload: groceryWakePayload, delivery: 'background' });
    expect(JSON.parse(groceryWakePayload.toString())).toEqual({ aps: { 'content-available': 1 }, groceries: true });

    const rejected = fixture({ sender: { send: async () => ({ accepted: false, invalidToken: true }) } });
    await rejected.link({ apnsToken: token });
    await rejected.call('POST', '/groceries/refresh', { linkId: linkA });
    await expect.poll(() => rejected.raw().includes('apnsToken')).toBe(false);
    expect((await rejected.get()).link).toMatchObject({ id: linkA });
  });

  it('delivers a client edit to APNs as a priority 5 background push, with no alert registration involved', async () => {
    const requests: { headers: IncomingHttpHeaders; body: string }[] = [];
    const server = createServer();
    server.on('stream', (stream, headers) => {
      let body = '';
      stream.on('data', chunk => { body += String(chunk); });
      stream.on('end', () => { requests.push({ headers, body }); stream.respond({ ':status': 200 }); stream.end(); });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const signingKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
      const sender = await createApprovalNotificationSender({ teamId: 'TEAM', keyId: 'KEY', environment: 'sandbox', signingKey },
        Date.now, () => connect(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
      const f = fixture({ sender });
      await f.link({ apnsToken: token });
      await f.change({ requestId: id(97), kind: 'add', title: 'Eggs' });
      await expect.poll(() => requests.length).toBe(1);
      expect(requests[0]!.headers).toMatchObject({
        ':path': `/3/device/${token}`, 'apns-push-type': 'background', 'apns-priority': '5',
        'apns-topic': 'com.danaakesen.jarvis', 'apns-collapse-id': 'jarvis.groceries',
      });
      expect(requests[0]!.body).toBe(groceryWakePayload.toString());
    } finally { server.close(); }
  });
});

describe('grocery_list tool for Chat and Voice', () => {
  it('falls back to ordinary tasks when nothing is linked', async () => {
    const f = fixture();
    for (const args of [{ operation: 'read' }, { operation: 'add', titles: ['Eggs'] }, { operation: 'complete', item: 'Milk' }]) {
      expect(await f.tool(args)).toMatchObject({ status: 'not_configured', message: expect.stringContaining('vault_task_create') });
    }
  });

  it('adds once however often a turn is retried, and never re-sends a possibly saved item', async () => {
    const f = fixture();
    await f.link();
    const args = { operation: 'add', titles: ['Eggs', 'milk', 'Bread'] };
    const [first, again] = await Promise.all([f.tool(args), f.tool(args)]);
    expect(first).toMatchObject({ queued: true });
    expect(again).not.toHaveProperty('queued');
    expect((await f.get()).changes.map(change => change.title)).toEqual(['Eggs', 'Bread']);
    expect(await f.tool({ operation: 'add', titles: ['Eggs'] }, '8')).toMatchObject({ status: 'pending', outcomes: [{ title: 'Eggs', status: 'pending' }] });
    const [eggs] = (await f.get()).changes;
    await f.sync({ items: [milk], receipts: [{ requestId: eggs!.requestId, status: 'uncertain' }] });
    expect(await f.tool({ operation: 'add', titles: ['eggs'] }, '9')).toMatchObject({ status: 'unverified' });
    expect(await f.tool({ operation: 'add', titles: ['Eggs'] }, '7')).toMatchObject({ replayed: true });
    expect((await f.get()).changes).toHaveLength(2);
    expect(await f.tool({ operation: 'add', titles: ['Milk'], allowDuplicate: true }, '10')).toMatchObject({ queued: true });
  });

  it('asks which of two same-name items, and chains a change of mind only when told to', async () => {
    const f = fixture();
    const apples = item(3, 'Apples');
    await f.link({ items: [milk, item(2, 'Milk'), apples] });
    expect(await f.tool({ operation: 'complete', item: 'milk' })).toMatchObject({ status: 'needs_choice' });
    const ticked = await f.tool({ operation: 'complete', item: 'apples' });
    expect(ticked).toMatchObject({ queued: true, confirmation: 'Queued ticking off "Apples" on "Groceries". Waiting for your iPhone to save it in Apple Reminders.' });
    expect(await f.tool({ operation: 'complete', item: 'Apples' }, '8')).toMatchObject({ replayed: true });
    const hint = await f.tool({ operation: 'reopen', item: 'Apples' }, '9');
    expect(hint).toMatchObject({ status: 'needs_previous_change', afterRequestId: ticked.requestId });
    expect((await f.get()).changes).toHaveLength(1);
    expect(await f.tool({ operation: 'reopen', item: 'Apples', afterRequestId: hint.afterRequestId }, '9')).toMatchObject({ queued: true });
    const phone = fakePhone(f, [apples]);
    await phone.drain();
    expect(statuses(await f.get())).toEqual(['confirmed', 'confirmed']);
    expect(phone.apple.get(apples.id)).toMatchObject({ completed: false });
    expect(await f.tool({ operation: 'read' })).toMatchObject({ status: 'ok', list: 'Groceries', unconfirmed: [] });
  });

  it('keeps an edit queued while the iPhone sleeps visible until the phone confirms it', async () => {
    const f = fixture();
    await f.link();
    await f.tool({ operation: 'add', titles: ['Eggs'] }, '60');
    await f.change({ requestId: id(70), kind: 'complete', itemId: milk.id, expectedRevision: 'r0' });
    const waiting = [expect.objectContaining({ title: 'Eggs', status: 'pending' }), expect.objectContaining({ title: 'Milk', status: 'pending' })];
    // Refreshes, reads and a repeated turn settle nothing while the phone is asleep.
    await f.call('POST', '/groceries/refresh', { linkId: linkA });
    await f.tool({ operation: 'add', titles: ['Eggs'] }, '60');
    expect((await f.tool({ operation: 'read' })).unconfirmed).toEqual(waiting);
    expect(statuses(await f.get())).toEqual(['pending', 'pending']);

    await fakePhone(f, [milk]).drain();
    expect(await f.tool({ operation: 'read' })).toMatchObject({
      unconfirmed: [], items: [{ title: 'Eggs', completed: false }, { title: 'Milk', completed: true }],
    });
    expect(statuses(await f.get())).toEqual(['confirmed', 'confirmed']);
  });

  it('runs through the shared tool route with an honest receipt and no list names in the audit', async () => {
    const f = fixture({ dispatch: true });
    await f.link({ apnsToken: token });
    const response = await f.call('POST', '/tools/grocery_list', { operation: 'add', titles: ['Oat milk'] }, { 'x-jarvis-message-id': '12' });
    expect(response.body).toMatchObject({
      outcome: 'ok', confirmation: 'Queued adding "Oat milk" to "Groceries". Waiting for your iPhone to save it in Apple Reminders.',
    });
    await expect.poll(() => f.sent.length).toBe(1);
    expect(f.recorded).toHaveLength(1);
    expect(JSON.stringify(f.recorded)).not.toMatch(/Oat milk|Groceries/u);
    // Something already on the list is said so, and nothing is queued or claimed as written.
    const listed = await f.call('POST', '/tools/grocery_list', { operation: 'add', titles: ['Milk'] }, { 'x-jarvis-message-id': '13' });
    expect(listed.body).toMatchObject({
      outcome: 'ok', confirmation: '"Milk" already on "Groceries".',
      result: { status: 'already_exists', outcomes: [{ title: 'Milk', status: 'already_on_list' }] },
    });
    expect(listed.body).not.toHaveProperty('result.queued');
    expect((await f.get()).changes.map(change => change.title)).toEqual(['Oat milk']);
  });

  it('reports a full queue plainly', async () => {
    const f = fixture();
    await f.link();
    const record = JSON.parse(f.raw()) as { changes: unknown[] };
    record.changes = Array.from({ length: 500 }, (_, n) => ({ requestId: id(1000 + n), kind: 'add', title: `n${n}`, status: 'pending' }));
    f.memory.rows.set(`grocery.list.${config.auth.ownerObjectId.toLowerCase()}`, JSON.stringify(record));
    await expect(f.tool({ operation: 'add', titles: ['Eggs'] })).rejects.toThrow('already waiting');
    expect((await f.change({ requestId: id(2000), kind: 'add', title: 'Eggs' })).body.error).toBe('grocery_queue_full');
    // A client retrying an accepted edit after a lost answer is not turned away.
    expect((await f.change({ requestId: id(1000), kind: 'add', title: 'n0' })).status).toBe(200);
  });

  it('keeps a separate record per owner account', async () => {
    const f = fixture();
    await f.link();
    const other = createGroceryStore(f.memory.settings, id(7))!;
    expect(await other.read()).toMatchObject({ link: null, items: [] });
    const tool = createGroceryTool(other, () => {});
    expect(await tool.execute({ operation: 'read' }, { headers: {} } as never, new AbortController().signal))
      .toMatchObject({ status: 'not_configured' });
  });
});
