// A message typed during a Live call carries one frame of the shared view. Fakes only: no capture, socket or host.
import test from "node:test";
import assert from "node:assert/strict";
import { createLiveTransport } from "../electron/live-transport.mjs";
import { registerLiveTrial } from "../electron/live-trial-main.mjs";
import { createLiveVoice } from "../shared/live-voice.mjs";
import { voiceKeeper } from "../shared/voice-presses.mjs";
import { refusals } from "../shared/voice-text-wire.mjs";
import { liveTypes } from "../shared/live-wire.mjs";
import { currentFeed, publishFeed, watchFeeds } from "../src/chat/live-video.ts";

// Upper case on purpose: the upload and the message must repeat the id exactly.
const id = "0F9C2B7A-1111-4222-8333-AABBCCDDEEFF";
const view = { source: "screen", frame: "/9j/4AAQSkZJRg==" };
const capturedAt = "2026-01-02T03:04:05.1234567+00:00";
const frameId = "Fr4me-handle_0123456789abcdefXYZ";
const tick = () => new Promise(setImmediate);
const answer = body => ({ json: async () => ({ frameId, capturedAt, turnId: body.turnId }) });
const stamped = (type, epoch, fields) => ({ type, jarvisSessionId: "42", grantId: "grant", epoch, ...fields });

async function typedCall({ windowsMail, acceptsVisualFrame = true, frames = answer } = {}) {
  const sent = [], uploads = [], timers = [], events = [];
  let listeners, listener, conversation = 41, epoch = 0;
  const connect = () => {
    const on = listeners = {};
    return { readyState: 1, addEventListener: (type, listener) => { on[type] = listener; }, send: data => sent.push(JSON.parse(data)), close() {} };
  };
  const transport = createLiveTransport({
    origin: "https://jarvis.invalid", owner: async () => ({ token: "t", ownerId: "o" }), connect,
    emit: event => { events.push(event); listener?.(event); },
    frames: async (body, signal) => { uploads.push({ body, signal }); return frames(body, signal); },
    receiptWait: 111, after: (ms, run) => { timers.push({ ms, run }); return () => {}; },
  });
  const say = frame => listeners.message({ data: JSON.stringify(frame) });
  /** Offers and binds the next epoch, as a first call or a reconnect does. */
  async function ready() {
    const offered = transport.offer("v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n", windowsMail ? { windowsOrigin: { sessionId: id, surface: "desktop" } } : undefined, "screen");
    say(stamped("jarvis.live.ready", ++epoch, { jarvisSessionId: String(conversation), sdpAnswer: "v=0", video: true }));
    await offered;
    say({ type: "jarvis.voice.input_text.ready", maxChars: 4000, ...(acceptsVisualFrame ? { acceptsVisualFrame: true } : {}) });
  }
  /** A new call on a new socket. */
  const join = async () => {
    const entered = transport.start();
    await tick();
    say({ type: "jarvis.live.entry", experimental: true, scope: "windows", maxSdpChars: 1000, shares: ["screen"], ...(windowsMail ? { windowsContext: true, windowsContextUpdates: true, windowsMail } : {}) });
    await entered;
    conversation += 1;
    epoch = 0;
    await ready();
  };
  /** The host binds a share generation; returns what the renderer was told, or undefined when main took none. */
  function bind(shareId = "share-screen-000001", source = "screen") {
    const before = events.length;
    say(stamped("jarvis.live.share.bound", epoch, { jarvisSessionId: String(conversation), source, shareId }));
    return events.slice(before).find(event => event.type === "live.share.bound");
  }
  await join();
  const shared = bind();
  const sample = { ...view, generation: shared.generation };
  const typed = () => sent.filter(frame => frame.type === "jarvis.voice.input_text");
  const lapse = () => timers.filter(timer => timer.ms === 111).at(-1).run();
  /** The rate-limit waits asked for, and the window the latest upload has to finish in. */
  const waits = () => timers.filter(timer => timer.ms === 3000);
  const lapseUpload = () => timers.filter(timer => timer.ms === 15000).at(-1).run();
  const reconnect = async () => { listeners.close({ code: 1006 }); await join(); };
  const receipt = (status, extra) => say({ type: "jarvis.voice.input_text.receipt", clientMessageId: id, status, ...extra });
  const late = () => events.filter(event => event.type === "jarvis.voice.input_text.late");
  /** Hands the page everything main told it, past and future. */
  const listen = run => { listener = run; events.forEach(run); };
  let answered = 0;
  /** The host applies every share control it has not answered yet. */
  function applyShares() {
    const controls = sent.filter(frame => frame.type === liveTypes.share);
    for (const frame of controls.slice(answered)) say(stamped(liveTypes.controlResult, epoch, { jarvisSessionId: String(conversation), for: liveTypes.share, requestId: frame.requestId, result: { status: "applied" } }));
    answered = controls.length;
  }
  const shares = () => sent.filter(frame => frame.type === liveTypes.share).map(frame => frame.state);
  return { transport, sent, timers, uploads, typed, lapse, waits, lapseUpload, say, ready, bind, shared, view: sample, reconnect, receipt, late, listen, applyShares, shares };
}

test("Live selected Mail waits for the current acknowledgment and never retargets a stale press", async () => {
  const { transport, typed, sent, say, receipt, timers } = await typedCall({ windowsMail: true });
  const a = { accountId: "a", threadId: "t", messageId: "m", revision: "r1" };
  const b = { ...a, revision: "r2" };
  const send = selection => transport.sendText(id, "Read this", undefined, undefined, selection);
  const ack = revision => say({ type: liveTypes.windowsContextResult, revision, applied: true });
  transport.selectMail(a);
  assert.deepEqual(sent.at(-1).mailSelection, a);
  const first = send(a);
  transport.selectMail(b);
  ack(1);
  await assert.rejects(first, { message: refusals.mail });
  for (const key of Object.keys(b)) await assert.rejects(send({ ...b, [key]: "other" }), { message: refusals.mail });
  const expired = send(b);
  timers.filter(t => t.ms === 5000).at(-1).run();
  await assert.rejects(expired, { message: refusals.mail });
  ack(2);
  const current = send(b);
  assert.equal(sent.at(-1).revision, 3);
  assert.deepEqual(typed(), []);
  ack(3);
  await tick();
  assert.deepEqual(typed()[0].mailSelection, b);
  receipt("accepted", { messageId: "42" });
  assert.equal((await current).status, "accepted");
  transport.selectMail(null);
  assert.equal(sent.at(-1).mailSelection, null);
  await assert.rejects(send(b), { message: refusals.mail });
  transport.reset();
});

test("A retry of an unconfirmed press says how the Mail selection differs and is never moved to another email", async () => {
  const { transport, typed, sent, say, lapse, receipt } = await typedCall({ windowsMail: true });
  const a = { accountId: "a", threadId: "t", messageId: "m", revision: "r1" };
  const ack = () => say({ type: liveTypes.windowsContextResult, revision: sent.findLast(frame => frame.revision !== undefined).revision, applied: true });
  const send = async press => {
    const held = transport.sendText(press, "Read this");
    await tick();
    return { held };
  };
  const unasked = "11111111-2222-4333-8444-555555555555";
  const plain = await send(unasked);
  lapse();
  assert.equal((await plain.held).status, "unconfirmed");
  transport.selectMail(a);
  ack();
  await assert.rejects(transport.sendText(unasked, "Read this"), { message: refusals.mailRetryNone });
  const first = await send(id);
  lapse();
  assert.equal((await first.held).status, "unconfirmed");
  for (const [selection, message] of [[{ ...a, messageId: "n" }, refusals.mailRetryOther], [null, refusals.mailRetryOther], [{ ...a, revision: "r2" }, refusals.mailRetryChanged]]) {
    transport.selectMail(selection);
    await assert.rejects(transport.sendText(id, "Read this"), { message });
  }
  assert.equal(typed().length, 2, "a refused retry sends nothing");
  transport.selectMail(a);
  ack();
  const retry = await send(id);
  assert.deepEqual(typed()[2].mailSelection, a);
  receipt("accepted", { messageId: "42" });
  assert.equal((await retry.held).status, "accepted");
  transport.reset();
});

test("Live selected Mail refuses an unsupported host without sending unbound text", async () => {
  const { transport, typed } = await typedCall();
  const mail = { accountId: "a", threadId: "t", messageId: "m", revision: "r" };
  transport.selectMail(mail);
  await assert.rejects(transport.sendText(id, "Read this", undefined, undefined, mail), { message: refusals.mail });
  assert.deepEqual(typed(), []);
  transport.reset();
});

/** The page's controller and its real feed registry on top of main's transport, sharing a screen Dan chose before the press. */
async function pageCall({ connecting = () => {} } = {}) {
  const call = await typedCall();
  const owner = {};
  let selected;
  const choose = () => {
    const feed = selected = { source: "screen", label: "Shared window", stream: { getVideoTracks: () => [{ readyState: "live" }] }, stop: () => { if (selected === feed) stopPreview(); } };
    publishFeed(owner, feed);
  };
  const stopPreview = () => { selected = undefined; publishFeed(owner, null); };
  choose();
  const control = createLiveVoice({
    live: {
      providePeer() {},
      start: async () => { connecting({ choose, stopPreview }); return { status: "started", mode: "live", video: true, share: "screen", reserved: ["camera", "screen"] }; },
      share: (source, state) => call.transport.share(source, state),
      sendText: (...args) => call.transport.sendText(...args),
      state: async () => ({ mode: "idle" }),
      stop: async () => {},
      settleFromHistory: async () => ({ verdicts: [], answers: [] }),
    },
    prepareMicrophone: async () => null,
    openMicrophone: async () => ({ getTracks: () => [] }),
    createPeer: () => ({ close() {}, offeredVideo: () => true, stopVideo() {}, attachVideo: async () => {} }),
    video: { current: currentFeed },
    callbacks: { patch() {}, status() {}, error() {}, ended() {} },
  });
  const unwatch = watchFeeds(event => { if (event.type === "gone") control.videoEnded(event.feed); else void control.startVideo(event.feed); });
  assert.equal(await control.start(), "live");
  call.listen(event => control.receive(event));
  const press = () => control.sendText(id, "What is this?", () => ({ source: currentFeed().source, frame: view.frame }));
  /** Send is refused, so the draft stays, and nothing of the message or its picture has left. */
  const held = async when => {
    const pressed = press();
    await tick();
    assert.deepEqual([call.typed(), call.uploads], [[], []], when);
    assert.deepEqual(await pressed, { status: "refused", message: refusals.view }, when);
  };
  const confirmed = async shareId => {
    const pressed = press();
    await tick();
    assert.deepEqual(call.uploads.map(upload => upload.body.liveShareId), [shareId]);
    assert.equal(call.typed()[0].visual.frameId, frameId);
    call.receipt("accepted", { messageId: "9" });
    assert.deepEqual(await pressed, { status: "accepted", messageId: "9" });
  };
  const end = () => { unwatch(); control.dispose(); stopPreview(); };
  return { ...call, control, choose, stopPreview, held, confirmed, end };
}

test("Choosing again before the host answered the last choice keeps the draft until the new share is bound, then sends under its handle", async () => {
  const page = await pageCall();
  try {
    const stopping = page.control.stopVideo();
    page.applyShares();
    await stopping;
    page.choose();
    await page.held("the choice is still being asked for");
    page.stopPreview();
    page.choose();
    await page.held("a new preview shows while the dropped choice is unanswered");
    page.applyShares();
    await tick();
    assert.deepEqual(page.shares(), ["stopped", "started", "stopped", "started"]);
    await page.held("the new choice is not confirmed yet");
    page.bind("share-screen-000003");
    page.applyShares();
    await tick();
    await page.confirmed("share-screen-000003");
  } finally { page.end(); }
});

test("A new preview stopped again before its turn is never asked for", async () => {
  const page = await pageCall();
  try {
    const stopping = page.control.stopVideo();
    page.applyShares();
    await stopping;
    page.choose();
    page.stopPreview();
    page.choose();
    page.stopPreview();
    page.applyShares();
    await tick();
    assert.deepEqual(page.shares(), ["stopped", "started", "stopped"]);
  } finally { page.end(); }
});

test("A preview replaced while the call was connecting is shared as the new choice, never sent as the old one", async () => {
  const page = await pageCall({ connecting: ({ choose, stopPreview }) => { stopPreview(); choose(); } });
  try {
    assert.deepEqual(page.shares(), ["stopped", "started"]);
    await page.held("the new choice is not confirmed yet");
    page.bind("share-screen-000002");
    page.applyShares();
    await tick();
    await page.confirmed("share-screen-000002");
  } finally { page.end(); }
});

test("A server that does not take a view gets the plain message and no upload", async () => {
  const call = await typedCall({ acceptsVisualFrame: false });
  void call.transport.sendText(id, "What is this?", call.view);
  assert.deepEqual(call.typed(), [{ type: "jarvis.voice.input_text", clientMessageId: id, text: "What is this?" }]);
  assert.equal(call.uploads.length, 0);
});

test("One frame is uploaded for the running share, its receipt settles it, and a retry repeats the message without another", async () => {
  const call = await typedCall();
  assert.deepEqual(call.shared, { type: "live.share.bound", source: "screen", generation: call.shared.generation });
  const first = call.transport.sendText(id, "What is this?", call.view);
  await tick();
  assert.deepEqual(call.uploads.map(upload => upload.body), [{ sessionId: "42", frame: view.frame, turnId: id, mode: "handle", liveShareId: "share-screen-000001" }]);
  assert.deepEqual(call.typed()[0].visual, { source: "screen", turnId: id, frameId, capturedAt });
  call.lapse();
  assert.deepEqual(await first, { status: "unconfirmed" });
  // Stop and a reconnect later: the retry is the same message with the same handle, so no new picture leaves.
  void call.transport.share("screen", "stopped");
  call.say(stamped("jarvis.live.session.ended", 1, { reason: "provider", reconnectable: true, retainedCallIds: [] }));
  await call.ready();
  const retry = call.transport.sendText(id, "What is this?");
  await tick();
  assert.deepEqual(call.typed()[1], call.typed()[0]);
  assert.equal(call.uploads.length, 1);
  call.say({ type: "jarvis.voice.input_text.receipt", clientMessageId: id, status: "accepted", messageId: "7" });
  assert.deepEqual(await retry, { status: "accepted", messageId: "7" });
});

test("After a reconnect the same id, words and view go out again, and only 'accepted' settles them", async () => {
  const call = await typedCall();
  const first = call.transport.sendText(id, "What is this?", call.view);
  await tick();
  await call.reconnect();
  assert.deepEqual(await first, { status: "unconfirmed" });

  // A conflict or a busy call says nothing about whether the first one was stored.
  for (const reason of ["conflict", "busy"]) {
    const again = call.transport.sendText(id, "What is this?", call.view);
    await tick();
    call.receipt("rejected", { reason });
    assert.deepEqual(await again, { status: "unconfirmed" }, reason);
  }
  const silent = call.transport.sendText(id, "What is this?");
  await tick();
  call.lapse();
  await silent;
  call.receipt("rejected", { reason: "conflict" });
  assert.deepEqual([call.late(), call.transport.doubtIds()], [[], [id]]);

  assert.equal(call.typed().length, 4);
  for (const frame of call.typed()) assert.deepEqual(frame, call.typed()[0]);
  assert.equal(call.uploads.length, 1);

  call.receipt("accepted", { messageId: "7" });
  assert.deepEqual([call.late().map(event => event.status), call.transport.doubtIds()], [["accepted"], []]);
});

test("A frame the server does not keep sends nothing, and the next press goes through", async () => {
  const ended = () => ({ json: async () => ({ error: "That share ended", code: "share_ended" }) });
  const short = body => ({ json: async () => ({ frameId: "frame-1", capturedAt, turnId: body.turnId }) });
  const otherTurn = body => ({ json: async () => ({ frameId, capturedAt, turnId: body.turnId.toLowerCase() }) });
  for (const bad of [() => Promise.reject(new Error("503")), ended, short, otherTurn]) {
    let failing = true;
    const call = await typedCall({ frames: body => (failing ? bad(body) : answer(body)) });
    const refused = assert.rejects(call.transport.sendText(id, "What is this?", call.view), { message: refusals.view });
    await tick();
    assert.deepEqual(call.typed(), []);
    await refused;
    failing = false;
    void call.transport.sendText(id, "What is this?", call.view);
    await tick();
    assert.equal(call.typed()[0].visual.frameId, frameId);
  }
});

test("Stop sharing, a restart and End abandon a frame still uploading, and its message never leaves", async () => {
  const restart = transport => { void transport.share("screen", "stopped"); return transport.share("screen", "started"); };
  for (const stop of [transport => transport.share("screen", "stopped"), restart, transport => transport.end()]) {
    let release;
    const call = await typedCall({ frames: body => new Promise(resolve => { release = () => resolve(answer(body)); }) });
    const refused = assert.rejects(call.transport.sendText(id, "What is this?", call.view), { message: refusals.view });
    await tick();
    void stop(call.transport);
    assert.equal(call.uploads[0].signal.aborted, true);
    await refused;
    release();
    await tick();
    assert.deepEqual(call.typed(), []);
  }
});

test("A frame that arrives after its share ended, or for a source that is not shared, is never uploaded", async () => {
  const stopped = async call => { void call.transport.share("screen", "stopped"); assert.equal(call.bind(), undefined); };
  const revoked = async call => { call.say(stamped("jarvis.live.share.revoke", 1, { source: "screen", reason: "settings" })); assert.equal(call.bind(), undefined); };
  const reconnecting = async call => { call.say(stamped("jarvis.live.session.ended", 1, { reason: "provider", reconnectable: true, retainedCallIds: [] })); await call.ready(); };
  const restarted = async call => { void call.transport.share("screen", "stopped"); void call.transport.share("screen", "started"); call.bind("share-screen-000002"); };
  const camera = async call => { call.view.source = "camera"; };
  for (const [name, change] of Object.entries({ stopped, revoked, reconnecting, restarted, camera })) {
    const call = await typedCall();
    await change(call);
    const refused = assert.rejects(call.transport.sendText(id, "What is this?", call.view), { message: refusals.view }, name);
    await tick();
    assert.deepEqual([call.uploads.length, call.typed().length], [0, 0], name);
    await refused;
  }
});

test("After a restart, a switch or a reconnect nothing is read until the new share is bound, then under its own handle", async () => {
  const restart = call => { void call.transport.share("screen", "stopped"); void call.transport.share("screen", "started"); };
  const swap = call => { void call.transport.share("screen", "stopped"); void call.transport.share("camera", "started"); };
  const reconnect = async call => { call.say(stamped("jarvis.live.session.ended", 1, { reason: "provider", reconnectable: true, retainedCallIds: [] })); await call.ready(); };
  for (const [name, source, change] of [["restart", "screen", restart], ["switch", "camera", swap], ["reconnect", "screen", reconnect]]) {
    const call = await typedCall();
    await change(call);
    await assert.rejects(call.transport.sendText(id, "What is this?", { ...call.view, source }), { message: refusals.view }, name);
    const next = call.bind("share-after-000000002", source);
    assert.notEqual(next.generation, call.shared.generation, name);
    void call.transport.sendText(id, "What is this?", { ...view, source, generation: next.generation });
    await tick();
    assert.deepEqual([call.uploads.map(upload => upload.body.liveShareId), call.typed().map(frame => frame.visual.source)], [["share-after-000000002"], [source]], name);
  }
});

const limited = (over = {}) => body => ({ status: 429, json: async () => ({ error: "Please wait before inspecting another screen frame.", code: "frame_rate_limited", retryAfterMs: 3000, turnId: body.turnId, ...over }) });

test("A rate-limited frame is uploaded once more after the server's wait, and its message goes out once", async () => {
  const replies = [limited(), answer];
  const call = await typedCall({ frames: body => replies.shift()(body) });
  void call.transport.sendText(id, "And this one?", call.view);
  await tick();
  assert.deepEqual([call.uploads.length, call.typed().length, call.waits().length], [1, 0, 1]);
  await assert.rejects(call.transport.sendText("1F9C2B7A-1111-4222-8333-AABBCCDDEEFF", "Again", call.view), { message: refusals.pending });
  call.waits()[0].run();
  await tick();
  assert.equal(call.uploads.length, 2);
  assert.deepEqual(call.uploads[1].body, call.uploads[0].body);
  assert.deepEqual(call.typed().map(frame => [frame.clientMessageId, frame.visual.frameId]), [[id, frameId]]);
});

test("No other answer is retried, and a rate limit is waited out only once", async () => {
  const lost = () => Promise.reject(new Error("The server could not confirm the change."));
  const elsewhere = body => ({ status: 503, json: limited()(body).json });
  for (const [name, replies] of Object.entries({
    twice: [limited(), limited()], daily: [limited({ code: "daily_limit" })], budget: [limited({ code: "budget_exhausted" })],
    unnamed: [limited({ code: undefined })], noWait: [limited({ retryAfterMs: undefined })], longWait: [limited({ retryAfterMs: 60000 })],
    elsewhere: [elsewhere], lost: [lost], lostAgain: [limited(), lost],
  })) {
    const expected = replies.length;
    const call = await typedCall({ frames: body => (replies.shift() ?? answer)(body) });
    const refused = assert.rejects(call.transport.sendText(id, "What is this?", call.view), { message: refusals.view }, name);
    await tick();
    call.waits().forEach(timer => timer.run());
    await refused;
    assert.deepEqual([call.uploads.length, call.waits().length, call.typed().length], [expected, expected - 1, 0], name);
  }
});

test("Stop, a restart, a withdrawal, a reconnect, End and a lapsed window end the rate-limit wait at once", async () => {
  const changes = {
    stop: call => void call.transport.share("screen", "stopped"),
    restart: call => { void call.transport.share("screen", "stopped"); void call.transport.share("screen", "started"); call.bind("share-screen-000002"); },
    revoke: call => call.say(stamped("jarvis.live.share.revoke", 1, { source: "screen", reason: "settings" })),
    reconnect: call => call.say(stamped("jarvis.live.session.ended", 1, { reason: "provider", reconnectable: true, retainedCallIds: [] })),
    end: call => void call.transport.end(),
    lapsed: call => call.lapseUpload(),
  };
  for (const [name, change] of Object.entries(changes)) {
    const call = await typedCall({ frames: limited() });
    const refused = assert.rejects(call.transport.sendText(id, "What is this?", call.view), { message: refusals.view }, name);
    await tick();
    assert.equal(call.waits().length, 1, name);
    change(call);
    await refused;
    call.waits()[0].run();
    await tick();
    assert.deepEqual([call.uploads.length, call.typed().length], [1, 0], name);
  }
});

test("A frame over the server's size cap is never uploaded", async () => {
  const jpegOf = bytes => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(bytes - 3)]).toString("base64");
  for (const [bytes, uploaded] of [[1_000_000, 1], [1_000_001, 0]]) {
    const call = await typedCall();
    const sending = call.transport.sendText(id, "What is this?", { ...call.view, frame: jpegOf(bytes) });
    const refused = uploaded ? undefined : assert.rejects(sending, { message: refusals.view });
    await tick();
    assert.equal(call.uploads.length, uploaded, String(bytes));
    await refused;
  }
});

test("The signed-in frame port hands a 429 to the call instead of turning it into an error", async () => {
  const { registerHooks } = await import("node:module");
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== "electron") return next(specifier, context);
      const source = "export const ipcMain={handle(){},on(){},removeHandler(){}};export const net={isOnline:()=>true};"
        + "export const safeStorage={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>Buffer.from(b).toString()};export const desktopCapturer={};export const dialog={};";
      return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true };
    },
  });
  const dir = mkdtempSync(join(tmpdir(), "jarvis-frames-owner-"));
  const realFetch = globalThis.fetch;
  try {
    writeFileSync(join(dir, "owner-session.dat"), JSON.stringify({ token: "tok-1", name: "Dan" }));
    const { registerOwnerService } = await import("../electron/owner-service.mjs");
    let ports;
    registerOwnerService({ owns: () => true, userData: dir, send() {}, artifacts: { clear() {} }, liveTrial: given => { ports = given; return { end() {}, reset() {} }; } });
    const requests = [];
    globalThis.fetch = async (url, init) => { requests.push(new URL(url).pathname); return new Response(JSON.stringify({ code: "frame_rate_limited", retryAfterMs: 3000 }), { status: 429 }); };
    const response = await ports.frames({ turnId: id }, new AbortController().signal);
    assert.deepEqual([response.status, (await response.json()).code, requests], [429, "frame_rate_limited", ["/screen/frames"]]);
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

async function sharingCall({ takesViews = true, send, share = async () => ({ status: "applied" }) } = {}) {
  const sent = [], looks = [];
  const feed = { source: "screen", label: "Shared window", stream: {}, stop() {} };
  let current = feed;
  const control = createLiveVoice({
    live: {
      providePeer() {},
      start: async () => ({ status: "started", mode: "live", video: true, share: "screen" }),
      share,
      state: async () => ({ mode: "idle" }),
      stop: async () => {},
      settleFromHistory: async () => ({ verdicts: [], answers: [] }),
      sendText: async (...args) => { sent.push(args); return send ? send() : { status: "accepted", messageId: "7" }; },
    },
    prepareMicrophone: async () => null,
    openMicrophone: async () => ({ getTracks: () => [] }),
    createPeer: () => ({ close() {}, attachVideo: async () => {} }),
    video: { current: () => current },
    callbacks: { patch() {}, status() {}, error() {}, ended() {} },
  });
  assert.equal(await control.start(), "live");
  control.receive({ type: "jarvis.voice.input_text.ready", maxChars: 4000, ...(takesViews ? { acceptsVisualFrame: true } : {}) });
  const look = () => { looks.push(1); return view; };
  return { control, sent, looks, look, feed, bind: () => control.receive({ type: "live.share.bound", source: "screen", generation: 3 }), switchFeed: () => { current = { ...feed }; } };
}

// The main-process wiring, from IPC to the socket: a Live call bound to the surface Dan was on, whose next workspace snapshot has not reached it yet.
const session = "7a2c9e10-2222-4333-8444-555566667777";
const app = { surface: "desktop" };
const web = { surface: "browser", tabId: "web-1b2c3d4e-1111-4222-8333-444455556666" };

function placedCall() {
  const handlers = {}, sent = [], uploads = [], event = {};
  let listeners, peerResult, conversation = 41, here = app, frames = answer, generation, gate, following = false;
  const timers = [];
  const say = frame => listeners.message({ data: JSON.stringify(frame) });
  const until = async ready => { for (let turn = 0; turn < 100 && !ready(); turn++) await tick(); assert.ok(ready()); };
  const call = (name, ...args) => handlers[`owner:live-${name}`](event, ...args);
  registerLiveTrial({
    ipcMain: { handle: (name, run) => { handlers[name] = run; }, on: (name, run) => { peerResult = run; } },
    owns: () => true,
    send: (channel, message) => {
      if (message.type === "live.share.bound") generation = message.generation;
      if (channel !== "owner:live-peer" || message.op === "close") return;
      queueMicrotask(() => peerResult(event, { id: message.id, ok: true, ...(message.op === "offer" ? { sdp: "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n", share: "screen" } : {}) }));
    },
    origin: "https://jarvis.invalid",
    owner: async () => ({ token: "t", ownerId: "o" }),
    takeMedia: () => ({}),
    realtime: { start: async () => {}, stop: async () => {}, sendText: async () => {} },
    frames: async body => { uploads.push(body); return frames(body); },
    windows: {
      shared: () => undefined, resolve: async () => ({ origin: { sessionId: session, ...here } }), follow: async () => { following = true; await gate; return { sessionId: session, ...here }; },
      place: () => JSON.stringify([here.surface, here.tabId ?? null]), revoke: () => {}, holds: () => false,
    },
    transport: { connect: () => { const on = listeners = {}; return { readyState: 1, addEventListener: (type, listener) => { on[type] = listener; }, send: data => sent.push(JSON.parse(data)), close() {} }; } },
    after: (ms, run) => { timers.push({ ms, run }); return () => {}; },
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
    say(stamped("jarvis.live.share.bound", 1, { jarvisSessionId: String(conversation), source: "screen", shareId: "share-screen-000001" }));
  };
  const wire = () => sent.filter(frame => frame.type === "jarvis.live.windows.context" || frame.type === "jarvis.voice.input_text");
  return {
    join, wire, uploads, until,
    typed: () => sent.filter(frame => frame.type === "jarvis.voice.input_text"),
    send: () => call("text", id, "What is this?", { ...view, generation }),
    stop: () => call("control", { kind: "share", source: "screen", state: "stopped" }),
    hold: () => { following = false; let release; gate = new Promise(resolve => { release = resolve; }); return release; },
    following: () => following,
    waits: () => timers.filter(timer => timer.ms === 3000),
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
  assert.equal(call.typed()[0].visual.frameId, frameId);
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

test("A page or tab change during the rate-limit wait uploads and sends nothing more, and the draft stays", async () => {
  const otherTab = { ...web, tabId: "web-9f8e7d6c-1111-4222-8333-444455556666" };
  for (const [name, from, to] of [["page", app, web], ["tab", web, otherTab]]) {
    const call = placedCall();
    await call.join();
    call.go(from);
    call.upload(limited());
    const page = await sharingCall({ send: call.send });
    page.bind();
    const pressed = page.control.sendText(id, "What is this?", page.look);
    await call.until(() => call.waits().length === 1);
    call.go(to);
    call.waits()[0].run();
    assert.deepEqual(await pressed, { status: "refused", message: refusals.moved }, name);
    assert.deepEqual([call.uploads.length, call.typed().length], [1, 0], name);
  }
});

test("On the same tab the rate-limit wait ends in one more upload and one message", async () => {
  const call = placedCall();
  await call.join();
  call.go(web);
  const replies = [limited(), answer];
  call.upload(body => replies.shift()(body));
  const sending = call.send();
  await call.until(() => call.waits().length === 1);
  call.waits()[0].run();
  await call.until(() => call.typed().length === 1);
  assert.deepEqual([call.uploads.length, call.uploads[1]], [2, call.uploads[0]]);
  assert.deepEqual(call.wire().map(frame => frame.type), ["jarvis.live.windows.context", "jarvis.voice.input_text"]);
  call.receipt("accepted", { messageId: "9" });
  assert.deepEqual(await sending, { status: "accepted", messageId: "9" });
});

test("Stop while the host is still being told the place sends nothing, though the frame was already uploaded", async () => {
  const call = placedCall();
  await call.join();
  const release = call.hold();
  call.go(web);
  const sending = call.send();
  sending.catch(() => {});
  await call.until(() => call.uploads.length === 1 && call.following());
  await tick();
  void call.stop();
  await tick();
  release();
  await tick();
  await tick();
  assert.deepEqual(call.typed(), []);
  await assert.rejects(sending, { message: refusals.reconnecting });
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
  taking.bind();
  await taking.control.sendText(id, "What is this?", taking.look);
  assert.deepEqual([taking.sent, taking.looks.length], [[[id, "What is this?", { ...view, generation: 3 }]], 1]);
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
  const cases = [
    ["preview not ready", call => { call.bind(); return notReady; }],
    ["another feed selected", call => { call.bind(); call.switchFeed(); return call.look; }],
    ["share not bound by the host yet", call => call.look],
  ];
  for (const [name, prepare] of cases) {
    const call = await sharingCall();
    const look = prepare(call);
    assert.deepEqual(await call.control.sendText(id, "What is this?", look), { status: "refused", message: refusals.view }, name);
    assert.deepEqual(call.sent, [], name);
  }
});

test("A question typed while a share is still starting keeps the draft instead of going without the view", async () => {
  let applied;
  const call = await sharingCall({ share: (source, state) => (state === "started" ? new Promise(resolve => { applied = () => resolve({ status: "applied" }); }) : Promise.resolve({ status: "applied" })) });
  call.bind();
  await call.control.stopVideo();
  const starting = call.control.startVideo(call.feed);
  assert.deepEqual(await call.control.sendText(id, "What is this?", call.look), { status: "refused", message: refusals.view });
  assert.deepEqual([call.sent, call.looks.length], [[], 0]);
  applied();
  await starting;
  await call.control.sendText(id, "What is this?", call.look);
  assert.equal(call.sent[0][2].generation, 3);
});

/** Main's real handlers over fake ports, with the page's controller on top, in a call whose host never answers the typed message. */
async function unansweredCall({ rows, lookup }) {
  const handlers = {}, sent = [], timers = [], late = [], events = [];
  let listeners, control;
  const say = frame => listeners.message({ data: JSON.stringify(frame) });
  registerLiveTrial({
    ipcMain: { handle: (channel, run) => { handlers[channel] = run; }, on: (channel, run) => { handlers[channel] = run; } },
    owns: () => true,
    send: (channel, ask) => {
      if (channel === "owner:live-event") { events.push(ask); control?.receive(ask); }
      else if (ask.op !== "close") queueMicrotask(() => handlers["owner:live-peer-result"]({}, { id: ask.id, ok: true, sdp: "v=0" }));
    },
    origin: "https://jarvis.invalid",
    owner: async () => ({ token: "t", ownerId: "o" }),
    takeMedia: () => ({}),
    realtime: { stop: async () => {} },
    history: async () => ({ messages: rows }),
    lookup,
    epoch: () => 1,
    after: () => () => {},
    transport: {
      connect: () => { const on = listeners = {}; return { readyState: 1, addEventListener: (type, listener) => { on[type] = listener; }, send: data => sent.push(JSON.parse(data)), close() {} }; },
      receiptWait: 111,
      after: (ms, run) => { timers.push({ ms, run }); return () => {}; },
    },
  });
  const main = (name, ...args) => handlers[`owner:live-${name}`]({}, ...args);
  const started = main("start");
  await tick();
  say({ type: "jarvis.live.entry", experimental: true, scope: "windows", maxSdpChars: 1000 });
  await tick();
  say(stamped("jarvis.live.ready", 1, { sdpAnswer: "v=0", video: false }));
  assert.equal((await started).status, "started");
  say({ type: "jarvis.voice.input_text.ready", maxChars: 4000 });
  control = createLiveVoice({
    live: { providePeer() {}, start: async () => ({ status: "started", mode: "live" }), sendText: (...args) => main("text", ...args), settleFromHistory: () => main("settle"), stop: async () => {} },
    prepareMicrophone: async () => null,
    openMicrophone: async () => ({ getTracks: () => [] }),
    createPeer: () => ({ close() {} }),
    callbacks: { patch() {}, status() {}, error() {}, ended() {}, late: receipt => late.push(receipt) },
  });
  assert.equal(await control.start(), "live");
  events.forEach(event => control.receive(event));
  const sending = control.sendText(id, "What is this?");
  await tick();
  timers.filter(timer => timer.ms === 111).at(-1).run();
  assert.equal((await sending).status, "unconfirmed");
  await tick();
  await tick();
  const typed = sent.filter(frame => frame.type === "jarvis.voice.input_text").length;
  const { doubts } = await main("state");
  control.dispose();
  return { late, typed, doubts };
}

test("A stored question marked as never handed to Jarvis says so on both settle routes and is not sent again", async () => {
  const undispatched = { submissionDispatch: "undispatched" };
  const row = { id: "7", sessionId: "42", submissionKind: "voice", submissionId: id, sourceTurnId: "7", text: "What is this?" };
  const stored = { submissionId: id, kind: "voice", channel: "voice", sessionId: "42", messageId: "7", sourceTurnId: "7", dispatch: "undispatched" };
  const unused = async () => assert.fail("the History page already had it");
  const beyondPage = async () => ({ status: 200, text: async () => JSON.stringify(stored) });
  const taken = { clientMessageId: id, status: "accepted", messageId: "7" };
  for (const [name, ports, expected] of [
    ["on the History page", { rows: [{ ...row, ...undispatched }], lookup: unused }, { ...taken, dispatch: "undispatched" }],
    ["found by its own id", { rows: [], lookup: beyondPage }, { ...taken, dispatch: "undispatched" }],
    ["unmarked", { rows: [row], lookup: unused }, taken],
  ]) {
    const { late, typed, doubts } = await unansweredCall(ports);
    assert.deepEqual([late, typed, doubts], [[expected], 1, []], name);
  }
});
