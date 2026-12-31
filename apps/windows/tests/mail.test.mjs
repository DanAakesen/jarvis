import test from "node:test";
import assert from "node:assert/strict";
import { mailRoute, isMailOperation, mailSendEvent } from "../shared/mail-routes.mjs";
import { workspaceFeed } from "../electron/workspace-feed.mjs";
import { createAdapter } from "../src/mail/adapter.ts";
import { createFixture } from "../src/mail/fixture.ts";
import { createSends, memoryStorage } from "../src/mail/sends.ts";
import { createHub } from "../src/mail/hub.ts";
import { createComposer, draftUnreadable } from "../src/mail/compose.ts";
import { createMailStore, visibleItems } from "../src/mail/mail-store.ts";
import { MailError } from "../src/mail/mail-types.ts";
import { parseAddresses, isEmail, size, decodeEntities, emptyWords, htmlToText, textToHtml, spellOutLinks, quoteAt, quoteAtHtml } from "../src/mail/format.ts";
import { createMailCache } from "../src/mail/mail-cache.ts";
import { deriveSelection, findDraftId, isUnsent } from "../src/mail/assist.ts";
import { bodyOf, readsBody } from "../src/mail/body.ts";
import { mailWorkspaceEvent } from "../src/mail/useMailBackground.ts";
import { createReading } from "../src/mail/reading.ts";
import { homeFilter, homeCount, homeNote, readHomeCount, writeHomeCount, homeRows } from "../src/mail/home.ts";
import { defaultLayout, normalize } from "../src/home/home-layout.mjs";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
function rig(options = {}) {
  const clock = { t: T0 };
  const fx = createFixture({ now: () => clock.t, ...options });
  const seen = [];
  const transport = async (operation, input) => { seen.push({ operation, input }); return fx.transport(operation, input); };
  const adapter = createAdapter(transport, () => fx.accountId);
  let n = 0;
  const uuid = () => "00000000-0000-4000-8000-" + String(++n).padStart(12, "0");
  const storage = memoryStorage();
  const sends = createSends({ adapter, accountId: fx.accountId, storage, now: () => clock.t, uuid });
  return { fx, clock, adapter, sends, storage, seen, uuid, composer: (extra = {}) => createComposer({ adapter, accountId: fx.accountId, sends, uuid, ...extra }) };
}
const settle = () => new Promise(r => setTimeout(r, 0));
const ready = async (c, mode, ids) => { await c.create({ mode, ...ids }); assert.equal(c.state.phase, "ready", c.state.error); return c.state.draft; };
/** What the person does: look at the review, then press Send on it. */
const reviewedSend = async c => { assert.equal(await c.startReview(), true, c.state.saveError || c.state.notice); return c.send(); };

test("a formatted view is read for exactly the message asked for, once, and a failed read is not kept", async () => {
  const account = "acct-a";
  assert.deepEqual(mailRoute("mailPresentation", { account, threadId: "t1", messageId: "m1" }),
    { method: "GET", path: "/mail/messages/m1/presentation?threadId=t1", headers: { "x-jarvis-mail-account": account } });
  for (const input of [{ threadId: "t1" }, { messageId: "m1" }, { threadId: "t1", messageId: "../m" }]) assert.throws(() => mailRoute("mailPresentation", { account, ...input }), /Invalid Mail/);

  const replies = [], seen = [];
  const adapter = createAdapter(async (operation, input) => { seen.push([operation, input.account, input.messageId]); return replies.shift(); }, () => account);
  const reading = createReading(adapter);
  replies.push({ status: 404, body: {} });
  await assert.rejects(reading.page("t1", "m1"), error => error.code === "not-found");
  replies.push({ status: 200, body: { messageId: "other", threadId: "t1", html: "<p>x</p>" } });
  await assert.rejects(reading.page("t1", "m1"), "an answer for another message is never shown");
  replies.push({ status: 200, body: { messageId: "m1", threadId: "t1", html: "<p>Receipt</p>" } });
  const [first, second] = await Promise.all([reading.page("t1", "m1"), reading.page("t1", "m1")]);
  assert.deepEqual([first, second, await reading.page("t1", "m1"), reading.peek("t1", "m1")], Array(4).fill("<p>Receipt</p>"));
  replies.push({ status: 200, body: { messageId: "m2", threadId: "t1", html: null } });
  assert.equal(await reading.page("t1", "m2"), null);
  assert.equal(await reading.page("t1", "m2"), null);
  assert.deepEqual(seen, [["mailPresentation", account, "m1"], ["mailPresentation", account, "m1"], ["mailPresentation", account, "m1"], ["mailPresentation", account, "m2"]]);

  const calls = [];
  const host = { open: async urls => { calls.push("open " + urls.length); return { id: "o1", urls: ["jarvis-artifact://mail-picture/o1/0"] }; }, close: async id => { calls.push("close " + id); } };
  const opening = createReading(adapter, host).pictures(["https://a.example.test/1.png"]);
  opening.close();
  assert.deepEqual(await opening.urls, ["jarvis-artifact://mail-picture/o1/0"]);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(calls, ["open 1", "close o1"], "closing before the app answered still cancels it");
});

test("Retry never substitutes a newer message, changed revision or different mailbox after create fails", async () => {
  for (const change of ["missing", "changed", "account"]) {
    const r = rig(), t = r.fx.thread("t01"), first = t.messages[0];
    const source = { threadId: t.threadId, messageId: first.messageId, revision: first.revision };
    const c = r.composer({ currentSource: () => change !== "account" });
    r.fx.controls.fail.set("mailDraftCreate", { status: 503, once: true });
    await c.create({ mode: "reply", ...source, suggest: true });
    assert.equal(c.state.phase, "failed");
    r.fx.deliver(t.threadId, { subject: "M2", text: "Other sender" });
    r.fx.deliver(t.threadId, { subject: "M3", text: "Latest" });
    if (change === "missing") t.messages.shift();
    if (change === "changed") r.fx.damage(t.threadId, first.messageId, { text: "Revised" });
    await c.retry();
    assert.equal(c.state.phase, "failed");
    assert.deepEqual(r.seen.filter(x => x.operation === "mailDraftCreate").map(x => x.input.messageId), [source.messageId]);
    assert.equal(r.fx.controls.asked.length, 0);
    assert.equal(r.fx.state.drafts.size, 0);
  }
});

test("lost create acknowledgement recovers one reply, keeps edits and Reply-To through Review, and remembers suggestion intent", async () => {
  for (const suggest of [true, false]) {
    const r = rig(), c = r.composer();
    const t = r.fx.deliver("thread", { subject: "Invitation", text: "Can you come?", from: { email: "sender@example.test" }, replyTo: [{ email: "desk@example.test" }] });
    const { messageId, revision } = t.messages[0];
    r.fx.controls.loseReply.add("mailDraftCreate");
    await c.create({ mode: "reply", threadId: t.threadId, messageId, revision, suggest, signature: "Signature" });
    assert.equal(c.state.phase, "failed");
    const [id] = r.fx.state.drafts.keys();
    r.fx.touchDraft(id, { text: "My words" });
    r.fx.deliver(t.threadId, { subject: "Newer", text: "Another topic" });
    await Promise.all([c.retry(), c.retry()]);
    await settle();
    const posts = r.seen.filter(x => x.operation === "mailDraftCreate");
    assert.equal(posts.length, 2);
    assert.deepEqual(posts[0].input, posts[1].input);
    assert.equal(r.fx.state.drafts.size, 1);
    assert.equal(c.state.draft?.draftId, id, c.state.error);
    assert.equal(c.resumed, true);
    assert.equal(c.state.fields.text, "My words");
    assert.deepEqual(r.fx.controls.asked.map(a => [a.messageId, a.expectedRevision]), suggest ? [[messageId, revision]] : []);
    assert.equal(!!c.state.alternative, suggest);
    assert.equal(await c.startReview(), true);
    assert.deepEqual(c.state.reviewing.to.map(a => a.email), ["desk@example.test"]);
    assert.equal(c.state.reviewing.text, "My words");
    assert.equal(c.state.reviewing.draftId, id);
    assert.equal(r.fx.sends().length, 0);
  }
});

test("a delayed create cannot trigger a second create or a suggestion in a replaced editor", async () => {
  const r = rig();
  const { threadId, messageId, revision } = (await r.adapter.detail("t01")).messages[0];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const c = r.composer({ adapter: { ...r.adapter, async createDraft(body, key) {
    const saved = await r.adapter.createDraft(body, key);
    await gate;
    return saved;
  } } });
  const creating = c.create({ mode: "reply", threadId, messageId, revision, suggest: true });
  await settle();
  assert.equal(r.fx.state.drafts.size, 1);
  assert.equal(c.state.phase, "creating");
  await c.retry();
  c.dispose();
  release();
  await creating;
  assert.equal(r.seen.filter(x => x.operation === "mailDraftCreate").length, 1);
  assert.equal(r.fx.controls.asked.length, 0);
  assert.equal(c.state.draft, null);
});

test("retrying a failed draft open only reopens that draft", async () => {
  const r = rig(), first = await ready(r.composer(), "reply", { threadId: "t01", messageId: "t01m1" });
  const c = r.composer();
  r.fx.controls.fail.set("mailDraftGet", { status: 503, once: true });
  await c.open(first.draftId);
  await c.retry();
  assert.equal(c.state.draft.draftId, first.draftId);
  assert.equal(r.seen.filter(x => x.operation === "mailDraftCreate").length, 1);
});

test("routes: account header, idempotency and If-Match go where the contract says; nothing else passes", () => {
  assert.equal(mailRoute("mailStatus", {}).headers?.["x-jarvis-mail-account"], undefined);
  const list = mailRoute("mailThreads", { account: "a1", folder: "inbox", limit: 30 });
  assert.equal(list.headers["x-jarvis-mail-account"], "a1");
  assert.equal(list.method, "GET");
  const k = "00000000-0000-4000-8000-000000000001";
  const patch = mailRoute("mailDraftPatch", { account: "a1", id: "d1", revision: "d3", key: k, subject: "Hi", mailSelection: { x: 1 }, messageId: "other" });
  assert.equal(patch.headers["If-Match"], '"d3"');
  assert.equal(patch.headers["Idempotency-Key"], k);
  assert.deepEqual(patch.body, { subject: "Hi" }, "only editable fields travel");
  assert.throws(() => mailRoute("mailDraftPatch", { account: "a1", id: "d1", revision: "d3", key: k, mailSelection: { x: 1 } }), /draft change/);
  assert.throws(() => mailRoute("mailDraftPatch", { account: "a1", id: "d1", revision: "d3", key: "not-a-uuid", subject: "Hi" }), /request key/);
  assert.throws(() => mailRoute("mailThreads", { folder: "inbox" }), /account/i);
  assert.throws(() => mailRoute("mailDraftGet", { account: "a1", id: "../x" }));
  assert.equal(isMailOperation("mailSend"), true);
  assert.equal(isMailOperation("workspace"), false);
});

test("adapter: statuses map to errors, and a lost answer says the outcome is unknown", async () => {
  const { fx, adapter } = rig();
  await adapter.status();
  fx.controls.fail.set("mailThreads", { status: 429, body: { error: "throttled", message: "Slow down.", retryAfterSeconds: 7 }, once: true });
  await assert.rejects(adapter.threads({ folder: "inbox" }), e => e.code === "throttled" && e.retryAfterMs === 7000);
  fx.controls.fail.set("mailThreads", { status: 403, once: true });
  await assert.rejects(adapter.threads({ folder: "inbox" }), e => e.code === "scope");
  fx.controls.fail.set("mailThreads", { status: 403, body: { error: "reconnect" }, once: true });
  await assert.rejects(adapter.threads({ folder: "inbox" }), e => e.code === "reconnect" && e.status === 403, "expired Gmail access is its own state, not a permission refusal");
  fx.controls.fail.set("mailThreads", { status: 403, body: { error: "forbidden", message: "insufficient permissions" }, once: true });
  await assert.rejects(adapter.threads({ folder: "inbox" }), e => e.code === "scope" && e.message === "insufficient permissions");
  fx.controls.loseReply.add("mailActions");
  await assert.rejects(adapter.act([{ threadId: "t05", expectedRevision: "x" }], "read"), e => e instanceof MailError && e.outcomeUnknown);
});

test("account isolation: another account sees only its own rows and every call names it", async () => {
  const b = rig({ account: "acct-b" });
  await b.adapter.status();
  const page = await b.adapter.threads({ folder: "inbox" });
  assert.ok(page.items.length > 0 && page.items.every(t => t.subject.startsWith("[acct-b]")));
  assert.ok(b.fx.controls.calls.filter(c => c.operation !== "mailStatus").every(c => c.account === "acct-b"));
});

test("list: folders, Gmail search, suggestions and paging by cursor", async () => {
  const { adapter } = rig();
  await adapter.status();
  const first = await adapter.threads({ folder: "inbox", limit: 5 });
  assert.equal(first.items.length, 5);
  const second = await adapter.threads({ folder: "inbox", limit: 5, cursor: first.nextCursor });
  assert.equal(new Set([...first.items, ...second.items].map(t => t.threadId)).size, 10);
  assert.ok((await adapter.threads({ folder: "needs_reply" })).items.every(t => ["t01", "t02"].includes(t.threadId)));
  assert.ok((await adapter.threads({ folder: "waiting" })).items.length >= 2);
  const found = await adapter.threads({ folder: "inbox", q: "from:anna subject:visit" });
  assert.deepEqual(found.items.map(t => t.threadId), ["t01"]);
  assert.ok((await adapter.threads({ folder: "trash" })).items.every(t => t.labelIds.includes("TRASH")));
});

test("store: only the newest view lands, and the account changing mid-request drops the old answer", async () => {
  const fx = createFixture({ latency: 5 });
  const store = createMailStore({ adapterFor: () => createAdapter(fx.transport, () => fx.accountId) });
  await store.init();
  const slow = store.setPlace({ kind: "folder", id: "trash" });
  const fast = store.setPlace({ kind: "folder", id: "sent" });
  await Promise.all([slow, fast]);
  assert.equal(store.state.place.id, "sent");
  assert.ok(store.state.items.every(t => t.labelIds.includes("SENT")));
  const pending = store.setPlace({ kind: "folder", id: "inbox" });
  fx.controls.state = "not_connected";
  await store.init();
  await pending;
  assert.equal(store.state.accountId, null);
  assert.equal(store.state.items.length, 0, "nothing from the old account stays on screen");
});

test("store: an empty search that may be partial says nothing was found yet, a complete one says no match", async () => {
  const fx = createFixture();
  const base = createAdapter(fx.transport, () => fx.accountId);
  let claim = false;
  const adapter = { ...base, threads: async query => ({ ...(await base.threads(query)), ...(claim === "none" ? {} : { complete: claim }) }) };
  const store = createMailStore({ adapterFor: () => adapter, settleMs: 0 });
  await store.init();
  const words = () => emptyWords(store.state, "Inbox");
  await store.setQuery("zzz-no-such-word");
  assert.equal(store.state.items.length, 0);
  assert.equal(store.state.partial, true);
  assert.match(words(), /Nothing found yet.*more results may exist/);
  assert.doesNotMatch(words(), /No conversation matches/);
  claim = true;
  await store.setQuery("zzz-no-such-word-2");
  assert.equal(store.state.partial, false);
  assert.equal(words(), "No conversation matches that search.");
  claim = "none"; // the direct service makes no claim
  await store.setQuery("zzz-no-such-word-3");
  assert.equal(words(), "No conversation matches that search.");
  claim = false;
  await store.setQuery("");
  assert.equal(store.state.partial, true, "the flag follows the page, never an older view");
});

test("actions: a mixed bulk result keeps what applied, puts back what was refused, claims nothing of an unsure one and offers no Undo", async () => {
  const fx = createFixture();
  const store = createMailStore({ adapterFor: () => createAdapter(fx.transport, () => fx.accountId) });
  await store.init();
  fx.controls.actionFault.set("t03", "uncertain");
  fx.controls.actionFault.set("t05", "failed");
  fx.controls.revisionOnApplied = true;
  const outcome = await store.act("archive", ["t02", "t03", "t05"]);
  assert.deepEqual([outcome.applied, outcome.refused, outcome.unknown, outcome.undo], [1, 1, 1, null]);
  await settle(); await settle();
  const ids = store.state.items.map(t => t.threadId);
  assert.ok(ids.includes("t03") && ids.includes("t05") && !ids.includes("t02"), "the fresh list shows what the service holds");
  assert.match(store.state.notice.text, /1 conversation could not be changed and was put back\. Jarvis could not confirm 1 conversation/);
  fx.controls.actionFault.clear();
  const proven = await store.act("archive", ["t05"]);
  assert.ok(proven.undo && proven.undo.action === "inbox" && proven.undo.items[0].expectedRevision);
  await store.undo(proven.undo);
  assert.ok(store.state.items.some(t => t.threadId === "t05"), "undo brings the conversation back");
});

test("actions: a missing, repeated or stray answer leaves the outcome unknown, never put back, restored or undoable", async () => {
  for (const answer of ["missing", "repeated", "stray"]) {
    const fx = createFixture();
    fx.controls.revisionOnApplied = true;
    const transport = async (operation, input) => {
      const reply = await fx.transport(operation, input);
      if (operation !== "mailActions") return reply;
      const [first, second] = reply.body.results;
      return { ...reply, body: { results: answer === "missing" ? [first] : answer === "repeated" ? [first, second, second] : [first, second, { ...second, threadId: "t07" }] } };
    };
    const store = createMailStore({ adapterFor: () => createAdapter(transport, () => fx.accountId) });
    await store.init();
    const outcome = await store.act("archive", ["t02", "t03"]);
    assert.equal(outcome.undo, null, answer);
    assert.equal(outcome.refused, 0, answer);
    assert.match(store.state.notice.text, /could not confirm/, answer);
    assert.doesNotMatch(store.state.notice.text, /put back|restored|could not be changed/, answer);
    await settle(); await settle();
    assert.ok(!store.state.items.some(t => t.threadId === "t02" || t.threadId === "t03"), "the fresh list shows both archived");
  }
});

test("actions: a server failure or an unreadable answer is unknown, not a refusal, and so is an Undo", async () => {
  for (const reply of [{ status: 502, body: {} }, { status: 200, body: { nothing: true } }]) {
    const fx = createFixture();
    let broken = true;
    fx.controls.revisionOnApplied = true;
    const transport = async (operation, input) => operation === "mailActions" && broken ? reply : fx.transport(operation, input);
    const store = createMailStore({ adapterFor: () => createAdapter(transport, () => fx.accountId) });
    await store.init();
    const outcome = await store.act("archive", ["t03"]);
    assert.deepEqual([outcome.refused, outcome.unknown, outcome.undo], [0, 1, null]);
    assert.match(store.state.notice.text, /could not confirm that change/);
    broken = false;
    await settle(); await settle();
    const done = await store.act("archive", ["t03"]);
    broken = true;
    await store.undo(done.undo);
    assert.match(store.state.notice.text, /could not confirm the Undo/);
  }
});

test("actions: a stale revision is a conflict, not a silent overwrite", async () => {
  const fx = createFixture();
  const store = createMailStore({ adapterFor: () => createAdapter(fx.transport, () => fx.accountId) });
  await store.init();
  fx.deliver("t04", { subject: "Weekend letter", text: "A late reply." });
  const outcome = await store.act("trash", ["t04"]);
  assert.equal(outcome.refused, 1);
  await settle(); await settle();
  assert.ok(store.state.items.some(t => t.threadId === "t04"), "the row is back");
});

/** A store over the synthetic service that also records what each action sent. */
function unreadRig(options = {}) {
  const fx = createFixture();
  const sent = [];
  let stale = !!options.staleOnce, gate = null, hold = false;
  fx.arm = () => { hold = true; };
  fx.release = () => { hold = false; gate?.(); };
  const transport = async (operation, input) => {
    if (operation === "mailActions") {
      sent.push({ action: input.action, items: input.items });
      if (stale) { stale = false; input = { ...input, items: input.items.map(i => ({ ...i, expectedRevision: "stale" })) }; }
    }
    if (operation === "mailThreads" && hold && input.folder === "inbox" && input.query) {
      const answer = await fx.transport(operation, input);
      await new Promise(r => { gate = r; });
      return answer;
    }
    return fx.transport(operation, input);
  };
  const store = createMailStore({ adapterFor: () => createAdapter(transport, () => fx.accountId), settleMs: 0 });
  return { fx, store, sent };
}
const flush = async () => { for (let i = 0; i < 12; i++) await settle(); };
/** A scheduler the test runs by hand, so a store's one automatic refresh never waits on a real timer. */
function timers() {
  const pending = new Set();
  const api = {
    shown: true,
    visible: () => api.shown,
    schedule: (fn, ms) => { const entry = { fn, ms }; pending.add(entry); return () => pending.delete(entry); },
    get count() { return pending.size; },
    get delay() { return [...pending][0]?.ms ?? null; },
    async fire() { const due = [...pending]; pending.clear(); for (const entry of due) entry.fn(); await flush(); },
  };
  return api;
}

test("unread: an open Dan did not make (a restored view, a refresh, a sync) never changes what is read", async () => {
  const { fx, store, sent } = unreadRig();
  await store.init();
  await store.setUnreadOnly(true);
  for (const id of ["t02", "t03", "t05"]) { await store.open(id); await flush(); }
  await store.sync();
  await store.open("t03");
  await store.setUnreadOnly(false);
  await flush();
  assert.equal(sent.length, 0, "no action was sent");
  assert.equal(fx.controls.calls.filter(c => c.operation === "mailActions").length, 0);
  const detail = await store.adapter.detail("t02");
  assert.equal(detail.messages.map(m => m.labelIds.includes("UNREAD")).join(), "true,true,true", "every message keeps the state Gmail has");
  assert.equal(store.state.items.find(t => t.threadId === "t02").unread, true);
  assert.equal(store.state.items.find(t => t.threadId === "t03").unread, true, "a conversation Dan did not open stays unread");
  const detail2 = await store.adapter.detail("t03");
  assert.equal(detail2.thread.unread, true);
});

test("unread: an explicit read leaves the Unread view only after the service confirms, stays in All, and the reader stays open", async () => {
  const { fx, store } = unreadRig();
  await store.init();
  await store.setUnreadOnly(true);
  assert.ok(store.state.items.some(t => t.threadId === "t03"));
  await store.open("t03");
  fx.controls.latency = 5;
  const acting = store.act("read", ["t03"]);
  await settle();
  assert.ok(visibleIds(store).includes("t03"), "still listed while the change is unconfirmed");
  await acting;
  await new Promise(r => setTimeout(r, 40)); await flush();
  assert.ok(!visibleIds(store).includes("t03"), "leaves Unread once confirmed");
  assert.equal(store.state.openId, "t03");
  assert.equal(store.state.detail.thread.threadId, "t03", "the open content stays usable");
  assert.equal(store.state.detail.thread.unread, false);
  fx.controls.latency = 0;
  await store.setUnreadOnly(false);
  const row = store.state.items.find(t => t.threadId === "t03");
  assert.ok(row && row.unread === false, "still in All, read");
});
const visibleIds = s => visibleItems(s.state).map(t => t.threadId);

test("unread: a conversation action names the conversation and its revision and reads every message; undo needs a returned revision", async () => {
  const { fx, store, sent } = unreadRig();
  await store.init();
  const before = store.state.items.find(t => t.threadId === "t02");
  const out = await store.act("read", ["t02"]);
  assert.equal(out.applied, 1);
  assert.equal(sent[0].items[0].messageId, undefined, "no message named");
  assert.equal(sent[0].items[0].expectedRevision, before.revision, "the conversation revision");
  const detail = await store.adapter.detail("t02");
  assert.ok(detail.messages.every(m => !m.labelIds.includes("UNREAD")));
  assert.equal(out.undo, null, "the service returned no revision, so no Undo is offered");
  // The next action does not trust the revision that went stale: it reads the conversation again first.
  const again = await store.act("star", ["t02"]);
  assert.equal(again.applied, 1, "no conflict from a stale revision");
  fx.controls.revisionOnApplied = true;
  const third = await store.act("unread", ["t02"]);
  assert.ok(third.undo && third.undo.items[0].messageId === undefined && third.undo.items[0].expectedRevision);
});

test("unread: after Mark as read the open conversation holds the messages' current revisions, so Reply with Jarvis is not stale and a real change still conflicts", async () => {
  const { fx, store } = unreadRig();
  await store.init();
  await store.open("t02"); await flush();
  const opened = store.state.detail.messages.map(m => m.revision);
  const detailReads = () => fx.controls.calls.filter(c => c.operation === "mailDetail").length;
  const readsBefore = detailReads();
  assert.equal((await store.act("read", ["t02"])).applied, 1);
  await flush();
  const held = store.state.detail;
  const live = await store.adapter.detail("t02");
  assert.notDeepEqual(held.messages.map(m => m.revision), opened, "the service gave every read message a new revision");
  assert.deepEqual(held.messages.map(m => m.revision), live.messages.map(m => m.revision), "what is held is what the service holds");
  assert.equal(held.thread.revision, live.thread.revision);
  assert.equal(held.thread.unread, false);
  assert.equal(store.state.items.find(t => t.threadId === "t02").revision, live.thread.revision, "the row carries the same conversation revision");
  assert.equal(detailReads() - readsBefore, 2, "one read of the open conversation after the change, plus this check's own");

  const last = held.messages.at(-1);
  const text = await store.adapter.replySuggestion({ threadId: "t02", messageId: last.messageId, revision: last.revision }, "00000000-0000-4000-8000-0000000000a1");
  assert.ok(text.length > 0, "Reply with Jarvis asks about the message as it is now");
  assert.deepEqual(fx.controls.asked.map(a => a.expectedRevision), [last.revision]);

  // Not a bypass: a change made elsewhere after that is still a conflict, and the store neither hides nor replays it.
  const before = fx.controls.asked.length;
  await createAdapter(fx.transport, () => fx.accountId).act([{ threadId: "t02", expectedRevision: live.thread.revision }], "unread");
  await assert.rejects(store.adapter.replySuggestion({ threadId: "t02", messageId: last.messageId, revision: last.revision }, "00000000-0000-4000-8000-0000000000a3"), e => e.code === "conflict");
  assert.equal(fx.controls.asked.length, before, "the stale ask was refused, not retried with a newer revision");

  // A conversation that is not open costs no extra read.
  const calls = detailReads();
  assert.equal((await store.act("read", ["t03"])).applied, 1);
  await flush();
  assert.equal(detailReads(), calls, "only the open conversation is read again");
});

test("unread: a list answer computed before a confirmed read cannot bring the conversation back as unread", async () => {
  const { fx, store, sent } = unreadRig();
  await store.init();
  await store.setUnreadOnly(true);
  assert.ok(store.state.items.some(t => t.threadId === "t03"));
  fx.arm();
  const late = store.load({ fresh: true });
  await settle();
  const out = await store.act("read", ["t03"]);
  assert.equal(out.applied, 1);
  fx.release();
  await late;
  await flush();
  assert.ok(!visibleItems(store.state).some(t => t.threadId === "t03"), "the late page did not resurrect it");
  const all = store.state.items.find(t => t.threadId === "t03");
  assert.ok(!all || all.unread === false);
  assert.equal(sent.length, 1);
});

test("unread: the Unread view never resurrects a read conversation, and keeps paging when a page has no unread row", async () => {
  const { store } = unreadRig();
  await store.init();
  await store.setUnreadOnly(true);
  const first = store.state.items.map(t => t.threadId);
  assert.ok(first.length > 0);
  await store.act("read", first);
  await flush();
  assert.equal(visibleItems(store.state).length === 0 || visibleItems(store.state).every(t => t.unread), true);
  assert.ok(first.every(id => !store.state.selected.includes(id)), "no stale check");
  assert.ok(!visibleItems(store.state).some(t => first.includes(t.threadId)));
});

test("unread: a conflict, a failure and an unsure answer change nothing on screen and replay nothing", async () => {
  const { fx, store, sent } = unreadRig();
  await store.init();
  await store.setUnreadOnly(true);
  fx.controls.actionFault.set("t03", "failed");
  fx.controls.actionFault.set("t05", "uncertain");
  const out = await store.act("read", ["t03", "t05", "t01"]);
  assert.equal(out.applied, 1);
  assert.deepEqual([out.refused, out.unknown], [1, 1]);
  await flush();
  const ids = visibleIds(store);
  assert.ok(ids.includes("t03") && ids.includes("t05") && !ids.includes("t01"), "only the confirmed one left");
  assert.equal(sent.length, 1, "nothing was sent again");
});

test("unread: a conversation marked unread again in the open reader stays possible, and a sync does not read it back", async () => {
  const { store, sent } = unreadRig();
  await store.init();
  await store.open("t03");
  await store.act("read", ["t03"]);
  await flush();
  assert.equal(store.state.detail.thread.unread, false);
  const calls = sent.length;
  await store.act("unread", ["t03"]);
  assert.equal(store.state.detail.thread.unread, true);
  await store.sync();
  await store.open("t03");
  await flush();
  assert.equal(sent.length, calls + 1, "only the explicit action was sent");
  assert.equal(store.state.items.find(t => t.threadId === "t03").unread, true);
});

test("unread: a conflict on an explicit read changes nothing and is not replayed", async () => {
  const { store, sent } = unreadRig({ staleOnce: true });
  await store.init();
  await store.open("t03");
  const out = await store.act("read", ["t03"]);
  await flush();
  assert.equal(out.refused, 1);
  assert.equal(sent.length, 1, "sent once, never replayed");
  assert.equal(store.state.items.find(t => t.threadId === "t03").unread, true, "still unread: the service did not confirm");
  assert.equal(store.state.openId, "t03");
});

/** A store over the synthetic service whose changes and reads a test can hold back, fail or answer without a revision. */
function openRig() {
  const fx = createFixture();
  const sent = [], held = new Map(), clock = { t: T0 }, rig = { fx, clock, sent, strip: () => false, timers: timers() };
  rig.hold = key => { let release; held.set(key, new Promise(r => { release = r; })); return () => { held.delete(key); release(); }; };
  const transport = async (operation, input) => {
    if (operation === "mailActions") sent.push(input.action + " " + input.items.map(i => i.threadId).join());
    const gate = held.get(operation + " " + (input.threadId ?? input.action)) ?? held.get(operation);
    if (gate) await gate;
    const answer = await fx.transport(operation, input);
    if (operation === "mailDetail" && rig.shape) return { ...answer, body: rig.shape(answer.body) };
    return operation !== "mailActions" ? answer : { ...answer, body: { results: answer.body.results.map(r => rig.strip(r, input.action) ? (({ revision: _, ...rest }) => rest)(r) : r) } };
  };
  rig.store = createMailStore({ adapterFor: () => createAdapter(transport, () => fx.accountId), settleMs: 0, cache: createMailCache(() => clock.t), now: () => clock.t, schedule: rig.timers.schedule, visible: rig.timers.visible });
  rig.opened = id => rig.store.open(id, undefined, { markRead: true });
  return rig;
}

test("open: a slow read is followed at once by Archive or Mark as unread on a mixed thread, with the revision current then", async () => {
  for (const next of ["archive", "unread"]) for (const revisions of [false, true]) {
    const r = openRig(), { fx, store, sent } = r;
    fx.deliver("t08", { subject: "Re: Contract draft", text: "One more point." });
    fx.controls.revisionOnApplied = revisions;
    await store.init();
    const release = r.hold("mailActions read");
    await r.opened("t08");
    assert.equal(store.state.detail.thread.unread, false, "shown read as soon as it loaded");
    const acting = store.act(next, ["t08"]);
    await flush();
    assert.deepEqual(sent, ["read t08"], "the next change waits for the read");
    assert.equal(store.state.items.some(t => t.threadId === "t08"), next !== "archive", "and the screen does not wait");
    release();
    const out = await acting;
    await flush();
    assert.deepEqual(sent, ["read t08", next + " t08"]);
    assert.deepEqual([out.applied, out.refused, store.state.notice], [1, 0, null], "no stale revision, returned or not");
    assert.equal(fx.thread("t08").labelIds.has("INBOX"), next !== "archive");
    assert.equal(fx.thread("t08").unread, next === "unread", "Mark as unread stands");
    assert.equal(!!out.undo, revisions, "Undo only where the service returned the revision");
  }
});

test("open: a new message that arrives after the read is never changed by the next action", async () => {
  const r = openRig(), { fx, store, sent } = r;
  await store.init();
  const release = r.hold("mailActions read");
  await r.opened("t03");
  const acting = store.act("archive", ["t03"]);
  await flush();
  release();
  fx.deliver("t03", { subject: "Re: shipped", text: "A newer message." });
  const out = await acting;
  await flush();
  assert.equal(out.refused, 1);
  assert.deepEqual(sent, ["read t03"], "no archive was sent");
  assert.ok(fx.thread("t03").labelIds.has("INBOX") && fx.thread("t03").unread);
  assert.ok(store.state.items.find(t => t.threadId === "t03").unread, "the row and its new arrival are shown");
});

test("open: a refused or lost read, or a thread holding a draft, stays quiet and unread and is never sent again", async () => {
  for (const fault of ["failed", "uncertain", "draft"]) {
    const r = openRig(), { fx, store, sent } = r;
    if (fault === "draft") {
      const t = fx.thread("t03");
      t.messages.push({ ...t.messages[0], messageId: "t03d", revision: "rd", labelIds: ["DRAFT"] });
      t.labelIds.add("DRAFT");
    } else fx.controls.actionFault.set("t03", fault);
    await store.init();
    await r.opened("t03");
    await flush();
    assert.deepEqual([store.state.items.find(t => t.threadId === "t03").unread, store.state.detail.thread.unread, store.state.notice], [true, true, null], fault);
    assert.deepEqual(store.state.detail.messages.filter(m => m.labelIds.includes("UNREAD")).map(m => m.messageId), ["t03m1"], fault);
    fx.controls.actionFault.delete("t03");
    await store.sync();
    await store.load({ fresh: true });
    await store.open("t03", undefined, { fresh: true });
    await flush();
    assert.deepEqual(sent, ["read t03"], fault);
  }
});

test("open: a read-looking Inbox row with an unread sibling in Archive, Trash or Spam writes nothing; Mark read still covers the whole conversation", async () => {
  for (const sibling of [["UNREAD"], ["TRASH", "UNREAD"], ["SPAM", "UNREAD"]]) {
    const r = openRig(), { fx, store, sent } = r;
    const t = fx.thread("t08");
    t.messages[0].labelIds = ["INBOX"]; t.messages[1].labelIds = [...sibling]; t.unread = true;
    await store.init();
    const row = () => store.state.items.find(x => x.threadId === "t08");
    const shown = () => [row().unread, row().messageId, row().count, row().revision];
    const before = shown();
    assert.equal(before[0], false);
    await r.opened("t08"); await flush();
    await store.sync(); await flush();
    await store.open("t08", undefined, { fresh: true }); await flush();
    assert.deepEqual(sent, [], sibling.join());
    assert.deepEqual(t.messages[1].labelIds, sibling, "the other folder keeps its unread message");
    assert.equal(store.state.detail.thread.unread, true, "the reader still shows it");
    assert.deepEqual(shown(), before);
    await store.act("read", ["t08"]); await flush();
    assert.deepEqual(sent, ["read t08"]);
    assert.ok(t.messages.every(m => !m.labelIds.includes("UNREAD")), "an explicit Mark read is the whole conversation");
    await store.act("unread", ["t08"]); await flush();
    assert.ok(t.messages.every(m => m.labelIds.includes("UNREAD")), "and so is Mark unread");
  }
});

test("open: Retry after a failed load keeps the list he opened from, and writes nothing for a sibling alone", async () => {
  for (const [folder, marks] of [[undefined, false], ["waiting", true]]) {
    const r = openRig(), { fx, store, sent } = r;
    const t = fx.thread("t08");
    t.messages[0].labelIds = ["INBOX"]; t.messages[1].labelIds = ["UNREAD"]; t.unread = true;
    await store.init();
    fx.controls.fail.set("mailDetail", { status: 503, once: true });
    await store.open("t08", undefined, { markRead: true, folder }); await flush();
    assert.equal(store.state.detailState, "error");
    r.clock.t += 5_000;
    await store.open("t08", undefined, { retry: true, markRead: true }); await flush();
    assert.equal(store.state.detailState, "idle");
    assert.deepEqual(sent, marks ? ["read t08"] : [], String(folder));
  }
});

test("open: a conversation that moved before the mark is checked again, so a message read elsewhere leaves the sibling unread", async () => {
  for (const [readElsewhere, answered] of [[true, false], [true, true], [false, false]]) {
    const r = openRig(), { fx, store, sent } = r;
    const t = fx.thread("t08");
    t.messages[0].labelIds = ["INBOX", "UNREAD"]; t.messages[1].labelIds = ["UNREAD"]; t.unread = true;
    fx.controls.revisionOnApplied = answered;
    const release = r.hold("mailActions star");
    await store.init();
    const starred = store.act("star", ["t08"]);
    await r.opened("t08"); await flush();
    // The Inbox message is read on the iPhone while the mark waits behind the star.
    if (readElsewhere) t.messages[0].labelIds = ["INBOX"];
    release(); await starred; await flush();
    const what = JSON.stringify({ readElsewhere, answered });
    assert.deepEqual(sent, readElsewhere ? ["star t08"] : ["star t08", "read t08"], what);
    assert.equal(t.messages[1].labelIds.includes("UNREAD"), readElsewhere, what);
    assert.equal(store.state.detail.thread.unread, readElsewhere, what);
    assert.equal(store.state.items.find(x => x.threadId === "t08").unread, false, what);
  }
});

test("a draft discarded elsewhere keeps the unsaved text, saves nothing by itself, and becomes a new draft only on request", async () => {
  const r = rig(), composer = r.composer();
  const m = r.fx.thread("t03").messages.at(-1);
  const old = (await ready(composer, "reply", { threadId: "t03", messageId: m.messageId, revision: m.revision })).draftId;
  r.fx.state.drafts.delete(old);
  composer.edit({ text: "My own words" });
  await composer.flush();
  assert.deepEqual([composer.state.removed, composer.state.final, composer.hasUnsaved()], [true, true, true]);
  assert.match(composer.state.saveError, /removed in another app/);
  assert.equal(await composer.startReview(), false);
  assert.equal(r.fx.state.drafts.size, 0, "nothing was created by itself");
  await composer.saveAsNew();
  const [draft] = r.fx.state.drafts.values();
  assert.deepEqual([draft.mode, draft.messageId, draft.text], ["reply", m.messageId, "My own words"]);
  assert.deepEqual([composer.state.removed, composer.state.dirty, composer.state.saveError, composer.state.draft.draftId], [false, false, "", draft.draftId]);
});

test("a lost answer to Save as new draft is repeated with the same key, so there is one draft", async () => {
  const r = rig(), lose = { next: false };
  const transport = async (operation, input) => {
    const reply = await r.fx.transport(operation, input);
    if (lose.next && operation === "mailDraftCreate") { lose.next = false; throw new TypeError("connection lost"); }
    return reply;
  };
  const adapter = createAdapter(transport, () => r.fx.accountId);
  const composer = createComposer({ adapter, accountId: r.fx.accountId, sends: r.sends, uuid: r.uuid });
  const m = r.fx.thread("t03").messages.at(-1);
  const old = (await ready(composer, "reply", { threadId: "t03", messageId: m.messageId, revision: m.revision })).draftId;
  r.fx.state.drafts.delete(old);
  composer.edit({ text: "My own words" });
  await composer.flush();
  lose.next = true;
  await composer.saveAsNew();
  assert.deepEqual([composer.state.removed, r.fx.state.drafts.size], [true, 1]);
  await composer.saveAsNew();
  assert.deepEqual([...r.fx.state.drafts.values()].map(d => d.text), ["My own words"]);
  assert.deepEqual([composer.state.removed, composer.state.dirty, composer.state.saveError], [false, false, ""]);
});

test("provider draft ids with a colon go out encoded on every draft route, and no other id may carry one", () => {
  const account = "a", key = "11111111-2222-4333-8444-555555555555";
  for (const [draft, sent] of [["s:1234567890123456789", "s%3A1234567890123456789"], ["s:-1234567890123456789", "s%3A-1234567890123456789"]]) {
    assert.equal(mailRoute("mailDraftGet", { account, id: draft }).path, "/mail/drafts/" + sent);
    assert.equal(mailRoute("mailDraftPatch", { account, id: draft, revision: "d1", subject: "x", key }).path, "/mail/drafts/" + sent);
    assert.equal(mailRoute("mailDraftDelete", { account, id: draft, revision: "d1", key }).path, "/mail/drafts/" + sent);
    assert.equal(mailRoute("mailSend", { account, draftId: draft, revision: "d1", key }).path, "/mail/drafts/" + sent + "/send");
    assert.equal(mailRoute("mailSendLookup", { account, draftId: draft, revision: "d1" }).path, "/mail/sends?draftId=" + sent + "&revision=d1");
  }
  for (const bad of ["s/1", "s:../x", "s:1%2F2", "a.1", "..", ""]) assert.throws(() => mailRoute("mailDraftGet", { account, id: bad }), undefined, bad);
  assert.throws(() => mailRoute("mailDetail", { account, threadId: "s:1" }));
});

test("open: from Archive, an unread Sent or Draft message beside a read archived one writes nothing; an unread archived one is marked once", async () => {
  for (const [first, sibling, marks] of [[[], ["SENT", "UNREAD"], false], [[], ["DRAFT", "UNREAD"], false], [["UNREAD"], ["SENT", "UNREAD"], true]]) {
    const r = openRig(), { fx, store, sent } = r;
    const t = fx.thread("t08"), what = JSON.stringify([first, sibling]);
    t.messages[0].labelIds = [...first]; t.messages[1].labelIds = [...sibling]; t.labelIds.delete("INBOX"); t.unread = true;
    await store.init();
    await store.setPlace({ kind: "folder", id: "archive" });
    assert.equal(store.state.items.find(x => x.threadId === "t08").unread, marks, what);
    await r.opened("t08"); await flush();
    store.closeDetail(); await r.opened("t08"); await flush();
    assert.deepEqual(sent, marks ? ["read t08"] : [], what);
    assert.equal(t.messages[1].labelIds.includes("UNREAD"), !marks, what);
  }
});

test("open: nothing is written without an unread message of the opening list: an unread draft, the Drafts list, or a reply lacking the message", async () => {
  const lacking = body => ({ ...body, messages: body.messages.map(m => ({ ...m, labelIds: m.labelIds.filter(l => l !== "UNREAD") })) });
  for (const [what, first, second, folder, shape] of [
    ["an unread draft", ["INBOX"], ["DRAFT", "UNREAD"]],
    ["opened from Drafts", ["INBOX", "UNREAD"], ["DRAFT"], "drafts"],
    ["the unread message missing", ["INBOX", "UNREAD"], ["INBOX"], undefined, lacking],
  ]) {
    const r = openRig(), { fx, store, sent } = r;
    const t = fx.thread("t08");
    t.messages[0].labelIds = first; t.messages[1].labelIds = second; t.unread = true;
    r.shape = shape;
    await store.init();
    await store.open("t08", undefined, { markRead: true, folder }); await flush();
    assert.deepEqual([store.state.detailState, store.state.detail.thread.unread], ["idle", true], what);
    assert.deepEqual(sent, [], what);
  }
});

test("open: an unread row, or Home's Waiting row showing it unread, still marks the whole conversation once", async () => {
  for (const [inbox, folder] of [[true, undefined], [false, "waiting"]]) {
    const r = openRig(), { fx, store, sent } = r;
    const t = fx.thread("t08");
    t.messages[0].labelIds = inbox ? ["INBOX", "UNREAD"] : ["INBOX"]; t.messages[1].labelIds = ["UNREAD"]; t.unread = true;
    await store.init();
    await store.open("t08", undefined, { markRead: true, folder }); await flush();
    assert.deepEqual(sent, ["read t08"], String(folder));
    assert.ok(t.messages.every(m => !m.labelIds.includes("UNREAD")));
  }
});

test("counts: the Inbox number follows an open, Archive, Trash and Undo without waiting for a sync", async () => {
  const r = openRig(), { fx, store } = r;
  fx.controls.revisionOnApplied = true;
  await store.init();
  await flush();
  const count = () => store.state.labels.find(l => l.id === "INBOX").unread;
  const start = count();
  await r.opened("t03"); await flush();
  assert.equal(count(), start - 1, "open");
  await store.act("archive", ["t05"]); await flush();
  assert.equal(count(), start - 2, "Archive");
  const out = await store.act("trash", ["t01"]); await flush();
  assert.equal(count(), start - 3, "Trash");
  await store.undo(out.undo); await flush();
  assert.equal(count(), start - 2, "Undo");
});

test("counts: a missing count is read again on a quiet sync, the change feed starting over reads them again, and zero is a number", async () => {
  const r = openRig(), { fx, store } = r;
  fx.controls.fail.set("mailLabels", { status: 503, once: true });
  await store.init();
  await flush();
  const count = () => store.state.labels.find(l => l.id === "INBOX")?.unread;
  const asked = () => fx.controls.calls.filter(c => c.operation === "mailLabels").length;
  assert.equal(count(), undefined);
  await store.sync(); await flush();
  assert.ok(count() > 0, "read again");
  const before = asked();
  await store.sync(); await flush();
  assert.equal(asked(), before, "a quiet sync with every count asks for none");
  for (const m of [...fx.state.threads.values()].flatMap(t => t.messages)) m.labelIds = m.labelIds.filter(l => l !== "UNREAD");
  fx.controls.fail.set("mailChanges", { status: 200, body: { changedThreadIds: [], removedThreadIds: [], syncCursor: "s999", resetRequired: true }, once: true });
  await store.sync(); await flush();
  assert.equal(count(), 0);
});

test("open: a failed load marks nothing, not even when Mail reads it again by itself; Dan's Retry does", async () => {
  const r = openRig(), { fx, store, sent } = r;
  await store.init();
  fx.controls.fail.set("mailDetail", { status: 503, once: true });
  await r.opened("t03");
  r.clock.t += 5_000;
  await r.timers.fire();
  assert.equal(store.state.detail.thread.threadId, "t03", "the automatic read landed");
  assert.deepEqual(sent, []);
  fx.controls.fail.set("mailDetail", { status: 503, once: true });
  await store.open("t05", undefined, { markRead: true });
  r.clock.t += 5_000;
  await store.open("t05", undefined, { retry: true, markRead: true });
  await flush();
  assert.deepEqual(sent, ["read t05"]);
});

test("open: a conversation left or closed before it loaded is not marked, and one without permission or from the saved copy neither", async () => {
  const r = openRig(), { store, sent } = r;
  await store.init();
  let release = r.hold("mailDetail t03");
  const slow = r.opened("t03");
  await r.opened("t05");
  release();
  await slow;
  await flush();
  assert.deepEqual(sent.splice(0), ["read t05"], "only the conversation Dan ended on");
  release = r.hold("mailDetail t01");
  const closed = r.opened("t01");
  store.closeDetail();
  release();
  await closed;
  await flush();
  assert.deepEqual(sent, []);

  const fx = createFixture(), base = createAdapter(fx.transport, () => fx.accountId);
  let status, saved = false, acted = 0;
  const adapter = { ...base, detail: async (...args) => ({ ...await base.detail(...args), ...(saved ? { saved: true } : {}) }), act: (...args) => { acted++; return base.act(...args); } };
  const limited = createMailStore({ adapterFor: () => adapter, status: async () => status ?? base.status(), settleMs: 0 });
  status = { ...await base.status(), capabilities: { ...(await base.status()).capabilities, modify: false } };
  await limited.init();
  await limited.open("t03", undefined, { markRead: true });
  status = undefined;
  await limited.init();
  saved = true;
  await limited.open("t05", undefined, { markRead: true });
  await flush();
  assert.equal(acted, 0);
});

test("open: the Unread view keeps the opened row through a refresh and a sync until it is closed", async () => {
  const r = openRig(), { fx, store } = r;
  await store.init();
  await store.setUnreadOnly(true);
  await r.opened("t03");
  await flush();
  await store.load({ fresh: true });
  fx.deliver("t99", { subject: "Fresh arrival", text: "Hello." });
  await store.sync();
  await flush();
  assert.ok(store.state.items.some(t => t.threadId === "t03" && !t.unread));
  assert.equal(store.state.openId, "t03");
});

test("undo: part of what was applied is never offered as the whole, so one missing revision means no Undo", async () => {
  const r = openRig(), { fx, store } = r;
  fx.controls.revisionOnApplied = true;
  r.strip = result => result.threadId === "t05";
  await store.init();
  assert.equal((await store.act("archive", ["t03", "t05"])).undo, null);
  assert.equal((await store.act("archive", ["t04", "t07"])).undo.items.length, 2);
});

test("undo: it names only the returned revision, so a later change is refused once with no new read and no second try", async () => {
  const r = openRig(), { fx, store, sent } = r;
  fx.controls.revisionOnApplied = true;
  await store.init();
  const out = await store.act("archive", ["t03"]);
  assert.equal((await store.act("read", ["t04"])).undo, null, "unchanged: nothing to undo");
  fx.deliver("t03", { subject: "Re: shipped", text: "A newer message." });
  const reads = () => fx.controls.calls.filter(c => c.operation === "mailDetail").length;
  const before = reads();
  await store.undo(out.undo);
  await flush();
  assert.equal(sent.filter(s => s === "inbox t03").length, 1);
  assert.equal(reads(), before);
  assert.match(store.state.notice.text, /could not be restored/);
});

test("unread: the Home Unread view lists only unread conversations and says when more may follow", () => {
  const items = [{ threadId: "a", unread: true }, { threadId: "b", unread: false }, { threadId: "c", unread: true }];
  assert.deepEqual(homeRows("Unread", items, 3, "c1").rows.map(t => t.threadId), ["a", "c"]);
  assert.equal(homeRows("Unread", items, 3, "c1").more, true);
  assert.equal(homeRows("Unread", items, 3, null).more, false);
});

test("sync: ids only, a new arrival appears, a reset reloads", async () => {
  const fx = createFixture();
  const store = createMailStore({ adapterFor: () => createAdapter(fx.transport, () => fx.accountId) });
  await store.init();
  fx.deliver("t99", { subject: "Fresh arrival", text: "Hello." });
  await store.sync();
  assert.equal(store.state.items[0].threadId, "t99");
  assert.ok(fx.controls.calls.some(c => c.operation === "mailChanges"));
  store.state.syncCursor && (store.state.syncCursor);
  const calls = fx.controls.calls.length;
  await store.sync();
  assert.ok(fx.controls.calls.length - calls <= 1, "a quiet sync asks only for the changes");
});

test("reply: the service derives the recipients; Windows sends the source message only", async () => {
  const r = rig();
  const c = r.composer();
  const draft = await ready(c, "reply_all", { threadId: "t01", messageId: "t01m1" });
  const body = r.seen.find(s => s.operation === "mailDraftCreate").input;
  assert.equal("to" in (body.draft ?? body), false, "no recipients inferred client-side");
  assert.ok(draft.to.length >= 1);
  assert.match(draft.subject, /^Re: /);
  const fwd = r.composer();
  const forward = await ready(fwd, "forward", { threadId: "t07", messageId: "t07m1" });
  assert.equal(forward.attachments.length, 1);
  assert.deepEqual(forward.to, []);
});

test("recipient review: no fallback addresses, manual edits survive saves, the hint clears only from a canonical draft", async () => {
  const r = rig();
  r.fx.controls.uncertainRecipients = true;
  const c = r.composer();
  await ready(c, "reply", { threadId: "t01", messageId: "t01m1" });
  assert.equal(c.state.recipientHint, true);
  assert.deepEqual(c.state.fields.to, []);
  c.edit({ to: [{ email: "friend@example.test" }] });
  assert.equal(c.state.recipientHint, true, "the hint stays until the service says otherwise");
  await c.flush();
  assert.deepEqual(c.state.fields.to.map(a => a.email), ["friend@example.test"]);
  r.fx.controls.uncertainRecipients = false;
  c.edit({ subject: "Re: Visit on Thursday (new)" });
  await c.flush();
  assert.equal(c.state.recipientHint, false);
  assert.deepEqual(c.state.fields.to.map(a => a.email), ["friend@example.test"]);
});

test("mailSelection: replaced on every autosave, cleared while dirty, distinct from draft and thread revisions", async () => {
  const r = rig();
  const c = r.composer();
  const first = await ready(c, "reply", { threadId: "t01", messageId: "t01m1" });
  const sel1 = c.state.selection;
  assert.ok(sel1 && sel1.messageId !== "t01m1", "the saved draft's own message, not the source");
  assert.notEqual(sel1.revision, first.revision, "message revision and draft revision are different values");
  assert.equal(sel1.accountId, "acct-a");
  assert.deepEqual(c.state.target, { draftId: first.draftId, revision: first.revision }, "the draft Windows would look up a send by");
  c.edit({ text: "Changed" });
  assert.equal(c.state.selection, null, "dirty clears it");
  assert.equal(c.state.target, null);
  await c.flush();
  assert.deepEqual(c.state.target, { draftId: first.draftId, revision: c.state.draft.revision });
  assert.notEqual(c.state.target.revision, first.revision, "the autosave moved it");
  const sel2 = c.state.selection;
  assert.ok(sel2 && sel2.messageId !== sel1.messageId, "Gmail replaced the draft message on save");
  assert.notEqual(sel2.revision, sel1.revision);
  assert.notEqual(sel2.messageId, c.state.draft.messageId);
  assert.notEqual(sel2.revision, c.state.draft.revision);
  r.fx.controls.fail.set("mailDraftPatch", { status: 503, once: true });
  c.edit({ text: "Changed again" });
  await c.flush();
  assert.equal(c.state.selection, null, "a failed save leaves no selection");
});

test("two drafts in one thread keep their own selections", async () => {
  const r = rig();
  const a = r.composer(), b = r.composer();
  await ready(a, "reply", { threadId: "t01", messageId: "t01m1" });
  await ready(b, "reply_all", { threadId: "t01", messageId: "t01m1" });
  assert.notEqual(a.state.draft.draftId, b.state.draft.draftId);
  assert.notEqual(a.state.selection.messageId, b.state.selection.messageId);
  a.edit({ text: "Only A" });
  await a.flush();
  assert.notEqual(a.state.selection.messageId, b.state.selection.messageId);
  assert.equal(b.state.draft.text.includes("Only A"), false);
});

test("autosave: a late answer never overwrites newer typing, and saves never overlap", async () => {
  const r = rig({ latency: 5 });
  const c = r.composer();
  await ready(c, "compose", {});
  c.edit({ subject: "One" });
  const first = c.flush();
  c.edit({ subject: "Two" });
  const second = c.flush();
  await Promise.all([first, second]);
  assert.equal(c.state.fields.subject, "Two");
  assert.equal(c.state.draft.subject, "Two");
  assert.equal(c.state.dirty, false);
});

test("autosave: a draft changed elsewhere keeps the person's edits on top", async () => {
  const r = rig();
  const c = r.composer();
  const draft = await ready(c, "compose", {});
  r.fx.touchDraft(draft.draftId, { subject: "Changed on the phone" });
  c.edit({ text: "My words" });
  await c.flush();
  assert.equal(c.state.fields.text, "My words");
  assert.equal(c.state.draft.subject, "Changed on the phone", "what they did not touch comes from the service");
  assert.match(c.state.notice, /changed somewhere else/);
});

test("attachments: canonical ids replace upload ids; a stale one reloads the list; the limits hold", async () => {
  const r = rig();
  const c = r.composer();
  await ready(c, "compose", {});
  const bytes = new TextEncoder().encode("hello").buffer;
  assert.equal(await c.attach({ name: "a.txt", mimeType: "text/plain", bytes }), true);
  await c.flush();
  assert.equal(c.state.attachments.length, 1);
  assert.ok("attachmentId" in c.state.draft.attachments.map(a => ({ attachmentId: a.id }))[0]);
  const big = new ArrayBuffer(11 * 1048576);
  assert.equal(await c.attach({ name: "big.bin", mimeType: "application/octet-stream", bytes: big }), false);
  assert.match(c.state.notice, /over 10 MB/);
  c.state.attachments.length && r.fx.state.drafts.get(c.state.draft.draftId).attachments.splice(0);
  c.edit({ subject: "x" });
  r.fx.touchDraft(c.state.draft.draftId, {});
  await c.flush();
  assert.equal(c.state.attachments.length, 0, "the service's list wins when a reference is gone");
});

test("send: Undo is the service's window; cancelled shows only on a confirmed receipt", async () => {
  const r = rig();
  const events = []; r.fx.onReceipt(e => events.push(e));
  const c = r.composer();
  await ready(c, "compose", {});
  c.edit({ to: [{ email: "a@example.test" }], subject: "Hello", text: "Hi" });
  const result = await reviewedSend(c);
  assert.equal(result.kind, "queued");
  const entry = result.entry;
  assert.equal(entry.status, "queued");
  assert.equal(Date.parse(entry.cancelUntil), T0 + 10_000, "the deadline is the service's");
  r.fx.controls.fail.set("mailCancel", { status: 503, once: true });
  await r.sends.cancel(entry.sendId);
  assert.equal(r.sends.get(entry.sendId).status, "queued", "a cancel the service did not confirm shows nothing as cancelled");
  r.clock.t += 3000;
  const cancelled = await r.sends.cancel(entry.sendId);
  assert.equal(cancelled.status, "cancelled");
  assert.equal((await r.sends.cancel(entry.sendId)).status, "cancelled", "idempotent");
  assert.equal(r.fx.controls.delivered.length, 0, "nothing went out");
  assert.ok(events.every(e => Object.keys(e).sort().join() === "accountId,receipt" && Object.keys(e.receipt).every(k => ["sendId", "status", "cancelUntil", "messageId"].includes(k))));
});

test("send: a lost answer is settled by the original key; nothing is sent twice", async () => {
  const r = rig();
  const c = r.composer();
  await ready(c, "compose", {});
  c.edit({ to: [{ email: "a@example.test" }], subject: "Hello", text: "Hi" });
  r.fx.controls.loseReply.add("mailSend");
  const result = await reviewedSend(c);
  assert.equal(result.kind, "queued");
  assert.equal(r.fx.sends().length, 1);
  assert.deepEqual(r.storage.get(), [], "the key is cleared once the service answered");
  assert.equal((await c.send()), null, "a second press on a closed composer does nothing");
  assert.equal(r.fx.sends().length, 1);
});

test("send: when the service never saw the key, the same key is repeated once", async () => {
  const r = rig();
  const draft = await r.adapter.createDraft({ mode: "compose", to: [{ email: "a@example.test" }], subject: "S", text: "T" }, r.uuid());
  r.fx.controls.fail.set("mailSend", { status: 503, once: true });
  const first = await r.sends.submit(draft.draftId, draft.revision);
  assert.equal(first.kind, "unsent");
  const pending = r.storage.get();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].draftId, draft.draftId);
  const again = await r.sends.retry(first.key);
  assert.equal(again.kind, "queued");
  assert.equal(r.fx.sends().length, 1);
  assert.equal(r.fx.sends()[0].key, first.key, "never a new key");
});

test("send: a restart after a lost answer finds the send by its persisted key", async () => {
  const r = rig();
  const draft = await r.adapter.createDraft({ mode: "compose", to: [{ email: "a@example.test" }], subject: "S", text: "T" }, r.uuid());
  r.fx.controls.loseReply.add("mailSend");
  r.fx.controls.fail.set("mailReceiptByKey", { status: 503, once: true });
  const first = await r.sends.submit(draft.draftId, draft.revision);
  assert.equal(first.kind, "unknown");
  assert.equal(r.storage.get().length, 1);
  const restarted = createSends({ adapter: r.adapter, accountId: r.fx.accountId, storage: r.storage, now: () => r.clock.t });
  const [found] = await restarted.recoverPending();
  assert.equal(found.kind, "queued");
  assert.equal(r.fx.sends().length, 1);
  assert.equal(r.storage.get().length, 0);
});

async function queuedSend(r) {
  const draft = await r.adapter.createDraft({ mode: "compose", to: [{ email: "a@example.test" }], subject: "S", text: "T" }, r.uuid());
  return { draft, receipt: await r.adapter.send(draft.draftId, draft.revision, r.uuid()) };
}

test("receipts: HTTP then event, and event then HTTP, end in the same place", async () => {
  for (const order of ["http-first", "event-first"]) {
    const r = rig();
    const { receipt } = await queuedSend(r);
    const event = { accountId: "acct-a", receipt };
    if (order === "http-first") { r.sends.ingest({ accountId: "acct-a", receipt }); r.sends.ingest(event); }
    else { r.sends.ingest(event); await r.sends.queued(); }
    assert.equal(r.sends.snapshot().length, 1, order);
    assert.equal(r.sends.get(receipt.sendId).status, "queued");
  }
});

test("receipts: cancelled before queued stays cancelled; a late duplicate cannot revive it or stretch the deadline", async () => {
  const r = rig();
  const { receipt } = await queuedSend(r);
  r.clock.t += 1000;
  const cancelled = await r.adapter.cancel(receipt.sendId, r.uuid());
  r.sends.ingest({ accountId: "acct-a", receipt: cancelled });
  r.sends.ingest({ accountId: "acct-a", receipt });
  r.sends.ingest({ accountId: "acct-a", receipt: { ...receipt, cancelUntil: new Date(T0 + 60_000).toISOString() } });
  const entry = r.sends.get(receipt.sendId);
  assert.equal(entry.status, "cancelled");
  assert.equal(entry.cancelUntil, receipt.cancelUntil);
  assert.equal(entry.expired, false);
  const fresh = rig();
  const { receipt: q } = await queuedSend(fresh);
  fresh.sends.ingest({ accountId: "acct-a", receipt: q });
  fresh.sends.ingest({ accountId: "acct-a", receipt: { ...q, cancelUntil: new Date(T0 + 99_000).toISOString() } });
  assert.equal(fresh.sends.get(q.sendId).cancelUntil, q.cancelUntil, "the original deadline stands");
});

test("receipts: another account's event is ignored", async () => {
  const r = rig();
  r.sends.ingest({ accountId: "acct-b", receipt: { sendId: "s9", status: "queued", cancelUntil: new Date(T0 + 5000).toISOString() } });
  assert.equal(r.sends.snapshot().length, 0);
});

test("receipts: after the deadline Undo is refused and one read settles the real state", async () => {
  const r = rig();
  const { receipt } = await queuedSend(r);
  r.sends.ingest({ accountId: "acct-a", receipt });
  r.clock.t += 11_000;
  const before = r.fx.controls.calls.length;
  const entry = await r.sends.cancel(receipt.sendId);
  assert.equal(entry.expired, true);
  assert.equal(r.fx.controls.calls.length, before, "no cancel call after the window");
  await r.sends.tick();
  assert.equal(r.sends.get(receipt.sendId).status, "sent");
  const reads = r.fx.controls.calls.filter(c => c.operation === "mailReceipt").length;
  await r.sends.tick();
  assert.equal(r.fx.controls.calls.filter(c => c.operation === "mailReceipt").length, reads, "no repeat once settled");
});

// A rig whose service answers with a tampered body for the named operations, as many times as `tamper` holds a function for them.
function tamperRig() {
  const r = rig();
  const tamper = new Map();
  const transport = async (operation, input) => {
    const reply = await r.fx.transport(operation, input);
    const change = tamper.get(operation);
    return change ? { ...reply, body: change(reply.body) } : reply;
  };
  const adapter = createAdapter(transport, () => r.fx.accountId);
  const sends = createSends({ adapter, accountId: r.fx.accountId, storage: r.storage, now: () => r.clock.t, uuid: r.uuid });
  return { ...r, adapter, sends, tamper };
}
const badReceipts = {
  "an extra subject": b => ({ ...b, subject: "Secret" }),
  "a nested body": b => ({ ...b, detail: { body: "Secret" } }),
  "an unknown status": b => ({ ...b, status: "delivered" }),
  "a missing deadline": ({ cancelUntil, ...b }) => b,
  "a deadline that is only a number": b => ({ ...b, cancelUntil: "1" }),
  "another send's id": b => ({ ...b, sendId: "someone-else" }),
  "a numeric id": b => ({ ...b, sendId: 7 }),
};

test("receipts: every HTTP answer must be exactly a MailReceipt, with the id that was asked for", async () => {
  const r = tamperRig();
  const { draft, receipt } = await queuedSend(r);
  const key = r.fx.sends()[0].key;
  const calls = {
    mailReceipt: () => r.adapter.receipt(receipt.sendId),
    mailReceiptByKey: () => r.adapter.receiptByKey(key),
    mailSend: () => r.adapter.send(draft.draftId, draft.revision, key),
    mailQueued: () => r.adapter.queued(),
    mailSendLookup: () => r.adapter.sendLookup(draft.draftId, draft.revision),
  };
  const wrap = (operation, change) => operation === "mailQueued" ? b => ({ receipts: b.receipts.map(change) }) : operation === "mailSendLookup" ? b => ({ receipt: change(b.receipt) }) : change;
  for (const [what, change] of Object.entries(badReceipts)) {
    for (const [operation, call] of Object.entries(calls)) {
      if (what === "another send's id" && ["mailReceiptByKey", "mailSend", "mailQueued", "mailSendLookup"].includes(operation)) continue;
      r.tamper.set(operation, wrap(operation, change));
      await assert.rejects(call(), e => e instanceof MailError && e.code === "server", operation + " accepted " + what);
      r.tamper.delete(operation);
    }
  }
  r.tamper.set("mailQueued", b => ({ ...b, extra: [] }));
  await assert.rejects(r.adapter.queued(), MailError, "an extra key on the list wrapper");
  r.tamper.set("mailSendLookup", b => ({ ...b, extra: 1 }));
  await assert.rejects(r.adapter.sendLookup(draft.draftId, draft.revision), MailError, "an extra key on the lookup wrapper");
  r.tamper.set("mailSendLookup", () => ({ receipt: null }));
  assert.equal(await r.adapter.sendLookup(draft.draftId, draft.revision), null, "no send for that draft is a plain null");
  r.tamper.clear();
  for (const [what, change] of Object.entries(badReceipts)) {
    const c = tamperRig();
    const { receipt: own } = await queuedSend(c);
    c.tamper.set("mailCancel", change);
    await assert.rejects(c.adapter.cancel(own.sendId, c.uuid()), e => e instanceof MailError && e.outcomeUnknown, "mailCancel accepted " + what);
  }
  assert.equal((await r.adapter.cancel(receipt.sendId, r.uuid())).sendId, receipt.sendId, "the real answer still passes");
});

test("receipts: a malformed send answer is uncertain; the original key settles it and nothing is sent twice", async () => {
  const r = tamperRig();
  const draft = await r.adapter.createDraft({ mode: "compose", to: [{ email: "a@example.test" }], subject: "S", text: "T" }, r.uuid());
  r.tamper.set("mailSend", b => ({ ...b, subject: "Secret" }));
  const found = await r.sends.submit(draft.draftId, draft.revision);
  assert.equal(found.kind, "queued", "the key lookup found the real receipt");
  assert.equal(r.fx.sends().length, 1);
  assert.equal(r.fx.controls.calls.filter(c => c.operation === "mailSend").length, 1, "no second send call");

  const other = await r.adapter.createDraft({ mode: "compose", to: [{ email: "a@example.test" }], subject: "S2", text: "T" }, r.uuid());
  r.tamper.set("mailReceiptByKey", () => ({ sendId: "x", status: "queued" }));
  const unsure = await r.sends.submit(other.draftId, other.revision);
  assert.equal(unsure.kind, "unknown");
  assert.equal(r.storage.get().length, 1, "the key is kept");
  assert.equal(r.fx.sends().length, 2);
  assert.equal(r.storage.get()[0].key, r.fx.sends()[1].key);
  r.tamper.clear();
  const [settled] = await r.sends.recoverPending();
  assert.equal(settled.kind, "queued");
  assert.equal(r.fx.sends().length, 2, "recovery asks, it never sends again");
});

test("receipts: a malformed cancel answer never shows as cancelled; only a valid receipt does", async () => {
  const r = tamperRig();
  const { receipt } = await queuedSend(r);
  r.sends.ingest({ accountId: "acct-a", receipt });
  r.tamper.set("mailCancel", b => ({ ...b, status: "cancelled", detail: { body: "x" } }));
  r.tamper.set("mailReceipt", b => ({ ...b, status: "cancelled", cancelUntil: undefined }));
  const held = await r.sends.cancel(receipt.sendId);
  assert.equal(held.status, "queued", "neither answer is trusted");
  assert.equal(Date.parse(held.cancelUntil), Date.parse(receipt.cancelUntil), "the deadline is the original");
  r.tamper.delete("mailReceipt");
  const done = await r.sends.cancel(receipt.sendId);
  assert.equal(done.status, "cancelled");
  assert.equal(r.fx.controls.delivered.length, 0);
});

test("receipts: a conflicting final state is reconciled by asking the service", async () => {
  const r = rig();
  const { receipt } = await queuedSend(r);
  r.sends.ingest({ accountId: "acct-a", receipt: { ...receipt, status: "failed" } });
  r.clock.t += 11_000;
  r.sends.ingest({ accountId: "acct-a", receipt: { ...receipt, status: "sent" } });
  await settle(); await settle();
  assert.equal(r.fx.controls.calls.filter(c => c.operation === "mailReceipt").length, 1);
});

test("missed event: startup and reconnect recover the cancellable sends; an empty answer concludes nothing", async () => {
  const r = rig();
  r.fx.controls.dropEvents = true;
  const { receipt } = await queuedSend(r);
  assert.equal(r.sends.snapshot().length, 0);
  await r.sends.queued();
  assert.equal(r.sends.get(receipt.sendId).status, "queued");
  const idle = rig();
  await idle.sends.queued();
  assert.equal(idle.sends.snapshot().length, 0);
});

test("Chat or Voice send, Mail closed: the receipt, the draft lookup or one coalesced read; revisions are not mixed up", async () => {
  const r = rig();
  r.fx.controls.dropEvents = true;
  const { draft, receipt } = await queuedSend(r);
  assert.notEqual(draft.mailSelection.revision, draft.revision, "message revision differs from draft revision");
  r.fx.controls.calls.length = 0;
  await r.sends.chatSend({ draftId: draft.draftId, revision: draft.mailSelection.revision });
  assert.equal(r.sends.snapshot().length, 0, "the message revision finds nothing");
  await r.sends.chatSend({ draftId: draft.draftId, revision: draft.revision });
  assert.equal(r.sends.get(receipt.sendId).status, "queued", "the draft revision captured at submission does");
  const other = rig();
  other.fx.controls.dropEvents = true;
  const { receipt: q } = await queuedSend(other);
  other.fx.controls.calls.length = 0;
  await Promise.all([other.sends.chatSend({}), other.sends.chatSend({}), other.sends.chatSend({})]);
  assert.equal(other.fx.controls.calls.filter(c => c.operation === "mailQueued").length, 1, "one coalesced account-bound read");
  assert.equal(other.sends.get(q.sendId).status, "queued");
});

test("hub: an event that beats the status is applied once the account is known; another account is dropped", async () => {
  const fx = createFixture({ now: () => T0 });
  const hub = createHub({ adapterFor: () => createAdapter(fx.transport, () => fx.accountId), now: () => T0 });
  fx.controls.dropEvents = true;
  const adapter = createAdapter(fx.transport, () => fx.accountId);
  const draft = await adapter.createDraft({ mode: "compose", to: [{ email: "a@example.test" }], subject: "S", text: "T" }, "11111111-1111-4111-8111-111111111111");
  const receipt = await adapter.send(draft.draftId, draft.revision, "22222222-2222-4222-8222-222222222222");
  await hub.receive({ accountId: "acct-b", receipt });
  assert.equal(hub.sends.snapshot().length, 0);
  await hub.receive({ accountId: "acct-a", receipt });
  assert.equal(hub.sends.get(receipt.sendId).status, "queued");
  fx.controls.state = "not_connected";
  await hub.refresh();
  assert.equal(hub.sends, null, "no account, no tracker");
});

test("states: reconnect and unavailable are named, not empty lists", async () => {
  const fx = createFixture();
  const store = createMailStore({ adapterFor: () => createAdapter(fx.transport, () => fx.accountId) });
  fx.controls.state = "reconnect";
  await store.init();
  assert.equal(store.state.phase, "reconnect");
  assert.equal(store.state.items.length, 0);
  fx.controls.state = "ready";
  await store.init();
  assert.equal(store.state.phase, "ready");
  fx.controls.offline = true;
  await store.init();
  assert.equal(store.state.phase, "error");
});

const statusBody = (accountId, state) => ({ status: 200, body: { accountId, state, capabilities: { read: true, modify: true, labels: true, drafts: true, send: true, attachments: true, assist: false }, undoSeconds: 10, syncCursor: null } });
/** The app-level hub over the synthetic service, with the status read under test control. `queue()` leaves one send in its Undo window. */
function hubRig() {
  const clock = { t: T0 };
  const fx = createFixture({ now: () => clock.t });
  fx.controls.dropEvents = true;
  const gate = { status: null };
  const seen = [];
  const transport = async (operation, input) => {
    seen.push({ operation, input });
    if (operation === "mailStatus" && gate.status) return typeof gate.status === "function" ? gate.status() : gate.status;
    return fx.transport(operation, input);
  };
  const adapter = createAdapter(transport, () => fx.accountId);
  const hub = createHub({ adapterFor: id => createAdapter(transport, () => id), storage: () => memoryStorage(), now: () => clock.t });
  let n = 0;
  const uuid = () => "00000000-0000-4000-8000-" + String(++n + 500).padStart(12, "0");
  const rig = { last: null };
  /** Saves a draft and sends it. The receipt reaches the hub unless `lost`, as when the event stream dropped it. */
  const queue = async (lost = false) => {
    await hub.refresh();
    const draft = await adapter.createDraft({ mode: "compose", to: [{ email: "a@example.test" }], subject: "S", text: "T" }, uuid());
    const receipt = await adapter.send(draft.draftId, draft.revision, uuid());
    rig.last = { draft, receipt };
    if (!lost) await hub.receive({ accountId: fx.accountId, receipt });
    return receipt;
  };
  const count = operation => seen.filter(s => s.operation === operation).length;
  return Object.assign(rig, { fx, clock, gate, hub, seen, queue, count });
}

test("Undo: a hung Gmail status never holds it back; a safe replay sends nothing again", async () => {
  const h = hubRig();
  const receipt = await h.queue();
  h.gate.status = () => new Promise(() => {});
  void h.hub.refresh();
  void h.hub.sendFinished({ source: "chat" });
  const tracker = h.hub.sends;
  h.clock.t += 2000;
  const entry = await tracker.cancel(receipt.sendId);
  assert.equal(entry.status, "cancelled", "confirmed by the service's receipt, without waiting for the status");
  assert.equal(entry.cancelUntil, receipt.cancelUntil);
  const cancel = h.seen.find(s => s.operation === "mailCancel");
  assert.equal(cancel.input.account, "acct-a", "the original authenticated account");
  await tracker.cancel(receipt.sendId);
  tracker.ingest({ accountId: "acct-a", receipt });
  h.hub.sends.ingest({ accountId: "acct-a", receipt: { ...receipt, cancelUntil: new Date(T0 + 99_000).toISOString() } });
  assert.equal(tracker.get(receipt.sendId).status, "cancelled", "a late duplicate cannot revive it");
  assert.equal(h.count("mailCancel"), 1);
  assert.equal(h.count("mailSend"), 1, "the send was never repeated");
  assert.equal(h.fx.controls.delivered.length, 0);
});

test("Undo: unavailable, reconnect and a failed status keep the tracker, its account and its deadline; other actions are gated", async () => {
  const answers = {
    "unavailable with no account": () => statusBody(null, "unavailable"),
    "reconnect with no account": () => statusBody(null, "reconnect"),
    "403 reconnect": () => ({ status: 403, body: { error: "reconnect" } }),
    "503": () => ({ status: 503, body: { error: "unavailable", message: "" } }),
    "no connection": () => { throw new Error("Jarvis could not reach the server."); },
  };
  for (const [name, answer] of Object.entries(answers)) {
    const h = hubRig();
    const receipt = await h.queue();
    const tracker = h.hub.sends;
    h.gate.status = answer;
    await h.hub.refresh().catch(() => {});
    assert.equal(h.hub.sends, tracker, name + ": the same tracker");
    assert.notEqual(h.hub.status?.state, "ready", name + ": Mail actions wait");
    h.clock.t += 1000;
    const before = h.count("mailSend");
    assert.equal((await tracker.cancel(receipt.sendId)).status, "cancelled", name);
    assert.equal(h.seen.filter(s => s.operation === "mailCancel").every(s => s.input.account === "acct-a"), true, name);
    assert.equal(h.count("mailSend"), before, name + ": nothing sent again");
  }
  const h = hubRig();
  await h.queue();
  h.gate.status = answers["403 reconnect"];
  await h.hub.refresh().catch(() => {});
  assert.equal(h.hub.status.state, "reconnect", "expired Gmail access is named as such");
  h.gate.status = null;
  await h.hub.refresh();
  assert.equal(h.hub.status.state, "ready");
  assert.equal(h.hub.sends.snapshot().length, 1, "and the send is still there when Gmail comes back");
});

test("Undo: only another account, sign-out or a disconnect lets a tracked send go; a late read never revives the hub", async () => {
  const other = hubRig();
  const receipt = await other.queue();
  other.gate.status = () => statusBody("acct-b", "ready");
  await other.hub.refresh();
  assert.equal(other.hub.sends.accountId, "acct-b");
  assert.equal(other.hub.sends.snapshot().length, 0);
  other.hub.sends.ingest({ accountId: "acct-a", receipt });
  assert.equal(other.hub.sends.snapshot().length, 0, "no cross-account Undo");
  const gone = hubRig();
  await gone.queue();
  gone.gate.status = () => statusBody(null, "not_connected");
  await gone.hub.refresh();
  assert.equal(gone.hub.sends, null);
  for (const end of ["reset", "dispose"]) {
    const h = hubRig();
    await h.queue();
    let release;
    h.gate.status = () => new Promise(resolve => { release = () => resolve(statusBody("acct-a", "ready")); });
    const late = h.hub.refresh();
    const tracker = h.hub.sends;
    h.hub[end]();
    assert.equal(h.hub.sends, null, end);
    release();
    await late;
    assert.equal(h.hub.sends, null, end + ": the late answer is ignored");
    assert.equal(h.hub.status, null);
    assert.equal(tracker.ingest({ accountId: "acct-a", receipt: { sendId: "x", status: "queued", cancelUntil: new Date(T0 + 5000).toISOString() } }), undefined);
    assert.equal(tracker.snapshot().length, 1, end + ": a dropped tracker takes nothing more");
  }
});

test("Chat or Voice send with Mail closed and Gmail status hung: one coalesced read finds the send and Undo works", async () => {
  const h = hubRig();
  await h.hub.refresh();
  const draft = await createAdapter(h.fx.transport, () => h.fx.accountId).createDraft({ mode: "compose", to: [{ email: "a@example.test" }], subject: "S", text: "T" }, "11111111-1111-4111-8111-111111111111");
  const receipt = await createAdapter(h.fx.transport, () => h.fx.accountId).send(draft.draftId, draft.revision, "22222222-2222-4222-8222-222222222222");
  h.gate.status = () => new Promise(() => {});
  void h.hub.refresh();
  await Promise.all([h.hub.sendFinished({ source: "chat" }), h.hub.sendFinished({ source: "voice" })]);
  assert.equal(h.count("mailQueued"), 1);
  assert.equal(h.hub.sends.get(receipt.sendId).status, "queued");
  assert.equal((await h.hub.sends.cancel(receipt.sendId)).status, "cancelled");
});

test("native transport: Gmail 403 reconnect or permission is an answer, a Jarvis 401 is a session end; neither 403 touches the Jarvis sign-in", async () => {
  const { registerHooks } = await import("node:module");
  const { mkdtempSync, writeFileSync, existsSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const ipc = globalThis.__mailTestIpc = { handlers: new Map() };
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== "electron") return next(specifier, context);
      const source = "const ipc=globalThis.__mailTestIpc;export const ipcMain={handle:(n,f)=>ipc.handlers.set(n,f),on(){},removeHandler(){}};export const net={isOnline:()=>true};"
        + "export const safeStorage={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>Buffer.from(b).toString()};export const desktopCapturer={};export const dialog={};";
      return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true };
    },
  });
  const dir = mkdtempSync(join(tmpdir(), "jarvis-mail-owner-"));
  const realFetch = globalThis.fetch;
  try {
    writeFileSync(join(dir, "owner-session.dat"), JSON.stringify({ token: "tok-1", name: "Dan" }));
    const { registerOwnerService } = await import("../electron/owner-service.mjs");
    registerOwnerService({ owns: () => true, userData: dir, send() {}, artifacts: { clear() {} } });
    const requests = [];
    let reply = () => new Response("{}", { status: 200 });
    globalThis.fetch = async (url, init) => { requests.push({ path: new URL(url).pathname, method: init.method, headers: init.headers }); return reply(url); };
    const owner = (name, ...args) => ipc.handlers.get("owner:" + name)({}, ...args);
    const adapter = createAdapter((operation, input) => owner("mail", operation, input), () => "acct-a");
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const receipt = { sendId: "s1", status: "queued", cancelUntil: new Date(T0 + 10_000).toISOString() };

    reply = () => json(403, { error: "reconnect" });
    await assert.rejects(adapter.status(), e => e.code === "reconnect");
    await assert.rejects(adapter.threads({ folder: "inbox" }), e => e.code === "reconnect");
    reply = () => json(403, { error: "forbidden", message: "insufficient permissions" });
    await assert.rejects(adapter.threads({ folder: "inbox" }), e => e.code === "scope" && /insufficient/.test(e.message));
    assert.deepEqual(await owner("account"), { name: "Dan" }, "the Jarvis session stands");
    assert.ok(existsSync(join(dir, "owner-session.dat")));

    // The send is known; Gmail is expired for everything else, and Undo still goes straight to the service with the same sign-in.
    reply = url => new URL(url).pathname.endsWith("/cancel") ? json(200, { ...receipt, status: "cancelled" }) : json(403, { error: "reconnect" });
    requests.length = 0;
    await assert.rejects(adapter.status(), e => e.code === "reconnect");
    assert.equal((await adapter.cancel("s1", "00000000-0000-4000-8000-000000000001")).status, "cancelled");
    const cancel = requests.find(r => r.path === "/mail/sends/s1/cancel");
    assert.equal(cancel.headers.Authorization, "Bearer tok-1");
    assert.equal(cancel.headers["x-jarvis-mail-account"], "acct-a");

    reply = () => json(401, { error: "unauthorized" });
    await assert.rejects(adapter.status(), e => e.code === "auth" && e.message !== "Jarvis could not reach the server.");
    assert.equal(await owner("account"), null, "a genuine Jarvis 401 still ends the session");
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mailSelection: every fixture message, a middle one and a draft included, carries its own thread", async () => {
  const r = rig();
  const page = await r.adapter.threads({ folder: "inbox", limit: 50 });
  const detailOf = async id => r.adapter.detail(id);
  let middle = 0;
  for (const row of page.items) {
    const d = await detailOf(row.threadId);
    d.messages.forEach((m, i) => {
      assert.equal(m.threadId, row.threadId, row.threadId + " " + m.messageId);
      const base = { ready: true, assist: true, accountId: "acct-a", writing: false, composerSelection: null, detail: d, active: m.messageId };
      assert.deepEqual(deriveSelection(base), { accountId: "acct-a", threadId: row.threadId, messageId: m.messageId, revision: m.revision });
      if (i > 0 && i < d.messages.length - 1) middle++;
    });
  }
  const thread = (await Promise.all(page.items.map(row => detailOf(row.threadId)))).find(d => d.messages.length > 1);
  assert.ok(thread, "the fixture has a conversation with several messages");
  const first = thread.messages[0];
  assert.equal(deriveSelection({ ready: true, assist: true, accountId: "acct-a", writing: false, composerSelection: null, detail: thread, active: first.messageId }).messageId, first.messageId, "not just the newest");
  assert.ok(middle >= 1, "a middle message of a multi-message thread was checked");
  const draft = await r.adapter.createDraft({ mode: "reply", threadId: thread.thread.threadId, messageId: first.messageId }, r.uuid());
  const drafts = await r.adapter.threads({ folder: "drafts" });
  const row = drafts.items.find(i => i.draftId === draft.draftId);
  const dd = await detailOf(row.threadId);
  assert.equal(dd.messages[0].threadId, row.threadId, "a draft's message names its draft row");
});

test("formatting: recipients are parsed strictly", () => {
  const { ok, bad } = parseAddresses('Anna <anna@example.test>, bad@, "Bo" <bo@example.test>; x@example.test');
  assert.deepEqual(ok.map(a => a.email), ["anna@example.test", "bo@example.test", "x@example.test"]);
  assert.deepEqual(bad, ["bad@"]);
  assert.equal(isEmail("a@b.co"), true);
  assert.equal(size(2_000_000), "1.9 MB");
});

test("parity: every fixture answer validates against the pinned shared schemas", async t => {
  let wire;
  try { wire = await import("@jarvis/contracts"); } catch { /* not installed */ }
  if (!wire?.mailSendEventSchema) { t.skip("the pinned contracts package is not installed here"); return; }
  const r = rig();
  const send = async (operation, input) => { const x = await r.fx.transport(operation, { account: r.fx.accountId, ...input }); return x.body; };
  const status = await send("mailStatus", {});
  assert.ok(wire.mailStatusSchema.safeParse(status).success, "status");
  const page = await send("mailThreads", { folder: "inbox", limit: 10 });
  assert.ok(wire.mailPageSchema.safeParse(page).success, "threads");
  assert.ok(wire.mailLabelSchema.array().safeParse((await send("mailLabels", {})).labels).success, "labels");
  const detail = await send("mailDetail", { threadId: "t01" });
  assert.ok(wire.mailDetailSchema.safeParse(detail).success, "detail");
  const home = await send("mailHome", { filter: "needs_reply", limit: 5 });
  assert.ok(wire.mailPageSchema.safeParse(home).success, "home");
  const changes = await send("mailChanges", { cursor: page.syncCursor });
  assert.ok(wire.mailChangesSchema.safeParse(changes).success, "changes");
  const draft = await send("mailDraftCreate", { mode: "reply", threadId: "t01", messageId: "t01m1", key: r.uuid() });
  assert.ok(wire.mailDraftSchema.safeParse(draft).success, "draft");
  const queuedDraft = await send("mailDraftPatch", { id: draft.draftId, revision: draft.revision, key: r.uuid(), to: [{ email: "a@example.test" }] });
  const receipt = await send("mailSend", { draftId: queuedDraft.draftId, revision: queuedDraft.revision, key: r.uuid() });
  assert.ok(wire.mailReceiptSchema.safeParse(receipt).success, "receipt");
  assert.ok(wire.mailQueuedSchema.safeParse(await send("mailQueued", {})).success, "queued");
  assert.ok(wire.mailSendLookupSchema.safeParse(await send("mailSendLookup", { draftId: queuedDraft.draftId, revision: queuedDraft.revision })).success, "lookup");
  const events = []; r.fx.onReceipt(e => events.push(e));
  await send("mailCancel", { sendId: receipt.sendId, key: r.uuid() });
  assert.equal(events.length, 1);
  assert.ok(wire.mailSendEventSchema.safeParse(events[0]).success, "event");
  for (const e of events) assert.deepEqual(mailSendEvent(e), e, "the app's own check accepts exactly what the pinned schema accepts");
  const good = events[0], r0 = good.receipt;
  const variants = [good, { ...good, receipt: { ...r0, messageId: "m1" } }, ...["queued", "cancelled", "sending", "sent", "failed", "uncertain"].map(status => ({ ...good, receipt: { ...r0, status } })),
    { receipt: r0 }, { accountId: good.accountId }, { ...good, accountId: null }, { ...good, accountId: 7 }, { ...good, receipt: { ...r0, sendId: undefined } }, { ...good, receipt: { ...r0, sendId: 7 } },
    { ...good, receipt: { ...r0, status: "gone" } }, { ...good, receipt: { ...r0, cancelUntil: "1" } }, { ...good, receipt: { ...r0, cancelUntil: 1 } }, { ...good, receipt: { ...r0, cancelUntil: "2026-01-01T12:00:10+02:00" } },
    { ...good, subject: "x" }, { ...good, body: "x" }, { ...good, receipt: { ...r0, body: { text: "x" } } }, { ...good, receipt: null }];
  for (const v of variants) assert.equal(mailSendEvent(v) !== null, wire.mailSendEventSchema.safeParse(v).success, JSON.stringify(v));
  assert.equal(wire.isNowSseEvent({ event: "mail_send_receipt", data: good }), true);
  assert.equal(wire.isNowSseEvent({ event: "mail_send_receipt", data: { ...good, body: "x" } }), false);
});

test("receipt event: the feed passes only the content-free shape, and only on a Windows-aware connection", async () => {
  const enc = new TextEncoder();
  const events = [];
  const streams = [];
  const request = async (method, path, _body, _headers, _allow, _raw, signal) => {
    if (path !== "/now/events") return new Response(null, { status: 204 });
    let controller;
    const body = new ReadableStream({ start(c) { controller = c; } });
    streams.push({ push: (name, data) => controller.enqueue(enc.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)) });
    signal.addEventListener("abort", () => { try { controller.close(); } catch { /* closed */ } }, { once: true });
    return new Response(body);
  };
  const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r)); };
  const feed = workspaceFeed(request, e => events.push(e));
  feed.start("11111111-1111-4111-8111-111111111111");
  await flush();
  const good = { accountId: "acct-a", receipt: { sendId: "s1", status: "queued", cancelUntil: "2026-01-01T12:00:10.000Z" } };
  streams[0].push("workspace-ready", { sessionId: "22222222-2222-4222-8222-222222222222" });
  await flush();
  streams[0].push("mail_send_receipt", good);
  await flush();
  assert.equal(events.filter(e => e.type === "mail_send_receipt").length, 0, "a connection that is not Windows-aware gets nothing");
  streams[0].push("workspace-ready", { sessionId: "22222222-2222-4222-8222-222222222222", windowsTurnOrigin: true });
  await flush();
  const statuses = ["queued", "cancelled", "sending", "sent", "failed", "uncertain"];
  for (const status of statuses) streams[0].push("mail_send_receipt", { ...good, receipt: { ...good.receipt, sendId: "s-" + status, status, ...(status === "sent" ? { messageId: "m9" } : {}) } });
  const r0 = good.receipt;
  const refused = [
    { ...good, subject: "Lunch" }, { ...good, body: "hello" }, { ...good, receipt: { ...r0, snippet: "hello" } }, { ...good, receipt: { ...r0, body: { text: "hello" } } },
    { receipt: r0 }, { accountId: null, receipt: r0 }, { accountId: 7, receipt: r0 }, { accountId: "a b", receipt: r0 }, { accountId: "acct-a" },
    { ...good, receipt: { ...r0, sendId: undefined } }, { ...good, receipt: { ...r0, sendId: null } }, { ...good, receipt: { ...r0, sendId: 7 } },
    { ...good, receipt: { ...r0, status: "gone" } }, { ...good, receipt: { ...r0, status: undefined } },
    { ...good, receipt: { ...r0, cancelUntil: "1" } }, { ...good, receipt: { ...r0, cancelUntil: 1 } }, { ...good, receipt: { ...r0, cancelUntil: undefined } },
    { ...good, receipt: { ...r0, messageId: 4 } }, { ...good, receipt: null }, "text", null,
  ];
  for (const bad of refused) streams[0].push("mail_send_receipt", bad);
  streams[0].push("settings_changed", {});
  await flush();
  const got = events.filter(e => e.type === "mail_send_receipt");
  assert.deepEqual(got.map(e => e.receipt.status), statuses, "all six statuses, nothing refused");
  assert.ok(got.every(e => Object.keys(e).sort().join() === "accountId,receipt,type" && e.accountId === "acct-a"));
  assert.equal(events.at(-1).type, "settings_changed", "the stream carried on after every refusal");
  feed.stop?.("11111111-1111-4111-8111-111111111111");
});

const sleep = () => new Promise(r => setImmediate(r));
const flushAll = async () => { for (let i = 0; i < 8; i++) await sleep(); };
/** The real workspace feed over a synthetic `/now/events` stream, handed to the app-level Mail handler. */
function feedRig(onEvent) {
  const enc = new TextEncoder();
  const events = [];
  const streams = [];
  const request = async (_method, path, _body, _headers, _allow, _raw, signal) => {
    if (path !== "/now/events") return new Response(null, { status: 204 });
    let controller;
    const body = new ReadableStream({ start(c) { controller = c; } });
    streams.push({ push: (name, data) => controller.enqueue(enc.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)), end: () => controller.close() });
    signal.addEventListener("abort", () => { try { controller.close(); } catch { /* closed */ } }, { once: true });
    return new Response(body);
  };
  const feed = workspaceFeed(request, e => { events.push(e); onEvent?.(e); });
  const lease = "11111111-1111-4111-8111-111111111111";
  feed.start(lease);
  return {
    events, feed, lease,
    stream: () => streams.at(-1),
    async ready(aware = true) { await flushAll(); streams.at(-1).push("workspace-ready", { sessionId: "22222222-2222-4222-8222-222222222222", ...(aware ? { windowsTurnOrigin: true } : {}) }); await flushAll(); },
    async push(name, data) { streams.at(-1).push(name, data); await flushAll(); },
  };
}
const finished = (source, over = {}) => ({ source, type: "tool-call-finished", toolName: "mail_send", activityId: "act-" + source, messageId: "turn-1", outcome: "ok", ...over });

test("tool event: only a named, unrefused mail_send from Chat or Voice crosses, as a trigger with nothing else", async () => {
  const r = feedRig();
  await r.ready(false);
  await r.push("jarvis-activity", finished("chat"));
  assert.equal(r.events.filter(e => e.type === "mail_tool_finished").length, 0, "a connection that is not Windows-aware gets nothing");
  await r.ready(true);
  await r.push("jarvis-activity", finished("chat", { activityId: "a1", receipt: { sendId: "fake", status: "queued", cancelUntil: "2026-01-01T12:00:10.000Z" }, draftId: "d1", draftRevision: "r1", status: "queued" }));
  await r.push("jarvis-activity", finished("voice", { activityId: "a2", outcome: "error" }));
  await r.push("jarvis-activity", finished("chat", { activityId: undefined }));
  for (const bad of [finished("chat", { outcome: "refused" }), finished("chat", { outcome: undefined }), finished("chat", { toolName: "mail_draft" }), finished("chat", { toolName: "calendar_create" }),
    finished("pi"), finished(undefined), finished("chat", { type: "tool-call-started" }), finished("chat", { activityId: "a b" }), finished("chat", { activityId: 7 }), "text", null]) await r.push("jarvis-activity", bad);
  await r.push("settings_changed", {});
  const got = r.events.filter(e => e.type === "mail_tool_finished");
  assert.deepEqual(got, [{ type: "mail_tool_finished", source: "chat", outcome: "ok", activityId: "a1" }, { type: "mail_tool_finished", source: "voice", outcome: "error", activityId: "a2" }, { type: "mail_tool_finished", source: "chat", outcome: "ok" }]);
  assert.equal(r.events.at(-1).type, "settings_changed");
  assert.equal(r.events.some(e => e.type === "conversation"), false, "a tool event is not a conversation event");
  r.feed.stop?.(r.lease);
});

test("mail_send completion: a trigger only; the captured draft revision, the account and one read decide, whichever page is open", async () => {
  const h = hubRig();
  const r = feedRig(e => mailWorkspaceEvent(h.hub, e, () => {}));
  await r.ready();
  const draftOf = () => ({ accountId: "acct-a", draftId: h.last.draft.draftId, revision: h.last.draft.revision });

  // 1. The receipt event was missed. Chat submitted the saved draft; Dan has since left Mail. Whatever the event carries is ignored.
  const receipt = await h.queue(true);
  assert.notEqual(h.last.draft.revision, h.last.draft.mailSelection.revision, "draft and message revisions differ");
  h.hub.capture("chat", draftOf());
  h.seen.length = 0;
  await r.push("jarvis-activity", finished("chat", { activityId: "c1", receipt: { sendId: "fake", status: "queued", cancelUntil: new Date(T0 + 99_000).toISOString() } }));
  assert.equal(h.hub.sends.get(receipt.sendId)?.status, "queued", "found by the service, with its own deadline");
  assert.equal(h.hub.sends.get("fake"), undefined, "an embedded receipt is not read");
  assert.equal(h.hub.sends.get(receipt.sendId).cancelUntil, receipt.cancelUntil);
  const lookups = h.seen.filter(s => s.operation === "mailSendLookup");
  assert.equal(lookups.length, 1);
  assert.equal(lookups[0].input.revision, h.last.draft.revision, "MailDraft.revision, not the message revision");
  assert.equal(h.count("mailQueued"), 0);
  assert.equal(h.count("mailSend"), 0, "nothing is sent again");

  // 2. The same call over both channels, and again, is handled once.
  await r.push("jarvis-activity", finished("voice", { activityId: "c1" }));
  await r.push("jarvis-activity", finished("chat", { activityId: "c1" }));
  assert.equal(h.seen.filter(s => s.operation === "mailSendLookup").length, 1);
  assert.equal(h.count("mailQueued"), 0);

  // 3. An unrelated tool, and a refused call, ask nothing.
  await r.push("jarvis-activity", finished("chat", { activityId: "c2", toolName: "calendar_create" }));
  await r.push("jarvis-activity", finished("chat", { activityId: "c3", outcome: "refused" }));
  assert.equal(h.seen.length, lookups.length, "no further request");

  // 4. Voice with a context but no draft: one coalesced read of the cancellable sends.
  h.hub.capture("voice", null);
  await Promise.all([r.push("jarvis-activity", finished("voice", { activityId: "v1" })), r.push("jarvis-activity", finished("voice", { activityId: "v2" }))]);
  assert.equal(h.count("mailQueued"), 1);

  // 5. A capture with the message revision finds nothing; the service is then asked for the cancellable sends, and nothing is inferred.
  const second = await h.queue(true);
  h.hub.capture("chat", { ...draftOf(), revision: h.last.draft.mailSelection.revision });
  const before = h.count("mailQueued");
  await r.push("jarvis-activity", finished("chat", { activityId: "c4" }));
  assert.equal(h.hub.sends.get(second.sendId)?.status, "queued");
  assert.equal(h.count("mailQueued"), before + 1);
  r.feed.stop?.(r.lease);
});

test("mail_send completion: a lost event stream, a Voice tool finish, a reconnect and another account", async () => {
  const h = hubRig();
  const connected = [];
  const r = feedRig(e => mailWorkspaceEvent(h.hub, e, () => connected.push(e)));
  await r.ready();
  assert.equal(connected.length, 1, "ready starts the recovery");
  await h.queue(true);
  const draft = { accountId: "acct-a", draftId: h.last.draft.draftId, revision: h.last.draft.revision };
  h.hub.capture("voice", draft);
  h.seen.length = 0;

  // The stream is up: a generic Voice tool finish asks nothing.
  await h.hub.voiceToolFinished();
  assert.equal(h.seen.length, 0);
  // The stream is lost: the first finish on the captured turn asks once, later ones do not.
  r.stream().end();
  await flushAll();
  assert.equal(r.events.at(-1).type, "disconnected");
  await Promise.all([h.hub.voiceToolFinished(), h.hub.voiceToolFinished()]);
  await h.hub.voiceToolFinished();
  assert.equal(h.count("mailSendLookup"), 1);
  assert.equal(h.hub.sends.get(h.last.receipt.sendId)?.status, "queued");
  assert.equal(h.count("mailSend"), 0);
  // No capture, no read: another tool finishing later is not a poll.
  h.seen.length = 0;
  await h.hub.voiceToolFinished();
  assert.equal(h.seen.length, 0);

  // The Jarvis account answers for another mail account: the old capture is gone, the read is bound to the new one.
  h.hub.capture("chat", draft);
  h.gate.status = () => statusBody("acct-b", "ready");
  await h.hub.refresh();
  assert.equal(h.hub.sends.accountId, "acct-b");
  h.seen.length = 0;
  await h.hub.sendFinished({ source: "chat", id: "late" });
  assert.equal(h.count("mailSendLookup"), 0, "the earlier account's draft is not looked up");
  assert.equal(h.seen.filter(s => s.operation === "mailQueued").every(s => s.input.account === "acct-b"), true);
  assert.equal(h.hub.sends.snapshot().length, 0);
  h.hub.reset();
  h.seen.length = 0;
  await h.hub.voiceToolFinished();
  assert.equal(h.seen.length, 0, "sign-out clears everything");
  r.feed.stop?.(r.lease);
});

test("assist selection: a saved draft speaks for itself, a dirty or foreign one is cleared, reading uses the message revision", () => {
  const detail = { messages: [{ threadId: "t1", messageId: "m1", revision: "r-m1" }, { threadId: "t1", messageId: "m2", revision: "r-m2" }] };
  const base = { ready: true, assist: true, accountId: "a1", writing: false, composerSelection: null, detail, active: "m1" };
  assert.deepEqual(deriveSelection(base), { accountId: "a1", threadId: "t1", messageId: "m1", revision: "r-m1" });
  assert.equal(deriveSelection({ ...base, active: "gone" }), null, "a target that is not in the thread never falls back to the latest message");
  assert.equal(deriveSelection({ ...base, active: "" }).messageId, "m2", "no target at all reads the latest");
  const three = { messages: [...detail.messages, { threadId: "t1", messageId: "m3", revision: "r-m3" }] };
  assert.deepEqual(deriveSelection({ ...base, detail: three, active: "m2" }), { accountId: "a1", threadId: "t1", messageId: "m2", revision: "r-m2" }, "Home pointing at the middle message names its own revision");
  const draft = { accountId: "a1", threadId: "t1", messageId: "saved-9", revision: "r-saved" };
  assert.equal(deriveSelection({ ...base, writing: true, composerSelection: draft }), draft);
  assert.equal(deriveSelection({ ...base, writing: true, composerSelection: null }), null);
  assert.equal(deriveSelection({ ...base, writing: true, composerSelection: { ...draft, accountId: "other" } }), null);
  assert.equal(deriveSelection({ ...base, assist: false }), null);
  assert.equal(deriveSelection({ ...base, ready: false }), null);
  assert.equal(deriveSelection({ ...base, accountId: null }), null);
});

test("a saved, unsent reply is never read as the email, and Edit draft finds the draft behind its message", async () => {
  const mail = { threadId: "t1", messageId: "m1", revision: "r-m1", labelIds: ["INBOX"] };
  const reply = { threadId: "t1", messageId: "d-msg", revision: "r-d", labelIds: ["DRAFT"] };
  const base = { ready: true, assist: true, accountId: "a1", writing: false, composerSelection: null, detail: { messages: [mail, reply] }, active: "" };
  assert.equal(deriveSelection(base).messageId, "m1", "the newest email, not the reply Jarvis saved after it");
  assert.equal(deriveSelection({ ...base, active: "d-msg" }).messageId, "d-msg", "what Dan points at stays the target");
  assert.equal(deriveSelection({ ...base, detail: { messages: [reply] } }).messageId, "d-msg", "a conversation that is only a draft");

  const r = rig();
  const [row] = (await r.adapter.threads({ folder: "inbox" })).items;
  const created = await r.adapter.createDraft({ mode: "reply", threadId: row.threadId, messageId: row.messageId }, r.uuid());
  const saved = (await r.adapter.drafts()).items.find(item => item.draftId === created.draftId);
  const [unsent] = (await r.adapter.detail(saved.threadId)).messages;
  assert.equal(isUnsent(unsent), true);
  assert.equal(await findDraftId(r.adapter, unsent.messageId), created.draftId);
  assert.equal(await findDraftId(r.adapter, row.messageId), null, "an email that is not a draft has none");
});

test("home widget: needs reply is the default view, the count is per account and bounded", () => {
  const mail = defaultLayout().items.find(item => item.id === "mail");
  assert.equal(mail.view, "Needs reply");
  assert.equal(homeFilter[mail.view], "needs_reply");
  assert.equal(normalize({ grid: "free", items: [{ id: "mail", view: "Elsewhere", off: ["preview"] }] }).items.find(item => item.id === "mail").view, "Needs reply");
  const store = new Map();
  const storage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  assert.equal(readHomeCount(storage, "a1"), 5);
  writeHomeCount(storage, "a1", 8);
  assert.equal(readHomeCount(storage, "a1"), 8);
  assert.equal(readHomeCount(storage, "a2"), 5);
  assert.equal(homeCount(1000), 5);
  assert.match(homeNote("Needs reply", 2, false), /may need a reply/);
  // Unread is the provider's count of unread messages, never the rows: unknown is not zero.
  assert.deepEqual([homeNote("Unread", 3, true, 13), homeNote("Unread", 0, false, 0), homeNote("Unread", 3, true, null), homeNote("Unread", 3, true)], ["13 unread", "0 unread", "Unread mail", "Unread mail"]);
});

test("incident: opening Mail asks once per read, a failed list keeps only its own last copy, and nothing retries but one scheduled read", async () => {
  const fx = createFixture();
  let t = 1_700_000_000_000;
  const clockwork = timers();
  const store = createMailStore({ adapterFor: () => createAdapter(fx.transport, () => fx.accountId), status: async () => ({ ...(await createAdapter(fx.transport, () => fx.accountId).status()) }), now: () => t, settleMs: 0, schedule: clockwork.schedule, visible: clockwork.visible });
  const count = op => fx.controls.calls.filter(c => c.operation === op).length;
  await store.init();
  assert.deepEqual([count("mailStatus"), count("mailThreads"), count("mailLabels")], [1, 1, 1], "mounting reads the status, the list and the labels once each");
  await store.load();
  assert.equal(count("mailThreads"), 1, "a manual refresh right after a read is answered from it");
  t += 4_000;
  await Promise.all([store.load(), store.load()]);
  assert.equal(count("mailThreads"), 2, "a double click on Retry is one read");
  t += 4_000;

  const inbox = store.state.items.map(t => t.threadId), loaded = store.state.fetchedAt;
  fx.controls.fail.set("mailThreads", { status: 503, once: true });
  await store.load();
  assert.equal(store.state.list, "error");
  assert.deepEqual(store.state.items.map(t => t.threadId), inbox, "a passing failure keeps the same list");
  assert.ok(store.state.stale && store.state.fetchedAt === loaded);
  assert.equal(clockwork.count, 1, "the failure schedules exactly one automatic read");
  const quiet = fx.controls.calls.length;
  await store.sync(); await store.sync();
  assert.equal(fx.controls.calls.length, quiet, "an error is never retried by a sync");
  const during = fx.controls.calls.length;
  await store.load();
  assert.equal(fx.controls.calls.length, during, "Retry inside the cooldown asks nothing");
  assert.ok(store.state.retryAt !== null, "and the list says when it will read again");
  assert.equal(clockwork.count, 1, "still one automatic read, never a pile");
  t += 4_000;
  await store.load();
  assert.ok(store.state.list === "idle" && !store.state.stale, "Retry recovers");
  assert.equal(clockwork.count, 0, "a recovery cancels the automatic read");

  fx.controls.fail.set("mailThreads", { status: 503 });
  await store.setPlace({ kind: "folder", id: "sent" });
  assert.equal(store.state.items.length, 0, "no inbox rows under Sent");
  assert.ok(store.state.fetchedAt === null && !store.state.stale, "the header has no time for a list that did not load");
  t += 25_000;
  await store.setPlace({ kind: "folder", id: "inbox" });
  assert.deepEqual(store.state.items.map(t => t.threadId), inbox, "the inbox returns as a saved copy while Gmail is down");
  assert.ok(store.state.stale);
  t += 4_000;

  fx.controls.fail.set("mailThreads", { status: 403, body: { error: "forbidden", message: "insufficient permissions" } });
  await store.load();
  assert.equal(store.state.items.length, 0, "a refusal shows no rows");
  assert.ok(store.state.fetchedAt === null && !store.state.stale);
  assert.ok(/permission/i.test(store.state.listError) && !/insufficient/.test(store.state.listError), store.state.listError);
  fx.controls.fail.delete("mailThreads");
  assert.equal(store.state.items.length, 0, "the refused list is not brought back from a copy");
});

test("incident: a sync or a conversation that is still in flight when the place changes lands nothing in the new place", async () => {
  const fx = createFixture({ latency: 5 });
  const store = createMailStore({ adapterFor: () => createAdapter(fx.transport, () => fx.accountId) });
  await store.init();
  fx.deliver("t98", { subject: "Late arrival", text: "Hello." });
  const sync = store.sync();
  const open = store.open(store.state.items[0].threadId);
  await store.setPlace({ kind: "folder", id: "sent" });
  await Promise.all([sync, open]);
  assert.equal(store.state.place.id, "sent");
  assert.ok(store.state.items.every(t => t.labelIds.includes("SENT")), "a head page of another place does not land");
  assert.equal(store.state.detail, null, "a conversation opened under the old place is not shown");
});
test("snippets: entities are decoded once as plain text and nothing unsafe is made of them", async () => {
  assert.equal(decodeEntities("Don&#39;t &amp; won&#x27;t &quot;go&quot; &nbsp;&apos;"), "Don't & won't \"go\"  '");
  assert.equal(decodeEntities("&amp;lt;b&amp;gt; &amp;#39;"), "&lt;b&gt; &#39;", "decoded once, never twice");
  assert.equal(decodeEntities("&lt;img src=x onerror=alert(1)&gt; &lt;b&gt;bold&lt;/b&gt;"), "<img src=x onerror=alert(1)> <b>bold</b>", "markup-like text stays text");
  assert.equal(decodeEntities("&bogus; &#0; &#127; &#x202E; &#xD800; &#1114112; &amp &#39"), "&bogus; &#0; &#127; &#x202E; &#xD800; &#1114112; &amp &#39", "unknown, unsafe or unfinished entities stay as written");
  const fx = createFixture();
  fx.deliver("t-entity", { subject: "Entities", text: "Don&#39;t forget R&amp;D &lt;script&gt;" });
  const page = await createAdapter(fx.transport, () => fx.accountId).threads({ folder: "inbox", limit: 30 });
  assert.equal(page.items.find(t => t.subject === "Entities")?.snippet, "Don't forget R&D <script>");
});

/** A store for one account; `cache` is shared between stores the way the Mail page shares it between visits. */
function visit(fx, clock, cache, extra = {}) {
  const adapter = createAdapter(fx.transport, () => fx.accountId);
  const clockwork = extra.schedule ? null : timers();
  return createMailStore({ adapterFor: () => adapter, status: () => adapter.status(), cache, now: () => clock.t, settleMs: 0, ...(clockwork ? { schedule: clockwork.schedule, visible: clockwork.visible } : {}), ...extra });
}
const reads = (fx, op) => fx.controls.calls.filter(c => c.operation === op).length;

test("navigation: coming back to Mail within the fresh window, switching folders and refreshing again ask Gmail nothing new", async () => {
  const fx = createFixture(), clock = { t: T0 }, cache = createMailCache(() => clock.t);
  const first = visit(fx, clock, cache);
  await first.init();
  const inbox = first.state.items.map(t => t.threadId);
  assert.deepEqual([reads(fx, "mailThreads"), reads(fx, "mailLabels")], [1, 1]);
  first.dispose();
  clock.t += 5_000;
  const back = visit(fx, clock, cache);
  const opened = back.init();
  await opened;
  assert.deepEqual(back.state.items.map(t => t.threadId), inbox, "the list is there when the page comes back");
  assert.deepEqual([reads(fx, "mailThreads"), reads(fx, "mailLabels")], [1, 1], "a fresh copy is used without asking");
  await back.setPlace({ kind: "folder", id: "sent" });
  await back.setPlace({ kind: "folder", id: "inbox" });
  await back.setPlace({ kind: "folder", id: "sent" });
  await back.setPlace({ kind: "folder", id: "inbox" });
  assert.equal(reads(fx, "mailThreads"), 2, "Sent is read once, every later switch reuses what is fresh");
  clock.t += 25_000;
  await back.setPlace({ kind: "folder", id: "sent" });
  assert.equal(back.state.items.length > 0 || back.state.list === "idle", true);
  assert.equal(reads(fx, "mailThreads"), 3, "a copy older than the fresh window is shown, then read again");

  const other = createFixture({ account: "acct-b" });
  const stranger = visit(other, clock, cache);
  await stranger.init();
  assert.ok(stranger.state.items.every(t => !inbox.includes(t.threadId)), "no copy crosses to another account");
});

test("navigation: a burst of folder clicks makes one read, and several stores of one view share it", async () => {
  const fx = createFixture({ latency: 5 }), clock = { t: T0 }, cache = createMailCache(() => clock.t);
  const a = visit(fx, clock, cache, { settleMs: 20 }), b = visit(fx, clock, cache, { settleMs: 20 });
  await Promise.all([a.init(), b.init()]);
  assert.equal(reads(fx, "mailThreads"), 1, "two pages asking for the same list share one request");
  const before = reads(fx, "mailThreads");
  clock.t += 60_000;
  await Promise.all(["sent", "drafts", "starred", "sent"].map(id => a.setPlace({ kind: "folder", id })));
  assert.equal(reads(fx, "mailThreads") - before, 1, "only the last click of a burst is read");
  assert.equal(a.state.place.id, "sent");
});

test("cooldown: a throttled list holds every view for the time Gmail asked, a refusal holds only that view, and a recovery clears it", async () => {
  const fx = createFixture(), clock = { t: T0 }, cache = createMailCache(() => clock.t);
  const store = visit(fx, clock, cache);
  await store.init();
  const inbox = store.state.items.map(t => t.threadId);
  clock.t += 30_000;
  fx.controls.fail.set("mailThreads", { status: 429, body: { error: "rate_limited", retryAfterSeconds: 45 } });
  await store.load();
  assert.equal(store.state.list, "error");
  assert.equal(store.state.listError.includes("limiting"), true);
  assert.equal(store.state.retryAt, clock.t + 45_000, "the list shows when it reads again, as Gmail asked");
  assert.deepEqual(store.state.items.map(t => t.threadId), inbox, "the same list stays while Gmail is limiting");
  const calls = fx.controls.calls.length;
  clock.t += 10_000;
  await store.load(); await store.load({ fresh: true }); await store.setPlace({ kind: "folder", id: "sent" }); await store.sync();
  assert.equal(fx.controls.calls.length, calls, "Retry, refresh, another folder and sync wait out the cooldown");
  fx.controls.fail.delete("mailThreads");
  clock.t += 40_000;
  await store.setPlace({ kind: "folder", id: "inbox" });
  assert.ok(store.state.list === "idle" && store.state.items.length > 0 && !store.state.stale && store.state.retryAt === null, "after the cooldown a read goes through");
  assert.ok(fx.controls.calls.length > calls);

  fx.controls.fail.set("mailThreads", { status: 403, body: { error: "forbidden", message: "raw" } });
  clock.t += 60_000;
  await store.setPlace({ kind: "folder", id: "drafts" });
  const refused = reads(fx, "mailThreads");
  await store.load();
  assert.equal(reads(fx, "mailThreads"), refused, "a refused list is not asked again at once");
  fx.controls.fail.delete("mailThreads");
  await store.setPlace({ kind: "folder", id: "inbox" });
  assert.ok(store.state.items.length > 0 && store.state.list === "idle", "another view is not held by a refusal");
});

test("invalidation: an action or a new arrival drops the copies so the next visit reads again", async () => {
  const fx = createFixture(), clock = { t: T0 }, cache = createMailCache(() => clock.t);
  const a = visit(fx, clock, cache);
  await a.init();
  await a.act("archive", [a.state.items[0].threadId]);
  a.dispose();
  const before = reads(fx, "mailThreads");
  clock.t += 5_000;
  const b = visit(fx, clock, cache);
  await b.init();
  assert.ok(reads(fx, "mailThreads") > before, "the list is read again after a change");
});

test("throttle: Gmail's pause is read again once by itself, only while the window is visible, and a second refusal says so with Retry", async () => {
  const fx = createFixture(), clock = { t: T0 }, cache = createMailCache(() => clock.t), clockwork = timers();
  const store = visit(fx, clock, cache, { schedule: clockwork.schedule, visible: clockwork.visible });
  await store.init();
  clock.t += 30_000;
  fx.controls.fail.set("mailThreads", { status: 429, body: { error: "rate_limited", retryAfterSeconds: 29 } });
  await store.load();
  assert.equal(store.state.retryAt, clock.t + 29_000);
  assert.ok(!/Try again/.test(store.state.listError), "no countdown sentence: the page shows its own quiet status");
  assert.equal(clockwork.count, 1);
  assert.ok(clockwork.delay >= 29_000, "the read waits at least as long as Gmail asked");

  const asked = reads(fx, "mailThreads");
  clockwork.shown = false;
  clock.t += 30_000;
  await clockwork.fire();
  assert.equal(reads(fx, "mailThreads"), asked, "a hidden window reads nothing");
  store.resume();
  assert.equal(clockwork.count, 1, "it is armed again when the window comes back");

  fx.controls.fail.delete("mailThreads");
  clockwork.shown = true;
  await clockwork.fire();
  assert.equal(reads(fx, "mailThreads"), asked + 1, "one automatic read once the pause is over");
  assert.ok(store.state.list === "idle" && store.state.retryAt === null && !store.state.stale);
  assert.equal(clockwork.count, 0);

  // A pause that is still asked for after the automatic read is not retried again: it shows the words and Retry.
  clock.t += 60_000;
  fx.controls.fail.set("mailThreads", { status: 429, body: { error: "rate_limited", retryAfterSeconds: 5 } });
  await store.load({ fresh: true });
  clock.t += 6_000;
  await clockwork.fire();
  const final = reads(fx, "mailThreads");
  assert.equal(store.state.list, "error");
  assert.equal(store.state.retryAt, null);
  assert.match(store.state.listError, /Try again in/);
  assert.equal(clockwork.count, 0, "no second automatic read");
  await clockwork.fire();
  assert.equal(reads(fx, "mailThreads"), final, "nothing retries by itself any more");
});

test("throttle: a pause on one account holds every view, never another account, and the owner service wording is still a pause", async () => {
  const fx = createFixture(), clock = { t: T0 }, cache = createMailCache(() => clock.t);
  const store = visit(fx, clock, cache);
  await store.init();
  clock.t += 30_000;
  fx.controls.fail.set("mailThreads", { status: 429, body: { error: "rate_limited", retryAfterSeconds: 29 } });
  await store.load();
  const calls = fx.controls.calls.length;
  await store.setPlace({ kind: "folder", id: "needs_reply" });
  assert.equal(fx.controls.calls.length, calls, "another view waits for the same pause");
  assert.ok(store.state.retryAt !== null);
  const other = createFixture({ account: "acct-b" });
  const stranger = visit(other, clock, cache);
  await stranger.init();
  assert.ok(stranger.state.retryAt === null && stranger.state.items.length > 0, "another account is not held");
  const lostPause = createAdapter(async () => { throw new Error("Gmail is limiting requests. Try again in 29 seconds."); }, () => "acct-a");
  await assert.rejects(lostPause.threads({ folder: "inbox" }), e => e.code === "throttled" && e.retryAfterMs === 29_000 && !e.outcomeUnknown);
});

test("conversation reads: the same read is joined, a run of clicks and a late answer never show the wrong body, and a young copy answers a revisit", async () => {
  const fx = createFixture(), clock = { t: T0 }, cache = createMailCache(() => clock.t);
  const store = visit(fx, clock, cache);
  await store.init();
  fx.controls.latency = 10;
  const wait = () => new Promise(r => setTimeout(r, 60));
  const detailReads = () => reads(fx, "mailDetail");

  // A, B, C, A in one breath: the second A joins the first A's read, so Gmail is asked three times, not four, and A is what shows.
  void store.open("t01"); void store.open("t02"); void store.open("t03"); void store.open("t01");
  await wait();
  assert.equal(detailReads(), 3);
  assert.equal(store.state.detail.thread.threadId, "t01");
  assert.equal(store.state.detailState, "idle");

  // The same conversation again within the fresh window, at the revision the list holds, asks nothing.
  await store.open("t02");
  assert.equal(detailReads(), 3);
  assert.equal(store.state.detail.thread.threadId, "t02");
  clock.t += 21_000;
  await store.open("t02");
  await wait();
  assert.equal(detailReads(), 4, "an old copy is read again");

  // Another account or a sign-out never sees it.
  assert.equal(cache.detailCopy("someone-else", "t02", undefined, undefined), null);
  cache.clear();
  assert.equal(cache.detailCopy(fx.accountId, "t02", undefined, undefined), null);

  // A change made by the person drops the copy: the next open reads.
  await store.open("t03"); await wait();
  const before = detailReads();
  await store.act("star", ["t03"]);
  await store.open("t03"); await wait();
  assert.equal(detailReads(), before + 1);

  // Eight at a time: opening many keeps memory bounded.
  for (const id of ["t01", "t02", "t03", "t04", "t05", "t06", "t07", "t08", "t09", "t10"]) { clock.t += 1; await store.open(id).catch(() => {}); await wait(); }
  assert.equal(cache.detailCopy(fx.accountId, "t01", undefined, undefined), null, "the oldest copies are let go");
});

test("conversation reads: a quick run of clicks reads only where it ends", async () => {
  const fx = createFixture(), clock = { t: T0 }, cache = createMailCache(() => clock.t);
  const store = visit(fx, clock, cache, { settleMs: 20 });
  await store.init();
  void store.open("t01"); void store.open("t02"); void store.open("t03");
  await new Promise(r => setTimeout(r, 120));
  assert.equal(reads(fx, "mailDetail"), 2, "the first click reads, the clicks in between do not");
  assert.equal(store.state.detail.thread.threadId, "t03");
});

test("conversation reads: Gmail's pause holds every read, is read again once by itself for the open conversation only, and never shows the word throttled", async () => {
  const fx = createFixture(), clock = { t: T0 }, cache = createMailCache(() => clock.t), clockwork = timers();
  const store = visit(fx, clock, cache, { schedule: clockwork.schedule, visible: clockwork.visible });
  await store.init();
  clock.t += 30_000;
  const detailReads = () => reads(fx, "mailDetail");
  fx.controls.fail.set("mailDetail", { status: 429, body: { error: "rate_limited", retryAfterSeconds: 9 } });
  await store.open("t01");
  assert.equal(detailReads(), 1);
  assert.equal(store.state.detailState, "error");
  assert.equal(store.state.detailRetryAt, clock.t + 9_000, "the wait Gmail named");
  assert.ok(!/throttl/i.test(store.state.detailError) && !/Try again/.test(store.state.detailError), "plain words, and the page shows its own quiet countdown");
  assert.equal(store.state.detail, null, "no body of another conversation");

  // Opening anything else, or the same one again, during the pause asks nothing; the account is held, the list too.
  await store.open("t02");
  await store.open("t01");
  assert.equal(detailReads(), 1);
  assert.ok(cache.hold(fx.accountId, "threads:inbox"), "the pause is account-wide, so the list and Home wait for it too");
  assert.equal(clockwork.count, 1, "one read is scheduled, for the conversation that is open");

  // A hidden window reads nothing; coming back schedules it again; then one read, for the open conversation only.
  fx.controls.fail.delete("mailDetail");
  clockwork.shown = false;
  clock.t += 10_000;
  await clockwork.fire();
  assert.equal(detailReads(), 1);
  store.resume();
  assert.equal(clockwork.count, 1);
  clockwork.shown = true;
  await clockwork.fire();
  assert.equal(detailReads(), 2);
  assert.equal(store.state.detail.thread.threadId, "t01");
  assert.equal(store.state.detailRetryAt, null);

  // Moving on to another conversation before the pause ends cancels the scheduled read: it is never made for a conversation nobody is looking at.
  clock.t += 30_000;
  fx.controls.fail.set("mailDetail", { status: 429, body: { error: "rate_limited", retryAfterSeconds: 5 } });
  await store.open("t03");
  assert.equal(clockwork.count, 1);
  store.closeDetail();
  assert.equal(clockwork.count, 0);
  clock.t += 6_000;
  await clockwork.fire();
  assert.equal(detailReads(), 3, "no read for a conversation that is no longer open");

  // A pause still asked for after the one automatic read says so with Retry, and nothing loops.
  await store.open("t03");
  assert.equal(clockwork.count, 1);
  clock.t += 6_000;
  await clockwork.fire();
  const final = detailReads();
  assert.equal(store.state.detailRetryAt, null);
  assert.match(store.state.detailError, /Try again in/);
  assert.equal(clockwork.count, 0);
  await clockwork.fire();
  assert.equal(detailReads(), final, "nothing retries by itself any more");

  // The person's own Retry after the pause reads once and lands.
  fx.controls.fail.delete("mailDetail");
  clock.t += 6_000;
  await store.open("t03");
  assert.equal(store.state.detail.thread.threadId, "t03");
  assert.equal(detailReads(), final + 1);
});

test("conversation reads: a damaged conversation says so once per revision, never counts down, and leaves every other conversation and action alone", async () => {
  const fx = createFixture(), clock = { t: T0 }, cache = createMailCache(() => clock.t), clockwork = timers();
  const store = visit(fx, clock, cache, { schedule: clockwork.schedule, visible: clockwork.visible });
  await store.init();
  clock.t += 30_000;
  const detailReads = () => reads(fx, "mailDetail");
  fx.controls.damaged.set("t01", "incomplete_content");

  await store.open("t01");
  assert.equal(detailReads(), 1);
  assert.deepEqual([store.state.detailState, store.state.detailContent, store.state.detailRetryAt, store.state.detail], ["error", true, null, null]);
  assert.ok(!/Try again|throttl/i.test(store.state.detailError), "plain words about the message, no wait");
  assert.equal(clockwork.count, 0, "a deterministic content fault schedules no read");
  assert.equal(cache.hold(fx.accountId, "threads:inbox"), null, "and holds nothing else");

  // A healthy conversation opens normally; the damaged one, opened again, scrolled back to or refreshed, asks nothing more.
  await store.open("t02");
  assert.equal(detailReads(), 2);
  assert.equal(store.state.detail.thread.threadId, "t02");
  assert.equal(store.state.detailContent, false);
  await store.open("t01");
  await store.open("t01", undefined, { fresh: true, auto: true });
  clock.t += 25_000;
  await store.open("t01");
  await store.sync();
  assert.equal(detailReads(), 2, "the same revision is never read again");
  assert.equal(store.state.detailContent, true);
  assert.equal(store.state.detail, null, "no part of an incomplete conversation is shown as complete");

  // The conversation is still the person's: actions work on it without a read of the damaged detail, and the page does not ask for it again.
  const flip = store.state.items.find(t => t.threadId === "t01").unread ? "read" : "unread";
  const outcome = await store.act(flip, ["t01"]);
  assert.equal(outcome.applied, 1);
  assert.equal(detailReads(), 2);
  await store.open("t01");
  assert.equal(detailReads(), 2, "the revision an action moved to is remembered too");

  // Retry is the person's: one read, which fails again while it is damaged and lands once it is repaired.
  await store.open("t01", undefined, { retry: true });
  assert.equal(detailReads(), 3);
  assert.equal(store.state.detailContent, true);
  assert.equal(clockwork.count, 0);
  fx.controls.damaged.delete("t01");
  await store.open("t01", undefined, { retry: true });
  assert.equal(detailReads(), 4);
  assert.deepEqual([store.state.detailContent, store.state.detail.thread.threadId], [false, "t01"]);

  // A conversation that changes after the failure is read once more; the adapter keeps the typed reason.
  fx.controls.damaged.set("t01", "invalid_content");
  await store.open("t02");
  await store.open("t01", undefined, { retry: true });
  assert.equal(detailReads(), 5, "t02 came from the copy, t01 was read by Retry");
  fx.deliver("t01", { subject: "Re: update", text: "A newer message" });
  await store.load({ fresh: true });
  await store.open("t01");
  assert.equal(detailReads(), 6, "a new revision earns one read");
  assert.equal(store.state.detailContent, true);
  await store.open("t01");
  assert.equal(detailReads(), 6);
  await assert.rejects(store.adapter.detail("t01"), e => e.code === "content" && e.reason === "invalid_content" && e.status === 503);
});

test("conversation reads: one damaged message keeps its healthy siblings, says what is missing and is never read again for its revision", async () => {
  const fx = createFixture(), clock = { t: T0 }, cache = createMailCache(() => clock.t), clockwork = timers();
  const store = visit(fx, clock, cache, { schedule: clockwork.schedule, visible: clockwork.visible });
  await store.init();
  clock.t += 30_000;
  const detailReads = () => reads(fx, "mailDetail");
  fx.controls.gap.set("t02:1", { status: "unavailable", parts: [{ part: "text", reason: "incomplete" }] });
  fx.controls.gap.set("t02:2", { status: "partial", parts: [{ part: "html", reason: "invalid" }] });

  await store.open("t02");
  const [first, damaged, partial] = store.state.detail.messages;
  assert.equal(store.state.detailContent, false, "the conversation reads; only a message is missing");
  assert.deepEqual([bodyOf(first).kind, bodyOf(damaged).kind, bodyOf(partial).kind], ["whole", "unavailable", "partial"]);
  assert.ok(bodyOf(first).show && bodyOf(partial).show && !bodyOf(damaged).show, "verified text shows, nothing else is made up");
  assert.match(bodyOf(damaged).note, /plain-text part arrived incomplete/);
  assert.match(bodyOf(partial).note, /incomplete\. The formatted part is damaged/);
  assert.deepEqual(damaged.attachments, [], "sender and attachments stay with the message");
  assert.equal(readsBody(first) && !readsBody(damaged) && !readsBody(partial), true, "what reads a body waits for a whole one");
  const pick = id => deriveSelection({ ready: true, assist: true, accountId: fx.accountId, writing: false, composerSelection: null, detail: store.state.detail, active: id });
  assert.deepEqual(pick(damaged.messageId), { accountId: fx.accountId, threadId: "t02", messageId: damaged.messageId, revision: damaged.revision }, "the exact message, not the latest");

  // Four opens, one of them the damaged conversation: the others read normally, the reopen asks nothing and nothing counts down.
  await store.open("t01");
  await store.open("t02");
  await store.open("t03");
  await store.open("t02");
  assert.equal(detailReads(), 3, "t02 once, t01 once, t03 once; the reopens come from the copy");
  assert.equal(clockwork.count, 0);
  assert.equal(store.state.detailRetryAt, null);

  // The mirror's own words decide the same way: pending shows nothing and is not final, unavailable keeps verified text.
  assert.equal(bodyOf({ text: "", bodyState: "pending" }).kind, "pending");
  assert.equal(bodyOf({ text: "Hello", bodyState: "unavailable" }).kind, "partial");
  assert.equal(bodyOf({ text: "", bodyState: "unavailable" }).kind, "unavailable");
  assert.equal(bodyOf({ text: "Hello", contentGap: { status: "alternative", parts: [{ part: "html", reason: "invalid" }] } }).note, null, "a whole alternative is a ready body");
});

test("conversation reads: a 422 retryable:false answer is a content failure, read once for its revision, with no countdown", async () => {
  const fx = createFixture(), clock = { t: T0 }, cache = createMailCache(() => clock.t), clockwork = timers();
  const store = visit(fx, clock, cache, { schedule: clockwork.schedule, visible: clockwork.visible });
  await store.init();
  clock.t += 30_000;
  fx.controls.damaged.set("t01", "invalid_content");
  fx.controls.damagedStatus = 422;
  await assert.rejects(store.adapter.detail("t01"), e => e.code === "content" && e.status === 422 && e.retryable === false);
  await store.open("t01");
  await store.open("t01");
  await store.open("t01", undefined, { fresh: true, auto: true });
  assert.equal(reads(fx, "mailDetail"), 2, "the adapter probe and one open");
  assert.deepEqual([store.state.detailContent, store.state.detailRetryAt, clockwork.count, cache.hold(fx.accountId, "threads:inbox")], [true, null, 0, null]);
});

test("conversation reads: a real throttle on a damaged conversation's neighbour still waits the time Gmail named", async () => {
  const fx = createFixture(), clock = { t: T0 }, cache = createMailCache(() => clock.t), clockwork = timers();
  const store = visit(fx, clock, cache, { schedule: clockwork.schedule, visible: clockwork.visible });
  await store.init();
  clock.t += 30_000;
  fx.controls.damaged.set("t01", "incomplete_content");
  await store.open("t01");
  fx.controls.fail.set("mailDetail", { status: 429, body: { error: "rate_limited", retryAfterSeconds: 9 } });
  await store.open("t02");
  assert.equal(store.state.detailContent, false);
  assert.equal(store.state.detailRetryAt, clock.t + 9_000);
  assert.equal(reads(fx, "mailDetail"), 2);
  await store.open("t01");
  assert.equal(reads(fx, "mailDetail"), 2, "the pause holds every read, the damaged one included");
});

test("conversation reads: an answer that arrives after the account changed or the person moved on is dropped", async () => {
  const fx = createFixture(), clock = { t: T0 }, cache = createMailCache(() => clock.t);
  const store = visit(fx, clock, cache);
  await store.init();
  fx.controls.latency = 20;
  const late = store.open("t01");
  store.closeDetail();
  await late;
  assert.equal(store.state.detail, null, "a closed conversation is not brought back by a late answer");
  assert.equal(store.state.openId, null);
});

test("throttle: the status read is shared while it is recent, so Home and Mail ask once", async () => {
  const fx = createFixture(), clock = { t: T0 };
  const hub = createHub({ adapterFor: () => createAdapter(fx.transport, () => fx.accountId), now: () => clock.t });
  const asked = () => fx.controls.calls.filter(c => c.operation === "mailStatus").length;
  await Promise.all([hub.recent(20_000), hub.recent(20_000)]);
  assert.equal(asked(), 1, "two pages asking together share one read");
  clock.t += 5_000;
  await hub.recent(20_000);
  assert.equal(asked(), 1, "a recent read is used as it is");
  clock.t += 20_000;
  await hub.recent(20_000);
  assert.equal(asked(), 2, "an old one is read again");
  await hub.refresh();
  assert.equal(asked(), 3, "a person's Retry always asks");
  hub.dispose();
});

test("reply suggestion: the request names the exact message with that message's own revision, and the answer is exactly one text", async () => {
  const k = "00000000-0000-4000-8000-000000000001";
  const route = mailRoute("mailReplySuggestion", { account: "a1", threadId: "t02", messageId: "t02m1", expectedRevision: "r7", key: k });
  assert.equal(route.method, "POST");
  assert.equal(route.path, "/mail/reply-suggestion");
  assert.equal(route.headers["Idempotency-Key"], k);
  assert.equal(route.headers["x-jarvis-mail-account"], "a1");
  assert.deepEqual(route.body, { threadId: "t02", messageId: "t02m1", expectedRevision: "r7" });
  assert.throws(() => mailRoute("mailReplySuggestion", { account: "a1", threadId: "t02", messageId: "t02m1", expectedRevision: "r7", key: "nope" }), /request key/);
  assert.throws(() => mailRoute("mailReplySuggestion", { account: "a1", threadId: "t02", expectedRevision: "r7", key: k }), /message/);
  assert.throws(() => mailRoute("mailReplySuggestion", { account: "a1", threadId: "../x", messageId: "m", expectedRevision: "r7", key: k }));

  const { fx, adapter } = rig();
  await adapter.status();
  const detail = await adapter.detail("t02");
  const [first, second, third] = detail.messages;
  assert.notEqual(third.revision, detail.thread.revision, "the message and its conversation have different revisions");
  const text = await adapter.replySuggestion({ threadId: "t02", messageId: second.messageId, revision: second.revision }, k);
  assert.match(text, /Quarterly planning notes|Thanks/);
  assert.deepEqual(fx.controls.asked.map(a => [a.messageId, a.expectedRevision]), [[second.messageId, second.revision]], "not the latest message, not the thread revision");
  await assert.rejects(adapter.replySuggestion({ threadId: "t02", messageId: first.messageId, revision: detail.thread.revision }, k), e => e.code === "conflict", "the conversation revision is not a message revision");
  fx.controls.suggestText = "";
  assert.equal(await adapter.replySuggestion({ threadId: "t02", messageId: third.messageId, revision: third.revision }, "00000000-0000-4000-8000-000000000002"), "");
  fx.controls.suggestions = false;
  await assert.rejects(adapter.replySuggestion({ threadId: "t02", messageId: third.messageId, revision: third.revision }, "00000000-0000-4000-8000-000000000003"), e => e.code === "unavailable" && e.status === 404);
});

test("reply suggestion: it fills a fresh reply once, never sends, and leaves the Chat and every other message alone", async () => {
  const r = rig();
  const c = r.composer();
  const draft = await ready(c, "reply", { threadId: "t02", messageId: "t02m2" });
  const detail = await r.adapter.detail("t02");
  const picked = detail.messages[1];
  r.fx.controls.suggestText = "Thanks, Monday works for me.";
  r.fx.controls.latency = 5;
  const writing = c.suggest({ threadId: "t02", messageId: picked.messageId, revision: picked.revision });
  assert.equal(c.state.suggesting, true);
  await writing;
  assert.equal(c.state.suggesting, false);
  assert.ok(c.state.fields.text.startsWith("Thanks, Monday works for me."), "the suggestion is the top of the body");
  assert.ok(c.state.fields.text.length > "Thanks, Monday works for me.".length, "the quoted history stays below it");
  assert.equal(c.state.suggested, 1);
  assert.equal(r.fx.controls.asked.length, 1);
  assert.equal(r.fx.controls.asked[0].expectedRevision, picked.revision);
  assert.equal(r.seen.filter(s => s.operation === "mailDraftCreate").length, 1, "one draft, no duplicate");
  assert.equal(r.seen.filter(s => s.operation === "mailSend").length, 0, "nothing is sent");
  await c.flush();
  assert.equal(c.state.draft.draftId, draft.draftId);
  assert.equal(c.state.saveError, "");
  const again = await r.adapter.getDraft(draft.draftId);
  assert.ok(again.text.startsWith("Thanks, Monday works for me."), "the suggestion was saved with the draft, as the person’s to edit");
});

test("reply suggestion: the person’s own words are never replaced, whether typed before or while it was being written; the answer waits as an alternative", async () => {
  const r = rig();
  const before = r.composer();
  await ready(before, "reply", { threadId: "t01", messageId: "t01m1" });
  before.edit({ text: "My own answer." });
  await before.suggest({ threadId: "t01", messageId: "t01m1", revision: "x" });
  assert.equal(before.state.fields.text, "My own answer.", "asked for on purpose, and still never put on top");

  const during = r.composer();
  await ready(during, "reply", { threadId: "t01", messageId: "t01m1" });
  const m = (await r.adapter.detail("t01")).messages[0];
  r.fx.controls.latency = 5;
  const writing = during.suggest({ threadId: "t01", messageId: m.messageId, revision: m.revision });
  during.edit({ text: "Typed while waiting." });
  await writing;
  assert.equal(during.state.fields.text, "Typed while waiting.", "the late suggestion did not land on top");
  assert.ok(during.state.alternative, "it waits beside the text, in this draft only");
  assert.equal(during.state.suggesting, false);

  during.useAlternative();
  assert.equal(during.state.alternative, "");
  assert.notEqual(during.state.fields.text, "Typed while waiting.");
  assert.ok(during.state.rewritable);
  during.undoRewrite();
  assert.equal(during.state.fields.text, "Typed while waiting.", "Undo rewrite brings the person’s words back");
});

test("reply: Shorten only proposes whole pleasantry lines, applies exactly those, and Undo rewrite restores the text", async () => {
  const r = rig();
  const c = r.composer();
  await ready(c, "reply", { threadId: "t01", messageId: "t01m1" });
  const quote = "\n\nOn Thu, Anna wrote:\n> I hope this finds you well.\n> Thursday at 14:00?";
  const long = "Hi Anna,\n\nI hope this finds you well.\n\nThursday at 14:00 does not work. Please do not book the room before Friday, see https://example.test/plan.\nPlease let me know if you have any questions.\n\nBest regards\nDan" + quote;
  c.edit({ text: long });
  const asked = r.seen.length;
  c.shorten();
  assert.equal(c.state.fields.text, long, "proposing changes nothing");
  assert.deepEqual(c.state.shortening.lines, ["I hope this finds you well.", "Please let me know if you have any questions."]);
  assert.equal(r.seen.length, asked, "no service call");
  c.applyShorten();
  const after = c.state.fields.text;
  assert.ok(after.includes("does not work") && after.includes("do not book") && after.includes("https://example.test/plan") && after.includes("14:00") && after.includes("Friday"), "dates, negations and links are kept");
  assert.ok(!/hope this finds/.test(after.split("On Thu")[0]) && !/let me know/.test(after));
  assert.ok(after.endsWith(quote), "the quoted history is byte for byte as it was");
  assert.ok(c.state.rewritable);
  c.undoRewrite();
  assert.equal(c.state.fields.text, long);
  assert.equal(c.state.rewritable, false);
});

const orderUrl = "https://example.test/A2";
test("plain text of a formatted draft keeps every line and link boundary, as the service reads it", () => {
  for (const [html, text] of [
    ['<div><a href="' + orderUrl + '">' + orderUrl + "</a><p>Order 5</p></div>", orderUrl + "\nOrder 5"],
    ["<div>" + orderUrl + "<h2>Order</h2></div>", orderUrl + "\nOrder"],
    ["<table><tbody><tr><td>" + orderUrl + "</td><td>Order</td></tr></tbody></table>", orderUrl + "\nOrder"],
    ["<ul><li>" + orderUrl + "<ul><li>Order</li></ul></li></ul>", orderUrl + "\nOrder"],
    ['<div>Jar<b>vis</b> at <a href="x>y">https://example.test/<i>A2</i></a></div>', "Jarvis at " + orderUrl],
    ["<div>a<br></div><div>b</div>", "a\nb"],
    ["<div>Tom &amp; &quot;Jo&quot; &#39;x&#x27; &amp;lt;&nbsp;y</div><style>p{}</style><!-- note -->", "Tom & \"Jo\" 'x' &lt; y"],
  ]) assert.equal(htmlToText(html), text, html);
  const typed = "Hi <Anna> & \"Bo\",\n\n\nSee " + orderUrl + "\nOrder  2\n\n-- \nDan";
  assert.equal(htmlToText(textToHtml(typed)), typed, "an ordinary draft reads back as typed");
});

// A reply made on a phone, as the service hands it over (it keeps tags and drops attributes): the attribution sits before the quote.
const attribution = "On Thu, 30 Dec 2026 at 10:00, Anna &lt;anna@example.test&gt; wrote:";
const phoneQuotes = {
  Gmail: "<div><div>" + attribution + "<br></div><blockquote><div>I hope this finds you well.</div><div>Order " + orderUrl + "</div></blockquote></div>",
  "Gmail in Danish": "<div><div>Den tors. 30. dec. 2026 kl. 10.00 skrev Anna &lt;anna@example.test&gt;:<br></div><blockquote><div>Ordre " + orderUrl + "</div></blockquote></div>",
  Outlook: "<hr><div><b>From:</b> Anna<br><b>Sent:</b> Thursday<br><b>To:</b> Dan</div><div>I hope this finds you well.</div><div>Order " + orderUrl + "</div>",
};
async function phoneReply(quote, written = "<div>My own words.</div><div>I hope this finds you well.</div><br>", plain = false) {
  const r = rig(), sent = [];
  const transport = async (operation, input) => { if (operation === "mailDraftPatch") sent.push(input); return r.fx.transport(operation, input); };
  const adapter = createAdapter(transport, () => r.fx.accountId);
  const composer = createComposer({ adapter, accountId: r.fx.accountId, sends: r.sends, uuid: r.uuid });
  const m = r.fx.thread("t03").messages.at(-1);
  const source = { threadId: "t03", messageId: m.messageId, revision: m.revision };
  const id = (await ready(composer, "reply", source)).draftId;
  const html = written + quote;
  Object.assign(r.fx.state.drafts.get(id), { html: plain ? undefined : html, text: htmlToText(html) });
  await composer.open(id);
  const saved = async () => { await composer.flush(); assert.equal(composer.state.saveError, ""); return sent.at(-1); };
  return { composer, source, html, saved };
}
for (const [app, quote] of Object.entries(phoneQuotes)) test("a phone reply from " + app + " keeps its attribution and quote through Use alternative, Shorten and Undo", async () => {
  const { composer, source, html, saved } = await phoneReply(quote);
  const whole = htmlToText(quote);
  await composer.suggest(source);
  assert.ok(composer.state.alternative, "Jarvis's suggestion waits beside the reply");
  composer.useAlternative();
  let patch = await saved();
  assert.equal(patch.text, htmlToText(patch.html), "one reading in both alternatives");
  assert.ok(patch.html.endsWith(quote), "the quoted history, attribution first, is untouched");
  assert.ok(patch.text.endsWith(whole));
  assert.ok(!patch.text.includes("My own words."));
  composer.undoRewrite();
  patch = await saved();
  assert.deepEqual([patch.html, patch.text], [html, htmlToText(html)]);
  composer.shorten();
  assert.deepEqual(composer.state.shortening.lines, ["I hope this finds you well."], "only the written part is offered");
  composer.applyShorten();
  patch = await saved();
  assert.ok(patch.html.endsWith(quote));
  assert.equal(patch.text, htmlToText(patch.html));
  composer.undoRewrite();
  assert.deepEqual([(await saved()).html, composer.state.fields.text], [html, htmlToText(html)]);
});

test("Use alternative and Shorten never keep an own \"On …\" or \"Den …\" line that sits above the real attribution", async () => {
  for (const [mine, theirs] of [["On Monday I can pay 500 kr.", "On Tue, Anna wrote:"], ["Den mandag kan jeg betale 500 kr.", "Den 2. jun. skrev Anna:"]]) {
    for (const gap of ["<div><br></div>", ""]) {
      const quote = "<div>" + theirs + "</div><blockquote><div>Can you pay?</div></blockquote>";
      const { composer, source, html, saved } = await phoneReply(quote, "<div>I hope this finds you well.</div><div>" + mine + "</div>" + gap);
      await composer.suggest(source);
      composer.useAlternative();
      let patch = await saved();
      assert.ok(!patch.html.includes(mine) && !patch.text.includes(mine), "the old commitment is replaced: " + mine + gap);
      assert.ok(patch.html.endsWith(quote) && patch.text.endsWith(htmlToText(quote)), theirs + gap);
      composer.undoRewrite();
      assert.equal((await saved()).html, html);
      composer.shorten();
      composer.applyShorten();
      patch = await saved();
      assert.ok(patch.html.includes(mine) && patch.html.endsWith(quote), "Shorten keeps what carries a fact");
      composer.undoRewrite();
      assert.equal((await saved()).html, html);
    }
  }
});

test("a dated commitment above a wrapped attribution is replaced, twice, through review and reopening", async () => {
  for (const [commitment, first, second] of [
    ["Den 4. januar 2027 overføres 500 kr. som aftalt.", "Den tirs. 29. dec. 2026 kl. 10.00 skrev Anna Andersen &lt;", "anna@example.test&gt;:"],
    ["On Monday 4 January 2027 the 500 kr. will be transferred as agreed.", "On Tue, 29 Dec 2026 at 10:00, Anna Andersen &lt;", "anna@example.test&gt; wrote:"],
  ]) for (const plain of [false, true]) {
    const quote = "<div>" + first + "</div><div>" + second + "</div><blockquote><div>Kan du betale?</div></blockquote>";
    const original = htmlToText("<div>" + first + "</div><div>" + second + "</div><div>Kan du betale?</div>");
    const { composer, source, saved } = await phoneReply(quote, "<div>" + commitment + "</div>", plain);
    for (const alternative of ["first", "second"]) {
      await composer.suggest(source);
      composer.useAlternative();
      const patch = await saved();
      assert.ok(!patch.text.includes("500") && !(patch.html ?? "").includes("500"), alternative + " " + commitment);
      assert.ok(patch.text.endsWith(original), patch.text);
    }
    assert.equal(await composer.startReview(), true);
    await composer.open(composer.state.draft.draftId);
    const { text, html } = composer.state.fields;
    assert.ok(!text.includes("500") && !(html ?? "").includes("500") && text.endsWith(original), text);
  }
});

// Attributions as mail apps write them: wrapped at the address, in the name, before the time or inside the date, and dated
// with or without "On"/"Den".
const attributionFixtures = [
  ["Den tirs. 29. dec. 2026 kl. 10.00 skrev Anna Andersen <", "anna@example.test>:"],
  ["Den tirs. 29. dec. 2026 skrev Anna", "Andersen <anna@example.test>:"],
  ["Den tirs. 29. dec. 2026", "kl. 10.00 skrev Anna Andersen <anna@example.test>:"],
  ["Den tirs. 29. dec.", "2026 kl. 10.00 skrev Anna Andersen <anna@example.test>:"],
  ["On Tue, 29 Dec 2026 at 10:00, Anna Andersen <", "anna@example.test> wrote:"],
  ["On Tue, 29 Dec 2026, Anna", "Andersen <anna@example.test> wrote:"],
  ["On Tue, 29 Dec 2026", "at 10:00 Anna Andersen <anna@example.test> wrote:"],
  ["On Tue, 29 Dec 2026 at 10:00, Anna M.", "Andersen <anna@example.test> wrote:"],
  ["On Tue, 29 Dec 2026 at 10:00, Dr.", "Anna Andersen <anna@example.test> wrote:"],
  ["Den tirs.", "29. dec. 2026 kl. 10.00 skrev Anna Andersen <anna@example.test>:"],
  ["On Tue,", "29 Dec 2026 at 10:00, Anna Andersen wrote:"],
  ["29. dec. 2026 kl. 10.00 skrev Anna Andersen <anna@example.test>:"],
  ["tir. 29. dec. 2026 kl. 10.00 skrev Anna:"],
  ["2026-12-29 10:00 GMT+01:00 Anna Andersen <anna@example.test>:"],
  ["29/12/2026 10:00 Anna Andersen wrote:"],
  ["Tue, 29 Dec 2026 at 10:00, Anna Andersen <anna@example.test> wrote:"],
  ["Den tirs. 29. dec. 2026", "klokken 10.00 skrev Anna Andersen <anna@example.test>:"],
  ["On Tue, 29 Dec 2026", "at 10:00 a.m., Anna Andersen <anna@example.test> wrote:"],
  ["On Tue, 29 Dec 2026 at 10:00 a.m.", "Anna Andersen <anna@example.test> wrote:"],
  ["Den tirs. 29. dec. 2026 kl. 10.00 skrev Anna fra Support <", "anna@example.test>:"],
  ["On Tue, 29 Dec 2026 at 10:00, anna", "andersen <anna@example.test> wrote:"],
];

test("an attribution keeps its history, quoted or not, and never takes the commitment above it", async () => {
  const question = "Kan du betale på mandag? https://example.test/A2";
  for (const lines of attributionFixtures) {
    // With and without a full stop, with and without a time, opening with "Den" or with the date itself.
    const commitments = lines.join(" ").includes("skrev") || lines[0].startsWith("2026")
      ? ["Den 4. januar 2027 overføres 500 kr. som aftalt.", "Den 4. januar 2027 kl. 12.00 overføres 500 kr", "4. januar 2027 betales 500 kr."]
      : ["On Monday 4 January 2027 the 500 kr. will be transferred as agreed.", "On Monday 4 January 2027 at 12:00 the 500 kr. go out", "4 January 2027: 500 kr"];
    const header = textToHtml(lines.join("\n")), asked = textToHtml(question);
    // Marked history straight under the commitment, and unmarked history straight under it or after a blank line.
    for (const commitment of commitments) for (const [quote, gap] of [["<blockquote>" + asked + "</blockquote>", ""], [asked, ""], [asked, "<div><br></div>"]]) {
      for (const plain of [false, true]) {
        const original = htmlToText(header + asked), at = [commitment, lines[0], plain, gap, quote === asked].join(" | ");
        const { composer, source, html, saved } = await phoneReply(header + quote, textToHtml(commitment) + gap, plain);
        const before = composer.state.fields.text;
        const replace = async () => {
          await composer.suggest(source);
          composer.useAlternative();
          const patch = await saved();
          assert.ok(!patch.text.includes("500") && !(patch.html ?? "").includes("500"), "commitment kept: " + at);
          assert.ok(patch.text.endsWith(original), "history lost: " + at + "\n" + patch.text);
        };
        await replace();
        composer.undoRewrite();
        const restored = await saved();
        assert.deepEqual([restored.text, plain ? undefined : restored.html], [before, plain ? undefined : html], at);
        await replace();
        await replace();
        composer.undoRewrite();
        assert.equal((await saved()).text, before, "Undo brings back the original after two replacements: " + at);
        await replace();
        assert.equal(await composer.startReview(), true);
        await composer.open(composer.state.draft.draftId);
        const { text, html: stored } = composer.state.fields;
        assert.ok(!text.includes("500") && !(stored ?? "").includes("500") && text.endsWith(original), at);
      }
    }
  }
});

test("an unclear start of the original changes nothing and says why", async () => {
  const address = "&lt;anna@example.test&gt;";
  for (const [own, header] of [
    ["Den 4. januar 2027 overføres 500 kr. som aftalt.", "Anna Andersen " + address + " wrote:"],
    ["Den 4. januar kl. 10.00 overføres 500 kr", "skrev Anna Andersen " + address + ":"],
    ["Den 4. januar 2027 overføres 500 kr kl. 10.00", "Anna " + address + " wrote:"],
    ["On 4 January the payment of 500 kr goes through at 10:00", "Anna " + address + " wrote:"],
    ["DEN 4. JANUAR KL. 10.00 OVERFØRES 500 KR!", "skrev anna andersen " + address + ":"],
    ["On Friday, 1 January 2027 the 500 kr goes out,", "Anna wrote:"],
    ["Den 4. januar 2027 overføres 500 kr, desværre", "wrote:"],
    ["I will pay 500 kr.", "2026 skrev anna:"],
    ["4. januar 2027 overføres 500 kr som Anna wrote:", ""],
  ]) for (const marked of [false, true]) for (const plain of [false, true]) {
    // A marked quote straight under a line that is no attribution of its own settles the start.
    if (marked && (own.startsWith("I will") || !header)) continue;
    const asked = "<div>Kan du betale?</div>";
    const { composer, source } = await phoneReply(marked ? "<blockquote>" + asked + "</blockquote>" : asked,
      "<div>" + own + "</div>" + (header && "<div>" + header + "</div>"), plain);
    const before = composer.state.fields;
    await composer.suggest(source);
    composer.useAlternative();
    assert.equal(composer.hasUnsaved(), false, "nothing is written: " + own);
    assert.deepEqual([composer.state.fields.text, composer.state.fields.html], [before.text, before.html], own);
    assert.ok(composer.state.alternative && composer.state.notice.includes("nothing was changed"), own + " | " + composer.state.notice);
  }
});

test("Use alternative replaces exactly the own words: an unmarked chain is kept, own prose and preformatted words are not", async () => {
  const chain = "<div>On Tue, Anna wrote:</div><div>Can you confirm?</div><div>On Mon, Bo wrote:</div><blockquote><div>Hi</div></blockquote>";
  const quoted = "<blockquote><div>Can you pay?</div></blockquote>";
  for (const [written, quote, kept, noted] of [
    ["<div>I will pay 500 kr.</div>", chain, chain, "On Tue, Anna wrote:"],
    ["<div>Den aftale vi skrev om er på plads:</div><div>Jeg betaler 500 kr. på mandag.</div>", "", "", ""],
    ["<pre>On Monday I can pay 500 kr.\n\nOn Tue, Anna wrote:</pre>", quoted, "<pre>On Tue, Anna wrote:</pre>" + quoted, ""],
  ]) {
    const { composer, source, html, saved } = await phoneReply(quote, written);
    await composer.suggest(source);
    const alternative = composer.state.alternative;
    composer.useAlternative();
    assert.equal((await saved()).html, textToHtml(alternative) + (kept && "<div><br></div>" + kept), written);
    if (noted) assert.ok(composer.state.notice.includes("“" + noted + "”"), "says what was kept");
    else assert.equal(composer.state.notice, "");
    composer.undoRewrite();
    assert.equal((await saved()).html, html);
  }
});

test("the quoted original starts at its own attribution, wrapped or not, in plain and formatted text", () => {
  for (const own of ["Den aftale vi skrev om er på plads:\nJeg betaler 500 kr. på mandag.", "Den 5. maj skrev vi om aftalen:\nJeg betaler.",
    "On the plan we wrote:\nI will pay 500 kr.", "On Monday, I'll pay what Anna wrote:\nThanks"]) {
    assert.equal(quoteAt(own), -1, own);
    assert.equal(quoteAtHtml(textToHtml(own)), -1, own);
  }
  const cases = [
    [["Fine.", "On Tue, Anna wrote:", "Can you confirm?", "", "On Mon, Bo wrote:", "> Hi"], 1],
    [["Fint.", "Den 2. jun. skrev Anna:", "Kan du bekræfte?", "Den 1. jun. skrev Bo:", "> Hej"], 1],
    [["Fine.", "On Tue, 30 Dec 2026 at 10:00, Anna", "Andersen", "<anna@example.test> wrote:", "> Hi"], 1],
    [["Den 4. januar 2027 overføres 500 kr. som aftalt.", "Den tirs. 29. dec. 2026 kl. 10.00 skrev Anna Andersen <", "anna@example.test>:", "> Hej"], 1],
    [["On Monday 4 January 2027 the 500 kr. will be transferred as agreed.", "On Tue, 29 Dec 2026 at 10:00, Anna Andersen <", "anna@example.test> wrote:", "> Hi"], 1],
    [["On Monday 4 January 2027 at 12:00 the 500 kr. go out", "On Tue, 29 Dec 2026 at 10:00, Anna Andersen <", "anna@example.test> wrote:", "> Hi"], 1],
    [["Fine.", "On Tue, 30 Dec 2026, Anna Andersen <", "anna@example.test> wrote:", "> Hi"], 1],
    [["Den 4. januar Betaling 500", "29. dec. 2026 kl. 10.00 skrev Anna", "Andersen <anna@example.test>:", "> Hej"], 1],
    [["Den tirsdag.", "29. dec. 2026 kl. 10.00 skrev Anna:", "> Hej"], 1],
    [["Den 4. januar kl. 12.00", "29. dec. 2026 kl. 10.00 skrev Anna:", "> Hej"], 1],
    [["Den 4. januar kl. 12.00.", "Anna <anna@example.test> wrote:", "> Hi"], 1],
    [["Fint.", "Den tirs. 29. dec. 2026 kl. 10.00 skrev Anna", "Andersen <anna@example.test>:", "> Hej"], 1],
    [["Fine.", "On Tue Anna wrote:", "Can you confirm?", "On Mon, Bo wrote:", "> Hi"], 1],
    [["Fine.", "Anna <anna@example.test> wrote:", "> Hi"], 1],
    [["On Monday I can pay 500 kr.", "", "On Tue, Anna wrote:", "> Can you pay?"], 2],
    [["On Monday I can pay 500 kr.", "On Tue, Anna wrote:", "> Can you pay?"], 1],
    [["On Monday I can pay 500 kr.", "", "On Tue, Anna wrote:"], 2],
    [["Den mandag kan jeg betale 500 kr.", "Den 2. jun. skrev Anna:", "> Kan du betale?"], 1],
    [["On Monday I wrote:", "I will pay 500 kr.", "", "On Tue, Anna wrote:", "> Hi"], 3],
    [["Fine.", "", "On Mon, Jun 1, 2026 at 10:00 AM Anna Andersen <", "anna@example.test> wrote:", "", "> Hi"], 2],
    [["Fine.", "On Mon, 1 Jun 2026 at 10:00, Anna Andersen", "wrote:", "> Hi"], 1],
    [["Fine.", "", "On Mon, 1 Jun 2026 at 10:00, Anna M.", "Andersen <anna@example.test> wrote:", "> Hi"], 2],
    [["Fint.", "", "Den man. 1. jun. 2026 kl. 10.00 skrev Anna Andersen <", "anna@example.test>:", "> Hej"], 2],
    [["OK.", "", "On Tue, Anna wrote:", "> On Mon, Dan wrote:", "> > Hi"], 2],
    [["OK.", "", "> On Tue, Anna wrote:", "> Hi"], 2],
  ];
  for (const [lines, start] of cases) {
    const text = lines.join("\n");
    assert.equal(quoteAt(text), lines.slice(0, start).join("\n").length + 1, text);
    const rich = lines.map(line => textToHtml(line.replace(/^(> )+/, "")));
    const marked = lines.findIndex(line => line.startsWith(">"));
    if (marked >= 0) rich.splice(marked, rich.length - marked, "<blockquote>" + rich.slice(marked).join("") + "</blockquote>");
    const html = rich.join("");
    assert.equal(htmlToText(html.slice(quoteAtHtml(html))), htmlToText(rich.slice(start).join("")), html);
    const flat = textToHtml(text);
    assert.equal(htmlToText(flat.slice(quoteAtHtml(flat))), lines.slice(start).join("\n"), flat);
  }
});

test("spelling out links stays quick enough to run on every keystroke of a long reply", () => {
  const url = "https://example.test/A2";
  const html = Array.from({ length: 800 }, (_, i) => "<div>Reply " + i + " " + "content ".repeat(22) + '<a href="' + url + '">' + url + "</a>.</div>").join("");
  const start = performance.now();
  spellOutLinks(html);
  // Milliseconds when the draft is read once; several seconds when every link reads it all again.
  assert.ok(performance.now() - start < 1000);
});

test("a user-added link's address is written out, so the service never refuses it or loses it", () => {  const url = "https://example.test/A2", link = '<a href="' + url + '">' + url + "</a>";
  for (const [html, text] of [
    ['<div><a href="https://example.test/?code=a2">https://example.test/?code=A2</a></div>', "https://example.test/?code=A2 (https://example.test/?code=a2)"],
    ['<div><a href="https://example.test/a2">example.test/A2</a></div>', "example.test/A2 (https://example.test/a2)"],
    ['<div><a href="https://example.test/#a">https://example.test/#A</a></div>', "https://example.test/#A (https://example.test/#a)"],
    ['<div><a href="mailto:Anna@example.test">anna@example.test</a></div>', "anna@example.test (Anna@example.test)"],
    ["<div>" + link + "-old</div>", url + " -old"],
    ["<div>" + link + "<b>?x=1</b></div>", url + " ?x=1"],
    ["<div>ref=" + link + ".</div>", "ref= " + url + "."],
    ["<div>(" + link + ").</div>", "(" + url + ")."],
    ["<div>" + link + link + "</div>", url + " " + url],
    ["<div>x" + link + "</div><div>-old</div>", "x " + url + "\n-old"],
    ['<div><a href="' + url + '">see ' + url + "</a>-old</div>", "see " + url + " -old"],
    ['<div><a href="' + url + '">Read</a>' + url + "</div>", "Read " + url],
    ['<div><a href="' + url + '">here</a>-old</div>', "here (" + url + ") -old"],
    ['<div>Read the <a href="https://example.test/a-b">quote</a> today.</div>', "Read the quote (https://example.test/a-b) today."],
    ['<div><a href="https://example.test/?a=1&amp;b=2"><b>here</b></a></div>', "here (https://example.test/?a=1&b=2)"],
    ['<div>Jar<a href="https://example.test/x">vis</a>bar</div>', "Jarvis (https://example.test/x) bar"],
    ['<div><a href="https://example.test/">https://example.test</a></div>', "https://example.test"],
    ['<div>See <a href="https://example.test/">example.test</a>.</div>', "See https://example.test/."],
    ['<div>see<a href="https://example.test/q">https://example.test/q</a>now</div>', "see https://example.test/q now"],
    ['<div><a href="https://example.test/a-b">https://example.test/a-b2</a></div>', "https://example.test/a-b2 (https://example.test/a-b)"],
    ['<div>Write <a href="mailto:anna@example.test">Anna</a> or <a href="mailto:bo@example.test">bo@example.test</a></div>', "Write Anna (anna@example.test) or bo@example.test"],
    ['<div>the <a href="https://example.test/a/b">quote</a> (https://example.test/a/b)</div>', "the quote (https://example.test/a/b)"],
    ["<div><a>no address</a></div>", "no address"],
  ]) {
    const saved = spellOutLinks(html);
    assert.equal(htmlToText(saved), text, html);
    assert.doesNotMatch(saved, /<a\b[^>]*href/i, html);
  }
});

const readPatches = async () => {
  const r = rig(), sent = [];
  let refusal = null;
  const transport = async (operation, input) => {
    if (operation === "mailDraftPatch") {
      sent.push(input);
      if (refusal) return { status: 400, body: { error: refusal, message: refusal.replaceAll("_", " ") } };
    }
    return r.fx.transport(operation, input);
  };
  const adapter = createAdapter(transport, () => r.fx.accountId);
  const composer = createComposer({ adapter, accountId: r.fx.accountId, sends: r.sends, uuid: r.uuid });
  return { r, composer, sent, refuse: reason => { refusal = reason; } };
};

test("Save as new draft sends one reading, though the removed draft's plain part differed from its formatting", async () => {
  const { r, composer, sent } = await readPatches();
  const old = (await ready(composer, "compose", {})).draftId;
  Object.assign(r.fx.state.drafts.get(old), { html: '<ul><li>Refund -5 at /a-b</li></ul>', text: "* Refund 5 at /a/b" });
  await composer.open(old);
  r.fx.state.drafts.delete(old);
  composer.edit({ subject: "Refund" });
  await composer.flush();
  assert.equal(composer.state.removed, true);
  await composer.saveAsNew();
  const patch = sent.at(-1);
  assert.deepEqual([patch.text, patch.html], ["Refund -5 at /a-b", "<ul><li>Refund -5 at /a-b</li></ul>"]);
});

test("a save the service refuses keeps the draft and the words, and says what to do", async () => {
  const { r, composer, sent, refuse } = await readPatches();
  const id = (await ready(composer, "compose", {})).draftId;
  refuse("plain_text_differs_from_formatted_text");
  composer.edit({ html: "<div>Refund -5</div>" });
  await composer.flush();
  assert.match(composer.state.saveError, /nothing was changed/i);
  assert.deepEqual([composer.state.final, composer.hasUnsaved(), r.fx.state.drafts.get(id).text], [false, true, ""]);
  assert.equal(await composer.startReview(), false);
  refuse(null);
  composer.edit({ html: "<div>Refund -5 please</div>" });
  await composer.flush();
  assert.deepEqual([composer.state.saveError, r.fx.state.drafts.get(id).text], ["", "Refund -5 please"]);
  for (const [reason, said] of [["write_the_link_address_in_the_text", /Write its address/], ["remove_pictures_or_custom_list_numbers", /pictures or lists/]]) {
    refuse(reason);
    composer.edit({ html: "<div>Refund -5 again</div>" });
    await composer.flush();
    assert.match(composer.state.saveError, said, reason);
    assert.deepEqual([composer.state.final, composer.hasUnsaved(), r.fx.state.drafts.get(id).text], [false, true, "Refund -5 please"], reason);
    refuse(null);
    composer.edit({ html: "<div>Refund -5 please</div>" });
    await composer.flush();
  }
  refuse("edit_in_gmail_to_keep_links_and_images");
  composer.edit({ html: "<div>Changed here</div>" });
  await composer.flush();
  const count = sent.length;
  assert.deepEqual([composer.state.final, composer.state.fields.text, r.fx.state.drafts.get(id).text], [true, "Changed here", "Refund -5 please"]);
  assert.match(composer.state.saveError, /links or pictures.*Gmail/);
  await composer.flush();
  assert.equal(sent.length, count, "not sent again");
});

test("reply: Shorten refuses a line with a fact, is void when the text changed, and says so when nothing is safe", async () => {
  const r = rig();
  const c = r.composer();
  await ready(c, "reply", { threadId: "t01", messageId: "t01m1" });
  c.edit({ text: "Please let me know if you have any questions by Friday.\nThis is a long answer that must not be cut in the middle, because it carries the whole point of the reply and more." });
  c.shorten();
  assert.equal(c.state.shortening, null);
  assert.match(c.state.notice, /Nothing here can be shortened safely/);
  c.edit({ text: "Hello.\nThank you for your time." });
  c.shorten();
  assert.ok(c.state.shortening);
  c.edit({ text: "Hello there.\nThank you for your time." });
  c.applyShorten();
  assert.equal(c.state.fields.text, "Hello there.\nThank you for your time.", "the lines shown were not the ones in the text any more");
  assert.equal(c.state.rewritable, false);
});

test("send: Send is bound to the reviewed message; nothing is sent without a review, and any change after it withdraws the review", async () => {
  const r = rig();
  const c = r.composer();
  await ready(c, "compose", {});
  c.edit({ to: [{ email: "a@example.test" }], cc: [{ email: "c@example.test" }], bcc: [{ email: "b@example.test" }], subject: "Hello", text: "Hi" });
  assert.equal(await c.send(), null, "no review, no send");
  assert.equal(r.fx.sends().length, 0);

  assert.equal(await c.startReview(), true);
  const seen = c.state.reviewing;
  assert.deepEqual([seen.to, seen.cc, seen.bcc].map(l => l.map(x => x.email)), [["a@example.test"], ["c@example.test"], ["b@example.test"]]);
  assert.equal(seen.text, "Hi");
  c.edit({ text: "Hi, and one more thing." });
  assert.equal(c.state.reviewing, null, "an edit after the review withdraws it");
  assert.match(c.state.notice, /nothing was sent/);
  assert.equal(await c.send(), null);
  assert.equal(r.fx.sends().length, 0);

  c.edit({ cc: [] });
  assert.equal(await c.startReview(), true);
  assert.equal(c.state.reviewing.cc.length, 0);
  await c.attach({ name: "late.txt", mimeType: "text/plain", bytes: new ArrayBuffer(8) });
  assert.equal(c.state.reviewing, null, "a file added after the review withdraws it");
  assert.equal(await c.send(), null);
  assert.equal(r.fx.controls.delivered.length, 0);
});

test("send: the message that goes out is exactly the one that was reviewed, files included, and a late suggestion is only an alternative", async () => {
  const r = rig();
  const c = r.composer();
  await ready(c, "reply", { threadId: "t01", messageId: "t01m1" });
  const m = (await r.adapter.detail("t01")).messages[0];
  await c.attach({ name: "notes.txt", mimeType: "text/plain", bytes: new ArrayBuffer(12) });
  c.edit({ text: "Thursday works. Dan", bcc: [{ email: "quiet@example.test" }] });
  r.fx.controls.latency = 5;
  r.fx.controls.suggestText = "A different answer from Jarvis.";
  const asking = c.suggest({ threadId: "t01", messageId: m.messageId, revision: m.revision });
  assert.equal(await c.startReview(), true);
  const seen = c.state.reviewing;
  await asking;
  assert.equal(c.state.reviewing, seen, "a late suggestion does not touch the review");
  assert.equal(c.state.fields.text, "Thursday works. Dan");
  assert.equal(c.state.alternative, "A different answer from Jarvis.", "it waits as a separate alternative");
  c.useAlternative();
  assert.equal(c.state.fields.text, "Thursday works. Dan", "and cannot replace the reviewed text while it is on screen");
  const result = await c.send();
  assert.equal(result.kind, "queued");
  r.clock.t += 11_000;
  await r.adapter.receipt(result.entry.sendId).catch(() => {});
  const [sent] = r.fx.controls.delivered;
  assert.ok(sent, "delivered");
  assert.deepEqual({ to: sent.to, cc: sent.cc, bcc: sent.bcc, subject: sent.subject, text: sent.text, attachments: sent.attachments },
    { to: seen.to.map(x => x.email), cc: seen.cc.map(x => x.email), bcc: seen.bcc.map(x => x.email), subject: seen.subject, text: seen.text, attachments: seen.files.map(f => f.name) });
  assert.deepEqual(sent.attachments.includes("notes.txt"), true);
  assert.equal(r.fx.sends().length, 1, "sent once, never again by itself");
});

test("send: a stale revision at Send withdraws the review and sends nothing; the person reviews what the service holds", async () => {
  const r = rig();
  const c = r.composer();
  await ready(c, "compose", {});
  c.edit({ to: [{ email: "a@example.test" }], subject: "Hello", text: "Hi" });
  assert.equal(await c.startReview(), true);
  r.fx.touchDraft(c.state.draft.draftId, { text: "Changed on another device" });
  assert.equal(await c.send(), null);
  assert.equal(c.state.reviewing, null);
  assert.equal(c.state.fields.text, "Changed on another device");
  assert.equal(r.fx.controls.delivered.length, 0);
  assert.equal(r.fx.sends().length, 0);
});

test("drafts: each saved reply names its own original, so two on one conversation survive a reload and a draft with no source stays on its own", async () => {
  const r = rig();
  const first = r.composer(), second = r.composer();
  const a = await ready(first, "reply", { threadId: "t02", messageId: "t02m1" });
  first.edit({ text: "About the first message." });
  await first.flush();
  const b = await ready(second, "forward", { threadId: "t02", messageId: "t02m2" });
  second.edit({ text: "About the second message." });
  await second.flush();
  for (const [id, mode, messageId] of [[a.draftId, "reply", "t02m1"], [b.draftId, "forward", "t02m2"]]) {
    const again = await createAdapter(r.fx.transport, () => r.fx.accountId).getDraft(id);
    assert.deepEqual([again.mode, again.threadId, again.messageId], [mode, "t02", messageId], "read back from the service, not from this window");
  }
  r.fx.controls.forgetSource(b.draftId);
  const external = await r.adapter.getDraft(b.draftId);
  assert.equal(external.mode, "compose");
  assert.equal(external.messageId, undefined, "no source: it opens as a new message, never aimed at the latest message");
});

test("reader height: a letter opens at its own content between a floor and 480, a chosen height wins, steps and drags are held to the room, Fit is temporary", async () => {
  const h = await import("../src/mail/readerHeight.ts");
  const memory = new Map();
  const store = { getItem: k => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, v), removeItem: k => memory.delete(k) };
  assert.equal(h.readPreferred(store), null, "no choice yet: the letter sizes itself");
  assert.equal(h.opening(null), 480, "unknown content opens at the default");
  assert.equal(h.opening(120), 300, "a short letter opens at the comfortable floor, not at 480");
  assert.equal(h.opening(390), 390);
  assert.equal(h.opening(2400), 480, "a long letter is capped and scrolls");
  const room = h.roomFor(700);
  assert.equal(room, 700 - 56 - 6);
  assert.equal(h.usable({ preferred: null, content: 350, fit: false, room, drag: null }), 350);
  assert.equal(h.usable({ preferred: null, fit: false, room, drag: null }), 480);
  assert.equal(h.usable({ preferred: 520, content: 350, fit: false, room, drag: null }), 520, "a height the person chose beats the content");
  assert.equal(h.usable({ preferred: 480, fit: false, room: 400, drag: null }), 400, "held to the room, without changing the preference");
  assert.equal(h.usable({ preferred: 480, fit: true, room, drag: null }), room, "Fit takes all the room");
  assert.equal(h.usable({ preferred: 480, fit: true, room, drag: 333 }), 333, "a drag is followed exactly");
  assert.equal(h.stepped(480, 1, room), 560);
  assert.equal(h.stepped(480, -1, room), 400);
  assert.equal(h.stepped(600, 1, room), room, "never past the room");
  assert.equal(h.stepped(320, -1, room), 300, "never below a readable floor");
  h.savePreferred(560, store);
  assert.equal(h.readPreferred(store), 560, "kept for the next session");
  h.savePreferred(480, store);
  assert.equal(h.readPreferred(store), 480, "480 chosen on purpose is a choice, not the default");
  h.savePreferred(null, store);
  assert.equal(h.readPreferred(store), null, "reset forgets the choice");
  assert.equal(h.readPreferred({ getItem: () => "junk" }), null);
});

test("addresses: the full address is kept for the people panel and the review, and a repeated sender or recipient list is told apart from a new one", async () => {
  const f = await import("../src/mail/format.ts");
  const a = { email: "anna@example.test", name: "Anna" }, bare = { email: "bo@long-subdomain.department.example.test" };
  assert.equal(f.hasName(a), true);
  assert.equal(f.hasName(bare), false);
  assert.equal(f.hasName({ email: "same@example.test", name: "same@example.test" }), false, "a name that is the address is no name");
  assert.equal(f.fullAddresses([a, bare]), "Anna <anna@example.test>, bo@long-subdomain.department.example.test");
  const m = (from, to, cc = []) => ({ from, to, cc });
  assert.deepEqual(f.saysSender([m(a, [bare]), m(a, [bare]), m(a, [bare])]), [false, false, false], "one sender all the way down needs no repeated name");
  assert.deepEqual(f.saysSender([m(a, [bare]), m(bare, [a]), m(bare, [a]), m(a, [bare])]), [true, true, false, true], "a name is said at the start and at every change of sender");
  assert.equal(f.sameRecipients(m(a, [bare], [a]), m(bare, [a], [bare])), true, "the same people, in another order and role");
  assert.equal(f.sameRecipients(m(a, [bare]), m(a, [bare], [a])), false, "a new Cc is a different list");
});

test("reply suggestion: a Gmail pause blocks asking again until it ends, never retries by itself, and keeps the key only while the outcome is open", async () => {
  const r = rig();
  const m = (await r.adapter.detail("t01")).messages[0];
  const source = { threadId: "t01", messageId: m.messageId, revision: m.revision };
  const c = r.composer({ now: () => r.clock.t });
  await ready(c, "reply", { threadId: "t01", messageId: "t01m1" });
  const posts = () => r.seen.filter(s => s.operation === "mailReplySuggestion");

  r.fx.controls.fail.set("mailReplySuggestion", { status: 429, body: { error: "rate_limited", retryAfterSeconds: 9 } });
  await c.suggest(source);
  assert.equal(posts().length, 1);
  assert.equal(c.state.suggestRetryAt, T0 + 9000, "the wait is the one Gmail named");
  const key = posts()[0].input.key;

  r.fx.controls.fail.delete("mailReplySuggestion");
  await c.suggest(source);
  r.clock.t += 8999;
  await c.suggest(source);
  await settle();
  assert.equal(posts().length, 1, "nothing goes out before the deadline, and nothing retries by itself");

  r.clock.t += 1;
  await c.suggest(source);
  assert.equal(posts().length, 2, "an explicit ask after the deadline is sent");
  assert.equal(posts()[1].input.key, key, "the same key, so a request that did land is not made twice");
  assert.equal(c.state.suggested, 1);
  assert.equal(c.state.suggestRetryAt, 0);
  assert.equal(r.fx.controls.asked.length, 1);

  const d = r.composer({ now: () => r.clock.t });
  await ready(d, "reply", { threadId: "t01", messageId: "t01m1" });
  r.fx.controls.fail.set("mailReplySuggestion", { status: 409, body: { error: "stale", message: "That message changed." }, once: true });
  await d.suggest(source);
  assert.equal(d.state.suggestRetryAt, 0, "a conflict has no wait");
  await d.suggest(source);
  const [conflict, again] = posts().slice(2);
  assert.notEqual(again.input.key, conflict.input.key, "after a definite failure a deliberate retry is a new request");

  const lost = r.composer({ now: () => r.clock.t });
  await ready(lost, "reply", { threadId: "t01", messageId: "t01m1" });
  const before = posts().length;
  const real = r.fx.transport;
  r.fx.transport = async (operation, input) => { if (operation === "mailReplySuggestion") throw new Error("socket closed"); return real(operation, input); };
  await lost.suggest(source);
  r.fx.transport = real;
  await lost.suggest(source);
  const [first, second] = posts().slice(before);
  assert.equal(second.input.key, first.input.key, "a lost answer is asked again with the same key");
});

test("reply suggestion: a failure, an old server and an empty answer each say so and leave the reply open to write by hand", async () => {
  const r = rig();
  const m = (await r.adapter.detail("t01")).messages[0];
  const source = { threadId: "t01", messageId: m.messageId, revision: m.revision };
  const run = async setup => { const c = r.composer(); await ready(c, "reply", { threadId: "t01", messageId: "t01m1" }); setup(); await c.suggest(source); return c; };

  const old = await run(() => { r.fx.controls.suggestions = false; });
  assert.match(old.state.suggestError, /can’t suggest a reply on this server yet/);
  assert.equal(old.state.suggesting, false);
  assert.equal(old.state.phase, "ready", "the reply is still open");
  old.edit({ text: "By hand." });
  assert.equal(old.state.fields.text, "By hand.");
  assert.equal(old.state.suggestError, "", "typing clears the line");
  assert.equal(r.seen.filter(s => s.operation === "mailSend").length, 0);

  const changed = await run(() => { r.fx.controls.suggestions = true; r.fx.controls.suggestText = null; });
  assert.ok(changed.state.suggested === 1, "a later reply asks again and is answered");
  const stale = r.composer();
  await ready(stale, "reply", { threadId: "t01", messageId: "t01m1" });
  await stale.suggest({ ...source, revision: "an-old-revision" });
  assert.match(stale.state.suggestError, /changed/);
  const throttled = await run(() => { r.fx.controls.fail.set("mailReplySuggestion", { status: 429, body: { error: "rate_limited", retryAfterSeconds: 9 } }); });
  assert.match(throttled.state.suggestError, /Gmail is limiting requests/);
  r.fx.controls.fail.delete("mailReplySuggestion");
  const empty = await run(() => { r.fx.controls.suggestText = "   "; });
  assert.match(empty.state.suggestError, /no suggestion/);
  assert.equal(empty.state.suggested, 0);
});

test("reply suggestion: a refusal for a message that is not whole is final, says so, offers no Try again and makes one request", async () => {
  const r = rig();
  const m = (await r.adapter.detail("t01")).messages[0];
  const source = { threadId: "t01", messageId: m.messageId, revision: m.revision };
  const posts = () => r.seen.filter(s => s.operation === "mailReplySuggestion");
  for (const refusal of [{ status: 422, body: { error: "invalid_content", retryable: false } }, { status: 503, body: { error: "incomplete_content" } }]) {
    const before = posts().length;
    const c = r.composer();
    await ready(c, "reply", { threadId: "t01", messageId: "t01m1" });
    r.fx.controls.fail.set("mailReplySuggestion", refusal);
    await c.suggest(source);
    assert.match(c.state.suggestError, /could not be read, so Jarvis can’t suggest a reply/);
    assert.equal(c.state.suggestFinal, true, "no Try again for an answer that repeats");
    assert.equal(c.state.suggestRetryAt, 0, "and no countdown");
    assert.equal(posts().length - before, 1);
    assert.equal(c.state.phase, "ready", "the reply, addressed by the service, stays open to write by hand");
    c.edit({ text: "By hand." });
    assert.deepEqual([c.state.suggestError, c.state.suggestFinal], ["", false]);
    r.fx.controls.fail.delete("mailReplySuggestion");
    await c.suggest(source);
    assert.notEqual(posts().at(-1).input.key, posts().at(-2).input.key, "the refusal is not an open outcome, so a later ask is a new request");
  }
});

test("reply on a message that is not whole: Windows sends the ids only, nothing is marked read and an explicit selection stays exact", async () => {
  const r = rig();
  r.fx.controls.gap.set("t02:1", { status: "unavailable", parts: [{ part: "text", reason: "incomplete" }] });
  r.fx.controls.gap.set("t02:2", { status: "partial", parts: [{ part: "html", reason: "invalid" }] });
  const detail = await r.adapter.detail("t02");
  const [, damaged, partial] = detail.messages;
  assert.deepEqual([bodyOf(damaged).kind, bodyOf(partial).kind], ["unavailable", "partial"]);
  for (const [mode, message] of [["reply", damaged], ["reply_all", partial]]) {
    const c = r.composer();
    await ready(c, mode, { threadId: "t02", messageId: message.messageId });
  }
  const created = r.seen.filter(s => s.operation === "mailDraftCreate").map(s => s.input);
  assert.equal(created.length, 2);
  for (const input of created) assert.deepEqual(Object.keys(input).filter(k => !["account", "key"].includes(k)).sort(), ["messageId", "mode", "threadId"], "no recipients and no quoted text from Windows");
  assert.equal(r.seen.filter(s => s.operation === "mailActions").length, 0, "reading or replying never toggles read");
  const pick = deriveSelection({ ready: true, assist: true, accountId: r.fx.accountId, writing: false, composerSelection: null, detail, active: partial.messageId });
  assert.deepEqual(pick, { accountId: r.fx.accountId, threadId: "t02", messageId: partial.messageId, revision: partial.revision }, "the selection names the message and its own revision, never a body");
});

test("unknown sender (contract 922cbb8b2, email empty): the conversation stays readable, the name is only text, and Reply goes to a valid Reply-To or opens empty for review", async () => {
  const f = await import("../src/mail/format.ts");
  const r = rig();
  const hostile = { email: "", unknown: true, name: "Anna <anna@example.test>" }, nameless = { email: "", unknown: true };
  r.fx.deliver("t01", { subject: "Re: Visit on Thursday", text: "From nobody we can verify.", from: hostile });
  r.fx.deliver("tu2", { subject: "No sender at all", text: "Hello.", from: nameless, replyTo: [{ email: "reply@example.test" }] });
  r.fx.deliver("tu3", { subject: "No sender and no Reply-To", text: "Hello.", from: nameless });

  const detail = await r.adapter.detail("t01");
  assert.equal(detail.messages.length, 2, "the verified sibling stays in the conversation");
  assert.equal(detail.messages[0].from.email, "anna@example.test");
  const unknown = detail.messages[1];
  assert.deepEqual(unknown.from, hostile, "the adapter passes an unknown sender through as it came");
  assert.equal(bodyOf(unknown).show, true);
  const list = (await r.adapter.threads({ folder: "inbox" })).items;
  assert.deepEqual(list.find(t => t.threadId === "tu3").from, nameless, "the list row carries it too");

  // What every surface draws. The name is text only: never the label, never an address, never the same as a verified sender.
  for (const s of [hostile, nameless, {}, { email: "" }, { unknown: true }, { unknown: true, name: "Anna" }]) assert.deepEqual([f.isKnown(s), f.senderName(s), f.senderInitials(s)], [false, "Unknown sender", "?"]);
  assert.equal(f.unknownName(hostile), "Anna <anna@example.test>");
  assert.equal(f.sameSender(hostile, { email: "anna@example.test" }), false, "a name that looks like an address is not that sender");
  assert.equal(f.sameSender(nameless, nameless), false);
  assert.match(f.senderFull(hostile), /^Unknown sender \(named .*no verified address\)$/);
  assert.deepEqual(f.saysSender([{ from: nameless }, { from: nameless }]), [true, true], "each unknown sender names itself");
  // The installed build (7a8974b00) reads from.email with the helpers nameOf, hasName, initials and sameAddress, which are the same here: an empty email no longer throws (the older no-email shape did).
  // It draws the header name, or nothing, where this build says "Unknown sender": a display difference only, never a crash and never a recipient (replies are derived by the service).
  assert.deepEqual([f.nameOf(nameless), f.initials(nameless), f.sameAddress(nameless.email, "a@example.test"), f.hasName(nameless)], ["", "?", false, false]);
  assert.equal(f.nameOf(hostile), "Anna <anna@example.test>", "an older build shows the name as text and still reads no address from it");
  assert.throws(() => f.nameOf({ unknown: true }), TypeError, "the older shape without email stays the one an installed build cannot take");

  // Reply: Windows sends ids only and infers nothing. A valid Reply-To is used; without one the draft is empty and says review.
  const withReplyTo = r.composer(), without = r.composer();
  const first = await ready(withReplyTo, "reply", { threadId: "tu2", messageId: (await r.adapter.detail("tu2")).messages[0].messageId });
  assert.deepEqual(first.to.map(a => a.email), ["reply@example.test"]);
  assert.equal(withReplyTo.state.recipientHint, false);
  const bare = await ready(without, "reply", { threadId: "tu3", messageId: (await r.adapter.detail("tu3")).messages[0].messageId });
  assert.deepEqual([bare.to, bare.cc, without.state.recipientHint], [[], [], true]);
  assert.deepEqual([without.review().blocked, without.review().warnings[0]], [true, "Choose recipients. Jarvis couldn’t verify the reply addresses."], "the review blocks Send until someone is addressed");
  const created = r.seen.filter(s => s.operation === "mailDraftCreate").map(s => s.input);
  for (const input of created) assert.deepEqual(Object.keys(input).filter(k => !["account", "key"].includes(k)).sort(), ["messageId", "mode", "threadId"]);
  assert.match(bare.text, /Unknown sender wrote:/);
  assert.equal(r.seen.filter(s => s.operation === "mailActions").length, 0, "no read toggle");

  // The person's own recipient survives saves and can be sent.
  without.edit({ to: [{ email: "friend@example.test" }] });
  await without.flush();
  assert.deepEqual(without.state.fields.to.map(a => a.email), ["friend@example.test"]);
  assert.equal(without.state.recipientHint, false, "the service withdraws the hint once someone is addressed");
  assert.equal(without.review().blocked, false);
  assert.equal(await without.startReview(), true, without.state.saveError || without.state.notice);
});

test("body gaps (contract 53b2ac0b2): a missing part is named, and a blank alternative is not a complete body", () => {
  assert.match(bodyOf({ text: "", contentGap: { status: "unavailable", parts: [{ part: "text", reason: "missing" }] } }).note, /plain-text part is missing/);
  assert.equal(bodyOf({ text: "", html: "", contentGap: { status: "alternative", parts: [{ part: "text", reason: "invalid" }] } }).kind, "unavailable");
  assert.equal(bodyOf({ text: "Hello", contentGap: { status: "alternative", parts: [{ part: "html", reason: "missing" }] } }).kind, "whole", "a real alternative still stands in");
});

test("damaged draft (422 incomplete_content, retryable:false): final on open, save and send; edits stay local, nothing is retried or opened blank", async () => {
  const r = rig();
  const refusal = { status: 422, body: { error: "incomplete_content", message: "incomplete content", retryable: false } };
  const count = operation => r.seen.filter(s => s.operation === operation).length;
  const first = r.composer();
  const draft = await ready(first, "compose", { to: [{ email: "friend@example.test" }], subject: "Visit" });
  first.edit({ text: "Original text" });
  await first.flush();

  // Open: a failed card that is final, no blank editor over the original, no second request.
  r.fx.controls.fail.set("mailDraftGet", refusal);
  const opened = r.composer();
  await opened.open(draft.draftId);
  assert.deepEqual([opened.state.phase, opened.state.final, opened.state.fields.text], ["failed", true, ""]);
  assert.match(opened.state.error, /Gmail/);
  assert.equal(count("mailDraftGet"), 1);
  r.fx.controls.fail.delete("mailDraftGet");

  // Save: the person's text is kept, shown as not saved, and neither typing nor flush asks again.
  const c = r.composer();
  await c.open(draft.draftId);
  c.edit({ text: "My latest words" });
  r.fx.controls.fail.set("mailDraftPatch", refusal);
  await c.flush();
  const saves = count("mailDraftPatch");
  assert.deepEqual([c.state.final, c.state.saveError, c.state.fields.text, c.hasUnsaved()], [true, draftUnreadable.save, "My latest words", true]);
  assert.equal(c.state.outcomeUnknown, undefined, "a refusal is not an uncertain outcome");
  c.edit({ text: "My latest words, and more" });
  await c.flush();
  assert.equal(count("mailDraftPatch"), saves, "no automatic retry, no manual one");
  assert.deepEqual([c.state.saveError, c.state.fields.text], [draftUnreadable.save, "My latest words, and more"]);
  assert.equal(await c.startReview(), false);
  assert.equal(await c.send(), null);
  assert.equal(count("mailSend"), 0);

  // Send: its own message, apart from "not sent" and "could not confirm".
  r.fx.controls.fail.delete("mailDraftPatch");
  const d = r.composer();
  await d.open(draft.draftId);
  assert.equal(await d.startReview(), true, d.state.saveError);
  r.fx.controls.fail.set("mailSend", refusal);
  assert.equal(await d.send(), null);
  assert.deepEqual([d.state.final, d.state.reviewing, d.state.sending, d.state.saveError, count("mailSend")], [true, null, false, draftUnreadable.send, 1]);
  assert.equal(await d.startReview(), false);
});

test("draft HTML: a plain edit never sends the old HTML, a rich edit sends matching HTML, and reopening shows what the service kept", async () => {
  const r = rig();
  const patches = () => r.seen.filter(s => s.operation === "mailDraftPatch").map(s => s.input);
  const c = r.composer();
  const draft = await ready(c, "compose", { to: [{ email: "friend@example.test" }], subject: "Visit" });
  const reopen = async () => { const x = r.composer(); await x.open(draft.draftId); return x; };

  c.edit({ html: "<p>Hello <b>there</b></p>" });
  await c.flush();
  assert.deepEqual([patches().at(-1).html, patches().at(-1).text], ["<p>Hello <b>there</b></p>", "Hello there"], "rich edit: the HTML and the text it reads as");
  let again = await reopen();
  assert.deepEqual([again.state.fields.html, again.state.fields.text], ["<p>Hello <b>there</b></p>", "Hello there"]);

  again.edit({ text: "Plain change" });
  await again.flush();
  assert.equal("html" in patches().at(-1), false, "the stale HTML is not sent");
  assert.equal(again.state.fields.html == null, true, "and it is not kept here either");
  again = await reopen();
  assert.deepEqual([again.state.fields.html ?? null, again.state.fields.text], [null, "Plain change"], "the recipient would read the plain text, not the old formatting");

  // A rich edit still waiting when the person types plain text must not leave its HTML in the next save.
  again.edit({ html: "<p>Back to <i>rich</i></p>" });
  again.edit({ text: "Typed plain" });
  await again.flush();
  assert.equal("html" in patches().at(-1), false);
  assert.equal((await r.adapter.getDraft(draft.draftId)).text, "Typed plain");

  // Emptying the rich editor empties the text too, rather than leaving the old words behind.
  again.edit({ html: "<p>Some <b>words</b></p>" });
  await again.flush();
  again.edit({ html: "" });
  await again.flush();
  assert.equal(patches().at(-1).text, "");
  assert.equal((await r.adapter.getDraft(draft.draftId)).text, "");
});

test("reply suggestion: a window that moved on before the answer drops it, and a second ask while one is out makes no second request", async () => {
  const r = rig();
  const c = r.composer();
  await ready(c, "reply", { threadId: "t01", messageId: "t01m1" });
  const m = (await r.adapter.detail("t01")).messages[0];
  r.fx.controls.latency = 5;
  const source = { threadId: "t01", messageId: m.messageId, revision: m.revision };
  const first = c.suggest(source), second = c.suggest(source);
  await Promise.all([first, second]);
  assert.equal(r.fx.controls.asked.length, 1, "one request");
  const d = r.composer();
  await ready(d, "reply", { threadId: "t01", messageId: "t01m1" });
  const pending = d.suggest(source);
  d.dispose();
  await pending;
  assert.equal(d.state.suggested, 0, "a closed reply is not written into");
});
