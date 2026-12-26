import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, createElement } from "react";
import { createServer } from "vite";
import { createFixture } from "../src/mail/fixture.ts";

// jsdom belongs to the repository's web workspace. A Windows-only checkout can
// run this test with NODE_PATH pointing at the existing root node_modules.
const require = createRequire(new URL("../../web/package.json", import.meta.url));
let dom;
try { dom = require.resolve("jsdom"); } catch { /* Windows-only checkout */ }
test("the rendered Reply with Jarvis button keeps one create through a double press and a lost acknowledgement", {
  skip: !dom && "requires the repository's web workspace dependencies",
}, async () => {
  const { JSDOM } = require(dom);
  const { window } = new JSDOM("<div id='root'></div>", { url: "https://example.test", pretendToBeVisual: true });
  const { document } = window;
  const globals = { window, document, IS_REACT_ACT_ENVIRONMENT: true };
  window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  window.ResizeObserver = class { observe() {} disconnect() {} };
  window.HTMLElement.prototype.scrollTo = window.HTMLElement.prototype.scrollIntoView = () => {};
  for (const name of ["DOMParser", "NodeFilter", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "Element", "Node", "ResizeObserver", "getComputedStyle", "getSelection", "requestAnimationFrame", "cancelAnimationFrame", "localStorage", "matchMedia"])
    globals[name] = window[name];
  const saved = Object.getOwnPropertyDescriptors(globalThis);
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.querySelector("#root"));
  const vite = await createServer({
    configFile: false, envDir: false, logLevel: "silent", root: fileURLToPath(new URL("..", import.meta.url)),
    cacheDir: join(tmpdir(), "jarvis-mail-reply-test"), server: { middlewareMode: true, watch: null, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const fx = createFixture();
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
    const { MailView } = await vite.ssrLoadModule("/src/mail/MailView.tsx");
    const button = name => [...document.querySelectorAll("button")].find(el => el.textContent.trim() === name);
    const press = () => button("Reply with Jarvis").click();
    await act(async () => root.render(createElement(MailView, { account: "owner" })));
    await act(async () => document.querySelector("#mail-row-original .jv-mail-main").click());
    await act(async () => { press(); press(); });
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
    assert.deepEqual(fx.controls.asked.map(a => [a.messageId, a.expectedRevision]), [[source.messageId, source.revision]]);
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
  } finally {
    await act(async () => root.unmount());
    await vite.close();
    window.close();
    for (const name of Object.keys(globals)) {
      if (saved[name]) Object.defineProperty(globalThis, name, saved[name]);
      else delete globalThis[name];
    }
  }
});
