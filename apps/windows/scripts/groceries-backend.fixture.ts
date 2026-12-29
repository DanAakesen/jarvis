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
let lost = 0;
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
    if (pathname === '/groceries/changes') {
      posts.push({ status: response.statusCode, body: JSON.parse(init.body!), error: response.json().error });
      // Jarvis took it, but the answer never reaches this PC.
      if (lost > 0) { lost--; throw new TypeError('connection lost'); }
    }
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
    state,
    link: (previousLinkId: string | null = null) => call('/groceries/link', { linkId, previousLinkId, name: 'Groceries', items: [...apple.values()] }),
    sync,
    /** 200 later edits from elsewhere, all confirmed, so every earlier result leaves Jarvis' list of changes. */
    async later() {
      for (let n = 0; n < 200; n++) await call('/groceries/changes', { linkId, requestId: id(5000 + n), kind: 'add', title: 'Later ' + n });
      await this.apply();
    },
    /** Applies the pending edits oldest first: a follow-up only on top of the readback of the edit it names. */
    async apply() {
      const receipts: { requestId: string; status: string }[] = [];
      for (const change of (await state()).changes.filter(entry => entry.status === 'pending')) {
        const row = change.itemId ? apple.get(change.itemId) : undefined;
        const applies = change.kind === 'add' || row && (change.afterRequestId ? verified.get(change.afterRequestId) === row.revision : row.revision === change.expectedRevision);
        if (!applies) { receipts.push({ requestId: change.requestId, status: 'conflict' }); continue; }
        const written = change.kind === 'add' ? reminder(id(900 + apple.size), change.title!)
          : reminder(row!.id, change.kind === 'rename' ? change.title! : row!.title, change.kind === 'rename' ? row!.completed : change.kind === 'complete');
        apple.set(written.id, written);
        verified.set(change.requestId, written.revision);
        receipts.push({ requestId: change.requestId, status: 'confirmed' });
      }
      return sync(receipts);
    },
  };
}

/** `restart` keeps what the earlier run sealed on this PC. */
async function windows(restart = false) {
  if (!restart) await workspace('saveLocal', { owner: 'Dan', key: 'grocery-edit', value: null });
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
/** The iPhone's row revision (JarvisAppleRemindersAccess): two FNV-1a hashes over title, completion and Apple's times, 32 characters. */
function revisionOf(title: string, completed: boolean, modifiedAt: number) {
  const fields = [title, completed ? '1' : '0', String(modifiedAt), completed ? String(modifiedAt) : ''];
  const bytes = Buffer.from(fields.map(field => `${Buffer.byteLength(field)}:${field}`).join(''));
  return [0xcbf29ce484222325n, 0x6c62272e07bb0142n].map(basis =>
    bytes.reduce((hash, byte) => BigInt.asUintN(64, (hash ^ BigInt(byte)) * 1099511628211n), basis).toString(16).padStart(16, '0')).join('');
}
let appleClock = 1_800_000_000_000;
const reminder = (rowId: string, title: string, completed = false): Row => ({ id: rowId, title, completed, revision: revisionOf(title, completed, ++appleClock) });
// Longer than 16 KiB as UTF-8, the body limit client edits had before.
const longTitle = 'Rødgrød med fløde, '.repeat(1000).trim();
const list = (): Row[] => [reminder(MILK, 'Milk'), reminder(BREAD, 'Bread', true), reminder(BLANK, ''), reminder(LONG, longTitle)];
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
  expect([pc.row(MILK).revision, pc.row(MILK).revision.length]).toEqual([phone.apple.get(MILK)!.revision, 32]);
  expect([pc.row(BLANK).title, pc.row(BREAD).completed]).toEqual(['', true]);
  await phone.sync([], 'needsAccess');
  await pc.read();
  expect([pc.store.snapshot().data?.link?.status, pc.store.snapshot().data?.items.length]).toEqual(['needsAccess', 0]);
  expect(pc.store.toggle(MILK)).toBe(false);
  report(`shapes: unlinked, linked (${longTitle.length} character title, 32 character revisions, blank title), needsAccess without rows`);
  pc.close();
});

it('pending predecessor: check then reopen while the phone sleeps ends unchecked on the same row', async () => {
  target = app(); posts.length = 0;
  const phone = iphone(list(), id(2));
  await phone.link();
  const pc = await windows();
  pc.store.toggle(MILK); await wait();
  pc.store.toggle(MILK); await wait();
  const seen = posts[0]!.body.expectedRevision;
  expect(posts.map(post => [post.status, post.body.kind, post.body.itemId, post.body.expectedRevision, post.body.afterRequestId === posts[0]!.body.requestId]))
    .toEqual([[200, 'complete', MILK, seen, false], [200, 'reopen', MILK, seen, true]]);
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
  const seen = pc.row(MILK).revision;
  pc.store.toggle(MILK); await wait();
  await phone.apply();
  expect(pc.row(MILK).change?.phase).toBe('pending');
  pc.store.toggle(MILK); await wait();
  expect([posts[1]!.body.expectedRevision, posts[1]!.body.afterRequestId]).toEqual([seen, posts[0]!.body.requestId]);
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
  phone.apple.set(MILK, reminder(MILK, 'Skyr'));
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

it('a rename longer than 16 KiB succeeds and changes that same row', async () => {
  target = app(); posts.length = 0;
  const phone = iphone(list(), id(9));
  await phone.link();
  const pc = await windows();
  const longer = longTitle + ' (2 cartons)', before = pc.row(LONG).revision;
  pc.store.startEdit(LONG);
  pc.store.setEditText(longer);
  expect(pc.store.saveEdit()).toBe(true);
  await wait();
  const [sent] = posts;
  expect(Buffer.byteLength(JSON.stringify(sent!.body))).toBeGreaterThan(16 * 1024);
  expect([sent!.status, sent!.error, sent!.body.kind, sent!.body.itemId, sent!.body.expectedRevision]).toEqual([200, undefined, 'rename', LONG, before]);
  expect([pc.row(LONG).change?.phase, pc.problems()]).toEqual(['pending', []]);
  const rows = phone.apple.size;
  await phone.apply();
  await pc.read();
  expect([phone.apple.size, phone.apple.get(LONG)!.title, pc.row(LONG).title, pc.row(LONG).change]).toEqual([rows, longer, longer, undefined]);
  expect([pc.row(LONG).revision, pc.row(LONG).revision.length]).toEqual([phone.apple.get(LONG)!.revision, 32]);
  report(`long rename: ${Buffer.byteLength(JSON.stringify(sent!.body))} byte request accepted, the same row renamed and read back`);
  pc.close();
});

const UNCERTAIN = 'The iPhone could not confirm this. Check Apple Reminders before adding it again.';
type Pc = Awaited<ReturnType<typeof windows>>;
const warnings = (pc: Pc) => pc.problems().map(problem => [problem.title, problem.message, problem.retry]);
const sentIds = () => [...new Set(posts.map(post => post.body.requestId))];
async function addEggs(pc: Pc) {
  pc.store.setAddText('Eggs');
  expect(pc.store.add()).toBe(true);
  await wait();
  return posts[0]!.body.requestId as string;
}

it('a late uncertain add stays listed and warned through refreshes and a restart, and is never queued twice', async () => {
  target = app(); posts.length = 0;
  const phone = iphone(list(), id(20));
  await phone.link();
  let pc = await windows();
  lost = 1;
  const requestId = await addEggs(pc);
  await phone.sync([{ requestId, status: 'uncertain' }]);
  await phone.later();
  pc.timers.findLast(timer => timer.ms === 3000)!.run(); await wait();
  expect(warnings(pc)).toEqual([['Eggs', UNCERTAIN, false]]);
  for (let read = 0; read < 3; read++) await pc.read();
  expect(warnings(pc)).toEqual([['Eggs', UNCERTAIN, false]]);
  pc.close();
  pc = await windows(true);
  await pc.read();
  expect(warnings(pc)).toEqual([['Eggs', UNCERTAIN, false]]);
  // Jarvis keeps it listed after 200 later edits, so only the lost send ever left this PC.
  expect([sentIds(), posts.length]).toEqual([[requestId], 1]);
  expect((await phone.state()).changes.filter(change => change.status === 'pending')).toEqual([]);
  pc.store.dismiss(requestId);
  await pc.read(); pc.close();
  pc = await windows(true);
  expect([warnings(pc), posts.length]).toEqual([[], 1]);
  report('late uncertain add: stays listed and warned through refreshes and restart; dismissed for good; one POST, nothing queued again');
  pc.close();
}, 60_000);

it('an accepted add that settles while this PC is not reading is warned from the list, or looked up once when confirmed and rotated', async () => {
  for (const [linkId, outcome, expected, sends] of [[id(21), 'uncertain', [['Eggs', UNCERTAIN, false]], [200]], [id(22), 'confirmed', [], [200, 200]]] as const) {
    target = app(); posts.length = 0;
    const phone = iphone(list(), linkId);
    await phone.link();
    let pc = await windows();
    const requestId = await addEggs(pc);
    pc.close();
    if (outcome === 'confirmed') await phone.apply(); else await phone.sync([{ requestId, status: outcome }]);
    await phone.later();
    pc = await windows(true);
    await wait();
    expect(warnings(pc)).toEqual(expected);
    await pc.read();
    expect(warnings(pc)).toEqual(expected);
    expect([sentIds(), posts.map(post => post.status)]).toEqual([[requestId], sends]);
    expect((await phone.state()).changes.filter(change => change.status === 'pending')).toEqual([]);
    expect([...phone.apple.values()].filter(row => row.title === 'Eggs').length).toBe(outcome === 'confirmed' ? 1 : 0);
    report(`accepted add, ${outcome}: ${expected.length ? 'still listed and warned, no lookup' : 'rotated and cleared after one lookup'}`);
    pc.close();
  }
}, 60_000);

it('an uncertain add that a later add of the same title settles is retired by one lookup, without resending or calling it saved', async () => {
  target = app(); posts.length = 0;
  const phone = iphone(list(), id(26));
  await phone.link();
  let pc = await windows();
  const requestId = await addEggs(pc);
  await phone.sync([{ requestId, status: 'uncertain' }]);
  // An unrelated edit that did not happen stays warned throughout.
  phone.apple.set(MILK, reminder(MILK, 'Skyr'));
  await phone.sync();
  pc.store.toggle(MILK); await wait();
  await pc.read();
  const skyr = ['Skyr', 'Changed in Apple first, so this was not applied.', true];
  expect(warnings(pc)).toEqual([['Eggs', UNCERTAIN, false], skyr]);
  // Chat, Voice or the iPhone adds the same title and Apple confirms it, then 200 later edits follow.
  const later = await target.inject({ method: 'POST', url: '/groceries/changes', headers: { authorization: 'Bearer a.b.c' },
    payload: { linkId: id(26), requestId: id(4000), kind: 'add', title: 'eggs ' } });
  expect(later.statusCode).toBe(200);
  await phone.apply();
  await phone.later();
  expect((await phone.state()).changes.some(change => change.requestId === requestId)).toBe(false);
  posts.length = 0;
  await pc.read(); await wait();
  await pc.read(); await wait();
  expect(warnings(pc)).toEqual([skyr]);
  expect(posts.map(post => [post.status, post.body.requestId])).toEqual([[200, requestId]]);
  expect([...phone.apple.values()].filter(row => row.title.trim().toLowerCase() === 'eggs').length).toBe(1);
  expect((await phone.state()).changes.filter(change => change.status === 'pending')).toEqual([]);
  // The copy on this PC is clean when read while the route is away, and nothing is asked again.
  pc.close();
  const serving = target;
  target = app(false);
  pc = await windows(true);
  expect(warnings(pc)).toEqual([skyr]);
  target = serving;
  await pc.read(); await wait();
  expect([warnings(pc), posts.length]).toEqual([[skyr], 1]);
  report('uncertain add settled by a later confirmed add: one lookup retires it (superseded), nothing resent or called saved; unrelated warning stays, live and cached');
  pc.close();
}, 60_000);

it('an uncertain add the phone later proves saved is cleared, also after it rotated away unseen', async () => {
  target = app(); posts.length = 0;
  const phone = iphone(list(), id(23));
  await phone.link();
  const pc = await windows();
  const requestId = await addEggs(pc);
  await phone.sync([{ requestId, status: 'uncertain' }]);
  await pc.read();
  expect(warnings(pc)).toEqual([['Eggs', UNCERTAIN, false]]);
  await phone.sync([{ requestId, status: 'confirmed' }]);
  await phone.later();
  await pc.read(); await wait();
  expect([warnings(pc), sentIds()]).toEqual([[], [requestId]]);
  report('uncertain, then proven saved and rotated: warning cleared by the lookup');
  pc.close();
}, 60_000);

it('a relink keeps the warning with its old list and sends nothing to the new one', async () => {
  target = app(); posts.length = 0;
  const phone = iphone(list(), id(24));
  await phone.link();
  const pc = await windows();
  lost = 1;
  const requestId = await addEggs(pc);
  await phone.sync([{ requestId, status: 'uncertain' }]);
  await iphone(list(), id(25)).link(id(24));
  await pc.read(); await wait();
  expect(pc.problems().map(problem => [problem.title, problem.message, problem.retry, (problem as { list?: string }).list])).toEqual(
    [['Eggs', 'The linked list changed before the iPhone confirmed this. Check Apple Reminders.', false, 'Groceries']]);
  expect(posts.map(post => post.body.linkId)).toEqual([id(24)]);
  report('relink after a lost reply: warned for the old list, nothing sent to the new one');
  pc.close();
});
