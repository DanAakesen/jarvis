import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { createChatTransport } from "../electron/chat-transport.mjs";
import { createFixture } from "../src/mail/fixture.ts";
import { createAdapter } from "../src/mail/adapter.ts";
import { createComposer } from "../src/mail/compose.ts";

// jsdom belongs to the repository's web workspace; a Windows-only checkout can point NODE_PATH at it.
const require = createRequire(new URL("../../web/package.json", import.meta.url));
let dom;
try { dom = require.resolve("jsdom"); } catch { /* Windows-only checkout */ }

/** The real Chat hook, without the views and voice it does not need here. */
const chatVite = () => createServer({
  configFile: false, envDir: false, logLevel: "silent", root: fileURLToPath(new URL("..", import.meta.url)),
  cacheDir: join(tmpdir(), "jarvis-mail-chat-test"), server: { middlewareMode: true, watch: null, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true, include: [] },
  plugins: [{ name: "omit-unrelated-views", enforce: "pre",
    resolveId: id => ["../library/useLibrary", "./ToolActivity", "./useDesktopVoice", "./useLiveTrialVoice"].includes(id) ? "\0views" : null,
    load: id => id === "\0views" ? `export const localDate=()=>'', mergeActivity=()=>[], useLiveTrialVoice=(o,c,realtime)=>({...realtime,sendText:(id,text,look,mail)=>realtime.sendText(id,text,mail)}),
      useDesktopVoice=()=>({sendText:async (...args)=>{window.voice.push(args);return {status:'rejected',reason:'busy'};}});` : null }],
});

test("Mail assist stays a distinct turn through Chat submission even if the selection moves", async () => {
  const vite = await chatVite();
  const old = globalThis.window;
  try {
    const calls = [], steers = [];
    let release, posted;
    const gate = new Promise(resolve => { release = resolve; });
    const ready = new Promise(resolve => { posted = resolve; });
    const transport = createChatTransport(async (method, path, body) => {
      if (path === "/conversation/sessions") { await gate; return Response.json({ id: "14" }); }
      calls.push(body);
      posted();
      return new Response('event: user\ndata: {"id":"81"}\n\nevent: done\ndata: {"text":"Hi"}\n\n');
    }, () => {});
    globalThis.window = { addEventListener() {}, setTimeout, clearTimeout, jarvisWindow: {
      workspace: async () => ({ text: "", revision: 1 }),
      sendChat: transport.send, steerChat: (...args) => steers.push(args),
    } };
    const { usePreviewChat } = await vite.ssrLoadModule("/src/chat/usePreviewChat.ts");
    const { initialChat } = await vite.ssrLoadModule("/shared/chat.mjs");
    const { onMailAsk, askJarvis, setMailSelection } = await vite.ssrLoadModule("/src/mail/assist.ts");
    function render(phase) {
      let chat;
      initialChat.phase = phase;
      renderToStaticMarkup(createElement(() => { chat = usePreviewChat([], "owner"); return null; }));
      return chat;
    }
    const fx = createFixture();
    const adapter = createAdapter(fx.transport, () => fx.accountId);
    const editor = createComposer({ adapter, accountId: fx.accountId });
    const { threadId, messageId, revision } = (await adapter.detail("t01")).messages[0];
    await editor.create({ mode: "reply", threadId, messageId, revision });
    editor.edit({ text: "My own reply" });
    await editor.flush();
    const { selection: b, target } = editor.state;
    assert.ok(b && target);
    const c = { ...b, messageId: "C" };
    const improve = "Improve the wording of this draft.";
    setMailSelection(b, target);
    const busy = onMailAsk(render("thinking").sendMail);
    assert.equal(askJarvis(improve, b), false);
    busy();
    initialChat.phase = "idle";
    const pending = render("idle");
    const stop = onMailAsk(pending.sendMail);
    pending.dispatch({ type: "send", text: "A", mailSelection: { ...c, messageId: "A" } });
    assert.equal(askJarvis(improve, b), false, "A is still flushing before React shows it as busy");
    setMailSelection(c);
    assert.equal(askJarvis(improve, b), false, "an old callback cannot target C");
    stop();
    release();
    await ready;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls.map(x => x.text), ["A"]);
    assert.deepEqual(steers, []);
    const idle = onMailAsk(render("idle").sendMail);
    setMailSelection(b, target);
    assert.equal(askJarvis(improve, b), true);
    setMailSelection(c);
    assert.equal(askJarvis(improve, c), false);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls.map(x => x.text), ["A", improve]);
    assert.deepEqual(calls[1].mailSelection, b);
    assert.ok(calls[1].submissionId && calls[1].submissionId !== calls[0].submissionId);
    assert.equal(calls[1].draftRevision, undefined);
    assert.deepEqual(steers, []);
    assert.equal(await editor.startReview(), true);
    assert.equal(editor.state.reviewing.text, "My own reply");
    assert.equal(editor.state.reviewing.draftId, target.draftId);
    assert.equal(editor.state.reviewing.revision, target.revision);
    assert.equal(fx.sends().length, 0);
    idle();
    const [active] = calls;
    assert.equal(active.mailSelection.messageId, "A");
    const voice = [];
    initialChat.voice = true;
    initialChat.voiceText = "ready";
    initialChat.liveCall = true;
    setMailSelection(b, target);
    globalThis.window.voice = voice;
    const live = onMailAsk(render("idle").sendMail);
    assert.equal(askJarvis(improve, b), true, "a Live call takes the selected draft through its own checked transport");
    live();
    initialChat.liveCall = false;
    const realtime = onMailAsk(render("idle").sendMail);
    assert.equal(askJarvis(improve, b), true);
    setMailSelection(c);
    realtime();
    initialChat.voice = false;
    initialChat.voiceText = null;
    assert.deepEqual(voice.map(args => args.slice(1)), [[improve, b], [improve, b]]);
  } finally { globalThis.window = old; await vite.close(); }
});

test("a selected-email question refused as a conflict on Send again stays listed, claims nothing about storage and is never sent a third time",
  { skip: !dom && "requires the repository's web workspace dependencies" }, async () => {
  const { window } = new (require(dom).JSDOM)("<div id='root'></div>", { url: "https://example.test" });
  const posts = [];
  const transport = createChatTransport(async (method, path, body) => {
    if (path === "/conversation/sessions") return Response.json({ id: "14" });
    posts.push(body);
    if (posts.length === 1) throw new Error("The server could not confirm the change.");
    // After a service update, an older receipt without the email selection no longer matches this request.
    return Response.json({ error: "conflict", code: "submission_conflict", submissionId: body.submissionId }, { status: 409 });
  }, () => {});
  const known = { workspace: async () => ({ text: "", revision: 1 }), sendChat: transport.send, resumeChat: async () => false };
  window.jarvisWindow = new Proxy(known, { get: (api, name) => api[name] ?? (String(name).startsWith("on") ? () => () => {} : undefined) });
  const saved = Object.getOwnPropertyDescriptors(globalThis);
  const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true };
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true });
  const vite = await chatVite();
  let root;
  try {
    const { createRoot } = await import("react-dom/client");
    const { usePreviewChat, unconfirmedSendNotice, conflictNotice, conflictMailNote, conflictWhy, dismissedNotice } = await vite.ssrLoadModule("/src/chat/usePreviewChat.ts");
    let chat;
    root = createRoot(window.document.querySelector("#root"));
    const settle = async run => act(async () => { run?.(); for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); });
    await act(async () => root.render(createElement(() => { chat = usePreviewChat([], "owner"); return null; })));
    const email = { accountId: "acct-a", threadId: "t01", messageId: "t01m1", revision: "r1" };

    await settle(() => assert.equal(chat.sendMail("Summarize this message.", email), true));
    assert.equal(chat.error, unconfirmedSendNotice);
    assert.deepEqual(chat.kept.map(k => [k.text, k.context, k.canRetry]), [["Summarize this message.", "Mail message", true]]);
    const [{ id }] = chat.kept;

    await settle(() => chat.retryHeld(id));
    assert.equal(posts.length, 2);
    assert.equal(posts[1].submissionId, posts[0].submissionId);
    assert.deepEqual(posts[1].mailSelection, email);
    assert.equal(chat.error, conflictNotice + conflictMailNote);
    assert.match(chat.error, /may already have it\. Nothing was sent again.*Check the conversation before sending again\./);
    assert.doesNotMatch(chat.error, /not stored/i);

    // The question was never in the box, so it stays listed: readable and dismissable, not sendable.
    assert.equal(chat.state.draft, "");
    assert.deepEqual(chat.kept.map(k => [k.id, k.text, k.context, k.canRetry, k.why]), [[id, "Summarize this message.", "Mail message", false, conflictWhy]]);
    await settle(() => chat.retryHeld(id));
    assert.equal(posts.length, 2, "the refused id is never posted again");
    await settle(() => chat.dismissHeld(id));
    assert.deepEqual([chat.kept, chat.error, posts.length], [[], dismissedNotice, 2]);
  } finally {
    await act(async () => root?.unmount());
    await vite.close();
    window.close();
    for (const name of Object.keys(globals)) {
      if (saved[name]) Object.defineProperty(globalThis, name, saved[name]);
      else delete globalThis[name];
    }
  }
});
