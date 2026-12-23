// A message typed during a Live call carries one frame of the shared view. Fakes only: no capture, socket or host.
import test from "node:test";
import assert from "node:assert/strict";
import { createLiveTransport } from "../electron/live-transport.mjs";
import { registerLiveTrial } from "../electron/live-trial-main.mjs";
import { createLiveVoice } from "../shared/live-voice.mjs";
import { voiceKeeper } from "../shared/voice-presses.mjs";
import { refusals } from "../shared/voice-text-wire.mjs";

// Upper case on purpose: the upload and the message must repeat the id exactly.
const id = "0F9C2B7A-1111-4222-8333-AABBCCDDEEFF";
const view = { source: "screen", frame: "/9j/4AAQSkZJRg==" };
const capturedAt = "2026-01-02T03:04:05.1234567+00:00";
const tick = () => new Promise(setImmediate);
const answer = body => ({ json: async () => ({ frameId: "frame-1", capturedAt, turnId: body.turnId }) });

async function typedCall({ acceptsVisualFrame = true, frames = answer } = {}) {
  const sent = [], uploads = [], timers = [], late = [];
  let listeners, conversation = 41;
  const connect = () => {
    const on = listeners = {};
    return { readyState: 1, addEventListener: (type, listener) => { on[type] = listener; }, send: data => sent.push(JSON.parse(data)), close() {} };
  };
  const transport = createLiveTransport({
    origin: "https://jarvis.invalid", owner: async () => ({ token: "t", ownerId: "o" }), connect,
    emit: event => { if (event.type === "jarvis.voice.input_text.late") late.push(event); },
    frames: async (body, signal) => { uploads.push({ body, signal }); return frames(body, signal); },
    receiptWait: 111, after: (ms, run) => { timers.push({ ms, run }); return () => {}; },
  });
  const say = frame => listeners.message({ data: JSON.stringify(frame) });
  const join = async () => {
    const entered = transport.start();
    await tick();
    say({ type: "jarvis.live.entry", experimental: true, scope: "windows", maxSdpChars: 1000, shares: ["screen"] });
    await entered;
    const offered = transport.offer("v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n", undefined, "screen");
    say({ type: "jarvis.live.ready", jarvisSessionId: String(++conversation), grantId: "grant", epoch: 1, sdpAnswer: "v=0", video: true });
    await offered;
    say({ type: "jarvis.voice.input_text.ready", maxChars: 4000, ...(acceptsVisualFrame ? { acceptsVisualFrame: true } : {}) });
  };
  await join();
  const reconnect = async () => { listeners.close({ code: 1006 }); await join(); };
  const typed = () => sent.filter(frame => frame.type === "jarvis.voice.input_text");
  const lapse = () => timers.filter(timer => timer.ms === 111).at(-1).run();
  const receipt = (status, extra) => say({ type: "jarvis.voice.input_text.receipt", clientMessageId: id, status, ...extra });
  return { transport, uploads, typed, lapse, reconnect, receipt, late };
}

test("A server that does not take a view gets the plain message and no upload", async () => {
  const call = await typedCall({ acceptsVisualFrame: false });
  void call.transport.sendText(id, "What is this?", view);
  assert.deepEqual(call.typed(), [{ type: "jarvis.voice.input_text", clientMessageId: id, text: "What is this?" }]);
  assert.equal(call.uploads.length, 0);
});

test("One frame is uploaded for the message, and a retry repeats the same message without another", async () => {
  const call = await typedCall();
  const first = call.transport.sendText(id, "What is this?", view);
  await tick();
  assert.deepEqual(call.uploads.map(upload => upload.body), [{ sessionId: "42", frame: view.frame, turnId: id, mode: "handle" }]);
  assert.deepEqual(call.typed()[0].visual, { source: "screen", turnId: id, frameId: "frame-1", capturedAt });
  call.lapse();
  assert.deepEqual(await first, { status: "unconfirmed" });
  void call.transport.sendText(id, "What is this?");
  await tick();
  assert.deepEqual(call.typed()[1], call.typed()[0]);
  assert.equal(call.uploads.length, 1);
});

test("After a reconnect the same id, words and view go out again, and only 'accepted' settles them", async () => {
  const call = await typedCall();
  const first = call.transport.sendText(id, "What is this?", view);
  await tick();
  await call.reconnect();
  assert.deepEqual(await first, { status: "unconfirmed" });

  // A conflict or a busy call says nothing about whether the first one was stored.
  for (const reason of ["conflict", "busy"]) {
    const again = call.transport.sendText(id, "What is this?", view);
    await tick();
    call.receipt("rejected", { reason });
    assert.deepEqual(await again, { status: "unconfirmed" }, reason);
  }
  const silent = call.transport.sendText(id, "What is this?");
  await tick();
  call.lapse();
  await silent;
  call.receipt("rejected", { reason: "conflict" });
  assert.deepEqual([call.late, call.transport.doubtIds()], [[], [id]]);

  assert.equal(call.typed().length, 4);
  for (const frame of call.typed()) assert.deepEqual(frame, call.typed()[0]);
  assert.equal(call.uploads.length, 1);

  call.receipt("accepted", { messageId: "7" });
  assert.deepEqual([call.late.map(event => event.status), call.transport.doubtIds()], [["accepted"], []]);
});

test("A frame the server does not keep sends nothing, and the next press goes through", async () => {
  for (const bad of [() => Promise.reject(new Error("503")), body => ({ json: async () => ({ frameId: "frame-1", capturedAt, turnId: body.turnId.toLowerCase() }) })]) {
    let failing = true;
    const call = await typedCall({ frames: body => (failing ? bad(body) : answer(body)) });
    await assert.rejects(call.transport.sendText(id, "What is this?", view), { message: refusals.view });
    assert.deepEqual(call.typed(), []);
    failing = false;
    void call.transport.sendText(id, "What is this?", view);
    await tick();
    assert.equal(call.typed()[0].visual.frameId, "frame-1");
  }
});

test("Stop sharing and End abandon a frame still uploading, and its message never leaves", async () => {
  for (const stop of [transport => transport.share("screen", "stopped"), transport => transport.end()]) {
    let release;
    const call = await typedCall({ frames: body => new Promise(resolve => { release = () => resolve(answer(body)); }) });
    const sending = call.transport.sendText(id, "What is this?", view);
    await tick();
    void stop(call.transport);
    await assert.rejects(sending, { message: refusals.view });
    assert.equal(call.uploads[0].signal.aborted, true);
    release();
    await tick();
    assert.deepEqual(call.typed(), []);
  }
});

async function sharingCall({ takesViews = true, send } = {}) {
  const sent = [], looks = [];
  const feed = { source: "screen", label: "Shared window", stream: {}, stop() {} };
  let current = feed;
  const control = createLiveVoice({
    live: {
      providePeer() {},
      start: async () => ({ status: "started", mode: "live", video: true, share: "screen" }),
      share: async () => ({ status: "applied" }),
      state: async () => ({ mode: "idle" }),
      stop: async () => {},
      settleFromHistory: async () => ({ verdicts: [], answers: [] }),
      sendText: async (...args) => { sent.push(args); return send ? send() : { status: "accepted", messageId: "7" }; },
    },
    prepareMicrophone: async () => null,
    openMicrophone: async () => ({ getTracks: () => [] }),
    createPeer: () => ({ close() {} }),
    video: { current: () => current },
    callbacks: { patch() {}, status() {}, error() {}, ended() {} },
  });
  assert.equal(await control.start(), "live");
  control.receive({ type: "jarvis.voice.input_text.ready", maxChars: 4000, ...(takesViews ? { acceptsVisualFrame: true } : {}) });
  const look = () => { looks.push(1); return view; };
  return { control, sent, looks, look, switchFeed: () => { current = { ...feed }; } };
}

// The main-process wiring, from IPC to the socket: a Live call bound to the surface Dan was on, whose next workspace snapshot has not reached it yet.
const session = "7a2c9e10-2222-4333-8444-555566667777";
const app = { surface: "desktop" };
const web = { surface: "browser", tabId: "web-1b2c3d4e-1111-4222-8333-444455556666" };

function placedCall() {
  const handlers = {}, sent = [], uploads = [], event = {};
  let listeners, peerResult, conversation = 41, here = app, frames = answer;
  const say = frame => listeners.message({ data: JSON.stringify(frame) });
  const until = async ready => { for (let turn = 0; turn < 100 && !ready(); turn++) await tick(); assert.ok(ready()); };
  const call = (name, ...args) => handlers[`owner:live-${name}`](event, ...args);
  registerLiveTrial({
    ipcMain: { handle: (name, run) => { handlers[name] = run; }, on: (name, run) => { peerResult = run; } },
    owns: () => true,
    send: (channel, message) => {
      if (channel !== "owner:live-peer" || message.op === "close") return;
      queueMicrotask(() => peerResult(event, { id: message.id, ok: true, ...(message.op === "offer" ? { sdp: "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n", share: "screen" } : {}) }));
    },
    origin: "https://jarvis.invalid",
    owner: async () => ({ token: "t", ownerId: "o" }),
    takeMedia: () => ({}),
    realtime: { start: async () => {}, stop: async () => {}, sendText: async () => {} },
    frames: async body => { uploads.push(body); return frames(body); },
    windows: {
      shared: () => undefined, resolve: async () => ({ origin: { sessionId: session, ...here } }), follow: async () => ({ sessionId: session, ...here }),
      place: () => JSON.stringify([here.surface, here.tabId ?? null]), revoke: () => {}, holds: () => false,
    },
    transport: { connect: () => { const on = listeners = {}; return { readyState: 1, addEventListener: (type, listener) => { on[type] = listener; }, send: data => sent.push(JSON.parse(data)), close() {} }; } },
    after: () => () => {},
  });
  const offers = () => sent.filter(frame => frame.type === "jarvis.live.offer").length;
  const join = async () => {
    const before = listeners, offered = offers();
    const started = call("start");
    await until(() => listeners !== before);
    say({ type: "jarvis.live.entry", experimental: true, scope: "windows", maxSdpChars: 1000, shares: ["screen"], windowsContext: true, windowsContextUpdates: true });
    await until(() => offers() > offered);
    say({ type: "jarvis.live.ready", jarvisSessionId: String(++conversation), grantId: "grant", epoch: 1, sdpAnswer: "v=0", video: true });
    assert.equal((await started).status, "started");
    say({ type: "jarvis.voice.input_text.ready", maxChars: 4000, acceptsVisualFrame: true });
  };
  const wire = () => sent.filter(frame => frame.type === "jarvis.live.windows.context" || frame.type === "jarvis.voice.input_text");
  return {
    join, wire, uploads, until,
    typed: () => sent.filter(frame => frame.type === "jarvis.voice.input_text"),
    send: () => call("text", id, "What is this?", view),
    go: next => { here = next; },
    upload: next => { frames = next; },
    drop: () => listeners.close({ code: 1006 }),
    receipt: (status, extra) => say({ type: "jarvis.voice.input_text.receipt", clientMessageId: id, status, ...extra }),
  };
}

test("The host is told the active surface before it gets the typed message and its frame", async () => {
  const call = placedCall();
  await call.join();
  call.go(web);
  void call.send();
  await call.until(() => call.typed().length === 1);
  assert.deepEqual(call.wire().map(frame => frame.type), ["jarvis.live.windows.context", "jarvis.voice.input_text"]);
  assert.deepEqual(call.wire()[0].windowsOrigin, { sessionId: session, ...web });
  assert.equal(call.typed()[0].visual.frameId, "frame-1");
});

test("Moving while the frame uploads sends nothing, and the next press takes a new frame", async () => {
  const call = placedCall();
  await call.join();
  let release;
  call.upload(body => new Promise(resolve => { release = () => resolve(answer(body)); }));
  const first = call.send();
  await call.until(() => release);
  call.go(web);
  release();
  await assert.rejects(first, { message: refusals.moved });
  assert.deepEqual(call.typed(), []);
  call.upload(answer);
  void call.send();
  await call.until(() => call.typed().length === 1);
  assert.equal(call.uploads.length, 2);
});

test("A retry in a later call goes only from the surface it was first sent from, verbatim", async () => {
  const call = placedCall();
  await call.join();
  const first = call.send();
  await call.until(() => call.typed().length === 1);
  call.drop();
  assert.deepEqual(await first, { status: "unconfirmed" });

  call.go(web);
  await call.join();
  await assert.rejects(call.send(), { message: refusals.movedRetry });
  assert.equal(call.typed().length, 1);

  call.go(app);
  const again = call.send();
  await call.until(() => call.typed().length === 2);
  assert.deepEqual(call.typed()[1], call.typed()[0]);
  assert.equal(call.wire().at(-2).windowsOrigin.surface, "desktop");
  assert.equal(call.uploads.length, 1);
  call.receipt("rejected", { reason: "conflict" });
  assert.deepEqual([await again, call.typed().length], [{ status: "unconfirmed" }, 2]);
});

test("The preview is read once on Send, and only while the call takes a view and shares that feed", async () => {
  const taking = await sharingCall();
  await taking.control.sendText(id, "What is this?", taking.look);
  assert.deepEqual([taking.sent, taking.looks.length], [[[id, "What is this?", view]], 1]);
  await taking.control.stopVideo();
  await taking.control.sendText(id, "And now?", taking.look);
  assert.deepEqual([taking.sent.at(-1), taking.looks.length], [[id, "And now?"], 1]);

  const older = await sharingCall({ takesViews: false });
  await older.control.sendText(id, "What is this?", older.look);
  assert.deepEqual([older.sent, older.looks.length], [[[id, "What is this?"]], 0]);
});

test("A receipt that arrives after the call ended still says what happened to the message", async () => {
  for (const [status, expected] of [["accepted", "accepted"], ["unconfirmed", "unconfirmed"]]) {
    let release;
    const call = await sharingCall({ send: () => new Promise(resolve => { release = () => resolve({ status, messageId: "7" }); }) });
    const sending = call.control.sendText(id, "What is this?");
    call.control.dispose();
    release();
    const result = await sending;
    assert.deepEqual([result.status, result.stale], [expected, true], status);
  }
});

test("A Live press keeps its id after the call, a Realtime one only on its own connection", () => {
  const keeper = voiceKeeper(() => "new");
  const press = { id, text: "What is this?", owner: "dan", edits: 1, box: 1, chat: 0 };
  for (const [live, expected] of [[true, { id, retry: true }], [false, { id: "new", retry: false }]]) {
    keeper.keep({ ...press, ...(live ? { live } : {}), sessionId: live ? undefined : "7" });
    keeper.lose();
    assert.deepEqual(keeper.claim({ owner: "dan", text: press.text, edits: 1, session: "8" }), expected);
    assert.equal(keeper.claim({ owner: "dan", text: press.text, edits: 2 }).retry, false, "edited words are a new message");
  }
});

test("A sharing call whose view cannot be read says so and sends nothing", async () => {
  const notReady = () => { throw new Error("Wait for the preview or stop sharing."); };
  for (const [name, prepare] of [["preview not ready", call => [call, notReady]], ["another feed selected", call => { call.switchFeed(); return [call, call.look]; }]]) {
    const [call, look] = prepare(await sharingCall());
    assert.deepEqual(await call.control.sendText(id, "What is this?", look), { status: "refused", message: refusals.view }, name);
    assert.deepEqual(call.sent, [], name);
  }
});
