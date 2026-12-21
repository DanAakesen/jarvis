import test from "node:test";
import assert from "node:assert/strict";
import {
  createVoiceModelStore,
  createVoicePress,
  planVoiceStart,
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

const host = { liveHost: true, briefing: false };

test("Realtime 2.1 is the default and the answer wherever the server offers no choice", () => {
  assert.deepEqual(voiceModelChoice(olderServer), { offered: false });
  assert.deepEqual(planVoiceStart({ offered: false }, host), { route: "realtime" });
  assert.deepEqual(planVoiceStart(voiceModelChoice(profile("realtime")), host), { route: "realtime" });
  // Realtime still works in a build that has no Live and carries a briefing.
  assert.deepEqual(planVoiceStart(voiceModelChoice(profile("realtime")), { liveHost: false, briefing: true }), { route: "realtime" });
});

test("Live starts only when this device chose it and it is available; every other case names the reason and starts nothing", () => {
  assert.deepEqual(planVoiceStart(voiceModelChoice(profile("live")), host), { route: "live" });
  const liveUnlisted = { ...profile("live"), options: { ...profile("live").options, voiceModels: [{ id: "realtime", available: true }] } };
  const refusals = [
    [voiceModelChoice(profile("live", false)), host, voiceModelMessages.unavailable],
    // A stored Live the server's list leaves out is Live unavailable, never an unreadable profile and never a silent Realtime.
    [voiceModelChoice(liveUnlisted), host, voiceModelMessages.unavailable],
    [voiceModelChoice(profile("live")), { liveHost: false, briefing: false }, voiceModelMessages.noLiveHost],
    [voiceModelChoice(profile("live")), { liveHost: true, briefing: true }, voiceModelMessages.briefing],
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

test("Selecting Live in Settings is what the next press uses, and a relaunch reads the same choice from the server", async () => {
  const first = storeWith([profile("live")]);
  first.store.bind("dan", first.reader);
  first.store.publish("dan", profile("live"));
  assert.equal(first.store.offersChoice(), true);
  assert.deepEqual(await first.store.resolve(), { offered: true, model: "live", liveAvailable: true });
  assert.equal(first.reads.length, 1);

  // A new app run starts with nothing and asks the server; nothing was kept on this PC.
  const relaunched = storeWith([profile("live")]);
  relaunched.store.bind("dan", relaunched.reader);
  assert.equal(relaunched.store.offersChoice(), false);
  assert.deepEqual(await relaunched.store.resolve(), { offered: true, model: "live", liveAvailable: true });
  assert.equal(relaunched.reads.length, 1);
});

test("Every press reads the server again, so switching the model applies from the next press and never from a cached answer", async () => {
  const { store, reads, reader } = storeWith([profile("live"), profile("realtime"), profile("live", false)]);
  store.bind("dan", reader);
  store.publish("dan", profile("realtime"));
  assert.equal((await store.resolve()).model, "live");
  assert.equal((await store.resolve()).model, "realtime");
  assert.deepEqual(await store.resolve(), { offered: true, model: "live", liveAvailable: false });
  assert.equal(reads.length, 3);
});

test("A read that fails, is slow or comes back unusable is null even when the last confirmed choice was known: the press is refused, never guessed", async () => {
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
    store.publish("dan", profile("live"));
    assert.equal(await store.resolve(), null, JSON.stringify(reply instanceof Error ? reply.message : reply));
    assert.equal(store.offersChoice(), true, "a failed read keeps what the page last confirmed for the explicit Live entry");
  }

  // A read that never answers is cut off, and its late answer neither starts anything nor reaches a later press.
  let late;
  const slow = createVoiceModelStore({ wait: async () => {} });
  slow.bind("dan", () => new Promise(resolve => { late = resolve; }));
  assert.equal(await slow.resolve(), null);
  late(profile("live"));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(slow.offersChoice(), true);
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
  assert.equal(store.offersChoice(), false);
  assert.equal(await store.resolve(), null);
  store.publish("dan", profile("live"));
  assert.equal(store.offersChoice(), false);
});

test("Only the legacy unsupported-version refusal means an older server: Realtime, with the explicit Live entry kept", async () => {
  const { store, reader } = storeWith([legacyRefusal, olderServer]);
  store.bind("dan", reader);
  const seen = [];
  const off = store.subscribe(() => seen.push(store.offersChoice()));
  assert.deepEqual(await store.resolve(), { offered: false });
  assert.equal(store.offersChoice(), false);
  // A server that answers with a profile that lists no Voice model is the same older server.
  assert.deepEqual(await store.resolve(), { offered: false });
  store.publish("dan", profile("realtime"));
  assert.equal(store.offersChoice(), true);
  // The legacy refusal flips it back, because the server is the one authority.
  store.publish("dan", olderServer);
  assert.equal(store.offersChoice(), false);
  off();
  assert.deepEqual(seen, [true, false]);
});

function pressWith(choice, overrides = {}) {
  const calls = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const run = {
    choice: async () => { await gate; return choice; },
    liveHost: () => true,
    liveActive: () => false,
    realtime: async briefing => { calls.push(["realtime", briefing?.id]); },
    live: async () => { calls.push(["live"]); },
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

test("The standard press starts Realtime or Live from the choice and carries a briefing only to Realtime", async () => {
  const realtime = pressWith(voiceModelChoice(profile("realtime")));
  realtime.release();
  await realtime.press.start({ id: "brief", revision: "r1" });
  assert.deepEqual(realtime.calls, [["realtime", "brief"]]);

  const live = pressWith(voiceModelChoice(profile("live")));
  live.release();
  await live.press.start({ id: "brief", revision: "r1" });
  assert.deepEqual(live.calls, [["refuse", voiceModelMessages.briefing]]);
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
