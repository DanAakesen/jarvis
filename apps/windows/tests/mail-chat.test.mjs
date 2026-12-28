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

const email = { accountId: "acct-a", threadId: "t01", messageId: "t01m1", revision: "r1" };
const otherEmail = { ...email, threadId: "t02", messageId: "t02m1" };

/** Chat with files and a Home message. `server.answer` is what the next Send gets: "ok", "lost", "conflict" or "sent" (already sent). */
async function contextChat() {
  const posts = [], server = { answer: "ok", gate: null };
  let draft = { text: "", revision: 1 }, listener;
  const consume = () => { draft = { text: "", revision: draft.revision + 1 }; };
  const transport = createChatTransport(async (method, path, body) => {
    if (path === "/conversation/sessions") return Response.json({ id: "14" });
    posts.push(body);
    await server.gate;
    if (server.answer === "lost") throw new Error("The server could not confirm the change.");
    if (server.answer === "conflict") return Response.json({ error: "conflict", code: "submission_conflict", submissionId: body.submissionId }, { status: 409 });
    consume();
    if (server.answer === "sent") return Response.json({ error: "sent", code: "draft_already_sent", draftRevision: body.draftRevision, sentRevision: body.draftRevision }, { status: 409 });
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
  const { settle, chat } = app;
  const { briefingFor, currentFollowUp, forgetBriefing, forgetFollowUp } = await app.vite.ssrLoadModule("/src/home/briefing-store.mjs");
  const home = owner => briefingFor(owner, async () => ({ state: "empty", generatedAt: null, items: [] })).handoff
    .begin({ id: "item-1", revision: "r1", headline: "Headline", body: "Body" });
  const until = async (condition, label) => {
    for (let i = 0; i < 300 && !condition(); i++) await act(() => new Promise(resolve => setTimeout(resolve, 10)));
    assert.ok(condition(), label + ": " + chat().error);
  };
  const compose = text => settle(() => chat().dispatch({ type: "draft", text }));
  const send = mailSelection => settle(() => chat().dispatch({ type: "send", text: chat().state.draft, mailSelection }));
  return { ...app, posts, server, currentFollowUp, forgetFollowUp, home, until, compose, send,
    attach: name => settle(() => chat().attachments.add([new File(["x"], name)])),
    removeFiles: () => settle(() => chat().attachments.clear(chat().attachments.items.map(item => item.key))),
    files: () => chat().attachments.items.map(item => item.file.name),
    async switchOwner() { await app.signIn(null); forgetBriefing(); consume(); await app.signIn("second"); },
    // Every send clears the notice first, so this notice can only be the answer to the last one.
    async stopped(notice, label) {
      const count = posts.length;
      await until(() => chat().error === notice, label + " was not stopped");
      assert.equal(posts.length, count, label + " was posted");
      assert.equal(chat().errorIsNotice, true);
    },
    async posted(count) {
      await until(() => posts.length === count && !chat().turnBusy && chat().state.draft === "", "the message was not sent " + JSON.stringify([posts.length, chat().turnBusy, chat().state.draft, chat().kept.length]));
      return posts.at(-1);
    } };
}

test("files and a Home message of a conflicted press never ride a different message, also after Dismiss, and signing out forgets it",
  { skip: !dom && "requires the repository's web workspace dependencies" }, async () => {
  const app = await contextChat();
  try {
    const { settle, chat, posts, server, conflictNotice, conflictMailNote, dismissedNotice, heldAttachmentsNotice, removedContextNotice,
      currentFollowUp, forgetFollowUp, home, until, compose, send, attach, removeFiles, files, posted } = app;
    const refused = () => until(() => chat().error.startsWith(conflictNotice), "the conflict was not explained");
    const stopped = label => app.stopped(heldAttachmentsNotice, label);

    // Sign-out forgets the refused press: the next owner's first Home selection has the same number.
    home("owner"); server.answer = "conflict";
    await compose("First words"); await send(); await refused();
    await app.switchOwner();
    home("second"); server.answer = "ok";
    await compose("Second words"); await send();
    let body = await posted(2);
    assert.deepEqual([body.text, body.homeBriefingRef?.id, body.attachmentIds], ["Second words", "item-1", undefined]);

    // The box still holds the words; an edit must not take the file or the Home message along.
    server.answer = "conflict"; home("second"); await attach("a.txt");
    await compose("Proof words"); await send(); await refused();
    assert.deepEqual([chat().state.draft, files(), currentFollowUp()?.id, chat().kept], ["Proof words", ["a.txt"], "item-1", []]);
    server.answer = "ok";
    await compose("Unrelated words"); await send(); await stopped("an unrelated Send");
    assert.deepEqual([chat().state.draft, files(), currentFollowUp()?.id], ["Unrelated words", ["a.txt"], "item-1"]);
    await removeFiles(); await send(); await stopped("a Send with only the Home message left");
    forgetFollowUp(); await send();
    body = await posted(4);
    assert.deepEqual([body.text, body.homeBriefingRef, body.attachmentIds], ["Unrelated words", undefined, undefined]);

    // The box was edited before the refusal arrived, and the same words about another email are a different message.
    let answer; server.gate = new Promise(resolve => { answer = resolve; });
    server.answer = "conflict"; await attach("b.txt");
    await compose("Ask this"); await send(email);
    await until(() => posts.length === 5, "the question was not posted");
    await compose("Typing more"); answer(); server.gate = null;
    await until(() => chat().error === conflictNotice + conflictMailNote, "the conflict was not explained");
    assert.deepEqual(chat().kept.map(k => [k.text, k.context, k.canRetry]), [["Ask this", "Mail message", false]]);
    server.answer = "ok";
    await send(); await stopped("the newer words");
    await compose("Ask this");
    await send(otherEmail); await stopped("the same words about another email");
    await send(); await stopped("the same words without the email");
    await settle(() => chat().dismissHeld(chat().kept[0].id));
    assert.deepEqual([chat().error, chat().errorIsNotice, files()], [dismissedNotice, true, ["b.txt"]]);
    await send(email); await app.stopped(removedContextNotice, "the same question after Dismiss");
    await compose("Typing more"); await send(); await app.stopped(removedContextNotice, "an unrelated Send after Dismiss");
    await removeFiles(); await attach("b.txt"); await send();
    body = await posted(6);
    assert.deepEqual([body.text, body.attachmentIds.length], ["Typing more", 1], "a file attached again on purpose goes");

    // The same words about the same email, whose revision moved, are a deliberate new send of that message.
    server.answer = "conflict"; await attach("c.txt");
    await compose("Ask this"); await send(email);
    await until(() => chat().error === conflictNotice + conflictMailNote, "the conflict was not explained");
    server.answer = "ok"; await send({ ...email, revision: "r2" });
    body = await posted(8);
    assert.deepEqual([body.mailSelection.revision, body.attachmentIds.length], ["r2", 1]);
    assert.notEqual(body.submissionId, posts[6].submissionId);
    assert.deepEqual(posts.map(post => post.text),
      ["First words", "Second words", "Proof words", "Unrelated words", "Ask this", "Typing more", "Ask this", "Ask this"], "nothing was sent by itself");
  } finally { await app.close(); }
});

test("a file and Home message of a dismissed or already sent message never go into a later one by themselves",
  { skip: !dom && "requires the repository's web workspace dependencies" }, async () => {
  const app = await contextChat();
  try {
    const { settle, chat, posts, server, unconfirmedSendNotice, dismissedNotice, heldAttachmentsNotice, removedContextNotice, alreadySentNotice,
      keptAttachedNotice, currentFollowUp, forgetFollowUp, home, until, compose, send, attach, removeFiles, files, posted } = app;
    const lose = async (text, mail) => {
      server.answer = "lost";
      await compose(text); await send(mail);
      await until(() => chat().error === unconfirmedSendNotice, "the lost answer was not explained");
      assert.equal(chat().errorIsNotice, false, "a lost answer is a connection problem");
      server.answer = "ok";
    };
    const dismiss = async (at = 0) => {
      await settle(() => chat().dismissHeld(chat().kept[at].id));
      assert.deepEqual([chat().error, chat().errorIsNotice], [dismissedNotice, true]);
    };
    const blocked = label => app.stopped(removedContextNotice, label);

    // An owner change forgets the dismissed context: the next owner's first Home selection has the same number.
    home("owner"); await lose("Before sign-out"); await dismiss();
    await app.switchOwner(); home("second");
    await compose("Second owner"); await send();
    assert.equal((await posted(2)).homeBriefingRef.id, "item-1");

    home("second"); await attach("a.txt"); await lose("First question"); await dismiss();
    assert.deepEqual([files(), currentFollowUp()?.id, chat().kept], [["a.txt"], "item-1", []]);
    await send(); await blocked("the dismissed words again");
    await compose("Later question"); await send(); await blocked("a later question");
    await removeFiles(); await send(); await blocked("a later question with only the Home message");
    forgetFollowUp(); await send();
    let body = await posted(4);
    assert.deepEqual([body.text, body.homeBriefingRef, body.attachmentIds, chat().error], ["Later question", undefined, undefined, ""]);

    // Identical words about another selected email never take the dismissed file; attaching it again is deliberate.
    await attach("b.txt"); await lose("What does this say?", email); await dismiss();
    await send(otherEmail); await blocked("the same words about another email");
    await removeFiles(); await attach("b.txt"); await send(otherEmail);
    body = await posted(6);
    assert.deepEqual([body.mailSelection.threadId, body.attachmentIds.length], ["t02", 1]);

    // Dismiss leaves an exact retry of the other held press as it was.
    await attach("c.txt"); await lose("Retry me"); await lose("Retry me");
    await dismiss();
    await send(); await blocked("the words of the other held press");
    await settle(() => chat().retryHeld(chat().kept[0].id));
    body = await posted(9);
    assert.deepEqual([body.submissionId, body.attachmentIds, files()], [posts[7].submissionId, posts[7].attachmentIds, []]);

    // "Already sent": only the same words about the same email may take the file, also after another send succeeded.
    await attach("d.txt"); server.answer = "sent";
    await compose("Same words"); await send(email);
    await until(() => chat().error === alreadySentNotice + keptAttachedNotice, "already sent was not explained");
    server.answer = "ok";
    const stopped = label => app.stopped(heldAttachmentsNotice, label);
    await compose("Same words"); await send(otherEmail); await stopped("the same words about another email after already sent");
    await send(); await stopped("the same words without the email after already sent");
    await settle(() => assert.equal(chat().sendMail("Summarize this message.", otherEmail), true));
    await until(() => posts.length === 11 && !chat().turnBusy, "the Mail question was not sent");
    assert.equal(posts[10].attachmentIds, undefined);
    await compose("Unrelated words"); await send(); await stopped("an unrelated Send after another send succeeded");
    await compose("Same words"); await send(email);
    body = await posted(12);
    assert.deepEqual([body.text, body.attachmentIds.length, files()], ["Same words", 1, []]);
  } finally { await app.close(); }
});
