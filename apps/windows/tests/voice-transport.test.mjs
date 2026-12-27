import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash } from "node:crypto";
import { createVoiceTransport, connectVoiceWebSocket, WINDOWS_VOICE_SCOPE_HEADER } from "../electron/voice-transport.mjs";
class Socket extends EventTarget {
  readyState=1; bufferedAmount=0; sent=[];
  send(data){this.sent.push(JSON.parse(data));}
  close(){this.readyState=3;this.dispatchEvent(new Event("close"));}
  receive(payload){this.dispatchEvent(new MessageEvent("message",{data:JSON.stringify(payload)}));}
}
test("an old failed connection cannot reset a new call and muted frames never reach the socket",async()=>{
  let reject;
  const socket=new Socket();
  const voice=createVoiceTransport({origin:"https://jarvis.example",emit:()=>{},connect:()=>socket,
    owner:()=>reject?Promise.resolve({token:"test"}):new Promise((_,r)=>reject=r)});
  try{
    const first=voice.start();
    voice.reset();await voice.start();
    reject(Error("Delayed failure"));await assert.rejects(first);
    socket.receive({type:"jarvis.session.ready"});
    voice.send({type:"jarvis.microphone.muted"});
    const frame={type:"jarvis.voice.input_audio.append",audio:"AAAA"};
    voice.send(frame);
    assert.equal(socket.sent.length,1);
    voice.send({type:"jarvis.microphone.active"});voice.send(frame);
    assert.deepEqual(socket.sent.at(-1),frame);
  }finally{voice.reset();}
});
function fixture(){
  const socket=new Socket(),events=[],connections=[];
  const voice=createVoiceTransport({origin:"https://jarvis.example",owner:async()=>({token:"example-token"}),emit:e=>events.push(e),connect:(url,protocols)=>{connections.push({url,protocols});return socket;}});
  return {socket,events,connections,voice};
}
test("only sends audio after session ready and only through the authenticated relay",async()=>{
  const {socket,connections,voice,events}=fixture();
  try{
    await voice.start();
    assert.deepEqual(connections,[{url:"wss://jarvis.example/voice",protocols:["jarvis.voice.v2","jarvis.auth.example-token"]}]);
    const frame={type:"jarvis.voice.input_audio.append",audio:"AAE="};
    voice.send(frame);assert.equal(socket.sent.length,0);
    socket.receive({type:"jarvis.session.ready",sessionId:"7"});
    // The server starts muted and ends the call on audio that comes first: nothing leaves before this connection's microphone.active.
    voice.send(frame);assert.equal(socket.sent.length,0);
    voice.send({type:"jarvis.microphone.active"});voice.send(frame);voice.send({type:"arbitrary"});voice.send({...frame,audio:"!"});
    assert.deepEqual(socket.sent,[{type:"jarvis.microphone.active"},frame]);assert.deepEqual(events,[{type:"jarvis.session.ready",sessionId:"7"}]);
    voice.stop();voice.send(frame);
    assert.deepEqual(socket.sent.at(-1),{type:"jarvis.session.end"});
    socket.receive({type:"jarvis.session.ended"});assert.equal(events.at(-1).type,"ended");
  }finally{voice.reset();}
});
for(const source of ["screen","camera"]){
  test(source+" sharing uploads only the requested frame and ignores revoked or stale captions",async()=>{
    const socket=new Socket(),uploads=[],events=[];
    let finish;
    const voice=createVoiceTransport({origin:"https://jarvis.example",owner:async()=>({token:"fixture"}),connect:()=>socket,
      origins:{resolveOrigin:async()=>({sessionId:crypto.randomUUID(),surface:"desktop"})},emit:event=>events.push(event),
      request:async(method,path,payload,headers,allowed,revalidate,signal)=>{
        uploads.push({method,path,payload,signal});
        await new Promise(resolve=>{finish=resolve;});
        return Response.json({description:"A generated blue circle",capturedAt:"2026-12-03T10:00:00Z"});
      }});
    const request=id=>socket.receive({type:"jarvis.voice.visual.request",id,source,question:"Which shape?"});
    const frame=id=>voice.send({type:"jarvis.voice.visual.result",id,frame:"/9j/2Q=="});
    try{
      await voice.start({surface:"desktop"});
      socket.receive({type:"jarvis.session.ready",windowsVision:true,sessionId:"fixture-session"});
      request("before-grant");frame("before-grant");assert.equal(uploads.length,0);
      voice.send({type:"jarvis.voice.visual.source",source});
      request("first");frame("stale");assert.equal(uploads.length,0);
      frame("first");assert.equal(uploads[0].path,"/screen/frames");
      assert.deepEqual(uploads[0].payload,{sessionId:"fixture-session",turnId:"first",question:"Which shape?",frame:"/9j/2Q=="});
      finish();await new Promise(resolve=>setImmediate(resolve));
      assert.deepEqual(socket.sent.at(-1),{type:"jarvis.voice.visual.result",id:"first",description:"A generated blue circle",capturedAt:"2026-12-03T10:00:00Z"});
      request("revoked");frame("revoked");voice.send({type:"jarvis.voice.visual.source",source:null});
      assert.equal(uploads[1].signal.aborted,true);
      finish();await new Promise(resolve=>setImmediate(resolve));
      assert.equal(socket.sent.some(message=>message.id==="revoked"),false);
      assert.equal(events.filter(event=>event.type==="jarvis.voice.visual.request").length,2);
    }finally{voice.reset();}
  });
}

test("reset invalidates an in-flight sign-in lookup",async()=>{
  let release,opens=0;
  const voice=createVoiceTransport({origin:"https://jarvis.example",owner:()=>new Promise(r=>{release=r;}),emit:()=>{},connect:()=>{opens++;return new Socket();}});
  const attempt=voice.start();voice.reset();release({token:"old"});await attempt;assert.equal(opens,0);
});

import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lineDecoder, startBrowserHost } from "../electron/browser-host.mjs";
import { registerPanelBrowser } from "../electron/panel-browser.mjs";
import { workspaceFeed } from "../electron/workspace-feed.mjs";
import { refusals } from "../shared/voice-text-wire.mjs";

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(done => setImmediate(done)); };
/** Main's share path as `main.mjs` and `owner-service.mjs` wire it: the real panel over a stand-in WebView2 helper, the
 *  real workspace feed over a stand-in event stream, and the real transport over stand-in sockets. */
async function sharingCall() {
  const owner = {}, panelEvents = [], voiceEvents = [], sockets = [], feedEvents = new EventEmitter();
  const lease = crypto.randomUUID(), A = "web-" + crypto.randomUUID(), B = "web-" + crypto.randomUUID();
  let call, say, stream, voice, held, sessionId = crypto.randomUUID();
  const window = { isDestroyed: () => false, getContentSize: () => [1000, 700], getNativeWindowHandle: () => Buffer.alloc(8), on() {},
    webContents: { send: (_channel, value) => panelEvents.push(value), focus() {}, getZoomFactor: () => 1 } };
  const panel = registerPanelBrowser({ window, owns: event => event === owner, allowed: () => true, userData: mkdtempSync(join(tmpdir(), "voice-share-")),
    ipcMain: { handle: (_channel, fn) => { call = fn; } }, onShareChange: () => void voice?.refresh(),
    startHost: options => startBrowserHost({ ...options, spawn: () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.kill = () => child.emit("exit", 1);
      child.stdin.on("finish", () => child.emit("exit", 0));
      say = message => child.stdout.write(JSON.stringify(message) + "\n");
      // A navigation that waits for its page stays open, as on a slow site.
      child.stdin.on("data", lineDecoder(message => { if (!message.wait) say({ type: "reply", id: message.id, ok: true, value: null }); }));
      setImmediate(() => say({ type: "ready" }));
      return child;
    } }) });
  for (const [id, url, title] of [[A, "https://tv2.dk/", "TV 2"], [B, "https://dr.dk/", "DR"]]) {
    await call(owner, id, "navigate", url);
    await call(owner, id, "bounds", { x: 0, y: 0, width: 500, height: 400 });
    say({ type: "state", tab: id, url, title, back: false, forward: false, loading: false, readable: true });
  }
  const feed = workspaceFeed(async (_method, path, _payload, _headers, _accepted, _stream, signal) => {
    if (path === "/now/workspace/state") await held?.promise;
    if (path !== "/now/events") return new Response(null, { status: 204 });
    let mine;
    signal.addEventListener("abort", () => { try { mine.close(); } catch { /* Already closed by a reconnect. */ } }, { once: true });
    return new Response(new ReadableStream({ start(controller) { stream = mine = controller; } }));
  }, event => feedEvents.emit(event.type, event), panel.runDecision, panel.sharedContext);
  const connected = async () => {
    const ready = once(feedEvents, "ready");
    stream.enqueue(new TextEncoder().encode("event: workspace-ready\ndata: " + JSON.stringify({ sessionId, windowsTurnOrigin: true, windowsVoiceTab: true }) + "\n\n"));
    await ready;
  };
  feed.start(lease);
  await connected();
  voice = createVoiceTransport({ origin: "https://jarvis.example", owner: async () => ({ token: "fixture" }), origins: feed, revokeShare: panel.revokeShare,
    emit: event => voiceEvents.push(event), connect: () => { const socket = new Socket(); sockets.push(socket); return socket; } });
  // As owner-service's snapshot handler: the call hears of the change at once, and its update waits for the publish.
  const focus = async id => {
    const published = feed.publish(lease, { device: { kind: "desktop", label: "Jarvis Windows" }, contextPanelOpen: true, view: { page: "home", focusedViewId: id },
      windows: [A, B].map(viewId => ({ viewId, title: "Tab", front: viewId === id, state: "open", pinned: false, placement: "auto" })) });
    void voice.refresh();
    await published; await voice.refresh();
  };
  /** Holds the next snapshots on their way to the server until the returned function is called. */
  const slowPublish = () => { let release; held = { promise: new Promise(resolve => { release = resolve; }) }; return () => { held = undefined; release(); }; };
  await settle();
  await focus(A);
  const share = async (id, on) => { await call(owner, id, "share", on); await voice.refresh(); };
  const close = async () => { voice.reset(); feed.stop(); await panel.reset(); };
  /** The workspace stream drops and comes back on a new session of the same app; `wait` lets its retry timer run. */
  const reconnectWorkspace = async wait => {
    stream.close(); await settle(); wait(); await settle();
    sessionId = crypto.randomUUID(); await connected();
  };
  return { A, B, reconnectWorkspace, panel, panelEvents, voiceEvents, sockets, feed, voice, focus, slowPublish, share, close,
    origin: tabId => ({ sessionId, surface: "browser", tabId }),
    shares: () => voiceEvents.filter(event => event.type === "windows-share") };
}
const audio = { type: "jarvis.voice.input_audio.append", audio: "AAAA" };
const mic = { type: "jarvis.microphone.active" };

test("a tab shared mid-call reaches Voice as a confirmed update, and moving away or ending the call revokes its grant at once", async () => {
  const c = await sharingCall();
  const update = (revision, tabId, grant) => ({ type: "jarvis.voice.windows.context", revision, windowsOrigin: c.origin(tabId), ...(grant ? { windowsTabGrant: grant } : {}) });
  const grantOf = id => c.panel.sharedContext(id).windowsTab.grant;
  try {
    await c.voice.start(c.feed.captureOrigin());
    const [socket] = c.sockets;
    socket.receive({ type: "jarvis.session.ready", sessionId: "voice", windowsVoiceContextUpdates: true });
    c.voice.send(mic); c.voice.send(audio); c.voice.send(audio);
    assert.deepEqual(socket.sent, [mic, { ...audio, windowsOrigin: c.origin(c.A) }, audio]);

    // Dan shares the tab Voice opened. The grant travels alone, and nothing shows as shared before the server says so.
    await c.share(c.A, true);
    assert.deepEqual(socket.sent.at(-1), update(1, c.A, grantOf(c.A)));
    assert.ok(c.shares().every(event => event.tab === null));
    socket.receive({ type: "jarvis.voice.windows.context.result", revision: 1, applied: true });
    assert.deepEqual(c.shares().at(-1), { type: "windows-share", tab: { id: c.A, title: "TV 2" } });
    c.voice.send(audio);
    assert.deepEqual(socket.sent.at(-1), audio);

    // He clicks share twice: off, then on under a new grant.
    await c.share(c.A, false); await c.share(c.A, true);
    const grant = grantOf(c.A);
    assert.deepEqual(socket.sent.slice(-2), [update(2, c.A), update(3, c.A, grant)]);

    // A turn acting under that grant stops as soon as Dan moves to another tab, while the snapshot is still on its way,
    // and the server's late yes to the old share does not show it again.
    const acting = c.panel.runDecision({ kind: "open", tabId: c.A, url: "https://tv2.dk/sport", grant, expiresAt: Date.now() + 20000 }, new AbortController().signal);
    await settle();
    const release = c.slowPublish();
    const moving = c.focus(c.B);
    await assert.rejects(acting);
    assert.equal(c.panel.sharedContext(c.A, grant), undefined);
    socket.receive({ type: "jarvis.voice.windows.context.result", revision: 3, applied: true });
    assert.deepEqual(c.shares().at(-1), { type: "windows-share", tab: null });
    assert.deepEqual(socket.sent.at(-1), update(3, c.A, grant));
    release(); await moving;
    assert.deepEqual(socket.sent.at(-1), update(4, c.B));
    // Dan did not stop sharing the first tab: it stays shared under a new grant.
    assert.notEqual(grantOf(c.A), grant);

    // A refused share is not shown, an answer to an older revision changes nothing, and Dan's next change offers it again once.
    await c.share(c.B, true);
    const second = grantOf(c.B);
    socket.receive({ type: "jarvis.voice.windows.context.result", revision: 4, applied: true });
    socket.receive({ type: "jarvis.voice.windows.context.result", revision: 5, applied: false });
    assert.deepEqual(c.shares().at(-1), { type: "windows-share", tab: null, refused: true });
    // The server ended the refused grant, so neither Voice nor Chat may name it again; the tab stays shared under a new one.
    assert.equal(c.panel.sharedContext(c.B, second), undefined);
    const third = grantOf(c.B);
    assert.equal(c.feed.captureOrigin().share.windowsTab.grant, third);
    await c.focus(c.B); await c.focus(c.B);
    assert.deepEqual(socket.sent.slice(-2), [update(5, c.B, second), update(6, c.B, third)]);
    socket.receive({ type: "jarvis.voice.windows.context.result", revision: 6, applied: true });
    assert.deepEqual(c.shares().at(-1), { type: "windows-share", tab: { id: c.B, title: "DR" } });

    // Ending the call ends its grant before the server confirms the end; the tab stays shared.
    c.voice.stop();
    assert.deepEqual(socket.sent.at(-1), { type: "jarvis.session.end" });
    assert.equal(c.panel.sharedContext(c.B, third), undefined);
    assert.ok(c.panel.sharedContext(c.B));
  } finally { await c.close(); }
});

test("the selected Mail message reaches Voice on the first audio and as a revisioned update, a change replaces it and null clears it", async () => {
  const c = await sharingCall();
  const selection = { accountId: "a1", threadId: "t1", messageId: "m2", revision: "msg-rev-3" };
  const context = (revision, extra) => ({ type: "jarvis.voice.windows.context", revision, windowsOrigin: c.origin(c.A), ...extra });
  try {
    c.voice.selectMail({ ...selection, bogus: true });
    await c.voice.start(c.feed.captureOrigin());
    const [socket] = c.sockets;
    socket.receive({ type: "jarvis.session.ready", sessionId: "voice", windowsVoiceContextUpdates: true });
    c.voice.selectMail(selection);
    c.voice.send(mic); c.voice.send(audio); c.voice.send(audio);
    await settle();
    // An invalid value never selects; the valid one rides the first audio only, so no update repeats it.
    assert.deepEqual(socket.sent, [mic, { ...audio, windowsOrigin: c.origin(c.A), mailSelection: selection }, audio]);

    c.voice.selectMail({ ...selection, messageId: "m3", revision: "msg-rev-4" });
    await settle();
    assert.deepEqual(socket.sent.at(-1), context(1, { mailSelection: { ...selection, messageId: "m3", revision: "msg-rev-4" } }));
    c.voice.selectMail(null);
    await settle();
    assert.deepEqual(socket.sent.at(-1), context(2, { mailSelection: null }));
    c.voice.selectMail(null);
    await settle();
    assert.equal(socket.sent.length, 5);
  } finally { await c.close(); }
});

test("the first audio carries only a live grant, an older server shows no share, and a reconnect binds the tab as it is now", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const c = await sharingCall();
  try {
    await c.share(c.A, true);
    await c.voice.start(c.feed.captureOrigin());
    const [older] = c.sockets;
    older.receive({ type: "jarvis.session.ready", sessionId: "voice" });
    // Dan stops and shares again before he speaks: the grant captured at the start is no longer live.
    await c.share(c.A, false); await c.share(c.A, true);
    c.voice.send(mic); c.voice.send(audio);
    assert.deepEqual(older.sent, [mic, { ...audio, windowsOrigin: c.origin(c.A) }]);
    await c.share(c.A, false); await c.share(c.A, true);
    assert.equal(older.sent.length, 2);
    assert.ok(c.shares().every(event => event.tab === null));

    older.close();
    assert.deepEqual(c.shares().at(-1), { type: "windows-share", tab: null });
    t.mock.timers.tick(1000);
    await settle();
    const [, socket] = c.sockets;
    socket.receive({ type: "jarvis.session.ready", sessionId: "voice", windowsVoiceContextUpdates: true });
    c.voice.send(mic); c.voice.send(audio);
    await c.voice.refresh();
    // Revisions start again on each connection.
    assert.deepEqual(socket.sent, [mic, { ...audio, windowsOrigin: c.origin(c.A) },
      { type: "jarvis.voice.windows.context", revision: 1, windowsOrigin: c.origin(c.A), windowsTabGrant: c.panel.sharedContext(c.A).windowsTab.grant }]);
    socket.receive({ type: "jarvis.voice.windows.context.result", revision: 1, applied: true });
    assert.deepEqual(c.shares().at(-1), { type: "windows-share", tab: { id: c.A, title: "TV 2" } });

    // The workspace reconnects on a new session of the same app: the server gets the same tab on that session.
    await c.reconnectWorkspace(() => t.mock.timers.tick(1000));
    await c.focus(c.A);
    assert.deepEqual(socket.sent.at(-1), { type: "jarvis.voice.windows.context", revision: 2, windowsOrigin: c.origin(c.A), windowsTabGrant: c.panel.sharedContext(c.A).windowsTab.grant });

    // The server ends every grant of a connection that drops, so the app must not offer or send that one again.
    const dropped = c.panel.sharedContext(c.A).windowsTab.grant;
    socket.close();
    assert.equal(c.panel.sharedContext(c.A, dropped), undefined);
    assert.ok(c.panel.sharedContext(c.A));
  } finally { await c.close(); }
});

// A call about one Home message: its own new connection, opted in with a header and answered with a capability.
// A tab is shared at the start: an ordinary call may bind its grant, a Home call never does.
const capture = { lease: "L", surface: "browser", tabId: "tab-1", share: { sharedWindowTitle: "Tab", windowsTab: { grant: "grant-1" } } };
const where = { sessionId: "workspace-1", surface: "browser", tabId: "tab-1" };
function briefingCall(options = {}) {
  const socket = new Socket(), events = [], connections = [];
  const origins = options.origins === null ? undefined : { captureOrigin: () => capture, resolveOrigin: async () => where, liveGrant: () => "grant-1" };
  const voice = createVoiceTransport({ origin: "https://jarvis.example", owner: async () => ({ token: "example-token" }), origins, emit: e => events.push(e),
    connect: (url, protocols, headers) => { connections.push({ url, protocols, headers }); return socket; } });
  return { socket, events, connections, voice };
}
const ref = { id: "item-1", revision: "r1" };
const capable = { type: "jarvis.session.ready", sessionId: "7", homeBriefingVersion: 1, windowsVoiceContextUpdates: true, windowsVision: true, timingVersion: 1 };

test("a call about a Home message opts in on its own connection and names the message once, on the first audio only", async () => {
  const { socket, events, connections, voice } = briefingCall();
  try {
    await voice.start(capture, ref);
    assert.deepEqual(connections[0].headers, { "x-jarvis-voice-scope": "windows", "x-jarvis-home-briefing": "1" });
    assert.equal(connections[0].url, "wss://jarvis.example/voice", "no query and no reference in the address");
    assert.deepEqual(connections[0].protocols, ["jarvis.voice.v2", "jarvis.auth.example-token"]);
    socket.receive(capable);
    assert.equal(events.at(-1).type, "jarvis.session.ready");
    // The context-update, vision and timing offers of the server are not taken: this call has only the one reference.
    voice.selectMail({ accountId: "a1", threadId: "t1", messageId: "m2", revision: "msg-rev-3" });
    voice.send(mic); voice.send(audio); voice.send(audio);
    await voice.refresh();
    assert.deepEqual(socket.sent, [mic, { ...audio, windowsOrigin: where, homeBriefingRef: ref }, audio]);
    assert.equal(socket.sent.some(frame => frame.type === "jarvis.voice.windows.context"), false);
    for (const status of ["bound"]) { socket.receive({ type: "jarvis.voice.home_briefing", status }); }
    assert.equal(events.some(e => e.type === "failed"), false, "a bound message is only bound");
    assert.equal(events.some(e => e.type === "jarvis.voice.home_briefing"), false, "the renderer never sees the status");
  } finally { voice.reset(); }
});

test("a server that does not answer with the capability sees no microphone and no audio, and nothing is retried", async () => {
  for (const ready of [{ type: "jarvis.session.ready", sessionId: "7" }, { type: "jarvis.session.ready", homeBriefingVersion: 2 }, { type: "jarvis.session.ready", homeBriefingVersion: "1" }]) {
    const { socket, events, connections, voice } = briefingCall();
    await voice.start(capture, ref);
    socket.receive(ready);
    voice.send(audio);
    assert.deepEqual(events.map(e => e.type), ["failed"], "the renderer opens the microphone on ready, and never hears it");
    assert.match(events[0].message, /cannot talk about a Home message/);
    assert.deepEqual(socket.sent, []);
    assert.equal(connections.length, 1);
    assert.equal(socket.readyState, 3);
    voice.reset();
  }
  // Without the origin the call never connects at all.
  const lost = briefingCall({ origins: null });
  await assert.rejects(lost.voice.start(capture, ref), /lost track of where this call began/);
  assert.equal(lost.connections.length, 0);
  assert.equal(lost.socket.sent.length, 0);
  // An invalid reference never opens a connection either.
  const bad = briefingCall();
  for (const value of [{ id: "a" }, { id: "a", revision: 1 }, { id: "a", revision: "b", extra: 1 }, "a"]) await assert.rejects(bad.voice.start(capture, value), /Invalid Home message/);
  assert.equal(bad.connections.length, 0);
});

test("a message that was bound and then went stale ends the call cleanly, with no retry and no second connection", async () => {
  for (const [status, words] of [["stale", /has changed/], ["unavailable", /cannot use that Home message/]]) {
    const { socket, events, connections, voice } = briefingCall();
    await voice.start(capture, ref);
    socket.receive(capable);
    voice.send(mic); voice.send(audio);
    socket.receive({ type: "jarvis.voice.home_briefing", status: "bound" });
    assert.equal(events.some(e => e.type === "failed"), false);
    socket.receive({ type: "jarvis.voice.home_briefing", status });
    const failed = events.filter(e => e.type === "failed");
    assert.equal(failed.length, 1);
    assert.match(failed[0].message, words);
    assert.equal(socket.readyState, 3);
    voice.send(audio);
    assert.equal(socket.sent.length, 2, "nothing is sent after the call ended");
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(connections.length, 1);
    assert.equal(events.some(e => e.type === "reconnecting"), false);
    // The server then closes with 1008: that close is not a second failure, a reconnect or a replay.
    socket.dispatchEvent(Object.assign(new Event("close"), { code: 1008, reason: "Home message " + status }));
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(events.filter(e => e.type === "failed").length, 1);
    assert.equal(connections.length, 1);
    assert.equal(events.some(e => e.type === "reconnecting"), false);
  }
  // A status that is not exactly the event is ignored.
  const odd = briefingCall();
  await odd.voice.start(capture, ref);
  odd.socket.receive(capable);
  odd.socket.receive({ type: "jarvis.voice.home_briefing", status: "stale", extra: 1 });
  odd.socket.receive({ type: "jarvis.voice.home_briefing", status: "gone" });
  assert.equal(odd.events.some(e => e.type === "failed"), false);
  odd.voice.reset();
});

test("a dropped or refused call about a Home message is not reconnected and never replays the message", async () => {
  const dropped = briefingCall();
  await dropped.voice.start(capture, ref);
  dropped.socket.receive(capable);
  dropped.socket.close();
  assert.deepEqual(dropped.events.map(e => e.type).slice(-1), ["failed"]);
  assert.equal(dropped.connections.length, 1);
  assert.equal(dropped.events.some(e => e.type === "reconnecting"), false);
  // The next call starts clean: no reference is held over from the one that ended.
  dropped.voice.reset();
  await dropped.voice.start(capture);
  assert.deepEqual(dropped.connections[1].headers, { "x-jarvis-voice-scope": "windows" });
  dropped.socket.readyState = 1;
  dropped.socket.receive({ type: "jarvis.session.ready", sessionId: "8" });
  dropped.voice.send(mic); dropped.voice.send(audio);
  assert.equal("homeBriefingRef" in dropped.socket.sent.at(-1), false);
  dropped.voice.reset();
  // A call that is already open cannot be talked over.
  const open = briefingCall();
  await open.voice.start(capture);
  await assert.rejects(open.voice.start(capture, ref), /already open/);
  open.voice.reset();
});

test("an ordinary call is unchanged: no opt-in header, and a Home status from a server is ignored", async () => {
  const { socket, events, connections, voice } = briefingCall();
  await voice.start(capture);
  assert.deepEqual(connections[0].headers, { "x-jarvis-voice-scope": "windows" });
  socket.receive({ type: "jarvis.session.ready", sessionId: "7" });
  socket.receive({ type: "jarvis.voice.home_briefing", status: "stale" });
  assert.equal(events.some(e => e.type === "failed"), false);
  voice.send(mic); voice.send(audio);
  assert.deepEqual(socket.sent[1], { ...audio, windowsOrigin: where, windowsTabGrant: "grant-1" }, "the same capture does bind its tab in an ordinary call");
  voice.reset();
});

/** Two Windows apps of one account, each with its own workspace connection, session and Voice transport over stand-in sockets. */
async function twoApps() {
  const states = [];
  const app = async name => {
    const lease = crypto.randomUUID(), sessionId = crypto.randomUUID();
    let stream; const events = new EventEmitter();
    const feed = workspaceFeed(async (method, path, payload, _headers, _accepted, _stream, signal) => {
      if (path === "/now/workspace/state") { states.push({ name, sessionId: payload.sessionId }); return new Response(null, { status: 204 }); }
      if (path !== "/now/events") return new Response(null, { status: 204 });
      let mine; signal.addEventListener("abort", () => { try { mine.close(); } catch { /* Already closed. */ } }, { once: true });
      return new Response(new ReadableStream({ start(controller) { stream = mine = controller; } }));
    }, event => events.emit(event.type, event));
    feed.start(lease);
    const ready = once(events, "ready");
    stream.enqueue(new TextEncoder().encode("event: workspace-ready\ndata: " + JSON.stringify({ sessionId, windowsTurnOrigin: true, windowsVoiceTab: true }) + "\n\n"));
    await ready;
    const sockets = [];
    const voice = createVoiceTransport({ origin: "https://jarvis.example", owner: async () => ({ token: "fixture" }), origins: feed,
      emit: () => {}, connect: () => { const socket = new Socket(); sockets.push(socket); return socket; } });
    const report = () => feed.publish(lease, { device: { kind: "desktop", label: "Jarvis Windows" }, contextPanelOpen: false, view: { page: "home" }, windows: [] });
    return { name, lease, sessionId, feed, voice, sockets, report, stop: () => { voice.reset(); feed.stop(); } };
  };
  return { A: await app("A"), B: await app("B"), states };
}

test("a Voice call on one Windows app names that app's own session, even when another app reported last", async () => {
  const { A, B, states } = await twoApps();
  try {
    await A.report(); await B.report();
    assert.deepEqual(states.map(s => s.name), ["A", "B"]);
    assert.deepEqual(states.map(s => s.sessionId), [A.sessionId, B.sessionId], "each app registers under its own session");
    await A.voice.start(A.feed.captureOrigin());
    const [socket] = A.sockets;
    socket.receive({ type: "jarvis.session.ready", sessionId: "voice" });
    const audioOf = s => s.sent.filter(frame => frame.type === audio.type);
    A.voice.send({ type: "jarvis.microphone.active" }); A.voice.send(audio);
    assert.deepEqual(audioOf(socket), [{ ...audio, windowsOrigin: { sessionId: A.sessionId, surface: "desktop" } }]);
    assert.notEqual(audioOf(socket)[0].windowsOrigin.sessionId, B.sessionId);
    // B starting its own call names B alone, and A's open call is untouched.
    await B.voice.start(B.feed.captureOrigin());
    B.sockets[0].receive({ type: "jarvis.session.ready", sessionId: "voice-b" });
    B.voice.send({ type: "jarvis.microphone.active" }); B.voice.send(audio);
    assert.equal(audioOf(B.sockets[0])[0].windowsOrigin.sessionId, B.sessionId);
    assert.equal(audioOf(socket).length, 1);
  } finally { A.stop(); B.stop(); }
}); 

// Minimal RFC 6455 loopback helper so tests verify the actual Node/Electron WebSocket wire handshake without external packages.
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
function wsFrame(opcode, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
  const header = body.length < 126
    ? Buffer.from([0x80 | opcode, body.length])
    : Buffer.from([0x80 | opcode, 126, (body.length >> 8) & 0xff, body.length & 0xff]);
  return Buffer.concat([header, body]);
}
function wsCloseFrame(code, reason = "") {
  const text = Buffer.from(reason, "utf8");
  const payload = Buffer.allocUnsafe(2 + text.length);
  payload.writeUInt16BE(code, 0);
  text.copy(payload, 2);
  return wsFrame(0x8, payload);
}
function parseVoiceAuthSubprotocol(req) {
  const rawHeaders = req.rawHeaders;
  const duplicates = rawHeaders.filter((_v, i) => i % 2 === 0 && rawHeaders[i]?.toLowerCase() === "sec-websocket-protocol").length > 1;
  const header = req.headers["sec-websocket-protocol"];
  if (duplicates || typeof header !== "string" || header.length > 16384) return null;
  const protocols = header.split(",").map((p) => p.trim());
  if (protocols.length !== 2 || new Set(protocols).size !== 2 ||
      !protocols.includes("jarvis.voice.v2") || protocols.includes("jarvis.voice.v1")) return null;
  const tokenProtocol = protocols.find((p) => p.startsWith("jarvis.auth."));
  const token = tokenProtocol?.slice("jarvis.auth.".length);
  return token && /^[\w-]+\.[\w-]+\.[\w-]+$/u.test(token) ? token : null;
}
function resolveVoiceScopeFromHeaders({ explicitScope, headerScope, windowsClient, userAgent }) {
  if (explicitScope) return explicitScope;
  const header = headerScope?.trim().toLowerCase();
  if (header === "shared" || header === "windows" || header === "iphone") return header;
  if (windowsClient) return "windows";
  const ua = userAgent ?? "";
  if (/\b(electron|jarvis-windows|windows nt)\b/iu.test(ua)) return "windows";
  if (/\b(iphone|ios|cfnetwork|darwin|jarvis-ios)\b/iu.test(ua)) return "iphone";
  return "shared";
}
async function createLoopbackVoiceServer(onConnection) {
  const openSockets = new Set();
  const server = http.createServer((_req, res) => { res.statusCode = 404; res.end(); });
  server.on("upgrade", (req, socket, head) => {
    const key = req.headers["sec-websocket-key"];
    const token = parseVoiceAuthSubprotocol(req);
    if (!key || !token || req.url?.split("?")[0] !== "/voice") {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
    const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n` +
      "Sec-WebSocket-Protocol: jarvis.voice.v2\r\n\r\n"
    );
    const received = [];
    const handlers = { message: () => {} };
    let buffer = head.length ? Buffer.from(head) : Buffer.alloc(0);
    const conn = {
      req,
      token,
      received,
      sendJson(payload) { if (!socket.destroyed && !socket.writableEnded) socket.write(wsFrame(0x1, JSON.stringify(payload))); },
      close(code = 1000, reason = "") {
        if (!socket.destroyed && !socket.writableEnded) { socket.write(wsCloseFrame(code, reason)); socket.end(); }
      },
      drop() { socket.destroy(); },
      onMessage(fn) { handlers.message = fn; },
    };
    const pump = () => {
      while (buffer.length >= 2) {
        const opcode = buffer[0] & 0x0f;
        const masked = (buffer[1] & 0x80) !== 0;
        let len = buffer[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buffer.length < 4) return;
          len = buffer.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          socket.destroy();
          return;
        }
        const maskLen = masked ? 4 : 0;
        if (buffer.length < offset + maskLen + len) return;
        const mask = masked ? buffer.subarray(offset, offset + 4) : null;
        const body = Buffer.from(buffer.subarray(offset + maskLen, offset + maskLen + len));
        buffer = buffer.subarray(offset + maskLen + len);
        if (mask) for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
        if (opcode === 0x8) { conn.close(1000); socket.destroy(); return; }
        if (opcode === 0x9) { if (!socket.destroyed && !socket.writableEnded) socket.write(wsFrame(0xA, body)); continue; }
        if (opcode === 0x1) {
          const parsed = JSON.parse(body.toString("utf8"));
          received.push(parsed);
          handlers.message(parsed);
        }
      }
    };
    socket.on("data", (chunk) => { buffer = Buffer.concat([buffer, chunk]); pump(); });
    onConnection(conn);
    pump();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    port,
    close: async () => {
      for (const s of openSockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
async function waitFor(predicate, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test("voice transport passes explicit Windows scope header without query params on connect and reconnect and rejects non-https origins", async (t) => {
  assert.throws(
    () => createVoiceTransport({ origin: "http://127.0.0.1:8080", owner: async () => ({ token: "a.b.c" }), emit: () => {} }),
    /secure Jarvis server/i
  );
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sockets = [];
  const calls = [];
  let tokenIndex = 0;
  const voice = createVoiceTransport({
    origin: "https://jarvis.example/ignored?foo=bar",
    owner: async () => ({ token: `hdr.payload.sig${++tokenIndex}` }),
    emit: () => {},
    connect: (url, protocols, headers) => {
      calls.push({ url, protocols, headers });
      const s = new Socket();
      sockets.push(s);
      return s;
    },
  });
  try {
    await voice.start();
    assert.deepEqual(calls, [{
      url: "wss://jarvis.example/voice",
      protocols: ["jarvis.voice.v2", "jarvis.auth.hdr.payload.sig1"],
      headers: WINDOWS_VOICE_SCOPE_HEADER,
    }]);
    sockets[0].close();
    t.mock.timers.tick(1000);
    await settle();
    assert.deepEqual(calls[1], {
      url: "wss://jarvis.example/voice",
      protocols: ["jarvis.voice.v2", "jarvis.auth.hdr.payload.sig2"],
      headers: WINDOWS_VOICE_SCOPE_HEADER,
    });
  } finally {
    voice.reset();
  }
});

test("a reconnect keeps the call's voice settings, a new call reads the saved ones and an older server is sent none", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sockets = [], urls = [];
  const voice = createVoiceTransport({ origin: "https://jarvis.example", owner: async () => ({ token: "a.b.c" }), emit: () => {},
    connect: url => { urls.push(new URL(url)); const s = new Socket(); sockets.push(s); return s; } });
  const started = { voice: "cedar", speed: 1.2, startupGreetingEnabled: false, englishStyle: "natural" };
  const edited = { ...started, voice: "marin", speed: 1 };
  const ready = (voiceSettings, capable = true) => sockets.at(-1).receive({ type: "jarvis.session.ready", sessionId: "7", voiceSettings,
    ...(capable ? { callSettingsReconnect: true } : {}) });
  const drop = async (delay = 1000) => { sockets.at(-1).close(); t.mock.timers.tick(delay); await settle(); };
  const carried = () => { const value = urls.at(-1).searchParams.get("callSettings"); return value && JSON.parse(value); };
  try {
    await voice.start();
    assert.equal(urls.at(-1).search, "");
    ready(started);
    await drop();
    assert.deepEqual([...urls.at(-1).searchParams.keys()], ["callSettings"]);
    assert.deepEqual(carried(), started);
    // A reconnect that fails before ready is still the same call.
    await drop(2000);
    assert.deepEqual(carried(), started);

    voice.reset();
    await voice.start();
    assert.equal(urls.at(-1).search, "");
    ready(edited);
    await drop();
    assert.deepEqual(carried(), edited);

    voice.reset();
    await voice.start();
    ready(started, false);
    await drop();
    assert.equal(urls.at(-1).search, "");
    assert.equal(urls.length, 7);
  } finally {
    voice.reset();
  }
});

test("real loopback handshake stays compatible with production 842a90e19 query rejection and preserves subprotocol auth and 1008 failures", async () => {
  const handshakes = [];
  const connections = [];
  const server = await createLoopbackVoiceServer((conn) => {
    const parsedUrl = new URL(conn.req.url, "http://127.0.0.1");
    handshakes.push({
      url: conn.req.url,
      search: parsedUrl.search,
      scopeHeader: conn.req.headers["x-jarvis-voice-scope"],
      origin: conn.req.headers.origin,
      authorization: conn.req.headers.authorization,
      token: conn.token,
    });
    // Exact 842a90e19 relay rule: ANY query parameter triggers immediate 1008 close.
    if ([...parsedUrl.searchParams.keys()].length > 0) {
      conn.close(1008, "Voice selection is not supported");
      return;
    }
    if (conn.token === "bad.tok.rejected") {
      conn.close(1008, "Unauthorized");
      return;
    }
    connections.push(conn);
    conn.onMessage((msg) => {
      if (msg.type === "jarvis.session.end") conn.sendJson({ type: "jarvis.session.ended" });
    });
    conn.sendJson({ type: "jarvis.session.ready", sessionId: `old-${connections.length}` });
  });
  const events = [];
  let tokenNum = 0;
  const voice = createVoiceTransport({
    origin: "https://jarvis.example",
    owner: async () => ({ token: `old.jwt.token${++tokenNum}` }),
    emit: (e) => events.push(e),
    connect: (wssUrl, protocols, headers) =>
      connectVoiceWebSocket(wssUrl.replace("wss://jarvis.example", `ws://127.0.0.1:${server.port}`), protocols, headers),
  });
  try {
    // Prove a query parameter WOULD have been rejected by production 842a90e19.
    const rejectedQueryCode = await new Promise((resolve) => {
      const probe = new WebSocket(`ws://127.0.0.1:${server.port}/voice?scope=windows`, ["jarvis.voice.v2", "jarvis.auth.old.jwt.probe"]);
      probe.addEventListener("close", (e) => resolve(e.code));
    });
    assert.equal(rejectedQueryCode, 1008);

    // Real connectVoiceWebSocket handshake succeeds against production 842a90e19 rules.
    await voice.start();
    await waitFor(() => events.some((e) => e.type === "jarvis.session.ready" && e.sessionId === "old-1"), "old-1 ready");
    assert.equal(handshakes.at(-1).url, "/voice");
    assert.equal(handshakes.at(-1).search, "");
    assert.equal(handshakes.at(-1).scopeHeader, "windows");
    assert.equal(handshakes.at(-1).origin, undefined);
    assert.equal(handshakes.at(-1).authorization, undefined);
    assert.equal(handshakes.at(-1).token, "old.jwt.token1");

    // Audio, interruption cancellation, and playback completion work over the live loopback socket.
    voice.send({ type: "jarvis.microphone.active" });
    voice.send({ type: "jarvis.voice.input_audio.append", audio: "AAAA" });
    await waitFor(() => connections[0].received.some((m) => m.type === "jarvis.voice.input_audio.append"), "first audio frame");
    connections[0].sendJson({ type: "jarvis.voice.response.cancelled", responseId: "resp_1" });
    await waitFor(() => events.some((e) => e.type === "jarvis.voice.response.cancelled" && e.responseId === "resp_1"), "cancelled event");
    voice.send({ type: "jarvis.voice.playback.completed", responseId: "resp_1", audible: false });
    await waitFor(() => connections[0].received.some((m) => m.type === "jarvis.voice.playback.completed"), "playback completed");

    // Clean stop sends jarvis.session.end and receives jarvis.session.ended.
    voice.stop();
    await waitFor(() => events.at(-1)?.type === "ended", "clean stop ended");

    // 1008 auth rejection terminates with failed and does not leak the token.
    const authEvents = [];
    const badVoice = createVoiceTransport({
      origin: "https://jarvis.example",
      owner: async () => ({ token: "bad.tok.rejected" }),
      emit: (e) => authEvents.push(e),
      connect: (wssUrl, protocols, headers) =>
        connectVoiceWebSocket(wssUrl.replace("wss://jarvis.example", `ws://127.0.0.1:${server.port}`), protocols, headers),
    });
    try {
      await badVoice.start();
      await waitFor(() => authEvents.some((e) => e.type === "failed"), "1008 failed");
      assert.equal(authEvents.some((e) => e.type === "reconnecting"), false);
      assert.equal(JSON.stringify(authEvents).includes("bad.tok.rejected"), false);
    } finally {
      badVoice.reset();
    }
  } finally {
    voice.reset();
    await server.close();
  }
});

test("real loopback handshake selects Windows scope before first audio on connect and reconnect without visiting Settings", async () => {
  const handshakes = [];
  const connections = [];
  const server = await createLoopbackVoiceServer((conn) => {
    const parsedUrl = new URL(conn.req.url, "http://127.0.0.1");
    const scope = resolveVoiceScopeFromHeaders({
      explicitScope: parsedUrl.searchParams.get("scope") ?? undefined,
      headerScope: typeof conn.req.headers["x-jarvis-voice-scope"] === "string"
        ? conn.req.headers["x-jarvis-voice-scope"]
        : undefined,
      windowsClient: typeof conn.req.headers["x-jarvis-windows-client"] === "string" &&
        conn.req.headers["x-jarvis-windows-client"].trim().length > 0,
      userAgent: typeof conn.req.headers["user-agent"] === "string"
        ? conn.req.headers["user-agent"]
        : undefined,
    });
    const record = {
      url: conn.req.url,
      scope,
      scopeHeader: conn.req.headers["x-jarvis-voice-scope"],
      userAgent: conn.req.headers["user-agent"],
      token: conn.token,
      audioCountAtReady: conn.received.length,
    };
    handshakes.push(record);
    connections.push(conn);
    conn.onMessage((msg) => {
      if (msg.type === "jarvis.session.end") conn.sendJson({ type: "jarvis.session.ended" });
    });
    conn.sendJson({
      type: "jarvis.session.ready",
      sessionId: `new-${connections.length}`,
      voiceSettings: { scope, voice: scope === "windows" ? "cedar" : "marin" },
    });
  });

  // Regression proof: bare new WebSocket("/voice", protocols) in Node/Electron main lacks a Windows UA or header and falls back to "shared".
  await new Promise((resolve, reject) => {
    const legacy = new WebSocket(`ws://127.0.0.1:${server.port}/voice`, ["jarvis.voice.v2", "jarvis.auth.legacy.jwt.probe"]);
    legacy.addEventListener("message", () => { legacy.close(); resolve(); }, { once: true });
    legacy.addEventListener("error", reject, { once: true });
  });
  assert.equal(handshakes[0].scopeHeader, undefined);
  assert.equal(handshakes[0].scope, "shared");

  const events = [];
  let settingsCalls = 0;
  let tokenNum = 0;
  const voice = createVoiceTransport({
    origin: "https://jarvis.example",
    owner: async () => ({ token: `win.jwt.token${++tokenNum}` }),
    request: async () => { settingsCalls++; throw new Error("Voice connect must not call Settings HTTP endpoints"); },
    emit: (e) => events.push(e),
    connect: (wssUrl, protocols, headers) =>
      connectVoiceWebSocket(wssUrl.replace("wss://jarvis.example", `ws://127.0.0.1:${server.port}`), protocols, headers),
  });
  try {
    await voice.start();
    await waitFor(() => events.some((e) => e.type === "jarvis.session.ready" && e.sessionId === "new-2"), "initial windows ready");
    assert.equal(settingsCalls, 0);
    assert.equal(handshakes[1].url, "/voice");
    assert.equal(handshakes[1].scopeHeader, "windows");
    assert.equal(handshakes[1].scope, "windows");
    assert.equal(handshakes[1].audioCountAtReady, 0);
    const firstReady = events.find((e) => e.type === "jarvis.session.ready" && e.sessionId === "new-2");
    assert.equal(firstReady.voiceSettings.scope, "windows");
    assert.equal(firstReady.voiceSettings.voice, "cedar");

    voice.send({ type: "jarvis.voice.input_audio.append", audio: "AAEB" });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(connections[1].received.some((m) => m.type === "jarvis.voice.input_audio.append"), false, "no audio before this connection's microphone.active");
    voice.send({ type: "jarvis.microphone.active" });
    voice.send({ type: "jarvis.voice.input_audio.append", audio: "AAEC" });
    await waitFor(() => connections[1].received.some((m) => m.type === "jarvis.voice.input_audio.append"), "first session audio");

    // Unexpected server drop triggers automatic reconnect, which must ALSO select Windows scope before first audio.
    connections[1].drop();
    await waitFor(() => events.some((e) => e.type === "reconnecting"), "reconnecting");
    await waitFor(() => events.some((e) => e.type === "jarvis.session.ready" && e.sessionId === "new-3"), "reconnected windows ready");
    assert.equal(settingsCalls, 0);
    assert.equal(handshakes[2].url, "/voice");
    assert.equal(handshakes[2].scopeHeader, "windows");
    assert.equal(handshakes[2].scope, "windows");
    assert.equal(handshakes[2].audioCountAtReady, 0);
    assert.equal(handshakes[2].token, "win.jwt.token2");
    assert.equal(JSON.stringify(events).includes("win.jwt.token"), false);

    voice.send({ type: "jarvis.voice.input_audio.append", audio: "AAEE" });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(connections[2].received.some((m) => m.type === "jarvis.voice.input_audio.append"), false, "a reconnect starts muted too: no audio until the renderer says microphone.active again");
    voice.send({ type: "jarvis.microphone.active" });
    voice.send({ type: "jarvis.voice.input_audio.append", audio: "AAED" });
    await waitFor(() => connections[2].received.some((m) => m.type === "jarvis.voice.input_audio.append"), "reconnected audio");

    voice.stop();
    await waitFor(() => events.at(-1)?.type === "ended", "reconnected stop ended");
  } finally {
    voice.reset();
    await server.close();
  }
});

const sessionReady = { type: "jarvis.session.ready", sessionId: "7" };
const textReady = { type: "jarvis.voice.input_text.ready", maxChars: 4000 };
const typed = (n = 1) => ({ id: "00000000-0000-4000-8000-00000000000" + n, text: "Move my 3 pm to 4 pm" });
const accepted = (id, messageId = "msg-" + id.slice(-2)) => ({ type: "jarvis.voice.input_text.receipt", clientMessageId: id, status: "accepted", messageId });
const rejected = (id, reason) => ({ type: "jarvis.voice.input_text.receipt", clientMessageId: id, status: "rejected", reason });
const textCall = (options = {}) => {
  const socket = new Socket(), events = [];
  const voice = createVoiceTransport({ origin: "https://jarvis.example", owner: async () => ({ token: "example-token" }), emit: e => events.push(e), connect: () => socket, ...options });
  return { socket, events, voice };
};
const textFrames = socket => socket.sent.filter(frame => frame.type === "jarvis.voice.input_text");
const audioFrames = socket => socket.sent.filter(frame => frame.type === "jarvis.voice.input_audio.append");
const gates = events => events.filter(e => e.type === "jarvis.voice.input_gate");

test("typed text goes to the call's own socket while the microphone is muted, with no microphone frame and a correlated receipt", async () => {
  const { socket, events, voice } = textCall();
  try {
    await voice.start();
    socket.receive(sessionReady);
    socket.receive(textReady);
    voice.send({ type: "jarvis.microphone.muted" });
    const { id, text } = typed();
    const result = voice.sendText(id, text);
    assert.deepEqual(socket.sent, [{ type: "jarvis.microphone.muted" }, { type: "jarvis.voice.input_text", clientMessageId: id, text }]);
    socket.receive(accepted("00000000-0000-4000-8000-0000000000ff"));
    socket.receive(accepted(id, "chat-message-9"));
    assert.deepEqual(await result, { status: "accepted", messageId: "chat-message-9" });
    assert.equal(socket.sent.some(frame => frame.type === "jarvis.microphone.active" || frame.type === "jarvis.voice.input_audio.append"), false);
    assert.deepEqual(events.map(e => e.type), ["jarvis.session.ready", "jarvis.voice.input_text.ready"], "the receipt is not forwarded as a caption");
  } finally { voice.reset(); }
});

test("typed text is refused, and nothing is sent, before ready, before the server's capability, before Home binds, when invalid and when idle", async () => {
  const { socket, voice } = textCall();
  const { id, text } = typed();
  try {
    assert.throws(() => voice.sendText(id, text), /Start Voice/);
    await voice.start();
    assert.throws(() => voice.sendText(id, text), /still connecting/);
    socket.receive(sessionReady);
    assert.throws(() => voice.sendText(id, text), /not ready for a typed message/);
    socket.receive({ ...textReady, maxChars: 100 });
    socket.receive({ type: "jarvis.voice.input_text.ready" });
    assert.throws(() => voice.sendText(id, text), /not ready for a typed message/, "only the agreed capability counts");
    socket.receive(textReady);
    for (const [badId, badText] of [["not-a-uuid", text], [id, "   "], [id, "x".repeat(4001)], [id, 5], [id, "a\uD800b"]]) assert.throws(() => voice.sendText(badId, badText), /up to 4,000/);
    assert.equal(textFrames(socket).length, 0);
  } finally { voice.reset(); }
  const home = briefingCall();
  try {
    await home.voice.start(capture, ref);
    home.socket.receive(capable);
    home.socket.receive(textReady);
    assert.throws(() => home.voice.sendText(id, text), /Home message/);
    assert.equal(textFrames(home.socket).length, 0);
    assert.equal(home.events.some(e => e.type === "jarvis.voice.input_text.ready"), false, "Home is not bound yet");
    home.voice.send(mic);
    home.voice.send(audio);
    home.socket.receive({ type: "jarvis.voice.home_briefing", status: "bound" });
    home.socket.receive(textReady);
    const sent = home.voice.sendText(id, text);
    assert.deepEqual(textFrames(home.socket), [{ type: "jarvis.voice.input_text", clientMessageId: id, text }]);
    home.socket.receive(accepted(id));
    assert.equal((await sent).status, "accepted");
  } finally { home.voice.reset(); }
});

test("each rejection reason reaches the caller untouched, a malformed receipt is ignored and one message is in flight at a time", async () => {
  const { socket, voice } = textCall();
  try {
    await voice.start();
    socket.receive(sessionReady);
    socket.receive(textReady);
    const first = typed(1), second = typed(2);
    const pending = voice.sendText(first.id, first.text);
    assert.throws(() => voice.sendText(second.id, second.text), /still confirming/);
    socket.receive({ ...accepted(first.id), messageId: undefined });
    socket.receive({ ...rejected(first.id, "busy"), code: "busy" , reason: "nonsense" });
    socket.receive({ ...accepted(first.id), duplicate: true, reason: "busy" });
    socket.receive(rejected(first.id, "busy"));
    assert.deepEqual(await pending, { status: "rejected", reason: "busy" });
    for (const reason of ["invalid", "not_ready", "unavailable", "conflict"]) {
      const next = voice.sendText(second.id, second.text);
      socket.receive(rejected(second.id, reason));
      assert.deepEqual(await next, { status: "rejected", reason });
    }
    const next = voice.sendText(second.id, second.text);
    socket.receive(accepted(second.id));
    assert.equal((await next).status, "accepted");
    assert.equal(textFrames(socket).length, 6, "a rejection is not remembered, so the same id can be sent again");
  } finally { voice.reset(); }
});

test("a receipt that never comes is unconfirmed, is never resent by itself, and a late receipt is reported once to the renderer", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { socket, events, voice } = textCall({ receiptWait: 500 });
  try {
    await voice.start();
    socket.receive(sessionReady);
    socket.receive(textReady);
    const { id, text } = typed();
    const result = voice.sendText(id, text);
    t.mock.timers.tick(500);
    assert.deepEqual(await result, { status: "unconfirmed" });
    assert.equal(textFrames(socket).length, 1, "no blind resend");
    assert.throws(() => voice.sendText(id, "A different text"), /up to 4,000/, "another text on that id would end the call");
    socket.receive(accepted(id, "late-1"));
    assert.deepEqual(events.at(-1), { type: "jarvis.voice.input_text.late", clientMessageId: id, status: "accepted", messageId: "late-1" });
    socket.receive(accepted(id, "late-1"));
    assert.equal(events.filter(e => e.type === "jarvis.voice.input_text.late").length, 1);
    // Dan's own press on the same connection repeats the id and text, which the server answers from its own record.
    const unanswered = typed(2);
    const second = voice.sendText(unanswered.id, unanswered.text);
    t.mock.timers.tick(500);
    await second;
    const again = voice.sendText(unanswered.id, unanswered.text);
    socket.receive(accepted(unanswered.id));
    assert.equal((await again).status, "accepted");
    assert.equal(textFrames(socket).filter(frame => frame.clientMessageId === unanswered.id).every(frame => frame.text === unanswered.text), true);
  } finally { voice.reset(); }
});

test("a dropped connection leaves the outcome unknown: the id is never sent on the new session, a new message is", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sockets = [], events = [];
  const voice = createVoiceTransport({ origin: "https://jarvis.example", owner: async () => ({ token: "example-token" }), emit: e => events.push(e),
    connect: () => { const socket = new Socket(); sockets.push(socket); return socket; } });
  const { id, text } = typed(), fresh = typed(2);
  try {
    await voice.start();
    sockets[0].receive(sessionReady);
    sockets[0].receive(textReady);
    const lost = voice.sendText(id, text);
    sockets[0].close();
    assert.deepEqual(await lost, { status: "unconfirmed" });
    assert.throws(() => voice.sendText(id, text), /connecting|reconnecting/);
    t.mock.timers.tick(1000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sockets.length, 2);
    sockets[1].receive(sessionReady);
    assert.throws(() => voice.sendText(id, text), /not ready for a typed message/, "the new session has not offered typing yet");
    sockets[1].receive(textReady);
    assert.throws(() => voice.sendText(id, text), /may already have that message/);
    assert.equal(textFrames(sockets[1]).length, 0, "nothing is replayed");
    sockets[0].receive(accepted(id));
    assert.equal(events.some(e => e.type === "jarvis.voice.input_text.late"), false, "an old connection says nothing");
    const next = voice.sendText(fresh.id, fresh.text);
    sockets[1].receive(accepted(fresh.id));
    assert.equal((await next).status, "accepted");
    assert.deepEqual(textFrames(sockets[1]).map(frame => frame.clientMessageId), [fresh.id]);
  } finally { voice.reset(); }
});

test("ending or resetting the call settles a pending message as unconfirmed and forgets it", async () => {
  const { socket, voice } = textCall();
  try {
    await voice.start();
    socket.receive(sessionReady);
    socket.receive(textReady);
    const { id, text } = typed();
    const pending = voice.sendText(id, text);
    voice.reset();
    assert.deepEqual(await pending, { status: "unconfirmed" });
    assert.throws(() => voice.sendText(id, text), /Start Voice/);
  } finally { voice.reset(); }
});

const unavailable = (messageId, reason = "timeout", extra = {}) => ({ type: "jarvis.voice.reply.unavailable", messageId, reason, ...extra });
const unavailableEvents = events => events.filter(e => e.type === "jarvis.voice.reply.unavailable");

test("a saved but unanswered message is reported once, for either reason, right after its receipt and before the send promise resolves", async () => {
  const { socket, events, voice } = textCall();
  try {
    await voice.start();
    socket.receive(sessionReady);
    socket.receive(textReady);
    for (const [n, reason] of [[1, "timeout"], [2, "ambiguous"]]) {
      const { id, text } = typed(n);
      const result = voice.sendText(id, text);
      let continued = false;
      const settled = result.then(r => { continued = true; return r; });
      socket.receive(accepted(id, "canonical-" + n));
      // Same tick: the promise continuation has not run yet.
      socket.receive(unavailable("canonical-" + n, reason, { text: "must not travel", extra: 1 }));
      assert.deepEqual(unavailableEvents(events).at(-1), unavailable("canonical-" + n, reason), "sanitised to the three fields");
      assert.equal(continued, false, "the notice came before the promise continuation");
      assert.deepEqual(await settled, { status: "accepted", messageId: "canonical-" + n });
      socket.receive(unavailable("canonical-" + n, reason));
      socket.receive(unavailable("canonical-" + n, reason === "timeout" ? "ambiguous" : "timeout"));
    }
    assert.deepEqual(unavailableEvents(events).map(e => [e.messageId, e.reason]), [["canonical-1", "timeout"], ["canonical-2", "ambiguous"]], "a duplicate is dropped, whatever its reason");
    assert.equal(textFrames(socket).length, 2, "nothing is resent");
  } finally { voice.reset(); }
});

test("the unanswered notice never reaches the renderer for an unknown, rejected, unconfirmed, malformed or other-connection id", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sockets = [], events = [];
  const voice = createVoiceTransport({ origin: "https://jarvis.example", owner: async () => ({ token: "example-token" }), emit: e => events.push(e), receiptWait: 500,
    connect: () => { const socket = new Socket(); sockets.push(socket); return socket; } });
  const [ok, refused, silent, pending] = [typed(1), typed(2), typed(3), typed(4)];
  try {
    await voice.start();
    sockets[0].receive(sessionReady);
    sockets[0].receive(textReady);
    sockets[0].receive(unavailable("never-seen"));
    const accepting = voice.sendText(ok.id, ok.text);
    sockets[0].receive(unavailable("canonical-ok"));
    sockets[0].receive(accepted(ok.id, "canonical-ok"));
    await accepting;
    const rejecting = voice.sendText(refused.id, refused.text);
    sockets[0].receive(rejected(refused.id, "busy"));
    await rejecting;
    const silence = voice.sendText(silent.id, silent.text);
    t.mock.timers.tick(500);
    assert.equal((await silence).status, "unconfirmed");
    for (const message of [refused.id, silent.id, "msg-" + refused.id.slice(-2), "msg-" + silent.id.slice(-2), ok.id]) sockets[0].receive(unavailable(message));
    for (const bad of [unavailable("canonical-ok", "other"), { ...unavailable("canonical-ok"), reason: undefined }, unavailable(7), unavailable(""), unavailable("x".repeat(201)), { ...unavailable("canonical-ok"), type: "jarvis.voice.reply.unavailable.x" }]) sockets[0].receive(bad);
    assert.deepEqual(unavailableEvents(events), [], "only an id this connection accepted, in the exact form, is forwarded");
    // A message still waiting for its receipt is not accepted yet, whatever its id.
    const waiting = voice.sendText(pending.id, pending.text);
    sockets[0].receive(unavailable("msg-" + pending.id.slice(-2)));
    sockets[0].receive(accepted(pending.id, "canonical-pending"));
    await waiting;
    assert.deepEqual(unavailableEvents(events), []);
    // The connection drops: the old socket's accepted id is not valid on the next one, and an old socket says nothing.
    sockets[0].close();
    t.mock.timers.tick(1000);
    await new Promise(resolve => setImmediate(resolve));
    sockets[1].receive(sessionReady);
    sockets[1].receive(textReady);
    sockets[1].receive(unavailable("canonical-ok"));
    sockets[0].receive(unavailable("canonical-ok"));
    assert.deepEqual(unavailableEvents(events), []);
    const next = typed(5), result = voice.sendText(next.id, next.text);
    sockets[1].receive(accepted(next.id, "canonical-next"));
    assert.equal((await result).status, "accepted");
    sockets[1].receive(unavailable("canonical-next", "ambiguous"));
    assert.deepEqual(unavailableEvents(events), [unavailable("canonical-next", "ambiguous")], "the next input on the new connection works and is reported on its own");
    voice.reset();
    sockets[1].receive(unavailable("canonical-next", "timeout"));
    assert.equal(unavailableEvents(events).length, 1, "nothing after the call ended");
  } finally { voice.reset(); }
});

test("a receipt that arrives late still makes its message reportable, once, on the same connection", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { socket, events, voice } = textCall({ receiptWait: 500 });
  try {
    await voice.start();
    socket.receive(sessionReady);
    socket.receive(textReady);
    const { id, text } = typed();
    const result = voice.sendText(id, text);
    t.mock.timers.tick(500);
    assert.equal((await result).status, "unconfirmed");
    socket.receive(unavailable("late-1"));
    assert.deepEqual(unavailableEvents(events), [], "unconfirmed is not accepted");
    socket.receive(accepted(id, "late-1"));
    socket.receive(unavailable("late-1", "ambiguous"));
    socket.receive(unavailable("late-1", "ambiguous"));
    assert.deepEqual(events.slice(-2).map(e => e.type), ["jarvis.voice.input_text.late", "jarvis.voice.reply.unavailable"]);
    assert.equal(unavailableEvents(events).length, 1);
  } finally { voice.reset(); }
});

// The call's first typed message may also bind it: a muted-first call whose first words are typed.
const sel = { accountId: "a1", threadId: "t1", messageId: "m2", revision: "msg-rev-3" };
function boundCall(updates) {
  const socket = new Socket(), events = [], revoked = [], state = { capture };
  const origins = { captureOrigin: () => state.capture, resolveOrigin: async () => where, liveGrant: c => c.share?.windowsTab.grant };
  const voice = createVoiceTransport({ origin: "https://jarvis.example", owner: async () => ({ token: "example-token" }), origins, emit: e => events.push(e), receiptWait: 500,
    revokeShare: (tab, grant) => revoked.push([tab, grant]), diagnostics: { enabled: true, onRecord() {} }, connect: () => socket });
  const ready = { type: "jarvis.session.ready", sessionId: "7", timingVersion: 1, ...(updates ? { windowsVoiceContextUpdates: true } : {}) };
  const open = async () => { await voice.start(capture); socket.receive(ready); socket.receive(textReady); };
  return { socket, events, revoked, state, voice, open };
}
const contextFrames = socket => socket.sent.filter(frame => frame.type === "jarvis.voice.windows.context");

test("muted-first on a server with updates: the typed frame binds only the origin, the microphone waits, the selected email follows as one update and the first real audio adds only the timing", async () => {
  const { socket, events, voice, open } = boundCall(true);
  try {
    voice.selectMail(sel);
    await open();
    voice.send({ type: "jarvis.microphone.muted" });
    const { id, text } = typed();
    const result = voice.sendText(id, text);
    assert.deepEqual(textFrames(socket), [{ type: "jarvis.voice.input_text", clientMessageId: id, text, windowsOrigin: where, mailSelection: sel }], "origin and the selected email bind with the typed frame; no grant, no timing");
    assert.deepEqual(gates(events), [{ type: "jarvis.voice.input_gate", waiting: true }]);
    // Dan switches the email while the first message is being taken, and speaks before the answer.
    const other = { ...sel, messageId: "m9", revision: "msg-rev-9" };
    voice.selectMail(other);
    voice.send({ type: "jarvis.microphone.active" }); voice.send(audio);
    assert.equal(audioFrames(socket).length, 0, "audio is dropped while waiting, never queued");
    socket.receive(accepted(id));
    assert.equal((await result).status, "accepted");
    assert.deepEqual(gates(events).at(-1), { type: "jarvis.voice.input_gate", waiting: false, dropped: true });
    await settle();
    assert.deepEqual(contextFrames(socket), [{ type: "jarvis.voice.windows.context", revision: 1, windowsOrigin: where, windowsTabGrant: "grant-1", mailSelection: other }]);
    voice.send(audio); voice.send(audio);
    assert.deepEqual(audioFrames(socket), [{ ...audio, timingVersion: 1 }, audio], "the first real audio adds the timing and nothing else");
    assert.equal(socket.sent.some(frame => frame.type === "jarvis.voice.input_audio.append" && frame.windowsOrigin), false);
  } finally { voice.reset(); }
});

test("muted-first on a server without updates: the grant and the selected email ride the typed frame, and the first real audio adds only the timing", async () => {
  const { socket, events, revoked, voice, open } = boundCall(false);
  try {
    voice.selectMail(sel);
    await open();
    const { id, text } = typed();
    const result = voice.sendText(id, text);
    assert.deepEqual(textFrames(socket), [{ type: "jarvis.voice.input_text", clientMessageId: id, text, windowsOrigin: where, windowsTabGrant: "grant-1", mailSelection: sel }]);
    socket.receive(accepted(id));
    await result; await settle();
    assert.deepEqual(gates(events).map(e => e.waiting), [true, false]);
    assert.equal(gates(events).at(-1).dropped, undefined, "nothing was spoken, so nothing was lost");
    assert.equal(contextFrames(socket).length, 0);
    voice.send(mic); voice.send(audio); voice.send(audio);
    assert.deepEqual(audioFrames(socket), [{ ...audio, timingVersion: 1 }, audio], "a grant or selection on this audio would end the call");
    assert.deepEqual(revoked, []);
    // Without updates a later change cannot travel; nothing is repeated.
    voice.selectMail(null);
    await settle();
    assert.equal(contextFrames(socket).length, 0);
  } finally { voice.reset(); }
});

test("an email cleared while the first typed message is taken is revoked by an update the moment it is accepted, and a late conflict is ignored", async () => {
  const { socket, events, voice, open } = boundCall(true);
  try {
    voice.selectMail(sel);
    await open();
    const { id, text } = typed();
    const result = voice.sendText(id, text);
    voice.selectMail(null);
    await settle();
    assert.equal(contextFrames(socket).length, 0, "nothing is offered before the server holds the binding");
    socket.receive(accepted(id));
    assert.equal((await result).status, "accepted");
    await settle();
    assert.deepEqual(contextFrames(socket), [{ type: "jarvis.voice.windows.context", revision: 1, windowsOrigin: where, windowsTabGrant: "grant-1", mailSelection: null }]);
    const before = events.length;
    socket.receive(rejected(id, "conflict"));
    assert.equal(events.length, before, "a conflict after the accepted receipt changes nothing");
    const next = typed(2);
    const again = voice.sendText(next.id, next.text);
    socket.receive(accepted(next.id));
    assert.equal((await again).status, "accepted");
  } finally { voice.reset(); }
});

test("a typed question pressed right after another email opens goes after that selection, and not at all if it changes meanwhile", async () => {
  const { socket, voice, open } = boundCall(true);
  const other = { ...sel, messageId: "m9", revision: "msg-rev-9" };
  try {
    voice.selectMail(sel);
    await open();
    const first = typed();
    const bound = voice.sendText(first.id, first.text);
    socket.receive(accepted(first.id));
    await bound; await settle();
    const before = socket.sent.length;

    voice.selectMail(other);
    const next = typed(2);
    const result = voice.sendText(next.id, next.text);
    await settle();
    assert.deepEqual(socket.sent.slice(before).map(frame => [frame.type, frame.mailSelection?.messageId]),
      [["jarvis.voice.windows.context", "m9"], ["jarvis.voice.input_text", undefined]], "the server holds the new email before the words about it");
    socket.receive(accepted(next.id));
    assert.equal((await result).status, "accepted");

    voice.selectMail(sel);
    const late = typed(3);
    const moved = voice.sendText(late.id, late.text);
    voice.selectMail(null);
    await assert.rejects(moved, new Error(refusals.mail));
    assert.equal(textFrames(socket).some(frame => frame.clientMessageId === late.id), false);
  } finally { voice.reset(); }
});

test("only an explicit retry after a Mail context timeout offers a new revision and waits for its own acknowledgement", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { socket, voice, open } = boundCall(true);
  const press = n => voice.sendText(typed(n).id, "Improve the wording of this draft.", { expectedMail: sel });
  const answer = (revision, applied = true) => socket.receive({ type: "jarvis.voice.windows.context.result", revision, applied });
  try {
    await open();
    const first = voice.sendText(typed(1).id, "Hello");
    socket.receive(accepted(typed(1).id));
    await first; await settle();
    voice.selectMail(sel);
    const lost = press(2);
    await settle();
    const old = contextFrames(socket).at(-1).revision, before = contextFrames(socket).length;
    t.mock.timers.tick(500);
    await assert.rejects(lost, new Error(refusals.mail));
    answer(old);
    await voice.refresh();
    await settle();
    assert.equal(contextFrames(socket).length, before, "no automatic retry");
    assert.equal(textFrames(socket).length, 1);
    const retry = press(3);
    await settle();
    const fresh = contextFrames(socket).at(-1);
    assert.ok(fresh.revision > old, "timeout must expire the offered revision");
    assert.deepEqual(fresh.mailSelection, sel);
    answer(old, false); answer(old);
    await settle();
    assert.equal(textFrames(socket).length, 1);
    answer(fresh.revision); answer(fresh.revision);
    await settle();
    assert.deepEqual(textFrames(socket).map(x => x.clientMessageId), [typed(1).id, typed(3).id]);
    socket.receive(accepted(typed(3).id));
    assert.equal((await retry).status, "accepted");
    voice.selectMail({ ...sel, revision: "edited" });
    const interrupted = voice.sendText(typed(4).id, "Improve again", { expectedMail: { ...sel, revision: "edited" } });
    await settle();
    const last = contextFrames(socket).at(-1).revision;
    socket.close();
    answer(last);
    await assert.rejects(interrupted, new Error(refusals.mail));
    assert.equal(textFrames(socket).length, 2, "a closed socket's acknowledgement cannot submit");
  } finally { voice.reset(); }
});

test("an explicit Mail assist waits for the selected revision, never follows a later selection or a refusal", async () => {
  const { socket, voice, open } = boundCall(true);
  const draft = { ...sel, messageId: "draftB" };
  try {
    voice.selectMail(sel);
    await open();
    const first = typed(1), sent = voice.sendText(first.id, first.text);
    socket.receive(accepted(first.id));
    await sent; await settle();
    const press = i => voice.sendText(typed(i).id, "Improve the wording of this draft.", { expectedMail: draft });
    assert.throws(() => press(2), new Error(refusals.mail));
    voice.selectMail(draft);
    const moved = press(2);
    await settle();
    assert.equal(textFrames(socket).length, 1);
    voice.selectMail({ ...draft, revision: "C" });
    await assert.rejects(moved, new Error(refusals.mail));
    await settle();
    voice.selectMail(draft);
    const refused = press(3);
    await settle();
    const answer = applied => socket.receive({ type: "jarvis.voice.windows.context.result", revision: contextFrames(socket).at(-1).revision, applied });
    answer(false);
    await assert.rejects(refused, new Error(refusals.mail));
    const retry = press(4);
    await settle();
    assert.deepEqual(contextFrames(socket).at(-1).mailSelection, draft);
    assert.equal(textFrames(socket).length, 1);
    answer(true);
    await settle();
    assert.deepEqual(textFrames(socket).map(frame => frame.clientMessageId), [first.id, typed(4).id]);
    socket.receive(accepted(typed(4).id));
    assert.equal((await retry).status, "accepted");
  } finally { voice.reset(); }
});

test("a new surface or a refused update sends the selected email again, because the server dropped it", async () => {
  const c = await sharingCall();
  const selection = { accountId: "a1", threadId: "t1", messageId: "m2", revision: "msg-rev-3" };
  const context = revision => ({ type: "jarvis.voice.windows.context", revision, windowsOrigin: c.origin(c.B), mailSelection: selection });
  try {
    c.voice.selectMail(selection);
    await c.voice.start(c.feed.captureOrigin());
    const [socket] = c.sockets;
    socket.receive({ type: "jarvis.session.ready", sessionId: "voice", windowsVoiceContextUpdates: true });
    c.voice.send(mic); c.voice.send(audio);
    await c.focus(c.B);
    assert.deepEqual(socket.sent.at(-1), context(1));
    socket.receive({ type: "jarvis.voice.windows.context.result", revision: 1, applied: false });
    await c.focus(c.B);
    assert.deepEqual(socket.sent.at(-1), context(2));
  } finally { await c.close(); }
});

test("the interrupt capability is passed on only as exactly true, and only from a well-formed ready", async () => {
  for (const [ready, expected] of [[{ interruptResponse: true }, true], [{ interruptResponse: false }, false], [{}, false], [{ interruptResponse: "yes" }, undefined]]) {
    const { socket, events, voice } = textCall();
    try {
      await voice.start();
      socket.receive(sessionReady);
      socket.receive({ ...textReady, ...ready });
      const forwarded = events.find(e => e.type === "jarvis.voice.input_text.ready");
      assert.equal(forwarded?.interruptResponse, expected);
    } finally { voice.reset(); }
  }
});

const suspendedReady = { ...textReady, acceptsMicrophoneSuspended: true };
const suspendedFrames = socket => textFrames(socket).map(frame => "microphoneSuspended" in frame ? frame.microphoneSuspended : undefined);

test("microphoneSuspended is advertised only as exactly true, and a malformed capability makes the whole ready unusable", async () => {
  for (const [ready, expected] of [[{ acceptsMicrophoneSuspended: true }, true], [{ acceptsMicrophoneSuspended: false }, false], [{}, false], [{ acceptsMicrophoneSuspended: "yes" }, undefined]]) {
    const { socket, events, voice } = textCall();
    try {
      await voice.start();
      socket.receive(sessionReady);
      socket.receive({ ...textReady, ...ready });
      assert.equal(events.find(e => e.type === "jarvis.voice.input_text.ready")?.acceptsMicrophoneSuspended, expected);
    } finally { voice.reset(); }
  }
});

test("microphoneSuspended rides one Send frame only on a connection that advertised it, with the microphone open and the live signal true", async () => {
  const { socket, voice } = textCall();
  const signal = { microphoneSuspended: true };
  const send = async (n, extra, receipt = id => accepted(id)) => {
    const { id, text } = typed(n);
    const result = voice.sendText(id, text, extra);
    socket.receive(receipt(id));
    return { id, result: await result };
  };
  try {
    await voice.start();
    socket.receive(sessionReady);
    socket.receive(suspendedReady);
    // The connection starts muted and a manual mute sends `microphone.muted`: neither is a suspension, so the key is left out.
    await send(1, signal);
    voice.send(mic);
    voice.send({ type: "jarvis.microphone.muted" });
    await send(2, signal);
    voice.send(mic);
    // Only an exact `true` from the renderer counts; anything else, and a Send with no signal, leaves it out.
    for (const [n, extra] of [[3, undefined], [4, {}], [5, { microphoneSuspended: false }], [6, { microphoneSuspended: "true" }], [7, { microphoneSuspended: 1 }]]) await send(n, extra);
    // The claim is read per frame and remembered nowhere: it rides this Send and not the next.
    const yes = await send(8, signal);
    assert.equal(yes.result.status, "accepted");
    await send(9);
    assert.deepEqual(suspendedFrames(socket), [undefined, undefined, undefined, undefined, undefined, undefined, undefined, true, undefined]);
    assert.deepEqual(textFrames(socket)[7], { type: "jarvis.voice.input_text", clientMessageId: typed(8).id, text: typed(8).text, microphoneSuspended: true }, "the exact serialized frame: one extra boolean and nothing else");
    assert.equal(textFrames(socket).length, 9, "one frame per Send, no replay");
  } finally { voice.reset(); }
});

test("a refused suspended Send is one frame with no retry, the receipt settles once, and the next Send re-reads the signal", async () => {
  const { socket, voice } = textCall();
  const signal = { microphoneSuspended: true };
  try {
    await voice.start();
    socket.receive(sessionReady);
    socket.receive(suspendedReady);
    voice.send(mic);
    const { id, text } = typed(1);
    const refused = voice.sendText(id, text, signal);
    socket.receive(rejected(id, "busy"));
    assert.deepEqual(await refused, { status: "rejected", reason: "busy" });
    socket.receive(rejected(id, "busy"));
    await settle();
    assert.equal(textFrames(socket).length, 1, "a rejection is never retried by the client");
    // The draft is kept by the caller and may be sent again under the same id; the claim is evaluated again, now false.
    const again = voice.sendText(id, text);
    socket.receive(accepted(id, "msg-1"));
    assert.deepEqual(await again, { status: "accepted", messageId: "msg-1" });
    assert.deepEqual(suspendedFrames(socket), [true, undefined]);
    // A replayed accepted receipt for the same id changes nothing.
    socket.receive(accepted(id, "msg-1"));
    await settle();
    assert.equal(textFrames(socket).length, 2);
  } finally { voice.reset(); }
});

test("microphoneSuspended is per connection: a reconnect forgets it until the new ready advertises it, and an older relay never gets the key", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sockets = [], events = [];
  const voice = createVoiceTransport({ origin: "https://jarvis.example", owner: async () => ({ token: "example-token" }), emit: e => events.push(e),
    connect: () => { const socket = new Socket(); sockets.push(socket); return socket; } });
  const signal = { microphoneSuspended: true };
  const reconnect = async () => {
    sockets.at(-1).close();
    t.mock.timers.tick(1000);
    await new Promise(resolve => setImmediate(resolve));
  };
  try {
    await voice.start();
    sockets[0].receive(sessionReady); sockets[0].receive(suspendedReady);
    voice.send(mic);
    const first = typed(1);
    const sentFirst = voice.sendText(first.id, first.text, signal);
    sockets[0].receive(accepted(first.id));
    await sentFirst;
    assert.deepEqual(suspendedFrames(sockets[0]), [true]);
    // Reconnect to an older relay: no capability, so even a live signal is not sent, and the microphone must be reopened anyway.
    await reconnect();
    assert.equal(sockets.length, 2);
    sockets[1].receive(sessionReady); sockets[1].receive(textReady);
    voice.send(mic);
    const second = typed(2);
    const sentSecond = voice.sendText(second.id, second.text, signal);
    sockets[1].receive(accepted(second.id));
    await sentSecond;
    assert.deepEqual(suspendedFrames(sockets[1]), [undefined], "an older relay would answer the unknown key with an invalid receipt");
    // A relay that advertises it again on the third connection: the microphone is muted until the renderer says it is active again.
    await reconnect();
    assert.equal(sockets.length, 3);
    sockets[2].receive(sessionReady);
    assert.throws(() => voice.sendText(typed(3).id, typed(3).text, signal), /not ready for a typed message/, "nothing is sent before this connection's own ready");
    sockets[2].receive(suspendedReady);
    const third = typed(3);
    const beforeMic = voice.sendText(third.id, third.text, signal);
    sockets[2].receive(rejected(third.id, "busy"));
    await beforeMic;
    voice.send(mic);
    const afterMic = voice.sendText(third.id, third.text, signal);
    sockets[2].receive(accepted(third.id));
    await afterMic;
    assert.deepEqual(suspendedFrames(sockets[2]), [undefined, true]);
    assert.equal(sockets.reduce((count, socket) => count + textFrames(socket).length, 0), 4, "no frame crossed to another connection");
  } finally { voice.reset(); }
});

test("the first typed frame that binds the call carries microphoneSuspended with its origin only when the microphone is open", async () => {
  const { socket, voice } = boundCall(true);
  try {
    await voice.start(capture);
    socket.receive({ type: "jarvis.session.ready", sessionId: "7", timingVersion: 1, windowsVoiceContextUpdates: true });
    socket.receive(suspendedReady);
    voice.send(mic);
    const { id, text } = typed();
    const result = voice.sendText(id, text, { microphoneSuspended: true });
    assert.deepEqual(textFrames(socket), [{ type: "jarvis.voice.input_text", clientMessageId: id, text, windowsOrigin: where, microphoneSuspended: true }]);
    socket.receive(accepted(id));
    await result;
  } finally { voice.reset(); }
});

test("a rejected first typed message keeps the binding for the first audio or the next text, and the grant is revoked when Dan moves away while waiting", async () => {
  for (const next of ["audio", "text"]) {
    const { socket, events, voice, open } = boundCall(false);
    try {
      voice.selectMail(sel);
      await open();
      const first = typed(1), second = typed(2);
      const result = voice.sendText(first.id, first.text);
      socket.receive(rejected(first.id, "busy"));
      assert.deepEqual(await result, { status: "rejected", reason: "busy" });
      assert.deepEqual(gates(events).map(e => e.waiting), [true, false]);
      voice.send(mic);
      if (next === "audio") {
        voice.send(audio);
        assert.deepEqual(audioFrames(socket), [{ ...audio, windowsOrigin: where, windowsTabGrant: "grant-1", mailSelection: sel, timingVersion: 1 }]);
      } else {
        const again = voice.sendText(first.id, first.text);
        assert.equal(textFrames(socket).at(-1).windowsOrigin?.tabId, "tab-1", "the same id may be sent again after a rejection, still binding");
        socket.receive(accepted(first.id));
        await again; await settle();
        voice.send(audio);
        assert.deepEqual(audioFrames(socket), [{ ...audio, timingVersion: 1 }]);
      }
    } finally { voice.reset(); }
  }
  const { socket, revoked, state, voice, open } = boundCall(false);
  try {
    await open();
    const { id, text } = typed();
    void voice.sendText(id, text);
    state.capture = { ...capture, share: undefined };
    await voice.refresh();
    assert.deepEqual(revoked, [["tab-1", "grant-1"]], "a grant the call was about to bind is revoked the moment Dan stops sharing");
    assert.equal(textFrames(socket).length, 1);
  } finally { voice.reset(); }
});

test("a first typed message with no answer is never replayed: its grant is revoked, the connection is replaced and the microphone is released", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sockets = [], events = [], revoked = [];
  const origins = { captureOrigin: () => capture, resolveOrigin: async () => where, liveGrant: c => c.share?.windowsTab.grant };
  const voice = createVoiceTransport({ origin: "https://jarvis.example", owner: async () => ({ token: "example-token" }), origins, emit: e => events.push(e), receiptWait: 500,
    revokeShare: (tab, grant) => revoked.push([tab, grant]), connect: () => { const socket = new Socket(); sockets.push(socket); return socket; } });
  const { id, text } = typed();
  try {
    await voice.start(capture);
    sockets[0].receive(sessionReady); sockets[0].receive(textReady);
    const result = voice.sendText(id, text);
    t.mock.timers.tick(500);
    assert.deepEqual(await result, { status: "unconfirmed" });
    assert.deepEqual(revoked, [["tab-1", "grant-1"]]);
    assert.equal(gates(events).at(-1).waiting, false);
    assert.equal(sockets[0].readyState, 3, "the binding the server may hold is not reused");
    t.mock.timers.tick(1000);
    await settle();
    assert.equal(sockets.length, 2);
    sockets[1].receive(sessionReady); sockets[1].receive(textReady);
    sockets[0].receive(accepted(id));
    assert.equal(textFrames(sockets[1]).length, 0);
    assert.throws(() => voice.sendText(id, text), /may already have that message/);
    assert.equal(events.some(e => e.type === "jarvis.voice.input_text.late"), false);
  } finally { voice.reset(); }
});

test("typing on a call that already heard the user, or whose binding is taken, carries no origin and holds no microphone", async () => {
  const { socket, events, voice, open } = boundCall(true);
  try {
    await open();
    voice.send(mic); voice.send(audio);
    const { id, text } = typed();
    const result = voice.sendText(id, text);
    assert.deepEqual(textFrames(socket), [{ type: "jarvis.voice.input_text", clientMessageId: id, text }]);
    assert.equal(gates(events).length, 0);
    socket.receive(accepted(id));
    await result;
    voice.send(audio);
    assert.deepEqual(audioFrames(socket).at(-1), audio);
  } finally { voice.reset(); }
});

// ---- Stopping one running lookup (local pin 86f720d28; withdrawn `joins` 16dc06243) --------------------------------------------------
import { controlReadyType, workActiveType, validControlReady, validWorkActive, validStopResult, stopFrame, lookupsAfterActive, lookupsAfterStop, lookupStateAfter, stopNotice } from "../shared/voice-work-wire.mjs";

const controlReady = { type: controlReadyType, workStop: true };
const pair = (n = 1) => ({ callId: "call_" + n, responseId: "resp_" + n });
const active = (...work) => ({ type: workActiveType, work });
const stopResult = (fields, status = "stopped") => ({ type: "jarvis.voice.work.stop.result", status, ...fields });
const stopFrames = socket => socket.sent.filter(frame => frame.type === "jarvis.voice.work.stop");
const workEvents = events => events.filter(e => e.type === workActiveType || e.type === controlReadyType || e.type === "jarvis.voice.work.stop.result");
/** An ordinary call over fresh stand-in sockets, one per connection, so a reconnect and a replaced call are real ones. `home` adds the origin a Home call needs. */
function workCall({ home = false, ...options } = {}) {
  const sockets = [], events = [];
  const origins = home ? { captureOrigin: () => capture, resolveOrigin: async () => where, liveGrant: () => "grant-1" } : undefined;
  const voice = createVoiceTransport({ origin: "https://jarvis.example", owner: async () => ({ token: "example-token" }), origins, emit: e => events.push(e),
    connect: () => { const socket = new Socket(); sockets.push(socket); return socket; }, ...options });
  const ready = (n = 0) => { sockets[n].receive(sessionReady); sockets[n].receive(textReady); sockets[n].receive(controlReady); };
  return { sockets, events, voice, ready };
}

test("a lookup can be stopped only after this connection's own control.ready: never from input_text.ready, a malformed frame or an unbound Home call", async () => {
  const { sockets, events, voice, ready } = workCall();
  const p = pair();
  try {
    await voice.start();
    sockets[0].receive(sessionReady); sockets[0].receive(textReady);
    sockets[0].receive(active(p));
    assert.throws(() => voice.stopWork(p.callId, p.responseId), /cannot stop a single lookup/, "input_text.ready is not the capability");
    for (const bad of [{ ...controlReady, workStop: "true" }, { ...controlReady, workStop: false }, { type: controlReadyType }, { ...controlReady, extra: 1 }, { ...controlReady, joins: false }, { ...controlReady, joins: "yes" }]) sockets[0].receive(bad);
    sockets[0].receive(active(p));
    assert.throws(() => voice.stopWork(p.callId, p.responseId), /cannot stop a single lookup/);
    assert.deepEqual(workEvents(events), [], "nothing about it reaches the renderer before the capability");
    sockets[0].receive({ ...controlReady, joins: true });
    assert.deepEqual(events.at(-1), controlReady, "`joins` is never passed on");
    assert.throws(() => voice.stopWork(p.callId, p.responseId), /not running any more/, "the announced set is still empty");
    sockets[0].receive(active(p));
    assert.throws(() => voice.stopWork("call_9", "resp_9"), /not running any more/, "a pair the server did not announce");
    assert.throws(() => voice.stopWork("call 1", "resp_1"), /could not name/);
    assert.throws(() => voice.stopWork(p.callId), /could not name/, "both ids always go");
    assert.equal(stopFrames(sockets[0]).length, 0);
    assert.equal(sockets[0].sent.length, 0, "nothing at all was sent");
  } finally { voice.reset(); }
  // Only the bound Home call can stop its announced lookup. A later call has its own capability.
  const home = workCall({ home: true });
  try {
    await home.voice.start(capture, ref);
    home.sockets[0].receive(capable); home.sockets[0].receive(controlReady); home.sockets[0].receive(active(p));
    assert.throws(() => home.voice.stopWork(p.callId, p.responseId), /Home message/);
    assert.deepEqual(workEvents(home.events), [], "Home is not bound yet");
    assert.equal(home.sockets[0].sent.length, 0);
    home.voice.send(mic);
    home.voice.send(audio);
    home.sockets[0].receive({ type: "jarvis.voice.home_briefing", status: "bound" });
    home.sockets[0].receive(controlReady);
    home.sockets[0].receive(active(p));
    assert.throws(() => home.voice.stopWork(p.callId, "resp_other"), /not running any more/);
    const first = home.voice.stopWork(p.callId, p.responseId);
    assert.deepEqual(stopFrames(home.sockets[0]), [{ type: "jarvis.voice.work.stop", ...p }]);
    home.sockets[0].receive(stopResult(p));
    assert.deepEqual(await first, { status: "stopped" });
    home.voice.reset();
    await home.voice.start();
    home.ready(1); home.sockets[1].receive(active(p));
    const stopping = home.voice.stopWork(p.callId, p.responseId);
    assert.deepEqual(stopFrames(home.sockets[1]), [{ type: "jarvis.voice.work.stop", ...p }]);
    assert.equal(stopFrames(home.sockets[0]).length, 1, "nothing else reached the old call");
    home.sockets[1].receive(stopResult(p));
    assert.deepEqual(await stopping, { status: "stopped" });
  } finally { home.voice.reset(); }
});

test("two lookups are stopped one at a time by their own pair, and only a result for this connection and that pair settles one", async () => {
  const { sockets, events, voice, ready } = workCall();
  const a = pair(1), b = pair(2);
  try {
    await voice.start(); ready();
    const socket = sockets[0];
    socket.receive(active(a, b));
    assert.deepEqual(events.at(-1), active(a, b));
    const first = voice.stopWork(a.callId, a.responseId);
    assert.deepEqual(stopFrames(socket), [{ type: "jarvis.voice.work.stop", ...a }], "the pair exactly as announced, and only that one");
    assert.equal(voice.stopWork(a.callId, a.responseId), first, "a second press while it waits shares the one frame");
    assert.equal(stopFrames(socket).length, 1);
    let settled = false;
    void first.then(() => { settled = true; });
    // Not this pair, not this response, no response, malformed, or the other lookup: none of these is a result for the first one.
    for (const wrong of [stopResult({ callId: a.callId, responseId: "resp_x" }), stopResult({ callId: a.callId }), stopResult(b), stopResult({ callId: "call_9", responseId: "resp_9" }),
      stopResult({ ...a, extra: 1 }), stopResult(a, "done"), stopResult({ ...a, reason: "x" }), stopResult({ ...a, responseId: "bad id" })]) socket.receive(wrong);
    await settle();
    assert.equal(settled, false);
    socket.receive(stopResult(a));
    assert.deepEqual(await first, { status: "stopped" });
    const second = voice.stopWork(b.callId, b.responseId);
    assert.deepEqual(stopFrames(socket).map(({ callId }) => callId), [a.callId, b.callId]);
    socket.receive(stopResult(b, "not_running"));
    assert.deepEqual(await second, { status: "not_running" });
    assert.deepEqual(workEvents(events).map(e => e.type), [controlReadyType, workActiveType], "a result is carried by the promise, never forwarded");
    // The announced array replaces the set; `[]` clears it, and then nothing can be stopped.
    socket.receive(active(a)); socket.receive(active(b));
    assert.throws(() => voice.stopWork(a.callId, a.responseId), /not running any more/);
    socket.receive(active());
    assert.deepEqual(events.at(-1), active());
    assert.throws(() => voice.stopWork(b.callId, b.responseId), /not running any more/);
    socket.receive({ type: workActiveType, work: [a, { callId: "bad id", responseId: "r" }] });
    socket.receive({ type: workActiveType, work: [a], extra: 1 });
    assert.deepEqual(events.at(-1), active(), "an invalid announcement changes nothing");
  } finally { voice.reset(); }
});

test("a rejected stop says which kind, a result that never comes is unconfirmed, and a late result is dropped and never resent", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { sockets, events, voice, ready } = workCall({ stopWait: 500 });
  const a = pair(1), b = pair(2);
  try {
    await voice.start(); ready();
    const socket = sockets[0];
    socket.receive(active(a, b));
    const notReady = voice.stopWork(a.callId, a.responseId);
    socket.receive(stopResult(a, "rejected"));
    await settle();
    socket.receive(stopResult({ ...a, reason: "not_ready" }, "rejected"));
    assert.deepEqual(await notReady, { status: "rejected", reason: "not_ready" });
    // `invalid` names no pair: it settles the one stop this connection has open, and nothing when two are open.
    const invalid = voice.stopWork(a.callId, a.responseId);
    socket.receive(stopResult({ reason: "invalid" }, "rejected"));
    assert.deepEqual(await invalid, { status: "rejected", reason: "invalid" });
    const one = voice.stopWork(a.callId, a.responseId), two = voice.stopWork(b.callId, b.responseId);
    socket.receive(stopResult({ reason: "invalid" }, "rejected"));
    socket.receive(stopResult({ ...a, reason: "invalid" }, "rejected"));
    t.mock.timers.tick(500);
    assert.deepEqual([await one, await two], [{ status: "unconfirmed" }, { status: "unconfirmed" }]);
    const frames = stopFrames(socket).length;
    // The result arrives after the wait: nothing settles, nothing shows, and Jarvis does not send the stop again by itself.
    socket.receive(stopResult(a));
    t.mock.timers.tick(5000);
    await settle();
    assert.equal(stopFrames(socket).length, frames);
    assert.deepEqual(workEvents(events).map(e => e.type), [controlReadyType, workActiveType]);
    // Dan's own second press on the same connection is a new frame for the same pair, and it still needs its own result.
    const again = voice.stopWork(a.callId, a.responseId);
    assert.equal(stopFrames(socket).length, frames + 1);
    socket.receive(stopResult(a));
    assert.deepEqual(await again, { status: "stopped" });
  } finally { voice.reset(); }
});

test("a stop cuts no audio and sends nothing else: audio, playback and a later reply pass as before, and no result is forwarded", async () => {
  const { sockets, events, voice, ready } = workCall();
  const a = pair(1), b = pair(2);
  try {
    await voice.start(); ready();
    const socket = sockets[0];
    voice.send(mic); voice.send(audio);
    socket.receive({ type: "jarvis.voice.response.started", responseId: "reply_1" });
    socket.receive(active(a, b));
    const before = socket.sent.length, seen = events.length;
    const stopping = voice.stopWork(a.callId, a.responseId);
    assert.deepEqual(socket.sent.slice(before), [{ type: "jarvis.voice.work.stop", ...a }], "exactly one frame: no microphone, audio, playback, share or context frame");
    // While it waits: the microphone keeps streaming, a playback end goes through, and the server's own audio events reach the renderer untouched.
    voice.send(audio); voice.send({ type: "jarvis.voice.playback.completed", responseId: "reply_1", audible: true });
    socket.receive({ type: "jarvis.voice.audio.delta", responseId: "reply_1", delta: "AAAA" });
    socket.receive({ type: "jarvis.voice.response.cancelled", responseId: "reply_1" });
    assert.deepEqual(socket.sent.slice(before + 1).map(frame => frame.type), ["jarvis.voice.input_audio.append", "jarvis.voice.playback.completed"]);
    assert.deepEqual(events.slice(seen).map(e => e.type), ["jarvis.voice.audio.delta", "jarvis.voice.response.cancelled"]);
    assert.deepEqual(workEvents(events.slice(seen)), [], "the stop changed no announced set by itself");
    socket.receive(stopResult(a));
    assert.deepEqual(await stopping, { status: "stopped" });
    assert.equal(events.length, seen + 2, "the result is not forwarded");
    // The other lookup is unrelated work: it is still announced, still stoppable, and a replacement set removes only what it leaves out.
    socket.receive(active(b));
    const other = voice.stopWork(b.callId, b.responseId);
    socket.receive(stopResult(b));
    assert.deepEqual(await other, { status: "stopped" });
    // A typed message goes the same way, on the same socket, with no stop frame beside it.
    const { id, text } = typed();
    const sent = voice.sendText(id, text);
    socket.receive(accepted(id));
    assert.equal((await sent).status, "accepted");
    assert.deepEqual(stopFrames(socket).map(({ callId }) => callId), [a.callId, b.callId]);
  } finally { voice.reset(); }
});

test("a reconnect and ending the call clear the capability and the set, settle a waiting stop unconfirmed and send nothing to the new connection", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { sockets, voice, ready } = workCall();
  const a = pair(1);
  const reconnect = async () => { sockets.at(-1).close(); t.mock.timers.tick(1000); await settle(); };
  try {
    await voice.start(); ready(0);
    sockets[0].receive(active(a));
    const waiting = voice.stopWork(a.callId, a.responseId);
    await reconnect();
    assert.deepEqual(await waiting, { status: "unconfirmed" });
    assert.equal(sockets.length, 2);
    assert.throws(() => voice.stopWork(a.callId, a.responseId), /reconnecting/, "the new connection has not advertised it");
    sockets[1].receive(sessionReady); sockets[1].receive(textReady);
    sockets[1].receive(active(a));
    assert.throws(() => voice.stopWork(a.callId, a.responseId), /cannot stop a single lookup/, "a set before this connection's own control.ready counts for nothing");
    sockets[1].receive(controlReady);
    assert.throws(() => voice.stopWork(a.callId, a.responseId), /not running any more/, "the old set did not survive");
    sockets[0].receive(stopResult(a));
    assert.equal(stopFrames(sockets[1]).length, 0, "no stop was sent into the fresh call");
    // An older server on the next connection never advertises it, so a stop is refused locally and no unsupported frame goes out.
    await reconnect();
    sockets[2].receive(sessionReady); sockets[2].receive(textReady); sockets[2].receive(active(a));
    assert.throws(() => voice.stopWork(a.callId, a.responseId), /cannot stop a single lookup/);
    assert.equal(sockets.reduce((count, socket) => count + stopFrames(socket).length, 0), 1, "the one frame ever sent went to the first connection");
    sockets[2].receive(controlReady); sockets[2].receive(active(a));
    const last = voice.stopWork(a.callId, a.responseId);
    voice.stop();
    assert.deepEqual(await last, { status: "unconfirmed" });
    assert.throws(() => voice.stopWork(a.callId, a.responseId), /Start Voice/);
  } finally { voice.reset(); }
});

test("the work-stop wire accepts only the pinned shapes, and the shown set follows the announced one", () => {
  const a = pair(1), b = pair(2);
  assert.equal(validControlReady(controlReady), true);
  assert.equal(validControlReady({ ...controlReady, joins: true }), true, "tolerated and never used");
  for (const bad of [null, [], "x", { type: controlReadyType }, { ...controlReady, workStop: 1 }, { ...controlReady, joins: 1 }, { ...controlReady, x: 1 }, { ...controlReady, type: "jarvis.voice.input_text.ready" }]) assert.equal(validControlReady(bad), false);
  assert.deepEqual(validWorkActive(active(a, b, a)), [a, b], "a repeated pair counts once");
  assert.deepEqual(validWorkActive(active()), []);
  for (const bad of [{ type: workActiveType }, { type: workActiveType, work: "x" }, { ...active(a), extra: 1 }, active({ callId: "c" }), active({ ...a, extra: 1 }), active({ callId: "bad id", responseId: "r" }), active(a, null)]) assert.equal(validWorkActive(bad), null);
  assert.equal(validWorkActive(active(...Array.from({ length: 201 }, (_, i) => pair(i)))), null);
  assert.deepEqual(stopFrame(a.callId, a.responseId), { type: "jarvis.voice.work.stop", ...a });
  assert.equal(stopFrame(a.callId, undefined), null);
  assert.deepEqual(validStopResult(stopResult(a)), { status: "stopped", ...a });
  assert.deepEqual(validStopResult(stopResult({ callId: a.callId }, "not_running")), { status: "not_running", callId: a.callId });
  assert.deepEqual(validStopResult(stopResult({ ...a, reason: "not_ready" }, "rejected")), { status: "rejected", reason: "not_ready", ...a });
  assert.deepEqual(validStopResult(stopResult({ reason: "invalid" }, "rejected")), { status: "rejected", reason: "invalid" });
  for (const bad of [stopResult({}), stopResult({ ...a, reason: "not_ready" }), stopResult({ reason: "not_ready" }, "rejected"), stopResult(a, "rejected"), stopResult({ ...a, reason: "invalid" }, "rejected"), stopResult({ reason: "other" }, "rejected"), stopResult(a, "ok")]) assert.equal(validStopResult(bad), null);
  // The shown rows follow the announcement; a stop that waits stays waiting, a result moves only its own row, anything but a correlated end leaves it running.
  const shown = lookupsAfterActive([], [a, b]);
  assert.deepEqual(shown.map(row => row.state), ["running", "running"]);
  const waiting = lookupsAfterStop(shown, a.callId, a.responseId, "stopping");
  assert.deepEqual(lookupsAfterActive(waiting, [b, a]).map(row => [row.callId, row.state]), [[b.callId, "running"], [a.callId, "stopping"]]);
  assert.deepEqual(lookupsAfterActive(waiting, []), []);
  assert.deepEqual(lookupsAfterStop(waiting, "call_9", "resp_9", "stopped"), waiting);
  assert.deepEqual([lookupStateAfter({ status: "stopped" }), lookupStateAfter({ status: "not_running" }), lookupStateAfter({ status: "unconfirmed" }), lookupStateAfter({ status: "rejected" })], ["stopped", "finished", "running", "running"]);
  assert.equal(stopNotice({ status: "stopped" }), "");
  assert.match(stopNotice({ status: "rejected", reason: "not_ready" }), /Nothing was stopped/);
  assert.match(stopNotice({ status: "unconfirmed" }), /may still be running/);
  assert.equal(stopNotice({ status: "unconfirmed", stale: true }), "", "a result for an ended call says nothing");
});
