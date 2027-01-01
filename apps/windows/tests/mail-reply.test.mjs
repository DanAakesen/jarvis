import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { act, createElement, Fragment } from "react";
import { createServer } from "vite";
import { createFixture } from "../src/mail/fixture.ts";
import { mailboxStore } from "../electron/mailbox-blobs.mjs";

// jsdom belongs to the repository's web workspace. A Windows-only checkout can
// run this test with NODE_PATH pointing at the existing root node_modules.
const require = createRequire(new URL("../../web/package.json", import.meta.url));
let dom;
try { dom = require.resolve("jsdom"); } catch { /* Windows-only checkout */ }
const options = { skip: !dom && "requires the repository's web workspace dependencies" };

/** The rendered Mail page over the synthetic service, in jsdom. `run` gets the page and what reached the service. */
async function withMailPage(run) {
  const { JSDOM } = require(dom);
  const { window } = new JSDOM("<div id='root'></div>", { url: "https://example.test", pretendToBeVisual: true });
  const { document } = window;
  const globals = { window, document, IS_REACT_ACT_ENVIRONMENT: true };
  window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  window.ResizeObserver = class { observe() {} disconnect() {} };
  // jsdom lays nothing out, so no message is ever reported on screen (the rendered check covers formatted views).
  window.IntersectionObserver = class { observe() {} disconnect() {} };
  window.HTMLElement.prototype.scrollTo = window.HTMLElement.prototype.scrollIntoView = () => {};
  for (const name of ["DOMParser", "NodeFilter", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "Element", "Node", "ResizeObserver", "IntersectionObserver", "getComputedStyle", "getSelection", "requestAnimationFrame", "cancelAnimationFrame", "localStorage", "matchMedia"])
    globals[name] = window[name];
  const saved = Object.getOwnPropertyDescriptors(globalThis);
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true });
  const { createRoot } = await import("react-dom/client");
  const vite = await createServer({
    configFile: false, envDir: false, logLevel: "silent", root: fileURLToPath(new URL("..", import.meta.url)),
    cacheDir: join(tmpdir(), "jarvis-mail-reply-test"), server: { middlewareMode: true, watch: null, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  let root = createRoot(document.querySelector("#root"));
  try {
    const fx = createFixture();
    const { MailView } = await vite.ssrLoadModule("/src/mail/MailView.tsx");
    const assist = await vite.ssrLoadModule("/src/mail/assist.ts");
    const { useNotifications, Feedback } = await vite.ssrLoadModule("/src/design/Feedback.tsx");
    // The app's own notices, drawn as the app draws them.
    const library = { tasks: { items: [], edits: new Set() }, saving: false, toggleTask() {} }, feed = { pending: [], deciding: null, decide() {} };
    const Notices = () => { const alerts = useNotifications("owner"); page.notices = alerts.popups; return createElement(Feedback, { library, alerts, feed }); };
    const page = {
      window, document, fx, assist, notices: [],
      mount: async () => act(async () => root.render(createElement(Fragment, null, createElement(MailView, { account: "owner" }), createElement(Notices)))),
      /** Leaves Mail for another page. */
      unmount: async () => { await act(async () => root.unmount()); root = createRoot(document.querySelector("#root")); },
      /** Leaves Mail and comes back, as a restored view does. */
      remount: async () => { await page.unmount(); await page.mount(); },
      /** Lets the page's reads and their short click pauses finish. */
      settle: async () => { for (let i = 0; i < 6; i++) await act(async () => new Promise(resolve => setTimeout(resolve, 100))); },
      load: path => vite.ssrLoadModule(path),
    };
    await run(page);
  } finally {
    await act(async () => root.unmount());
    (await vite.ssrLoadModule("/src/mail/runtime.ts")).resetMailRuntime(null);
    await vite.close();
    window.close();
    for (const name of Object.keys(globals)) {
      if (saved[name]) Object.defineProperty(globalThis, name, saved[name]);
      else delete globalThis[name];
    }
  }
}

test("Dan's own opening marks an unread conversation read once; a restored view, a saved draft and the list never do", options, () => withMailPage(async page => {
  const { window, document, fx } = page;
  const sent = [];
  window.jarvisWindow = { mail: async (operation, input) => {
    if (operation === "mailActions") sent.push(input.action + " " + input.items.map(i => i.threadId).join());
    return fx.transport(operation, input);
  } };
  await page.mount();
  await page.settle();
  assert.deepEqual(sent, [], "loading the list opens and marks nothing");
  const row = id => document.querySelector("#mail-row-" + id);
  const press = async (id, selector = ".jv-mail-main") => { await act(async () => row(id).querySelector(selector).click()); await page.settle(); };
  const unread = id => row(id).classList.contains("is-unread");

  await press("t03");
  assert.deepEqual(sent.splice(0), ["read t03"], "a row click");
  assert.equal(unread("t03"), false);
  await press("t03");
  assert.deepEqual(sent, [], "closing it sends nothing");
  await press("t03");
  assert.deepEqual(sent, [], "a read conversation is not marked again");
  await press("t03", "[aria-label='Mark as unread']");
  assert.deepEqual(sent.splice(0), ["unread t03"]);
  await act(async () => window.dispatchEvent(new window.Event("focus")));
  await page.settle();
  assert.deepEqual(sent, [], "a refresh does not undo Mark as unread on the open conversation");
  assert.equal(unread("t03"), true);
  await press("t03", ".jv-mail-plus");
  await press("t03", ".jv-mail-plus");
  assert.deepEqual(sent.splice(0), ["read t03"], "opening it again on purpose");

  await act(async () => row("t02").querySelector(".jv-mail-main").focus());
  await act(async () => row("t02").querySelector(".jv-mail-main").dispatchEvent(new window.KeyboardEvent("keydown", { key: "o", bubbles: true })));
  await page.settle();
  assert.deepEqual(sent.splice(0), ["read t02"], "the o key");

  // Home points at a conversation.
  const [home] = fx.state.threads.values().filter(t => t.unread && !["t02", "t03"].includes(t.threadId) && row(t.threadId));
  await act(async () => page.assist.openMailWith({ thread: { threadId: home.threadId } }));
  await page.settle();
  assert.deepEqual(sent.splice(0), ["read " + home.threadId], "a Home link");

  await page.remount();
  await page.settle();
  assert.deepEqual(sent, [], "coming back to Mail marks nothing");

  // A saved reply shows its original beside it: that is writing, not opening new mail.
  const original = fx.deliver("drafted", { subject: "Draft me", text: "Hello." }).messages[0];
  const draft = await fx.transport("mailDraftCreate", { account: fx.accountId, mode: "reply", threadId: "drafted", messageId: original.messageId, key: "00000000-0000-4000-8000-000000000001" });
  assert.equal(draft.status, 201);
  await act(async () => [...document.querySelectorAll("button")].find(el => ["Folders", "Show folders"].includes(el.getAttribute("aria-label"))).click());
  await act(async () => [...document.querySelectorAll(".jv-mail-side button")].find(el => el.textContent.startsWith("Drafts")).click());
  await page.settle();
  const draftRow = [...document.querySelectorAll(".jv-mail-row")].find(el => el.textContent.includes("Draft me"));
  await act(async () => draftRow.querySelector(".jv-mail-main").click());
  await page.settle();
  assert.ok(document.querySelector(".jv-mail-editor"), "the draft opened in the editor");
  assert.deepEqual(sent, [], "nothing marked by opening a saved draft");
  assert.equal(fx.thread("drafted").unread, true);
}));

// The app's own saved copy, over the owner service's encrypted store with a reversible fake seal.
function savedCopy(dir) {
  const session = { ownerKey: "owner-1", token: "t1" };
  const files = mailboxStore(dir, { isEncryptionAvailable: () => true, encryptString: s => Buffer.from("sealed:" + s), decryptString: b => b.toString().slice(7) }, () => session);
  return (op, i = {}) => op === "begin" ? files.begin() : op === "write" ? files.write(i.lease, i.account, i.name, i.data) : op === "list" ? files.list(i.lease, i.account, i.prefix) : op === "purge" ? files.purge(i.lease, i.account) : files[op](i.lease, i.account, i.name);
}

test("a draft discarded in the provider app leaves Drafts when clicked, and the one left opens by its own id", options, async () => {
  for (const sync of [true, false]) await withMailPage(async page => {
    const { window, document, fx } = page;
    fx.controls.sync = sync;
    fx.providerDraft("s:1234567890123456789", "t08", { subject: "Re: Contract draft", text: "A reply in progress" });
    fx.providerDraft("s:-1234567890123456789", "t-own", { subject: "Own note", text: "A new message" });
    const dir = await mkdtemp(join(tmpdir(), "jarvis-mail-page-"));
    window.jarvisWindow = { mail: fx.transport, mailbox: savedCopy(dir) };
    const button = (scope, label) => [...document.querySelectorAll(scope + " button")].find(b => b.textContent.trim().startsWith(label));
    const click = async element => { await act(async () => element.click()); await page.settle(); };
    const open = id => click(document.querySelector("#mail-row-" + id + " .jv-mail-main"));
    try {
      await page.mount(); await page.settle();
      if (!document.querySelector(".jv-mail-side")) await click(document.querySelector("[aria-label='Folders'], [aria-label='Show folders']"));
      await click(button(".jv-mail-side", "Drafts"));
      assert.ok(document.querySelector("#mail-row-t08") && document.querySelector("#mail-row-t-own"), "both drafts are listed");
      // Gone on the provider's side, and no change has said so yet.
      fx.providerDiscard("s:-1234567890123456789"); fx.state.log.pop();
      await open("t-own");
      assert.ok(page.notices.some(n => JSON.stringify(n).includes("sent or removed")), "says it is gone");
      assert.equal(!!document.querySelector("#mail-row-t-own"), false, "and the list no longer shows it");
      assert.ok(document.querySelector("#mail-row-t08"), "the other draft stays");
      await open("t08");
      assert.equal(document.querySelector(".jv-mail-editor")?.textContent, "A reply in progress");
      await (await page.load("/src/mail/runtime.ts")).mailRuntime().durable.release();
    } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
  });
});

test("a reply discarded elsewhere keeps what was typed through leaving Mail, and becomes a new draft on request", options, () => withMailPage(async page => {
  const { window, document, fx } = page;
  const dir = await mkdtemp(join(tmpdir(), "jarvis-mail-page-"));
  window.jarvisWindow = { mail: fx.transport, mailbox: savedCopy(dir) };
  const button = label => [...document.querySelectorAll("button")].find(b => b.textContent.trim() === label);
  const click = async element => { await act(async () => element.click()); await page.settle(); };
  const editor = () => document.querySelector(".jv-mail-editor");
  try {
    await page.mount(); await page.settle();
    await click(document.querySelector("#mail-row-t03 .jv-mail-main"));
    await click(button("Reply"));
    const [id] = fx.state.drafts.keys();
    fx.state.drafts.delete(id);
    await act(async () => { editor().textContent = "My own words"; editor().dispatchEvent(new window.Event("input", { bubbles: true })); });
    // Leaving Mail for another page: the save fails, and the text is not thrown away.
    await page.unmount();
    await page.settle();
    await page.mount(); await page.settle();
    assert.equal(editor()?.textContent, "My own words", "back in Mail with what was typed");
    assert.match(document.querySelector(".jv-mail-alt")?.textContent ?? "", /removed in another app/);
    assert.equal(fx.state.drafts.size, 0, "nothing created by itself");
    await click(button("Save as new draft"));
    assert.deepEqual([...fx.state.drafts.values()].map(d => d.text), ["My own words"]);
    assert.equal(!!document.querySelector(".jv-mail-alt"), false);
    await (await page.load("/src/mail/runtime.ts")).mailRuntime().durable.release();
  } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
}));

test("leaving Mail while a save is still out keeps the warning and brings the editor back", options, () => withMailPage(async page => {
  const { window, document, fx } = page;
  let release, waiting = false;
  const slow = new Promise(done => { release = done; });
  window.jarvisWindow = { mail: async (operation, input) => {
    if (operation === "mailDraftPatch") { waiting = true; await slow; }
    return fx.transport(operation, input);
  } };
  const button = label => [...document.querySelectorAll("button")].find(b => b.textContent.trim() === label);
  const click = async element => { await act(async () => element.click()); await page.settle(); };
  const editor = () => document.querySelector(".jv-mail-editor");
  const asks = () => { const event = new window.Event("beforeunload", { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented; };
  await page.mount(); await page.settle();
  await click(document.querySelector("#mail-row-t03 .jv-mail-main"));
  await click(button("Reply"));
  await act(async () => { editor().textContent = "Still typing"; editor().dispatchEvent(new window.Event("input", { bubbles: true })); });
  await page.unmount();
  await page.settle();
  assert.ok(waiting, "the save is out");
  assert.ok(asks(), "Jarvis still asks before closing");
  await page.mount(); await page.settle();
  assert.equal(editor()?.textContent, "Still typing", "back before the answer");
  await act(async () => release());
  await page.settle();
  assert.deepEqual([...fx.state.drafts.values()].map(d => d.text), ["Still typing"]);
  assert.equal(editor()?.textContent, "Still typing");
  assert.equal(asks(), false);
}));

test("a standalone draft found missing on its second read is said once, leaves Drafts and keeps the other pointers", options, async () => {
  for (const sync of [true, false]) await withMailPage(async page => {
    const { window, document, fx } = page;
    fx.controls.sync = sync;
    fx.providerDraft("s:-1111111111111111111", "t-a", { subject: "Draft A", text: "First" });
    fx.providerDraft("s:-2222222222222222222", "t-b", { subject: "Draft B", text: "Second" });
    fx.providerDraft("s:-3333333333333333333", "t-c", { subject: "Draft C", text: "Third" });
    const dir = await mkdtemp(join(tmpdir(), "jarvis-mail-page-"));
    let reads = 0, second = null;
    window.jarvisWindow = { mail: async (operation, input) => operation === "mailDraftGet" && ++reads === 2 && second ? second(input) : fx.transport(operation, input), mailbox: savedCopy(dir) };
    const pointers = "jarvis.windows.mail.replies.acct-a";
    window.localStorage.setItem(pointers, JSON.stringify({ "s:-1111111111111111111": { threadId: "t-a", mode: "compose" }, "s:-3333333333333333333": { threadId: "t-c", mode: "compose" } }));
    const button = (scope, label) => [...document.querySelectorAll(scope + " button")].find(b => b.textContent.trim().startsWith(label));
    const click = async element => { await act(async () => element.click()); await page.settle(); };
    const open = async id => { reads = 0; await click(document.querySelector("#mail-row-" + id + " .jv-mail-main")); };
    const announced = new Set();
    const told = () => { for (const n of page.notices) if (/sent or removed/.test(n.message)) announced.add(n.id); return announced.size; };
    // What is on screen now.
    const stack = () => [...document.querySelectorAll(".jv-feedback-stack .jv-feedback")].map(el => el.textContent);
    const lost = () => ({ status: 404, body: { error: "not_found" } });
    const gone = id => input => { fx.providerDiscard(id); return fx.transport("mailDraftGet", input); };
    const closed = (id, times) => {
      assert.equal(told(), times, "said once");
      assert.equal(!!document.querySelector(".jv-mail-write"), false, "nothing left to write in");
      assert.doesNotMatch(document.body.textContent, /still saved/);
      assert.equal(!!document.querySelector("#mail-row-" + id), false, "and Drafts no longer lists it");
    };
    try {
      await page.mount(); await page.settle();
      if (!document.querySelector(".jv-mail-side")) await click(document.querySelector("[aria-label='Folders'], [aria-label='Show folders']"));
      await click(button(".jv-mail-side", "Drafts"));
      second = gone("s:-1111111111111111111");
      await open("t-a");
      closed("t-a", 1);
      assert.deepEqual(Object.keys(JSON.parse(window.localStorage.getItem(pointers) ?? "{}")), ["s:-3333333333333333333"], "only its pointer");
      // A 404 that says nothing about the draft leaves it, with Retry.
      const { notify } = await page.load("/src/design/Feedback.tsx");
      await act(async () => notify("Something else happened."));
      second = lost;
      await open("t-b");
      assert.match(document.querySelector(".jv-mail-write").textContent, /could not be opened\. It is still saved/);
      assert.match(stack().join(" "), /still saved/);
      await click(button(".jv-mail-write", "Retry"));
      assert.equal(document.querySelector(".jv-mail-editor")?.textContent, "Second", "and Retry opens it");
      assert.doesNotMatch(stack().join(" "), /still saved/, "the earlier failure is taken down");
      await click(button(".jv-mail-write", "Close"));
      await open("t-b");
      assert.match(stack().join(" "), /still saved/);
      second = null;
      fx.providerDiscard("s:-2222222222222222222");
      await click(button(".jv-mail-write", "Retry"));
      closed("t-b", 2);
      assert.doesNotMatch(stack().join(" "), /still saved/, "only the final outcome for this draft is on screen");
      assert.equal(stack().filter(text => /sent or removed/.test(text)).length, 2, "one for each discarded draft");
      assert.ok(stack().some(text => text.includes("Something else happened.")), "an unrelated notice stays");
      await (await page.load("/src/mail/runtime.ts")).mailRuntime().durable.release();
    } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
  });
});

test("Resume says a draft is gone only when the provider says it is missing", options, () => withMailPage(async page => {
  const { window, document, fx } = page;
  let failure = null, at = 0, reads = 0;
  window.jarvisWindow = { mail: async (operation, input) => operation === "mailDraftGet" && failure && ++reads === at ? failure : fx.transport(operation, input) };
  const button = label => [...document.querySelectorAll("button")].find(b => b.textContent.trim().startsWith(label));
  const click = async element => { await act(async () => element.click()); await page.settle(); };
  const editor = () => document.querySelector(".jv-mail-editor");
  const said = () => page.notices.map(n => n.message).join(" | ");
  await page.mount(); await page.settle();
  await click(document.querySelector("#mail-row-t03 .jv-mail-main"));
  await click(button("Reply"));
  await act(async () => { editor().textContent = "Kept words"; editor().dispatchEvent(new window.Event("input", { bubbles: true })); });
  await click(button("Close"));
  const lost = { status: 404, body: { error: "not_found" } }, down = { status: 503, body: { error: "unavailable" } };
  for (const [which, reply] of [[1, lost], [2, lost], [2, down]]) {
    failure = reply; at = which; reads = 0;
    await click(button("Resume reply"));
    assert.equal(reads >= which, true, "read " + which + " was asked");
    assert.doesNotMatch(said(), /sent or removed|no longer there/, "read " + which + " " + reply.status);
    assert.match(said(), /could not be opened|unavailable/i);
    assert.equal(!!editor(), false);
  }
  failure = null;
  await click(button("Resume reply"));
  assert.equal(editor()?.textContent, "Kept words", "the draft was there all along");
  await click(button("Close"));
  fx.state.drafts.clear();
  await click(button("Resume reply"));
  assert.match(said(), /sent or removed/);
  assert.equal(!!button("Resume reply"), false);
}));

test("the rich editor saves links, headings and cells apart and formatting joined", options, () => withMailPage(async page => {
  const { window, document, fx } = page;
  const sent = [];
  window.jarvisWindow = { mail: async (operation, input) => { if (operation === "mailDraftPatch") sent.push(input); return fx.transport(operation, input); } };
  const button = label => [...document.querySelectorAll("button")].find(b => b.textContent.trim().startsWith(label));
  const click = async element => { await act(async () => element.click()); await page.settle(); };
  await page.mount(); await page.settle();
  await click(button("Compose"));
  const url = "https://example.test/A2";
  await act(async () => {
    const editor = document.querySelector(".jv-mail-editor");
    editor.innerHTML = '<div><a href="' + url + '">' + url + "</a></div>Jar<b>vis</b><p>Order 1</p>" + url + "<h2>Order 2</h2>" +
      "<table><tbody><tr><td>" + url + "</td><td>Order 3</td></tr></tbody></table><div>Read the <a href=\"https://example.test/a-b\">quote</a>.</div>";
    editor.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await click(button("Close"));
  const patch = sent.at(-1);
  assert.equal(patch.text, [url, "Jarvis", "Order 1", url, "Order 2", url, "Order 3", "Read the quote (https://example.test/a-b)."].join("\n"));
  assert.match(patch.html, /<td>https:\/\/example\.test\/A2<\/td><td>Order 3<\/td>/);
  assert.match(patch.html, /<div>Read the quote \(https:\/\/example\.test\/a-b\)\.<\/div>/);
}));

test("an unread message beside Dan's read reply stays unread through Inbox, Sent, Inbox, the background copy and a restart", options, async () => {
  for (const sync of [true, false]) await withMailPage(async page => {
    const { window, document, fx } = page;
    for (const t of fx.state.threads.values()) { for (const m of t.messages) m.labelIds = m.labelIds.filter(l => l !== "UNREAD"); t.unread = false; }
    const thread = fx.thread("t08");
    thread.messages[0].labelIds = ["INBOX", "UNREAD"]; thread.messages[1].labelIds = ["SENT"]; thread.labelIds.add("SENT"); thread.unread = true;
    fx.controls.sync = sync;
    const dir = await mkdtemp(join(tmpdir(), "jarvis-mail-page-"));
    window.jarvisWindow = { mail: fx.transport, mailbox: savedCopy(dir) };
    const button = (scope, label) => [...document.querySelectorAll(scope + " button")].find(b => b.textContent.trim().startsWith(label));
    const click = async element => { await act(async () => element.click()); await page.settle(); };
    // A narrow page keeps the folders behind a button.
    const folder = async name => { if (!document.querySelector(".jv-mail-side")) await click(document.querySelector("[aria-label='Folders'], [aria-label='Show folders']")); await click(button(".jv-mail-side", name)); };
    const row = () => document.querySelector("#mail-row-t08");
    const inbox = what => {
      assert.ok(row()?.classList.contains("is-unread"), "unread " + what);
      assert.ok(row().querySelector("[aria-label='Mark as read']"), "offers Mark read " + what);
      assert.equal(document.querySelector(".jv-mail-unread")?.textContent, "1 unread", what);
    };
    const durable = async () => (await page.load("/src/mail/runtime.ts")).mailRuntime().durable;
    // Past the 20 s the page reuses a list it just showed, so coming back reads the saved copy.
    const later = async () => (await page.load("/src/mail/runtime.ts")).mailRuntime().cache.clear();
    const sent = async what => { await folder("Sent"); assert.ok(row() && !row().classList.contains("is-unread"), "Sent is read " + what); await later(); };
    try {
      await page.mount(); await page.settle();
      inbox("at first");
      assert.ok(await (await durable()).peek("acct-a"), "the page reads through the saved copy");
      await sent("at first");
      await folder("Inbox");
      inbox("after Sent");
      const copy = await durable();
      for (let i = 0; i < 40 && (await copy.step("acct-a")).more; i++);
      await sent("after the background copy");
      await folder("Inbox");
      inbox("after the background copy");
      await click(button(".jv-mail-page", "Unread"));
      inbox("under Unread");
      await sent("before a restart");
      await copy.release();
      (await page.load("/src/mail/runtime.ts")).resetMailRuntime(null);
      await page.remount(); await page.settle();
      await folder("Inbox");
      inbox("after a restart");
      assert.equal(fx.thread("t08").messages[0].labelIds.includes("UNREAD"), true, "browsing marked nothing");
      await (await durable()).release();
    } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
  });
});

test("the page offers Undo only when the service proved what the action changed", options, () => withMailPage(async page => {
  const { window, document, fx } = page;
  window.jarvisWindow = { mail: (operation, input) => fx.transport(operation, input) };
  await page.mount();
  await page.settle();
  const trash = async id => { await act(async () => document.querySelector("#mail-row-" + id + " [aria-label='Move to Trash']").click()); await page.settle(); };
  const offered = () => page.notices.filter(notice => notice.undo);

  await trash("t04");
  assert.ok(fx.thread("t04").labelIds.has("TRASH"));
  assert.deepEqual(offered(), [], "applied without a revision: nothing to undo with");

  fx.controls.revisionOnApplied = true;
  await trash("t07");
  assert.deepEqual(offered().map(notice => notice.message), ["Moved to Trash"]);
  await act(async () => offered()[0].undo());
  await page.settle();
  assert.equal(fx.thread("t07").labelIds.has("TRASH"), false);
  assert.ok(fx.thread("t04").labelIds.has("TRASH"), "only the proven action is reversed");
}));

test("the rendered Reply with Jarvis button keeps one create through a double press and a lost acknowledgement", options, () => withMailPage(async page => {
  const { window, document, fx } = page;
    const source = fx.deliver("original", { subject: "Invitation", text: "Thursday?", replyTo: [{ email: "desk@example.test" }] }).messages[0];
    const creates = [];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    window.jarvisWindow = { mail: async (operation, input) => {
      if (operation === "mailDraftCreate") {
        creates.push(input);
        if (creates.length === 1) {
          await fx.transport(operation, input);
          await gate;
          throw new Error("The server could not confirm the change.");
        }
      }
      return fx.transport(operation, input);
    } };
    const button = name => [...document.querySelectorAll("button")].find(el => el.textContent.trim() === name);
    const press = () => button("Reply with Jarvis").click();
    const delivered = source.revision;
    await page.mount();
    await act(async () => document.querySelector("#mail-row-original .jv-mail-main").click());
    await act(async () => { press(); press(); });
    await page.settle();
    assert.equal(creates.length, 1, "two presses before the editor renders share one create");
    await act(async () => press());
    assert.equal(creates.length, 1, "a pending create is still the same reply");
    const [id] = fx.state.drafts.keys();
    fx.touchDraft(id, { text: "My words" });
    await act(async () => release());
    await act(async () => press());
    assert.equal(creates.length, 2);
    assert.deepEqual(creates[1], creates[0]);
    assert.equal(fx.state.drafts.size, 1);
    assert.equal(document.querySelector(".jv-mail-editor").textContent, "My words");
    assert.notEqual(source.revision, delivered, "opening marked it read, which moved the message revision");
    assert.deepEqual(fx.controls.asked.map(a => [a.messageId, a.expectedRevision]), [[source.messageId, source.revision]], "Jarvis was asked about the message as it is now");
    const editor = document.querySelector(".jv-mail-editor");
    await act(async () => {
      editor.textContent = "My final edit";
      editor.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await act(async () => press());
    assert.equal(creates.length, 2, "asking again while editing uses the recovered composer");
    assert.equal(editor.textContent, "My final edit");
    await act(async () => button("Review and send").click());
    assert.equal(document.querySelector(".jv-mail-reviewbody").textContent, "My final edit");
    assert.match(document.querySelector(".jv-mail-review").textContent, /desk@example\.test/);
    assert.equal(fx.state.drafts.get(id).text, "My final edit");
    assert.equal(fx.sends().length, 0);
}));
