import test from "node:test";
import assert from "node:assert/strict";
import { createGroceryStore, groceryView, editOutdated } from "../src/library/grocery-store.mjs";
import { parseGroceries } from "../shared/groceries.mjs";
import { workspaceRequest } from "../electron/workspace-request.mjs";

const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const LIST = id(1), OTHER = id(2), MILK = id(10), BREAD = id(11);
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
const offline = () => new Error("Jarvis could not reach the server.");

/** Jarvis and the iPhone as the v1 contract describes them; `phone` is the moment the iPhone syncs. */
function world() {
  let revisions = 0;
  const jarvis = {
    online: true, loseAck: false, hold: null, disk: new Map(), calls: [],
    link: { id: LIST, name: "Netto", status: "linked", syncedAt: "2026-12-29T10:00:00Z" },
    items: [{ id: MILK, title: "Milk", completed: false, revision: "r-milk" }, { id: BREAD, title: "Bread", completed: false, revision: "r-bread" }],
    changes: [],
    answered: [],
    state() {
      return structuredClone({ link: jarvis.link, items: jarvis.items, changes: jarvis.changes.map(({ result, expectedRevision, linkId, ...change }) => change) });
    },
    async workspace(operation, input) {
      if (operation === "loadLocal") return structuredClone(jarvis.disk.get(input.owner) ?? null);
      if (operation === "saveLocal") { jarvis.disk.set(input.owner, structuredClone(input.value)); return null; }
      workspaceRequest(operation, input);
      jarvis.calls.push({ operation, input: structuredClone(input) });
      if (!jarvis.online) throw offline();
      if (operation === "groceryChange") {
        if (input.linkId !== jarvis.link?.id) return { refused: { status: 409, message: "grocery_link_changed" } };
        if (!jarvis.changes.concat(jarvis.answered).some(change => change.requestId === input.requestId)) jarvis.changes.push({ ...input, status: "pending" });
        if (jarvis.loseAck) { jarvis.loseAck = false; throw offline(); }
      }
      const answer = jarvis.state();
      // A rotated result is listed again only for whoever sends that request once more, marked when a later confirmed edit settled it.
      const past = operation === "groceryChange" && jarvis.answered.find(change => change.requestId === input.requestId);
      if (past) answer.changes.push({ requestId: past.requestId, kind: past.kind, title: past.title, status: past.status, ...(past.superseded ? { superseded: true } : {}) });
      if (jarvis.hold) await jarvis.hold;
      return answer;
    },
    /** Jarvis keeps listing only its newest results. */
    rotate() {
      jarvis.answered.push(...jarvis.changes.filter(change => change.status !== "pending"));
      jarvis.changes = jarvis.changes.filter(change => change.status === "pending");
    },
    phone(limit = Infinity) {
      for (const change of jarvis.changes.filter(candidate => candidate.status === "pending").slice(0, limit)) {
        const item = jarvis.items.find(candidate => candidate.id === change.itemId);
        const before = jarvis.changes.find(candidate => candidate.requestId === change.afterRequestId);
        const applies = change.kind === "add" || item && (before ? before.status === "confirmed" && before.result === item.revision : item.revision === change.expectedRevision);
        if (!applies) { change.status = "conflict"; continue; }
        const revision = "a" + ++revisions;
        if (change.kind === "add") jarvis.items.push({ id: id(100 + revisions), title: change.title, completed: false, revision });
        else Object.assign(item, { revision }, change.kind === "rename" ? { title: change.title } : { completed: change.kind === "complete" });
        Object.assign(change, { status: "confirmed", result: revision });
      }
    },
    apple(itemId, patch) { Object.assign(jarvis.items.find(item => item.id === itemId), patch, { revision: "other-" + ++revisions }); },
    sent: () => jarvis.calls.filter(call => call.operation === "groceryChange").map(call => call.input),
  };
  return jarvis;
}

let ids = 500;
async function open(jarvis, account = "Dan") {
  const timers = [];
  const store = createGroceryStore({ account, api: jarvis, newId: () => id(++ids), online: () => jarvis.online, hidden: () => true,
    timers: { setTimeout: (run, ms) => timers.push({ run, ms }), clearTimeout: () => {} } });
  store.timers = timers;
  await store.start();
  const unwatch = store.watch();
  await settle();
  store.close = () => { unwatch(); store.stop(); };
  return store;
}
const view = store => groceryView(store.snapshot());
const row = (store, itemId) => [...view(store).open, ...view(store).done].find(item => item.id === itemId);
const sync = async store => { await store.read(); await settle(); };

test("grocery requests carry only the contract's fields, in lowercase ids", () => {
  assert.deepEqual(workspaceRequest("groceries"), { method: "GET", path: "/groceries" });
  assert.deepEqual(workspaceRequest("groceryRefresh", { linkId: LIST }), { method: "POST", path: "/groceries/refresh", body: { linkId: LIST } });
  const upper = "ABCDEF00-0000-4000-8000-000000000001";
  assert.deepEqual(workspaceRequest("groceryChange", { linkId: upper, requestId: id(3), kind: "reopen", itemId: MILK, expectedRevision: "r", afterRequestId: id(4) }).body,
    { linkId: upper.toLowerCase(), requestId: id(3), kind: "reopen", itemId: MILK, expectedRevision: "r", afterRequestId: id(4) });
  for (const bad of [
    { linkId: LIST, requestId: id(3), kind: "add", title: "  " },
    { linkId: LIST, requestId: id(3), kind: "add", title: "Eggs", itemId: MILK },
    { linkId: LIST, requestId: id(3), kind: "add", title: "Eggs", afterRequestId: id(4) },
    { linkId: LIST, requestId: id(3), kind: "complete", itemId: MILK },
    { linkId: LIST, requestId: id(3), kind: "complete", itemId: MILK, expectedRevision: "r", afterRequestId: id(3) },
    { linkId: LIST, requestId: id(3), kind: "rename", itemId: MILK, expectedRevision: "r" },
    { linkId: LIST, requestId: id(3), kind: "complete", itemId: MILK, expectedRevision: "r", notes: "x" },
  ]) assert.throws(() => workspaceRequest("groceryChange", bad), JSON.stringify(bad));
});

test("a blank Apple title stays blank, and one unreadable row refuses the whole answer instead of dropping it", async () => {
  const jarvis = world();
  jarvis.items[1].title = "";
  const store = await open(jarvis);
  assert.equal(row(store, BREAD).title, "");
  jarvis.items[0].revision = 7;
  await sync(store);
  assert.equal(parseGroceries(jarvis.state()), null);
  assert.equal(store.snapshot().data.items.length, 2);
  assert.match(store.snapshot().error, /incomplete/);
  assert.equal(store.snapshot().saved, true);
  store.close();
});

test("check, change his mind while the phone sleeps: the follow-up names the check and Apple ends up unchecked", async () => {
  const jarvis = world(), store = await open(jarvis);
  assert.equal(store.toggle(MILK), true);
  await settle();
  assert.deepEqual([row(store, MILK).shownDone, row(store, MILK).completed], [true, false], "pending, not shown as Apple's state");
  assert.equal(store.toggle(MILK), true, "a pending row stays editable");
  await settle();
  const [check, reopen] = jarvis.sent();
  assert.deepEqual([check.kind, reopen.kind], ["complete", "reopen"]);
  assert.equal(reopen.afterRequestId, check.requestId);
  assert.equal(reopen.expectedRevision, "r-milk");
  assert.equal(row(store, MILK).shownDone, false);
  jarvis.phone();
  await sync(store);
  assert.equal(row(store, MILK).completed, false);
  assert.equal(view(store).waiting, 0);
  assert.deepEqual(view(store).problems, []);
  store.close();
});

test("a collaborator's edit between the two keeps Apple's state and reports the follow-up", async () => {
  const jarvis = world(), store = await open(jarvis);
  store.toggle(MILK);
  store.toggle(MILK);
  await settle();
  jarvis.phone(1);
  jarvis.apple(MILK, { title: "Oat milk" });
  jarvis.phone();
  await sync(store);
  assert.deepEqual([row(store, MILK).title, row(store, MILK).completed], ["Oat milk", true]);
  assert.deepEqual(view(store).problems.map(problem => [problem.kind, problem.retry]), [["reopen", true]]);
  assert.match(view(store).problems[0].message, /Changed in Apple first/);
  assert.equal(store.retry(view(store).problems[0].requestId), true);
  await settle();
  const again = jarvis.sent().at(-1);
  assert.equal(again.afterRequestId, undefined, "a retry is a new, independent edit of what is on screen");
  assert.notEqual(again.requestId, jarvis.sent()[1].requestId);
  jarvis.phone();
  await sync(store);
  assert.equal(row(store, MILK).completed, false);
  store.close();
});

test("an independent edit never follows a change Dan did not see", async () => {
  const jarvis = world(), store = await open(jarvis);
  store.toggle(MILK);
  await settle();
  jarvis.phone();
  await sync(store);
  store.toggle(MILK);
  await settle();
  const second = jarvis.sent()[1];
  assert.equal(second.afterRequestId, undefined);
  assert.equal(second.expectedRevision, "a1");
  store.close();
});

test("a lost acknowledgement or a double Enter adds the item once", async () => {
  const jarvis = world(), store = await open(jarvis);
  jarvis.loseAck = true;
  store.setAddText("Eggs");
  assert.equal(store.add(), true);
  assert.equal(store.add(), false);
  await settle();
  assert.equal(view(store).adds[0].phase, "unconfirmed");
  assert.equal(jarvis.disk.get("Dan").outbox.length, 1, "kept on this PC until Jarvis has it");
  await sync(store);
  assert.equal(jarvis.changes.length, 1);
  assert.equal(view(store).adds.length, 1);
  assert.equal(view(store).adds[0].phase, "pending");
  jarvis.phone();
  await sync(store);
  assert.equal(view(store).open.filter(item => item.title === "Eggs").length, 1);
  assert.equal(view(store).adds.length, 0);
  store.close();
});

test("offline edits survive a restart and are sent in order with the same ids", async () => {
  const jarvis = world(), first = await open(jarvis);
  jarvis.online = false;
  first.toggle(MILK);
  first.toggle(MILK);
  await settle();
  assert.equal(row(first, MILK).change.phase, "waiting");
  assert.equal(first.unsent(), 2);
  const queued = jarvis.disk.get("Dan").outbox.map(entry => entry.requestId);
  first.close();
  const second = await open(jarvis);
  assert.equal(second.snapshot().saved, true);
  assert.equal(second.unsent(), 2);
  jarvis.online = true;
  second.wake();
  await settle();
  assert.deepEqual(jarvis.sent().map(change => change.requestId), queued);
  assert.equal(second.unsent(), 0);
  second.close();
});

test("an edit is never retargeted after a relink, and a follow-up is not sent past a refused one", async () => {
  const jarvis = world(), store = await open(jarvis);
  jarvis.online = false;
  store.toggle(MILK);
  store.toggle(MILK);
  store.setAddText("Jam");
  store.add();
  await settle();
  jarvis.link = { id: OTHER, name: "Rema", status: "linked", syncedAt: "2026-12-29T11:00:00Z" };
  jarvis.items = [];
  jarvis.online = true;
  store.wake();
  await settle();
  assert.deepEqual(jarvis.sent(), []);
  assert.equal(view(store).problems.length, 3);
  assert.ok(view(store).problems.every(problem => problem.list === "Netto" && !problem.retry));
  assert.match(view(store).problems[0].message, /linked list changed/);
  for (const problem of view(store).problems) store.dismiss(problem.requestId);
  assert.deepEqual(view(store).problems, []);
  store.close();
});

test("a refusal from Jarvis is shown, not repeated, and nothing that followed it is sent", async () => {
  const jarvis = world(), store = await open(jarvis);
  jarvis.online = false;
  store.toggle(MILK);
  store.toggle(MILK);
  await settle();
  jarvis.online = true;
  const real = jarvis.workspace;
  jarvis.workspace = async (operation, input) => operation === "groceryChange" ? (jarvis.calls.push({ operation, input }), { refused: { status: 409, message: "grocery_link_changed" } }) : real(operation, input);
  store.wake();
  await settle();
  assert.equal(jarvis.sent().length, 1);
  assert.deepEqual(view(store).problems.map(problem => problem.message.split(" ").slice(0, 3).join(" ")), ["The linked list", "The change before"]);
  assert.equal(row(store, MILK).change, undefined);
  store.close();
});

test("a full queue keeps the edit on this PC and waits out the back-off before sending it again", async () => {
  const jarvis = world(), store = await open(jarvis);
  const real = jarvis.workspace;
  let full = true;
  jarvis.workspace = async (operation, input) => operation === "groceryChange" && full
    ? (jarvis.calls.push({ operation, input }), { refused: { status: 429, message: "grocery_queue_full" } }) : real(operation, input);
  store.toggle(MILK);
  await settle();
  await sync(store);
  await sync(store);
  assert.equal(jarvis.sent().length, 1, "a poll does not resend into a full queue");
  assert.equal(row(store, MILK).change.phase, "waiting");
  assert.match(row(store, MILK).change.reason, /too many changes waiting/);
  assert.deepEqual(view(store).problems, []);
  full = false;
  store.timers.findLast(timer => timer.ms === 3000).run();
  await settle();
  assert.equal(jarvis.sent()[1].requestId, jarvis.sent()[0].requestId);
  assert.equal(row(store, MILK).change.phase, "pending");
  store.close();
});

test("a long title is shown and edited whole, and the edit stays on its row", async () => {
  const jarvis = world(), long = "Oat milk, the unsweetened one ".repeat(700).trim(), revision = "0123456789abcdef".repeat(2);
  Object.assign(jarvis.items[0], { title: long, revision });
  const store = await open(jarvis);
  assert.equal(row(store, MILK).title, long);
  store.startEdit(MILK);
  store.setEditText(long + " (2 cartons)");
  assert.equal(store.saveEdit(), true);
  await settle();
  const [sent] = jarvis.sent();
  assert.deepEqual([sent.kind, sent.itemId, sent.expectedRevision, sent.title], ["rename", MILK, revision, long + " (2 cartons)"]);
  store.close();
});

test("the parser sets no revision length of its own", () => {
  const jarvis = world();
  jarvis.items[0].revision = "v".repeat(500);
  assert.equal(parseGroceries(jarvis.state()).items[0].revision, "v".repeat(500));
});

test("a delayed completion stays pending through refreshes, and a refresh brings in others' changes", async () => {
  const jarvis = world(), store = await open(jarvis);
  store.toggle(BREAD);
  await settle();
  jarvis.apple(MILK, { title: "Skyr" });
  await store.refresh();
  assert.deepEqual(jarvis.calls.filter(call => call.operation === "groceryRefresh").at(-1).input, { linkId: LIST });
  assert.equal(row(store, MILK).title, "Skyr");
  assert.equal(row(store, BREAD).change.phase, "pending");
  assert.equal(row(store, BREAD).completed, false);
  jarvis.phone();
  await store.refresh();
  assert.equal(row(store, BREAD).completed, true);
  assert.equal(row(store, BREAD).change, undefined);
  store.close();
});

test("same-named items are told apart by id", async () => {
  const jarvis = world();
  jarvis.items[1].title = "Milk";
  const store = await open(jarvis);
  store.toggle(BREAD);
  await settle();
  assert.equal(jarvis.sent()[0].itemId, BREAD);
  assert.equal(row(store, MILK).shownDone, false);
  store.close();
});

test("a rename in progress keeps Dan's text when Apple changes, and replaces only on his word", async () => {
  const jarvis = world(), store = await open(jarvis);
  store.startEdit(MILK);
  store.setEditText("Lactose-free milk");
  jarvis.apple(MILK, { title: "Oat milk" });
  await sync(store);
  assert.equal(store.snapshot().edit.text, "Lactose-free milk");
  assert.equal(editOutdated(store.snapshot()), true);
  assert.equal(store.saveEdit(false), false);
  assert.equal(jarvis.sent().length, 0);
  assert.equal(store.saveEdit(true), true);
  await settle();
  assert.equal(jarvis.sent()[0].expectedRevision, jarvis.items[0].revision);
  jarvis.items = jarvis.items.filter(item => item.id !== BREAD);
  store.close();
});

test("his own pending change being confirmed is not mistaken for someone else's", async () => {
  const jarvis = world(), store = await open(jarvis);
  store.startEdit(MILK);
  store.setEditText("Skimmed milk");
  store.saveEdit();
  await settle();
  store.startEdit(MILK);
  assert.equal(store.snapshot().edit.text, "Skimmed milk");
  store.setEditText("Whole milk");
  jarvis.phone();
  await sync(store);
  assert.equal(editOutdated(store.snapshot()), false);
  assert.equal(store.saveEdit(), true);
  await settle();
  assert.equal(jarvis.sent()[1].afterRequestId, undefined);
  assert.equal(jarvis.sent()[1].expectedRevision, "a1");
  store.close();
});

test("an add the iPhone could not confirm is never offered again", async () => {
  const jarvis = world(), store = await open(jarvis);
  store.setAddText("Butter");
  store.add();
  await settle();
  jarvis.changes[0].status = "uncertain";
  await sync(store);
  assert.equal(view(store).problems[0].retry, false);
  assert.match(view(store).problems[0].message, /Check Apple Reminders/);
  assert.equal(store.retry(view(store).problems[0].requestId), false);
  assert.equal(jarvis.sent().length, 1);
  store.close();
});

test("an add that may have gone through stays warned after Jarvis stops listing it, and asking never queues it again", async () => {
  const jarvis = world(), store = await open(jarvis);
  const warned = current => view(current).problems.map(problem => [problem.title, problem.retry]);
  jarvis.loseAck = true;
  store.setAddText("Eggs");
  store.add();
  await settle();
  jarvis.changes[0].status = "uncertain";
  jarvis.rotate();
  store.wake();
  await settle();
  await sync(store);
  await sync(store);
  assert.deepEqual(warned(store), [["Eggs", false]]);
  // Accepted, then settled and rotated away while this PC was not reading.
  store.setAddText("Jam");
  store.add();
  await settle();
  store.close();
  jarvis.changes[0].status = "uncertain";
  jarvis.rotate();
  const again = await open(jarvis);
  await sync(again);
  assert.deepEqual(warned(again).sort(), [["Eggs", false], ["Jam", false]]);
  assert.deepEqual(jarvis.changes, []);
  assert.equal(new Set(jarvis.sent().map(change => change.requestId)).size, 2);
  again.close();
});

test("a replayed edit marked superseded retires its own warning, without resending it or calling it saved", async () => {
  const jarvis = world(), store = await open(jarvis);
  const warned = current => view(current).problems.map(problem => [problem.title, problem.message.includes("Changed in Apple")]);
  jarvis.apple(MILK, { title: "Skyr" });
  store.toggle(MILK);
  await settle();
  jarvis.phone();
  store.setAddText("Eggs");
  store.add();
  await settle();
  const eggs = jarvis.changes.find(change => change.title === "Eggs");
  eggs.status = "uncertain";
  await sync(store);
  assert.deepEqual(warned(store), [["Skyr", true], ["Eggs", false]]);
  // A later add of the same title is confirmed: Jarvis takes the original off its list.
  jarvis.answered.push({ ...eggs, superseded: true });
  jarvis.changes = jarvis.changes.filter(change => change !== eggs);
  const asked = jarvis.sent().length;
  await sync(store);
  await sync(store);
  assert.deepEqual(warned(store), [["Skyr", true]], "only the superseded warning is retired");
  assert.deepEqual(jarvis.sent().slice(asked).map(change => change.requestId), [eggs.requestId], "asked once, with the same id");
  assert.equal(jarvis.changes.some(change => change.title === "Eggs"), false, "nothing is queued again");
  assert.equal(jarvis.items.some(item => item.title === "Eggs"), false, "nothing claims it was saved");
  store.close();
  // The copy on this PC, read while Jarvis is away, is clean too.
  jarvis.online = false;
  const again = await open(jarvis);
  assert.deepEqual(warned(again), [["Skyr", true]]);
  again.close();
});

test("an unconfirmed edit that leaves Jarvis' list unsettled is asked about once and stays warned", async () => {
  const jarvis = world(), store = await open(jarvis);
  jarvis.apple(MILK, { title: "Skyr" });
  store.toggle(MILK);
  await settle();
  jarvis.phone();
  await sync(store);
  jarvis.rotate();
  const asked = jarvis.sent().length;
  for (let read = 0; read < 3; read++) await sync(store);
  assert.deepEqual(view(store).problems.map(problem => problem.title), ["Skyr"]);
  assert.equal(jarvis.sent().length, asked + 1);
  store.close();
});

test("another owner starts clean and a late answer for the earlier one is dropped", async () => {
  const jarvis = world(), dan = await open(jarvis);
  jarvis.online = false;
  dan.toggle(MILK);
  await settle();
  jarvis.online = true;
  let release;
  jarvis.hold = new Promise(resolve => { release = resolve; });
  void dan.read();
  dan.close();
  const before = dan.snapshot();
  jarvis.hold = null;
  const eve = await open(jarvis, "Eve");
  release();
  await settle();
  assert.equal(dan.snapshot().data, before.data);
  assert.equal(eve.unsent(), 0);
  assert.equal(jarvis.disk.get("Dan").outbox.length, 1);
  eve.close();
});

test("main turns a refused change into an answer and leaves a server failure unconfirmed", async () => {
  const { registerHooks } = await import("node:module");
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const ipc = globalThis.__groceryIpc = { handlers: new Map() };
  registerHooks({ resolve(specifier, context, next) {
    if (specifier !== "electron") return next(specifier, context);
    const source = "const ipc=globalThis.__groceryIpc;export const ipcMain={handle:(n,f)=>ipc.handlers.set(n,f),on(){},removeHandler(){}};export const net={isOnline:()=>true};"
      + "export const safeStorage={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>Buffer.from(b).toString()};export const desktopCapturer={};export const dialog={};";
    return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true };
  } });
  const dir = mkdtempSync(join(tmpdir(), "jarvis-grocery-"));
  const realFetch = globalThis.fetch;
  try {
    writeFileSync(join(dir, "owner-session.dat"), JSON.stringify({ token: "tok", name: "Dan" }));
    const { registerOwnerService } = await import("../electron/owner-service.mjs");
    registerOwnerService({ owns: () => true, userData: dir, send() {}, artifacts: { clear() {} } });
    const call = (operation, input) => ipc.handlers.get("owner:workspace")({}, operation, input);
    const change = { linkId: LIST, requestId: id(3), kind: "add", title: "Eggs" };
    let status = 409;
    globalThis.fetch = async () => new Response(JSON.stringify({ error: "stale_link" }), { status, headers: { "content-type": "application/json" } });
    assert.deepEqual(await call("groceryChange", change), { refused: { status: 409, message: "stale_link" } });
    status = 404;
    assert.deepEqual(await call("groceries"), { refused: { status: 404, message: "stale_link" } });
    status = 500;
    await assert.rejects(call("groceryChange", change), /HTTP 500/);
    await call("saveLocal", { owner: "Dan", key: "grocery-edit", value: { v: 1 } });
    assert.deepEqual(await call("loadLocal", { owner: "Dan", key: "grocery-edit" }), { v: 1 });

    // One main process serves the Home message Dan is reading and his grocery edits, each on its own route.
    const requests = [];
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      requests.push([init.method, path, init.body && JSON.parse(init.body)]);
      return path.endsWith("/seen") ? new Response(null, { status: 204 }) : new Response(JSON.stringify({ link: null, items: [], changes: [] }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const edit = { linkId: LIST, requestId: id(4), kind: "complete", itemId: MILK, expectedRevision: "r-milk" };
    await Promise.all([call("homeBriefingSeen", { id: "item-1", expectedRevision: "r4" }), call("groceryChange", edit), call("groceryRefresh", { linkId: LIST })]);
    assert.deepEqual(requests.sort((a, b) => a[1].localeCompare(b[1])), [
      ["POST", "/groceries/changes", edit],
      ["POST", "/groceries/refresh", { linkId: LIST }],
      ["POST", "/home/briefing/item-1/seen", { expectedRevision: "r4" }],
    ]);
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});
