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
  const refusals = [
    [voiceModelChoice(profile("live", false)), host, voiceModelMessages.unavailable],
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

function storeWith(replies) {
  let clock = 0;
  const reads = [];
  const store = createVoiceModelStore({ now: () => clock, wait: () => new Promise(() => {}) });
  const reader = async () => { reads.push(clock); const next = replies.shift(); if (next instanceof Error) throw next; return next; };
  return { store, reads, reader, tick: ms => { clock += ms; } };
}

test("Selecting Live in Settings is what the next press uses, and a relaunch reads the same choice from the server", async () => {
  const first = storeWith([]);
  first.store.bind("dan", first.reader);
  first.store.publish("dan", profile("live"));
  assert.deepEqual(await first.store.resolve(), { offered: true, model: "live", liveAvailable: true });
  assert.equal(first.reads.length, 0);
  assert.equal(first.store.offersChoice(), true);

  // A new app run starts with nothing and asks the server; nothing was kept on this PC.
  const relaunched = storeWith([profile("live")]);
  relaunched.store.bind("dan", relaunched.reader);
  assert.equal(relaunched.store.offersChoice(), false);
  assert.deepEqual(await relaunched.store.resolve(), { offered: true, model: "live", liveAvailable: true });
  assert.equal(relaunched.reads.length, 1);
});

test("Switching back to Realtime applies from the next press, and a stale answer is read again once", async () => {
  const { store, reads, reader, tick } = storeWith([profile("realtime")]);
  store.bind("dan", reader);
  store.publish("dan", profile("live"));
  assert.equal((await store.resolve()).model, "live");
  store.publish("dan", profile("realtime"));
  assert.equal((await store.resolve()).model, "realtime");
  assert.equal(reads.length, 0);

  tick(61_000);
  store.publish("dan", profile("live"));
  tick(61_000);
  assert.equal((await store.resolve()).model, "realtime");
  assert.equal(reads.length, 1);
});

test("A read that fails keeps the last confirmed choice; with nothing known the press is refused, never guessed", async () => {
  const none = storeWith([new Error("offline")]);
  none.store.bind("dan", none.reader);
  assert.equal(await none.store.resolve(), null);

  const known = storeWith([new Error("offline")]);
  known.store.bind("dan", known.reader);
  known.store.publish("dan", profile("live"));
  known.tick(120_000);
  assert.equal((await known.store.resolve()).model, "live");
  assert.equal(known.reads.length, 1);
});

test("A Live last seen unavailable is read again before a press is refused, and a different owner starts from nothing", async () => {
  const { store, reads, reader } = storeWith([profile("live", true)]);
  store.bind("dan", reader);
  store.publish("dan", profile("live", false));
  assert.deepEqual(await store.resolve(), { offered: true, model: "live", liveAvailable: true });
  assert.equal(reads.length, 1);

  store.bind("someone-else", null);
  assert.equal(store.offersChoice(), false);
  assert.equal(await store.resolve(), null);
  store.publish("dan", profile("live"));
  assert.equal(await store.resolve(), null);
});

test("An older server keeps the explicit Live entry: offersChoice is false until a profile lists the Voice model", async () => {
  const { store, reader } = storeWith([olderServer]);
  store.bind("dan", reader);
  const seen = [];
  const off = store.subscribe(() => seen.push(store.offersChoice()));
  assert.deepEqual(await store.resolve(), { offered: false });
  assert.equal(store.offersChoice(), false);
  store.publish("dan", profile("realtime"));
  assert.equal(store.offersChoice(), true);
  off();
  assert.deepEqual(seen, [true]);

  // A server with no Windows voice settings at all is the same answer, not an unreadable one.
  const none = storeWith([new Error("Jarvis returned HTTP 404.")]);
  none.store.bind("dan", none.reader);
  assert.deepEqual(await none.store.resolve(), { offered: false });
  const down = storeWith([new Error("Jarvis returned HTTP 503.")]);
  down.store.bind("dan", down.reader);
  assert.equal(await down.store.resolve(), null);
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
