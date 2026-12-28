import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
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

/** The real Chat hook mounted in jsdom against a synthetic preload API. `chat()` is its latest value; `signIn` changes the owner. */
async function mountChat(known) {
  const { window } = new (require(dom).JSDOM)("<div id='root'></div>", { url: "https://example.test" });
  window.jarvisWindow = new Proxy(known, { get: (api, name) => api[name] ?? (String(name).startsWith("on") ? () => () => {} : undefined) });
  const saved = Object.getOwnPropertyDescriptors(globalThis);
  const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true };
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true });
  const vite = await chatVite();
  const { createRoot } = await import("react-dom/client");
  const module = await vite.ssrLoadModule("/src/chat/usePreviewChat.ts");
  const root = createRoot(window.document.querySelector("#root"));
  let chat, owner = "owner";
  const View = () => { chat = module.usePreviewChat([], owner); return null; };
  const settle = async run => act(async () => { run?.(); for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); });
  const signIn = async next => { owner = next; await settle(() => root.render(createElement(View))); };
  await signIn(owner);
  return { ...module, vite, settle, signIn, chat: () => chat,
    async close() {
      await act(async () => root.unmount());
      await vite.close();
      window.close();
      for (const name of Object.keys(globals)) {
        if (saved[name]) Object.defineProperty(globalThis, name, saved[name]);
        else delete globalThis[name];
      }
    } };
}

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
  const posts = [];
  const transport = createChatTransport(async (method, path, body) => {
    if (path === "/conversation/sessions") return Response.json({ id: "14" });
    posts.push(body);
    if (posts.length === 1) throw new Error("The server could not confirm the change.");
    // After a service update, an older receipt without the email selection no longer matches this request.
    return Response.json({ error: "conflict", code: "submission_conflict", submissionId: body.submissionId }, { status: 409 });
  }, () => {});
  const app = await mountChat({ workspace: async () => ({ text: "", revision: 1 }), sendChat: transport.send, resumeChat: async () => false });
  try {
    const { settle, chat, unconfirmedSendNotice, conflictNotice, conflictMailNote, conflictWhy, dismissedNotice } = app;
    const email = { accountId: "acct-a", threadId: "t01", messageId: "t01m1", revision: "r1" };

    await settle(() => assert.equal(chat().sendMail("Summarize this message.", email), true));
    assert.equal(chat().error, unconfirmedSendNotice);
    assert.equal(chat().errorIsNotice, false);
    assert.deepEqual(chat().kept.map(k => [k.text, k.context, k.canRetry]), [["Summarize this message.", "Mail message", true]]);
    const [{ id }] = chat().kept;

    await settle(() => chat().retryHeld(id));
    assert.equal(posts.length, 2);
    assert.equal(posts[1].submissionId, posts[0].submissionId);
    assert.deepEqual(posts[1].mailSelection, email);
    assert.equal(chat().error, conflictNotice + conflictMailNote);
    assert.match(chat().error, /may already have it\. Nothing was sent again.*Check the conversation before sending again\./);
    assert.doesNotMatch(chat().error, /not stored/i);
    assert.equal(chat().errorIsNotice, true, "a conflict is not a connection problem");

    // The question was never in the box, so it stays listed: readable and dismissable, not sendable.
    assert.equal(chat().state.draft, "");
    assert.deepEqual(chat().kept.map(k => [k.id, k.text, k.context, k.canRetry, k.why]), [[id, "Summarize this message.", "Mail message", false, conflictWhy]]);
    await settle(() => chat().retryHeld(id));
    assert.equal(posts.length, 2, "the refused id is never posted again");
    await settle(() => chat().dismissHeld(id));
    assert.deepEqual([chat().kept, chat().error, posts.length], [[], dismissedNotice, 2]);
  } finally { await app.close(); }
});

test("files and a Home message of a conflicted press never ride a different message, also after Dismiss, and signing out forgets it",
  { skip: !dom && "requires the repository's web workspace dependencies" }, async () => {
  const posts = [];
  let draft = { text: "", revision: 1 }, conflict = true, gate = null, listener;
  const transport = createChatTransport(async (method, path, body) => {
    if (path === "/conversation/sessions") return Response.json({ id: "14" });
    posts.push(body);
    await gate;
    if (conflict) return Response.json({ error: "conflict", code: "submission_conflict", submissionId: body.submissionId }, { status: 409 });
    draft = { text: "", revision: draft.revision + 1 };
    const user = { id: String(100 + posts.length), role: "dan", text: body.text, at: new Date().toISOString(), submissionId: body.submissionId };
    const reply = { id: user.id + "1", role: "jarvis", text: "OK", at: user.at };
    return new Response(`event: user\ndata: ${JSON.stringify(user)}\n\nevent: done\ndata: ${JSON.stringify(reply)}\n\n`);
  }, event => listener?.(event));
  const app = await mountChat({
    onChatEvent: next => { listener = next; return () => { listener = null; }; },
    sendChat: transport.send, resumeChat: async () => false,
    uploadAttachment: async name => ({ id: randomUUID(), name }),
    workspace: async (operation, input) => operation === "history" ? { messages: [], nextCursor: null }
      : operation === "writeDraft" ? (draft = { text: input.text, revision: draft.revision + 1 })
      : operation === "draft" ? draft : null,
  });
  try {
    const { settle, chat, conflictNotice, conflictMailNote, dismissedNotice, heldAttachmentsNotice } = app;
    const { briefingFor, currentFollowUp, forgetBriefing, forgetFollowUp } = await app.vite.ssrLoadModule("/src/home/briefing-store.mjs");
    const home = owner => briefingFor(owner, async () => ({ state: "empty", generatedAt: null, items: [] })).handoff
      .begin({ id: "item-1", revision: "r1", headline: "Headline", body: "Body" });
    const until = async (condition, label) => {
      for (let i = 0; i < 300 && !condition(); i++) await act(() => new Promise(resolve => setTimeout(resolve, 10)));
      assert.ok(condition(), label);
    };
    const compose = text => settle(() => chat().dispatch({ type: "draft", text }));
    const send = mailSelection => settle(() => chat().dispatch({ type: "send", text: chat().state.draft, mailSelection }));
    const attach = name => settle(() => chat().attachments.add([new File(["x"], name)]));
    const removeFiles = () => settle(() => chat().attachments.clear(chat().attachments.items.map(item => item.key)));
    const files = () => chat().attachments.items.map(item => item.file.name);
    const refused = () => until(() => chat().error.startsWith(conflictNotice), "the conflict was not explained: " + chat().error);
    // Every send clears the notice first, so this notice can only be the answer to the last one.
    const stopped = async label => {
      const count = posts.length;
      await until(() => chat().error === heldAttachmentsNotice, label + " was not stopped: " + chat().error);
      assert.equal(posts.length, count, label + " was posted");
      assert.equal(chat().errorIsNotice, true);
    };
    const posted = async count => {
      await until(() => posts.length === count && !chat().turnBusy && chat().state.draft === "", "the message was not sent: " + chat().error);
      return posts.at(-1);
    };

    // Sign-out forgets the refused press: the next owner's first Home selection has the same number.
    home("owner");
    await compose("First words"); await send(); await refused();
    await app.signIn(null); forgetBriefing(); draft = { text: "", revision: draft.revision + 1 }; await app.signIn("second");
    home("second"); conflict = false;
    await compose("Second words"); await send();
    let body = await posted(2);
    assert.deepEqual([body.text, body.homeBriefingRef?.id, body.attachmentIds], ["Second words", "item-1", undefined]);

    // The box still holds the words; an edit must not take the file or the Home message along.
    conflict = true; home("second"); await attach("a.txt");
    await compose("Proof words"); await send(); await refused();
    assert.deepEqual([chat().state.draft, files(), currentFollowUp()?.id, chat().kept], ["Proof words", ["a.txt"], "item-1", []]);
    conflict = false;
    await compose("Unrelated words"); await send(); await stopped("an unrelated Send");
    assert.deepEqual([chat().state.draft, files(), currentFollowUp()?.id], ["Unrelated words", ["a.txt"], "item-1"]);
    await removeFiles(); await send(); await stopped("a Send with only the Home message left");
    forgetFollowUp(); await send();
    body = await posted(4);
    assert.deepEqual([body.text, body.homeBriefingRef, body.attachmentIds], ["Unrelated words", undefined, undefined]);

    // The box was edited before the refusal arrived, and the same words about another email are a different message.
    const email = { accountId: "acct-a", threadId: "t01", messageId: "t01m1", revision: "r1" };
    let answer; gate = new Promise(resolve => { answer = resolve; });
    conflict = true; await attach("b.txt");
    await compose("Ask this"); await send(email);
    await until(() => posts.length === 5, "the question was not posted");
    await compose("Typing more"); answer(); gate = null;
    await until(() => chat().error === conflictNotice + conflictMailNote, "the conflict was not explained: " + chat().error);
    assert.deepEqual(chat().kept.map(k => [k.text, k.context, k.canRetry]), [["Ask this", "Mail message", false]]);
    conflict = false;
    await send(); await stopped("the newer words");
    await compose("Ask this");
    await send({ ...email, threadId: "t02", messageId: "t02m1" }); await stopped("the same words about another email");
    await send(); await stopped("the same words without the email");
    await settle(() => chat().dismissHeld(chat().kept[0].id));
    assert.deepEqual([chat().error, chat().errorIsNotice, files()], [dismissedNotice, true, ["b.txt"]]);
    await compose("Typing more"); await send(); await stopped("an unrelated Send after Dismiss");
    await removeFiles(); await attach("b.txt"); await send();
    body = await posted(6);
    assert.deepEqual([body.text, body.attachmentIds.length], ["Typing more", 1], "a file attached again on purpose goes");

    // The same words about the same email, whose revision moved, are a deliberate new send of that message.
    conflict = true; await attach("c.txt");
    await compose("Ask this"); await send(email);
    await until(() => chat().error === conflictNotice + conflictMailNote, "the conflict was not explained: " + chat().error);
    conflict = false; await send({ ...email, revision: "r2" });
    body = await posted(8);
    assert.deepEqual([body.mailSelection.revision, body.attachmentIds.length], ["r2", 1]);
    assert.notEqual(body.submissionId, posts[6].submissionId);
    assert.deepEqual(posts.map(post => post.text),
      ["First words", "Second words", "Proof words", "Unrelated words", "Ask this", "Typing more", "Ask this", "Ask this"], "nothing was sent by itself");
  } finally { await app.close(); }
});
