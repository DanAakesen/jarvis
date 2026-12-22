import test from "node:test";
import assert from "node:assert/strict";
import {
  createVoiceModelStore,
  createVoicePress,
  planVoiceStart,
  voiceModelCallNote,
  voiceModelChoice,
  voiceModelMessages,
} from "../src/chat/voice-model.ts";

const REV = "1".repeat(64);
const profile = (voiceModel, liveAvailable = true) => ({
  scope: "windows",
  revision: REV,
  voice: "marin",
  turnDetectionEagerness: "medium",
  startupGreetingEnabled: true,
  noiseReduction: "near_field",
  interruptResponse: true,
  speed: 1,
  englishStyle: "natural",
  voiceModel,
  options: {
    voices: ["marin", "cedar"],
    turnDetectionEagerness: ["auto", "medium"],
    noiseReduction: ["near_field", "off"],
    speed: { min: 0.25, max: 1.5, step: 0.05 },
    interruptResponse: true,
    englishStyle: ["natural", "british_masculine"],
    voiceModels: [{ id: "realtime", available: true }, { id: "live", available: liveAvailable }],
  },
  appliesTo: "next_session",
});
const { voiceModel: _none, options: { voiceModels: _list, ...olderOptions }, ...olderRest } = profile("realtime");
const olderServer = { ...olderRest, options: olderOptions };

const host = { liveHost: true };

test("Realtime 2.1 is the default; where the server offers no choice it is named as the available choice, and an explicit Realtime choice carries no label", () => {
  assert.deepEqual(voiceModelChoice(olderServer), { offered: false });
  assert.deepEqual(planVoiceStart({ offered: false }, host), { route: "realtime", note: voiceModelCallNote });
  assert.match(voiceModelCallNote, /^Realtime 2\.1 \(available choice\)$/);
  assert.match(voiceModelMessages.realtimeOnly, /Realtime 2\.1 is the available choice, and your saved choice is not changed/);
  assert.deepEqual(planVoiceStart(voiceModelChoice(profile("realtime")), host), { route: "realtime" });
  // Realtime still works in a build that has no Live.
  assert.deepEqual(planVoiceStart(voiceModelChoice(profile("realtime")), { liveHost: false }), { route: "realtime" });
  assert.deepEqual(planVoiceStart({ offered: false }, { liveHost: false }), { route: "realtime", note: voiceModelCallNote });
});

test("Live starts only when this device chose it and it is available; every other case names the reason and starts nothing", () => {
  assert.deepEqual(planVoiceStart(voiceModelChoice(profile("live")), host), { route: "live" });
  const liveUnlisted = { ...profile("live"), options: { ...profile("live").options, voiceModels: [{ id: "realtime", available: true }] } };
  const refusals = [
    [voiceModelChoice(profile("live", false)), host, voiceModelMessages.unavailable],
    // A stored Live the server's list leaves out is Live unavailable, never an unreadable profile and never a silent Realtime.
    [voiceModelChoice(liveUnlisted), host, voiceModelMessages.unavailable],
    [voiceModelChoice(profile("live")), { liveHost: false }, voiceModelMessages.noLiveHost],
    [null, host, voiceModelMessages.unknown],
  ];
  for (const [choice, press, message] of refusals) {
    const plan = planVoiceStart(choice, press);
    assert.equal(plan.route, "refuse");
    assert.equal(plan.message, message);
    assert.match(plan.message, /Nothing started/);
  }
  assert.equal(voiceModelChoice({ ...profile("live"), voiceModel: "other" }), null);
});

const legacyRefusal = { refused: { status: 400, message: "version must be 1 or 2, and version 2 requires scope=windows" } };

function storeWith(replies, { wait = () => new Promise(() => {}) } = {}) {
  const reads = [];
  const store = createVoiceModelStore({ wait });
  const reader = async () => { reads.push(reads.length + 1); const next = replies.shift(); if (next instanceof Error) throw next; return next; };
  return { store, reads, reader };
}

test("A server's Live choice is what the next press uses, and a relaunch reads the same choice from the server", async () => {
  const first = storeWith([profile("live")]);
  first.store.bind("dan", first.reader);
  assert.deepEqual(await first.store.resolve(), { offered: true, model: "live", liveAvailable: true });
  assert.equal(first.reads.length, 1);

  // A new app run starts with nothing and asks the server; nothing was kept on this PC.
  const relaunched = storeWith([profile("live")]);
  relaunched.store.bind("dan", relaunched.reader);
  assert.deepEqual(await relaunched.store.resolve(), { offered: true, model: "live", liveAvailable: true });
  assert.equal(relaunched.reads.length, 1);
});

test("Every press reads the server again, so switching the model applies from the next press and never from a cached answer", async () => {
  const { store, reads, reader } = storeWith([profile("live"), profile("realtime"), profile("live", false)]);
  store.bind("dan", reader);
  assert.equal((await store.resolve()).model, "live");
  assert.equal((await store.resolve()).model, "realtime");
  assert.deepEqual(await store.resolve(), { offered: true, model: "live", liveAvailable: false });
  assert.equal(reads.length, 3);
});

test("A read that fails, is slow or comes back unusable is null: the press is refused, never guessed", async () => {
  for (const reply of [
    new Error("offline"),
    new Error("Jarvis returned HTTP 503."),
    { refused: { status: 404 } },
    { refused: { status: 405, message: "Method Not Allowed" } },
    { refused: { status: 400, message: "version must be 1, 2 or 3; version 2 or 3 requires scope=windows" } },
    { refused: { status: 400 } },
    { ...profile("live"), voiceModel: "other" },
    "not a profile",
    undefined,
  ]) {
    const { store, reader } = storeWith([reply]);
    store.bind("dan", reader);
    assert.equal(await store.resolve(), null, JSON.stringify(reply instanceof Error ? reply.message : reply));
  }

  // A read that never answers is cut off, and its late answer neither starts anything nor reaches a later press.
  let late;
  const slow = createVoiceModelStore({ wait: async () => {} });
  slow.bind("dan", () => new Promise(resolve => { late = resolve; }));
  assert.equal(await slow.resolve(), null);
  late(profile("live"));
  await new Promise(resolve => setTimeout(resolve, 0));
  const nothing = createVoiceModelStore({ wait: async () => {} });
  assert.equal(await nothing.resolve(), null);
});

test("A different owner starts from nothing, and a read that lands after the owner changed is dropped", async () => {
  let release;
  const store = createVoiceModelStore();
  store.bind("dan", () => new Promise(resolve => { release = resolve; }));
  const pending = store.resolve();
  store.bind("someone-else", null);
  release(profile("live"));
  assert.equal(await pending, null);
  assert.equal(await store.resolve(), null);
});

test("An older server is read as no choice: the legacy refusal and a profile that lists no Voice model", async () => {
  const { store, reader } = storeWith([legacyRefusal, olderServer]);
  store.bind("dan", reader);
  assert.deepEqual(await store.resolve(), { offered: false });
  assert.deepEqual(await store.resolve(), { offered: false });
});

function pressWith(choice, overrides = {}) {
  const calls = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const run = {
    choice: async () => { await gate; return choice; },
    liveHost: () => true,
    liveActive: () => false,
    realtime: async (briefing, note) => { calls.push(note ? ["realtime", briefing?.id, note] : ["realtime", briefing?.id]); },
    live: async briefing => { calls.push(briefing ? ["live", briefing.id] : ["live"]); },
    refuse: message => { calls.push(["refuse", message]); },
    ...overrides,
  };
  return { press: createVoicePress(run), calls, release };
}

test("One Voice press starts one call: a second press or a wake word while choosing is ignored", async () => {
  const { press, calls, release } = pressWith(voiceModelChoice(profile("live")));
  const first = press.start();
  const second = press.start();
  const wake = press.start();
  release();
  await Promise.all([first, second, wake]);
  assert.deepEqual(calls, [["live"]]);
});

test("The standard press starts Realtime or Live from the choice and carries the Home message to whichever it starts", async () => {
  const realtime = pressWith(voiceModelChoice(profile("realtime")));
  realtime.release();
  await realtime.press.start({ id: "brief", revision: "r1" });
  assert.deepEqual(realtime.calls, [["realtime", "brief"]]);

  const live = pressWith(voiceModelChoice(profile("live")));
  live.release();
  await live.press.start({ id: "brief", revision: "r1" });
  assert.deepEqual(live.calls, [["live", "brief"]]);

  // A press with no Home message starts the plain call it always did.
  const plain = pressWith(voiceModelChoice(profile("live")));
  plain.release();
  await plain.press.start();
  assert.deepEqual(plain.calls, [["live"]]);

  // A server with no choice (a rollback to the legacy version) still starts Realtime, and the call is named as the available choice.
  const legacy = pressWith({ offered: false });
  legacy.release();
  await legacy.press.start({ id: "brief", revision: "r1" });
  assert.deepEqual(legacy.calls, [["realtime", "brief", voiceModelCallNote]]);
});

test("Unavailable Live and an unreadable choice start nothing, and a call that is already running is left alone", async () => {
  const down = pressWith(voiceModelChoice(profile("live", false)));
  down.release();
  await down.press.start();
  assert.deepEqual(down.calls, [["refuse", voiceModelMessages.unavailable]]);

  const unknown = pressWith(null);
  unknown.release();
  await unknown.press.start();
  assert.deepEqual(unknown.calls, [["refuse", voiceModelMessages.unknown]]);

  const running = pressWith(voiceModelChoice(profile("live")), { liveActive: () => true });
  running.release();
  await running.press.start();
  assert.deepEqual(running.calls, []);
});

test("End while the press is still choosing means nothing starts afterwards, and the next press starts normally", async () => {
  const { press, calls, release } = pressWith(voiceModelChoice(profile("live")));
  const pending = press.start();
  press.cancel();
  release();
  await pending;
  assert.deepEqual(calls, []);
  await press.start();
  assert.deepEqual(calls, [["live"]]);
});

test("A Settings change or a rolled-back server never starts, ends or swaps a running call; only the next press reads the new answer", async () => {
  let active = false;
  const calls = [];
  const { store, reader } = storeWith([profile("live"), legacyRefusal]);
  store.bind("dan", reader);
  const press = createVoicePress({
    choice: () => store.resolve(),
    liveHost: () => true,
    liveActive: () => active,
    realtime: async (_briefing, note) => { calls.push(note ?? "realtime"); },
    live: async () => { active = true; calls.push("live"); },
    refuse: message => { calls.push(message); },
  });
  await press.start();
  assert.deepEqual(calls, ["live"]);
  // Dan saves Realtime and then the server rolls back to a version with no choice: the Live call is untouched, and a press while it runs is ignored before any read.
  await press.start();
  assert.deepEqual(calls, ["live"]);
  // After the call ends, the next press reads the legacy refusal and says which model starts.
  active = false;
  await press.start();
  assert.deepEqual(calls, ["live", voiceModelCallNote]);
});

test("A Live start that fails is never retried on Realtime, and the next press starts normally", async () => {
  const seen = [];
  let failing = true;
  const { press, release } = pressWith(voiceModelChoice(profile("live")), {
    live: async () => { seen.push("live"); if (failing) { failing = false; throw new Error("Live could not start this call."); } },
    realtime: async () => { seen.push("realtime"); },
    refuse: message => { seen.push(message); },
  });
  release();
  await assert.rejects(press.start(), /Live could not start this call/);
  assert.deepEqual(seen, ["live"]);
  await press.start();
  assert.deepEqual(seen, ["live", "live"]);
});

test("A call asks to keep only a capture it is sending or still deciding on, and none once it ends (#2634)", async () => {
  const { createLiveVoice } = await import("../shared/live-voice.mjs");
  const feed = source => ({ source, label: source, stream: {}, stop() {} });
  const camera = feed("camera"), screen = feed("screen");
  let started, applied;
  const control = createLiveVoice({
    live: {
      providePeer() {},
      start: () => new Promise(resolve => { started = resolve; }),
      share: (source, state) => state === "started" ? new Promise(resolve => { applied = resolve; }) : Promise.resolve({ status: "applied" }),
      state: async () => ({ mode: "live" }),
      stop: async () => {},
      settleFromHistory: async () => ({ verdicts: [], answers: [] }),
    },
    prepareMicrophone: async () => null,
    openMicrophone: async () => ({ getTracks: () => [] }),
    createPeer: () => ({ close() {}, offeredVideo: () => true, stopVideo() {}, attachVideo: async () => {} }),
    video: { current: () => camera },
    callbacks: { patch() {}, status() {}, error() {}, ended() {} },
  });
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  const kept = () => [camera, screen].map(value => control.holds(value));
  assert.deepEqual(kept(), [false, false]);
  const call = control.start();
  await tick();
  assert.deepEqual(kept(), [true, true]);
  started({ status: "started", mode: "live", video: true, share: "camera", reserved: ["camera", "screen"] });
  await call;
  assert.deepEqual(kept(), [true, false]);
  await control.stopVideo();
  assert.deepEqual(kept(), [false, false]);
  const choosing = control.startVideo(screen);
  assert.deepEqual(kept(), [false, true]);
  applied({ status: "applied" });
  await choosing;
  assert.deepEqual(kept(), [false, true]);
  control.stop();
  assert.deepEqual(kept(), [false, false]);
});

// The Live controller with the host faked: an end the server calls `replaced` (another device took the account's one Live call) is a plain notice, any other unexpected end stays an error.
async function liveCallThatEnds(reason, { withNotice = true } = {}) {
  const { createLiveVoice } = await import("../shared/live-voice.mjs");
  const log = { errors: [], notices: [], ended: 0, patches: [] };
  const live = {
    providePeer() {},
    start: async () => ({ status: "started", mode: "live" }),
    state: async () => ({ mode: "idle" }),
    stop: async () => {},
    settleFromHistory: async () => ({ verdicts: [], answers: [] }),
  };
  const control = createLiveVoice({
    live,
    prepareMicrophone: async () => null,
    openMicrophone: async () => ({ getTracks: () => [] }),
    createPeer: () => ({ close() {} }),
    video: { current: () => null },
    callbacks: {
      patch: values => log.patches.push(values), status() {}, error: text => { if (text) log.errors.push(text); }, ended: () => { log.ended++; },
      ...(withNotice ? { replaced: text => log.notices.push(text) } : {}),
    },
  });
  assert.equal(await control.start(), "live");
  control.receive({ type: "live.ended", reason });
  await new Promise(resolve => setTimeout(resolve, 0));
  return log;
}

test("When another device takes the one Live call, this call ends with a plain notice and not an error; other unexpected ends stay errors", async () => {
  const { liveMessages } = await import("../shared/live-voice.mjs");
  const replaced = await liveCallThatEnds("replaced");
  assert.deepEqual({ errors: replaced.errors, notices: replaced.notices, ended: replaced.ended }, { errors: [], notices: [liveMessages.replaced], ended: 1 });
  assert.equal(replaced.patches.at(-1).voice, false);
  // Without a notice channel the same words reach the error slot: the call never ends silently.
  assert.deepEqual((await liveCallThatEnds("replaced", { withNotice: false })).errors, [liveMessages.replaced]);
  for (const [reason, said] of [["disconnected", liveMessages.lost], ["session_lost", liveMessages.lost], ["server_error", liveMessages.ended]]) {
    const other = await liveCallThatEnds(reason);
    assert.deepEqual({ errors: other.errors, notices: other.notices, ended: other.ended }, { errors: [said], notices: [], ended: 1 }, reason);
  }
  for (const reason of ["end", "hangup", "signed_out"]) {
    const deliberate = await liveCallThatEnds(reason);
    assert.deepEqual({ errors: deliberate.errors, notices: deliberate.notices, ended: deliberate.ended }, { errors: [], notices: [], ended: 1 }, reason);
  }
});

// A camera or screen choice still open, asking for permission or starting when the call ends must stop with it: the page is told, once, however the call ends.
test("Every way a Live call ends tells the page the call is over, so a late camera or screen choice never outlives it", async () => {
  const { createLiveVoice } = await import("../shared/live-voice.mjs");
  const ways = {
    "End": control => control.stop(),
    "the server ends it": control => control.receive({ type: "live.ended", reason: "disconnected" }),
    "another device takes it": control => control.receive({ type: "live.ended", reason: "replaced" }),
    "the page goes away": control => control.dispose(),
  };
  const callWith = (seen, started) => createLiveVoice({
    live: {
      providePeer() {},
      start: async () => started,
      state: async () => ({ mode: "idle" }),
      stop: async () => {},
      settleFromHistory: async () => ({ verdicts: [], answers: [] }),
    },
    prepareMicrophone: async () => null,
    openMicrophone: async () => ({ getTracks: () => [] }),
    createPeer: () => ({ close() {} }),
    video: { current: () => null, began: () => seen.push("began"), over: () => seen.push("over") },
    callbacks: { patch() {}, status() {}, error() {}, ended() {}, replaced() {} },
  });
  for (const [name, end] of Object.entries(ways)) {
    const seen = [];
    const control = callWith(seen, { status: "started", mode: "live" });
    assert.equal(await control.start(), "live");
    assert.deepEqual(seen, ["began"], name);
    end(control);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(seen, ["began", "over"], name);
  }
  // A press the host refuses is a call that ended before it began.
  const refused = [];
  assert.equal(await callWith(refused, { status: "refused", unavailable: true }).start(), "failed");
  assert.deepEqual(refused, ["began", "over"]);
});
