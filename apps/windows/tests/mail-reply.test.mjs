import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, createElement, Fragment } from "react";
import { createServer } from "vite";
import { createFixture } from "../src/mail/fixture.ts";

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
    const { useNotifications } = await vite.ssrLoadModule("/src/design/Feedback.tsx");
    // The app's own notices, recorded without drawing them.
    const Notices = () => { page.notices = useNotifications("owner").popups; return null; };
    const page = {
      window, document, fx, assist, notices: [],
      mount: async () => act(async () => root.render(createElement(Fragment, null, createElement(MailView, { account: "owner" }), createElement(Notices)))),
      /** Leaves Mail and comes back, as a restored view does. */
      remount: async () => { await act(async () => root.unmount()); root = createRoot(document.querySelector("#root")); await page.mount(); },
      /** Lets the page's reads and their short click pauses finish. */
      settle: async () => { for (let i = 0; i < 6; i++) await act(async () => new Promise(resolve => setTimeout(resolve, 100))); },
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
