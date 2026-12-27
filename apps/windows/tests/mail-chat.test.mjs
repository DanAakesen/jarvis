import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { createChatTransport } from "../electron/chat-transport.mjs";
import { createFixture } from "../src/mail/fixture.ts";
import { createAdapter } from "../src/mail/adapter.ts";
import { createComposer } from "../src/mail/compose.ts";

test("Mail assist stays a distinct turn through Chat submission even if the selection moves", async () => {
  const vite = await createServer({
    configFile: false, envDir: false, logLevel: "silent", root: fileURLToPath(new URL("..", import.meta.url)),
    cacheDir: join(tmpdir(), "jarvis-mail-chat-test"), server: { middlewareMode: true, watch: null, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [{ name: "omit-unrelated-views", enforce: "pre",
      resolveId: id => ["../library/useLibrary", "./ToolActivity", "./useDesktopVoice", "./useLiveTrialVoice"].includes(id) ? "\0views" : null,
      load: id => id === "\0views" ? `export const localDate=()=>'', mergeActivity=()=>[], useLiveTrialVoice=(o,c,realtime)=>({...realtime,sendText:(id,text,look,mail)=>realtime.sendText(id,text,mail)}),
        useDesktopVoice=()=>({sendText:async (...args)=>{window.voice.push(args);return {status:'rejected',reason:'busy'};}});` : null }],
  });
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
