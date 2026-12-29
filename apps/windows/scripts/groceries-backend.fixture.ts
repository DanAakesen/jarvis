// The real Windows grocery path against the backend's real /groceries routes, run by scripts/check-groceries-backend.mjs (it copies this
// file to apps/backend/src/groceries/windows-groceries.test.ts in a throwaway export of the backend revision, next to a copy of the Windows
// code). Nothing here is part of the shipped app or the backend.
// Real: the Windows grocery store, the main-process owner handler and request builder, the backend routes, schemas and state rules.
// Simulated: sign-in, Electron, the network (fetch is injected into the app), the settings row (in memory), the iPhone and Apple Reminders.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createMemoryGroceryStore } from './groceries.testkit.js';
import { createGroceriesModule } from './index.js';
import { registerOwnerService } from '../../../windows/electron/owner-service.mjs';
import { createGroceryStore, groceryView } from '../../../windows/src/library/grocery-store.mjs';

const ipc = vi.hoisted(() => ({ handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<any>>() }));
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, run: any) => ipc.handlers.set(name, run), on() {}, removeHandler() {} },
  net: { isOnline: () => true },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (text: string) => Buffer.from(text), decryptString: (bytes: Buffer) => Buffer.from(bytes).toString() },
  desktopCapturer: {}, dialog: {},
}));

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const owner = { objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' };
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const key = 'k'.repeat(43);
type Row = { id: string; title: string; completed: boolean; revision: string };
type Change = { requestId: string; kind: string; itemId?: string; title?: string; expectedRevision?: string; afterRequestId?: string; status: string };

const dir = mkdtempSync(join(tmpdir(), 'jarvis-grocery-backend-'));
const apps: ReturnType<typeof buildApp>[] = [];
let target: ReturnType<typeof buildApp>;
const posts: { status: number; body: any; error?: string }[] = [];
const app = (withGroceries = true) => {
  const memory = createMemoryGroceryStore(config.auth.ownerObjectId);
  const built = buildApp(config, undefined, { modules: withGroceries ? [createGroceriesModule({ store: memory.store })] : [], auth: async () => owner });
  apps.push(built);
  return built;
};

beforeAll(() => {
  writeFileSync(join(dir, 'owner-session.dat'), JSON.stringify({ token: 'a.b.c', name: 'Dan' }));
  registerOwnerService({ owns: () => true, userData: dir, send() {}, artifacts: { clear() {} } } as never);
  vi.stubGlobal('fetch', async (url: URL | string, init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string }) => {
    const { pathname, search } = new URL(url);
    const response = await target.inject({ method: init.method, url: pathname + search, headers: init.headers, ...(init.body ? { payload: init.body } : {}) });
    if (pathname === '/groceries/changes') posts.push({ status: response.statusCode, body: JSON.parse(init.body!), error: response.json().error });
    return new Response(response.body, { status: response.statusCode, headers: { 'content-type': 'application/json' } });
  });
});
afterAll(async () => { vi.unstubAllGlobals(); await Promise.all(apps.map(built => built.close())); rmSync(dir, { recursive: true, force: true }); });

const workspace = (operation: string, input?: unknown) => ipc.handlers.get('owner:workspace')!({}, operation, input);
const wait = () => new Promise(resolve => setTimeout(resolve, 150));

/** The linked iPhone as contract section 16 describes it, against a fake Apple list. */
function iphone(rows: Row[], linkId: string) {
  const apple = new Map(rows.map(row => [row.id, row]));
  const verified = new Map<string, string>();
  let revision = 0;
  const call = async (url: string, payload: object) => {
    const response = await target.inject({ method: 'POST', url, headers: { authorization: 'Bearer a.b.c', 'x-grocery-key': key }, payload });
    expect(response.statusCode, `${url} ${response.body}`).toBe(200);
    return response.json() as { items: Row[]; changes: Change[] };
  };
  const state = async () => (await target.inject({ method: 'GET', url: '/groceries', headers: { authorization: 'Bearer a.b.c' } })).json() as { items: Row[]; changes: Change[] };
  const sync = (receipts: { requestId: string; status: string }[] = [], status = 'linked') =>
    call('/groceries/sync', { linkId, name: 'Groceries', status, items: [...apple.values()], receipts });
  return {
    apple,
    link: (previousLinkId: string | null = null) => call('/groceries/link', { linkId, previousLinkId, name: 'Groceries', items: [...apple.values()] }),
    sync,
    /** Applies the pending edits oldest first: a follow-up only on top of the readback of the edit it names. */
    async apply() {
      const receipts: { requestId: string; status: string }[] = [];
      for (const change of (await state()).changes.filter(entry => entry.status === 'pending')) {
        const row = change.itemId ? apple.get(change.itemId) : undefined;
        const applies = change.kind === 'add' || row && (change.afterRequestId ? verified.get(change.afterRequestId) === row.revision : row.revision === change.expectedRevision);
        if (!applies) { receipts.push({ requestId: change.requestId, status: 'conflict' }); continue; }
        const next = `apple-${++revision}`;
        if (change.kind === 'add') apple.set(id(900 + revision), { id: id(900 + revision), title: change.title!, completed: false, revision: next });
        else apple.set(row!.id, { ...row!, revision: next, ...(change.kind === 'rename' ? { title: change.title! } : { completed: change.kind === 'complete' }) });
        verified.set(change.requestId, next);
        receipts.push({ requestId: change.requestId, status: 'confirmed' });
      }
      return sync(receipts);
    },
  };
}

async function windows() {
  await workspace('saveLocal', { owner: 'Dan', key: 'grocery-edit', value: null });
  const timers: { run: () => void; ms: number }[] = [];
  const store = createGroceryStore({ account: 'Dan', api: { workspace }, hidden: () => true,
    timers: { setTimeout: (run: () => void, ms: number) => timers.push({ run, ms }), clearTimeout: () => {} } });
  await store.start();
  const unwatch = store.watch();
  await wait();
  const row = (itemId: string) => [...groceryView(store.snapshot()).open, ...groceryView(store.snapshot()).done].find(item => item.id === itemId)!;
  return { store, timers, row, problems: () => groceryView(store.snapshot()).problems, read: async () => { await store.read(); await wait(); }, close: () => { unwatch(); store.stop(); } };
}

const MILK = id(10), BREAD = id(11), BLANK = id(12), LONG = id(13);
const longTitle = 'Oat milk without sugar, '.repeat(170).slice(0, 4000);
const list = (): Row[] => [
  { id: MILK, title: 'Milk', completed: false, revision: 'r-milk' }, { id: BREAD, title: 'Bread', completed: true, revision: 'r-bread' },
  { id: BLANK, title: '', completed: false, revision: 'r-blank' }, { id: LONG, title: longTitle, completed: false, revision: 'v'.repeat(500) },
];
const report = (line: string) => console.log('GROCERY ' + line);

it('reads every response shape the backend sends: full rows, long and blank titles, lost access and unlinked', async () => {
  target = app();
  const phone = iphone(list(), id(1));
  let pc = await windows();
  expect(pc.store.snapshot().data?.link).toBeNull();
  await phone.link();
  await pc.read();
  expect(pc.store.snapshot().error).toBe('');
  expect(pc.row(LONG).title).toBe(longTitle);
  expect([pc.row(BLANK).title, pc.row(BREAD).completed]).toEqual(['', true]);
  await phone.sync([], 'needsAccess');
  await pc.read();
  expect([pc.store.snapshot().data?.link?.status, pc.store.snapshot().data?.items.length]).toEqual(['needsAccess', 0]);
  expect(pc.store.toggle(MILK)).toBe(false);
  report('shapes: unlinked, linked (4,000 character title, 500 character revision, blank title), needsAccess without rows');
  pc.close();
});

it('pending predecessor: check then reopen while the phone sleeps ends unchecked on the same row', async () => {
  target = app(); posts.length = 0;
  const phone = iphone(list(), id(2));
  await phone.link();
  const pc = await windows();
  pc.store.toggle(MILK); await wait();
  pc.store.toggle(MILK); await wait();
  expect(posts.map(post => [post.status, post.body.kind, post.body.itemId, post.body.expectedRevision, post.body.afterRequestId === posts[0]!.body.requestId]))
    .toEqual([[200, 'complete', MILK, 'r-milk', false], [200, 'reopen', MILK, 'r-milk', true]]);
  await phone.apply();
  await pc.read();
  expect([phone.apple.get(MILK)!.completed, pc.row(MILK).completed, pc.row(MILK).change, pc.problems()]).toEqual([false, false, undefined, []]);
  report('pending predecessor: both confirmed, Apple unchecked');
  pc.close();
});

it('confirmed predecessor Windows has not read yet: the follow-up is still accepted and applied', async () => {
  target = app(); posts.length = 0;
  const phone = iphone(list(), id(3));
  await phone.link();
  const pc = await windows();
  pc.store.toggle(MILK); await wait();
  await phone.apply();
  expect(pc.row(MILK).change?.phase).toBe('pending');
  pc.store.toggle(MILK); await wait();
  expect([posts[1]!.body.expectedRevision, posts[1]!.body.afterRequestId]).toEqual(['r-milk', posts[0]!.body.requestId]);
  expect(pc.problems()).toEqual([]);
  await phone.apply();
  await pc.read();
  expect([phone.apple.get(MILK)!.completed, pc.problems()]).toEqual([false, []]);
  pc.store.toggle(MILK); await wait();
  expect([posts[2]!.body.afterRequestId, posts[2]!.body.expectedRevision]).toEqual([undefined, phone.apple.get(MILK)!.revision]);
  report('confirmed predecessor: accepted, applied; the next edit then stands alone on the new revision');
  pc.close();
});

it('a collaborator change is a conflict the backend stores, shown and not applied', async () => {
  target = app(); posts.length = 0;
  const phone = iphone(list(), id(4));
  await phone.link();
  const pc = await windows();
  phone.apple.set(MILK, { id: MILK, title: 'Skyr', completed: false, revision: 'theirs' });
  await phone.sync();
  pc.store.toggle(MILK); await wait();
  expect(posts[0]!.status).toBe(200);
  expect(pc.problems().map(problem => problem.message)).toEqual(['Changed in Apple first, so this was not applied.']);
  expect([pc.row(MILK).title, pc.row(MILK).completed]).toEqual(['Skyr', false]);
  report('stale revision: stored as conflict, shown with Apply again, Apple unchanged');
  pc.close();
});

it('409 after a relink: nothing moves to the new list', async () => {
  target = app(); posts.length = 0;
  await iphone(list(), id(5)).link();
  const pc = await windows();
  const next = iphone(list(), id(6));
  await next.link(id(5));
  pc.store.toggle(MILK); await wait();
  expect(posts.map(post => [post.status, post.error, post.body.linkId])).toEqual([[409, 'grocery_link_changed', id(5)]]);
  expect(pc.problems().map(problem => [problem.message, problem.retry])).toEqual([['The linked list changed, so this was not sent.', false]]);
  expect(next.apple.get(MILK)!.completed).toBe(false);
  report('409 grocery_link_changed: shown, not retargeted, not resent');
  pc.close();
});

it('429 full queue: the edit waits on this PC and goes when the phone has made room', async () => {
  target = app(); posts.length = 0;
  const phone = iphone(list(), id(7));
  await phone.link();
  for (let n = 0; n < 500; n++) await workspace('groceryChange', { linkId: id(7), requestId: id(1000 + n), kind: 'add', title: 'Filler ' + n });
  posts.length = 0;
  const pc = await windows();
  pc.store.toggle(MILK); await wait();
  await pc.read();
  expect(posts.map(post => [post.status, post.error])).toEqual([[429, 'grocery_queue_full']]);
  expect([pc.row(MILK).change?.phase, pc.problems()]).toEqual(['waiting', []]);
  await phone.apply();
  pc.timers.findLast(timer => timer.ms === 3000)!.run();
  await wait();
  expect(posts.map(post => post.status)).toEqual([429, 200]);
  expect(posts[1]!.body.requestId).toBe(posts[0]!.body.requestId);
  await phone.apply();
  expect(phone.apple.get(MILK)!.completed).toBe(true);
  report('429 grocery_queue_full: kept as waiting, one resend after back-off with the same requestId, applied');
  pc.close();
}, 60_000);

it('a server without the route: unsupported on read, an edit is kept and sent once the route exists', async () => {
  const phone = iphone(list(), id(8));
  const current = app();
  target = current;
  await phone.link();
  const pc = await windows();
  target = app(false); posts.length = 0;
  pc.store.toggle(MILK); await wait();
  await pc.read();
  expect(posts.map(post => post.status)).toEqual([404]);
  expect([pc.store.snapshot().unsupported, pc.row(MILK).change?.phase, pc.problems()]).toEqual([true, 'waiting', []]);
  target = current;
  pc.store.wake(); await wait(); await wait();
  expect([pc.store.snapshot().unsupported, posts.map(post => post.status), pc.row(MILK).change?.phase]).toEqual([false, [404, 200], 'pending']);
  report('404 route: marked unsupported, edit kept, sent when the route returned');
  pc.close();
});

it('a long rename stays on its row and is never clipped, whatever title limit the backend has', async () => {
  target = app(); posts.length = 0;
  const phone = iphone(list(), id(9));
  await phone.link();
  const pc = await windows();
  const longer = longTitle + ' (2 cartons)';
  pc.store.startEdit(LONG);
  pc.store.setEditText(longer);
  expect(pc.store.saveEdit()).toBe(true);
  await wait();
  expect([posts[0]!.body.kind, posts[0]!.body.itemId, posts[0]!.body.title]).toEqual(['rename', LONG, longer]);
  if (posts[0]!.status === 200) {
    await phone.apply();
    expect(phone.apple.get(LONG)!.title).toBe(longer);
    report(`long rename (${longer.length} characters): accepted and applied to the same row`);
  } else {
    expect(pc.problems().map(problem => [problem.title, problem.message])).toEqual([[longer, 'Too long for Jarvis, so it was not saved.']]);
    expect(phone.apple.get(LONG)!.title).toBe(longTitle);
    report(`long rename (${longer.length} characters): this backend refuses it with ${posts[0]!.status} ${posts[0]!.error}; the full text is kept and shown, the row unchanged`);
  }
  pc.close();
});
