import test from "node:test";
import assert from "node:assert/strict";
import { accents, dwellMs, live, parseBriefing, reselect, stepIndex } from "../src/home/home-briefing.mjs";
import { briefingFor, createBriefingStore, createHandoff, followUpReady, followUpRef, forgetBriefing, forgetFollowUpOf, viewOf } from "../src/home/briefing-store.mjs";
import { briefingStatus } from "../src/home/briefing-status.mjs";
import { workspaceRequest } from "../electron/workspace-request.mjs";
import * as wire from "../shared/home-briefing-wire.mjs";

// Synthetic text only: nothing here is something Jarvis says.
const T0 = Date.parse("2026-01-10T09:00:00Z");
const instant = at => new Date(at).toISOString();
const item = (id, extra = {}) => ({ id, revision: "r1", headline: "Saturday has opened up.", body: "The rain should clear by lunch, and the afternoon is still free. How about a walk along the water?", highlights: ["still free"], expiresAt: instant(T0 + 3_600_000), feedback: null, ...extra });
const feed = (items, extra = {}) => ({ state: items.length ? "ready" : "empty", generatedAt: instant(T0), items, ...extra });

function clock() {
  const timers = []; let time = T0;
  return {
    now: () => time,
    schedule: (run, ms) => { const timer = { run, at: time + ms }; timers.push(timer); return timer; },
    cancel: timer => { const at = timers.indexOf(timer); if (at >= 0) timers.splice(at, 1); },
    advance(ms) {
      const end = time + ms;
      for (;;) {
        const due = timers.filter(timer => timer.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers.splice(timers.indexOf(due), 1); time = due.at; due.run();
      }
      time = end;
    },
  };
}
function harness(handlers, extra = {}) {
  const c = clock(), calls = [];
  const call = async (operation, input) => { calls.push({ operation, ...input }); return handlers[operation](input, calls.length); };
  const store = createBriefingStore({ call, now: c.now, schedule: c.schedule, cancel: c.cancel, ...extra });
  return { c, calls, store, reads: () => calls.filter(call => call.operation === "homeBriefing").length, count: operation => calls.filter(call => call.operation === operation).length };
}
const settle = () => new Promise(resolve => setImmediate(resolve));
const refresh = (outcome, current, retryAfterSeconds = null) => ({ outcome, retryAfterSeconds, current });
const status = (extra = {}) => ({ assessment: "ready", run: "idle", generatedAt: instant(T0), retryAfterSeconds: null, revision: "s1", monthlyCeilingDkk: null, spentDkk: null, reservedDkk: null, ...extra });

test("the briefing is accepted only in its exact v1 shape and is never repaired", () => {
  const ok = parseBriefing(feed([item("a", { headline: "Tom &amp; Jerry’s <b>plan</b>", body: "Line <script>two</script>", highlights: ["<b>plan</b>", "still"].slice(0, 1) })]));
  assert.equal(ok.items[0].headline, "Tom &amp; Jerry’s <b>plan</b>", "text is kept as plain text");
  assert.deepEqual(parseBriefing({ state: "empty", generatedAt: null, items: [] }), { state: "empty", generatedAt: null, items: [] });
  assert.deepEqual(parseBriefing({ state: "unavailable", generatedAt: null, items: [] }).items, []);
  const seven = Array.from({ length: 7 }, (_, i) => item("i" + i));
  assert.equal(parseBriefing(feed(seven)).items.length, 7);
  const bad = [
    null, [], { state: "ready" }, { state: "soon", generatedAt: null, items: [] },
    feed(Array.from({ length: 8 }, (_, i) => item("i" + i))),
    feed([item("a"), item("a")]), feed([item("a", { expiresAt: "tomorrow" })]), feed([item("a", { expiresAt: instant(T0).replace("Z", "+02:00") })]),
    feed([item("a", { feedback: "love" })]), feed([item("a", { headline: " " })]), feed([item("a", { headline: " padded" })]), feed([item("a", { body: "two\nlines", highlights: ["two"] })]),
    feed([item("a", { revision: 3 })]), feed([item("a", { revision: "" })]), feed([item("a", { id: "x".repeat(129) })]),
    feed([item("a", { highlights: [] })]), feed([item("a", { highlights: ["still free", "walk", "water"] })]), feed([item("a", { highlights: ["Still Free"] })]),
    feed([item("a", { highlights: ["walk", "walk"] })]), feed([item("a", { highlights: [1] })]), feed([item("a", { headline: "h".repeat(121) })]), feed([item("a", { body: "b".repeat(401), highlights: ["b"] })]),
    feed([item("a", { highlights: ["w".repeat(65)] })]), feed([{ ...item("a"), evidence: "x" }]), feed([null]),
    { state: "ready", generatedAt: instant(T0), items: [] }, { state: "empty", generatedAt: instant(T0), items: [item("a")] }, { ...feed([item("a")]), extra: 1 },
  ];
  for (const value of bad) assert.throws(() => parseBriefing(value), undefined, JSON.stringify(value)?.slice(0, 80));
  assert.equal(parseBriefing(feed([item("a", { revision: "v".repeat(128), id: "i".repeat(128) })])).items.length, 1, "128 characters are valid");
});

test("only the phrases the server named are lit, by exact match, at most two", () => {
  const joined = runs => runs.map(run => (run.accent ? "[" : "") + run.text + (run.accent ? "]" : "")).join("");
  const light = accents(item("a", { highlights: ["still free", "walk", "water", "Æble ☀"] }));
  assert.equal(joined(light.headline), "Saturday has opened up.");
  assert.equal(joined(light.body), "The rain should clear by lunch, and the afternoon is [still free]. How about a [walk] along the water?");
  assert.equal(joined(accents(item("a", { highlights: ["STILL FREE", "<b>"] })).body), item("a").body);
  assert.equal(joined(accents(item("a", { body: "Æble ☀ and 😀 — hver dag", highlights: ["Æble ☀", "😀"] })).body), "[Æble ☀] and [😀] — hver dag");
  // A phrase is never found inside a pair of surrogates, and a phrase in the headline is not lit again in the body.
  assert.equal(joined(accents(item("a", { body: "😀", highlights: ["\ud83d"] })).body), "😀");
  const both = accents(item("a", { headline: "Walk today", body: "Walk later", highlights: ["Walk"] }));
  assert.equal(joined(both.headline), "[Walk] today");
  assert.equal(joined(both.body), "Walk later");
});

test("items expire on the clock, messages stay 18 to 25 seconds and paging wraps", () => {
  const items = [item("a", { expiresAt: instant(T0 + 1000) }), item("b")];
  assert.deepEqual(live(items, T0).map(i => i.id), ["a", "b"]);
  assert.deepEqual(live(items, T0 + 1000).map(i => i.id), ["b"]);
  assert.equal(dwellMs({ headline: "Hi", body: "" }), 18_000);
  assert.equal(dwellMs({ headline: "x".repeat(300), body: "y".repeat(300) }), 25_000);
  const mid = dwellMs(item("a"));
  assert.ok(mid >= 18_000 && mid <= 25_000);
  assert.deepEqual([stepIndex(0, 3, -1), stepIndex(2, 3, 1), stepIndex(1, 3, 1), stepIndex(0, 0, 1)], [2, 0, 2, 0]);
  assert.equal(reselect([{ id: "x" }, { id: "b" }], "b", 0), 1);
  assert.equal(reselect([{ id: "x" }], "gone", 4), 0);
});

test("one read serves a mount, a return to Home and rotation; a failure is not retried in a burst", async () => {
  const h = harness({ homeBriefing: async () => feed([item("a"), item("b")]) });
  await Promise.all([h.store.ensure(), h.store.ensure(), h.store.ensure()]);
  assert.equal(h.reads(), 1);
  assert.equal(viewOf(h.store.getState()), "ready");
  h.c.advance(4 * 60_000);
  await h.store.ensure();
  assert.equal(h.reads(), 1, "still good in memory");
  h.c.advance(2 * 60_000);
  await h.store.ensure();
  assert.equal(h.reads(), 2);

  let fails = 0;
  const g = harness({ homeBriefing: async () => { fails++; throw new Error("Jarvis could not reach the server."); } });
  await g.store.ensure(); await g.store.ensure(); await g.store.ensure();
  assert.equal(fails, 1);
  assert.equal(viewOf(g.store.getState()), "offline");
  g.c.advance(31_000);
  await g.store.ensure();
  assert.equal(fails, 2);
});

test("zero valid messages, an unavailable service, an old server and an unreachable one are told apart", async () => {
  const answers = [{ state: "empty", generatedAt: null, items: [] }, { state: "unavailable", generatedAt: null, items: [] }, { refused: { status: 404, message: "" } }, { nonsense: true }];
  let at = 0;
  const h = harness({ homeBriefing: async () => answers[at++] });
  const seen = [];
  for (let i = 0; i < answers.length; i++) { await h.store.retry(); seen.push(viewOf(h.store.getState())); }
  assert.deepEqual(seen, ["empty", "unavailable", "old", "error"]);
  const g = harness({ homeBriefing: async (_input, n) => { if (n > 1) throw new Error("Jarvis could not reach the server."); return feed([item("a")]); } });
  await g.store.ensure();
  g.c.advance(6 * 60_000);
  await g.store.ensure();
  assert.equal(viewOf(g.store.getState()), "ready");
  assert.equal(g.store.getState().failure, "offline");
  assert.equal(g.store.getState().items[0].id, "a");
  assert.equal(followUpReady(g.store.getState(), g.store.getState().items[0], g.c.now()), false, "no follow-up from a copy the last read failed to refresh");
});

test("an item expires on time while paused, and the last one leaving allows one read after a quiet minute", async () => {
  const h = harness({ homeBriefing: async () => feed([item("a", { expiresAt: instant(T0 + 10_000) }), item("b", { expiresAt: instant(T0 + 20_000) })]) });
  await h.store.ensure();
  h.store.setPaused(true);
  h.c.advance(10_100);
  assert.deepEqual(h.store.getState().items.map(i => i.id), ["b"]);
  h.c.advance(10_000);
  assert.equal(h.store.getState().items.length, 0);
  assert.equal(viewOf(h.store.getState()), "empty");
  assert.equal(h.reads(), 1);
  h.c.advance(40_000);
  await settle();
  assert.equal(h.reads(), 2);
  assert.equal(h.store.getState().paused, true, "an explicit pause stays");
});

test("feedback is written once with the revision it was shown at; the canonical revision is adopted", async () => {
  let release;
  const h = harness({
    homeBriefing: async () => feed([item("a"), item("b")]),
    homeBriefingFeedback: ({ action }) => new Promise(resolve => { release = () => resolve(feed([item("a", { revision: "r2", feedback: action === "up" ? "up" : null }), item("b")])); }),
  });
  await h.store.ensure();
  const first = h.store.act("a", "up"); void h.store.act("a", "up"); void h.store.act("a", "down");
  await settle();
  assert.deepEqual(h.calls.filter(c => c.operation === "homeBriefingFeedback"), [{ operation: "homeBriefingFeedback", id: "a", expectedRevision: "r1", action: "up" }]);
  assert.equal(h.store.getState().items[0].feedback, null, "not applied before the server answers");
  release(); await first;
  assert.equal(h.store.getState().items[0].feedback, "up");
  assert.equal(h.store.getState().items[0].revision, "r2", "the id is stable, the revision is the server's");
  await h.store.act("a", "up");
  assert.equal(h.calls.filter(c => c.operation === "homeBriefingFeedback").length, 1, "the same choice again writes nothing");
  assert.equal(h.reads(), 1, "no read for a confirmed answer");
});

test("a stale revision is answered with the current briefing, which is adopted without another read", async () => {
  const h = harness({
    homeBriefing: async () => feed([item("a"), item("b")]),
    homeBriefingFeedback: async ({ id }) => id === "a"
      ? { refused: { status: 409, message: "", current: feed([item("a", { revision: "r9" }), item("b")], { generatedAt: instant(T0 + 500) }) } }
      : { refused: { status: 409, message: "" } },
  });
  await h.store.ensure();
  await h.store.act("a", "down");
  assert.equal(h.store.getState().items[0].revision, "r9");
  assert.match(h.store.getState().notice, /changed/);
  assert.equal(h.reads(), 1);
  await h.store.act("b", "down");
  assert.equal(h.reads(), 2, "a conflict without a usable current briefing is read once");
  assert.deepEqual(h.calls.filter(c => c.operation === "homeBriefingFeedback").map(c => c.expectedRevision), ["r1", "r1"]);
});

test("a dismissed or expired message never comes back from a slower older answer or a later read", async () => {
  let releaseOld;
  const older = feed([item("a"), item("b")]);
  const h = harness({
    homeBriefing: async () => older,
    homeBriefingFeedback: async () => feed([item("b")], { generatedAt: instant(T0 + 2000) }),
    homeBriefingRefresh: () => new Promise(resolve => { releaseOld = () => resolve(refresh("queued", older)); }),
  });
  await h.store.ensure();
  const slow = h.store.refresh();
  await settle();
  await h.store.act("a", "dismiss");
  assert.deepEqual(h.store.getState().items.map(i => i.id), ["b"]);
  releaseOld(); await slow;
  assert.deepEqual(h.store.getState().items.map(i => i.id), ["b"], "the older refresh answer is dropped");
  // The window comes back later and the server still lists the dismissed message in a newer feed.
  h.c.advance(10 * 60_000);
  await h.store.ensure();
  assert.equal(h.reads(), 2);
  assert.deepEqual(h.store.getState().items.map(i => i.id), ["b"], "a later read does not resurrect it");

  const g = harness({ homeBriefing: async () => feed([item("a", { expiresAt: instant(T0 + 5_000) })]) });
  await g.store.ensure();
  g.c.advance(6_000);
  assert.equal(g.store.getState().items.length, 0);
  assert.equal(parseBriefing(feed([item("a", { expiresAt: instant(T0 + 5_000) })])).items.length, 1);
  assert.equal(live(g.store.getState().items, g.c.now()).length, 0);
});

test("asking for a new look adopts the answer directly, with no extra read, and follows the server's own wait", async () => {
  const answers = [
    refresh("queued", feed([item("a"), item("c")], { generatedAt: instant(T0 + 1000) }), 90),
    refresh("cooldown", feed([item("a"), item("c")], { generatedAt: instant(T0 + 1000) }), 30),
    refresh("coalesced", feed([item("a"), item("c")], { generatedAt: instant(T0 + 1000) }), null),
  ];
  const h = harness({ homeBriefing: async () => feed([item("a")]), homeBriefingRefresh: async () => answers.shift() });
  await h.store.ensure();
  await Promise.all([h.store.refresh(), h.store.refresh()]);
  const asked = () => h.calls.filter(c => c.operation === "homeBriefingRefresh").length;
  assert.equal(asked(), 1);
  assert.equal(h.reads(), 1, "the answer carries the current briefing");
  assert.deepEqual(h.store.getState().items.map(i => i.id), ["a", "c"]);
  assert.equal(h.store.getState().notice, "Jarvis will check at the next opportunity.");
  assert.doesNotMatch(h.store.getState().notice, /\d|every|minute|hour|daily/i, "never a promised frequency");
  h.c.advance(89_000);
  await h.store.refresh();
  assert.equal(asked(), 1, "waits the 90 seconds the server named");
  h.c.advance(2_000);
  await h.store.refresh();
  assert.equal(asked(), 2);
  assert.match(h.store.getState().notice, /recently/);
  h.c.advance(31_000);
  await h.store.refresh();
  assert.equal(asked(), 3);
  assert.equal(h.reads(), 1, "no refresh ever read again");
  h.c.advance(7_000);
  await h.store.refresh();
  assert.equal(asked(), 3, "an unnamed wait for a waiting check is short but real");
});

test("each refresh outcome has its own plain notice, and a refused or failed refresh keeps the message", async () => {
  const notices = new Set();
  for (const outcome of wire.refreshOutcomes) {
    const h = harness({ homeBriefing: async () => feed([item("a")]), homeBriefingRefresh: async () => refresh(outcome, feed([item("a")]), 0) });
    await h.store.ensure(); await h.store.refresh();
    notices.add(h.store.getState().notice);
  }
  assert.equal(notices.size, wire.refreshOutcomes.length);
  assert.ok([...notices].every(notice => notice && !/every|\bminutes?\b|\bhours?\b|daily/i.test(notice)));

  const answers = [{ refused: { status: 429, message: "" } }, { outcome: "queued" }, null];
  const h = harness({ homeBriefing: async () => feed([item("a")]), homeBriefingRefresh: async () => { const next = answers.shift(); if (!next) throw new Error("Jarvis could not reach the server."); return next; } });
  await h.store.ensure();
  await h.store.refresh();
  assert.match(h.store.getState().notice, /limiting/);
  h.c.advance(31_000);
  await h.store.refresh();
  assert.match(h.store.getState().notice, /could not look again/, "a malformed answer changes nothing and triggers no read");
  h.c.advance(31_000);
  await h.store.refresh();
  assert.match(h.store.getState().notice, /Offline/);
  assert.equal(h.store.getState().items.length, 1);
  assert.equal(h.store.getState().refreshing, false);
  assert.equal(h.reads(), 1);
});

test("a request that may have reached the server is never repeated at once, and the status stays truthful", async () => {
  const answers = [{ refused: { status: 503, message: "" } }, null, refresh("queued", feed([item("a")]), null)];
  const h = harness({ homeBriefing: async () => feed([item("a")]), homeBriefingRefresh: async () => { const next = answers.shift(); if (!next) throw new Error("The server could not confirm the change. Refresh before retrying."); return next; } });
  await h.store.ensure();
  const asked = () => h.calls.filter(c => c.operation === "homeBriefingRefresh").length;
  await h.store.refresh();
  assert.equal(h.store.getState().lastRefresh.kind, "refused");
  await h.store.refresh();
  assert.equal(asked(), 1, "no second click goes out while the hold lasts");
  h.c.advance(31_000);
  await h.store.refresh();
  assert.equal(h.store.getState().lastRefresh.kind, "unconfirmed");
  assert.match(h.store.getState().notice, /may still be queued/);
  await h.store.refresh();
  assert.equal(asked(), 2, "an unconfirmed request is not replayed");
  h.c.advance(31_000);
  await h.store.refresh();
  assert.equal(asked(), 3);
  assert.equal(h.store.getState().lastRefresh.kind, "queued");
  assert.equal(h.reads(), 1);
  const status = briefingStatus(h.store.getState(), h.c.now(), at => "at " + at);
  assert.equal(status.canAsk, false);
  assert.match(status.why, /ask again at/);
  assert.match(status.request, /next opportunity/);

  const quick = harness({ homeBriefing: async () => feed([item("a")]), homeBriefingRefresh: async () => refresh("coalesced", feed([item("a")]), 0) });
  await quick.store.ensure(); await quick.store.refresh();
  assert.ok(quick.store.getState().coolUntil - quick.c.now() >= 8_000, "even a zero wait keeps a short real hold");
});

test("an unavailable answer keeps the valid messages on Home and marks them unconfirmed", async () => {
  let next = feed([item("a")]);
  const h = harness({ homeBriefing: async () => next });
  await h.store.ensure();
  next = { state: "unavailable", generatedAt: null, items: [] };
  h.c.advance(6 * 60_000);
  await h.store.ensure();
  const state = h.store.getState();
  assert.deepEqual(state.items.map(i => i.id), ["a"]);
  assert.equal(state.failure, "error");
  assert.equal(state.generatedAt, instant(T0), "a null from the server does not erase when they were made");
  assert.match(briefingStatus(state, h.c.now(), String).lines.join(" "), /could not confirm/);
});

test("the status tells never-looked from looked-and-quiet, and says what it does not know", () => {
  const base = { loading: false, refreshing: false, server: "empty", failure: null, items: [], generatedAt: null, readAt: null, pending: {}, notice: "", paused: false, coolUntil: 0, lastRefresh: null };
  const say = (patch, now = T0) => briefingStatus({ ...base, ...patch }, now, String);
  assert.match(say({}).headline, /has not made a Home briefing yet/);
  assert.match(say({ generatedAt: instant(T0) }).headline, /looked .* and had nothing/);
  assert.match(say({ server: "ready", generatedAt: instant(T0) }).headline, /expired/);
  assert.match(say({ server: "unavailable" }).headline, /unavailable/);
  assert.match(say({ failure: "offline" }).headline, /Offline/);
  assert.match(say({ items: [item("a")] }).lines[0], /did not say when/);
  assert.equal(say({ failure: "old" }).canAsk, false);
  assert.equal(say({ refreshing: true }).canAsk, false);
  assert.equal(say({ coolUntil: T0 + 1000 }, T0).canAsk, false);
  assert.equal(say({ coolUntil: T0 + 1000 }, T0 + 1000).canAsk, true);
  for (const kind of ["queued", "coalesced", "cooldown", "paused", "budget", "unavailable", "limited", "refused", "unconfirmed", "offline", "old"])
    assert.ok(say({ lastRefresh: { kind, at: T0 } }).request.length > 10, kind);
});

test("the status and ceiling requests are exact: unknown stays null, zero stays zero, nothing is repaired", () => {
  const ok = status();
  assert.equal(wire.validStatus(ok), true);
  assert.equal(wire.validStatus(status({ monthlyCeilingDkk: 0, spentDkk: 0, reservedDkk: 0, retryAfterSeconds: 0 })), true);
  assert.equal(wire.validStatus(status({ generatedAt: null, assessment: "never" })), true);
  const { run: _run, ...missing } = ok;
  const bad = [null, [], missing, { ...ok, extra: 1 }, status({ assessment: "soon" }), status({ run: "busy" }), status({ generatedAt: "yesterday" }), status({ retryAfterSeconds: -1 }), status({ retryAfterSeconds: 1.5 }),
    status({ revision: "" }), status({ revision: 5 }), status({ spentDkk: -1 }), status({ spentDkk: Number.NaN }), status({ spentDkk: "0" }), status({ reservedDkk: undefined }), status({ monthlyCeilingDkk: 1000.5 }), status({ monthlyCeilingDkk: -5 }), status({ monthlyCeilingDkk: Number.NaN })];
  for (const value of bad) assert.equal(wire.validStatus(value), false, JSON.stringify(value)?.slice(0, 80));
  for (const value of [status({ monthlyCeilingDkk: 0.001 }), status({ monthlyCeilingDkk: 0.00001 }), status({ monthlyCeilingDkk: 1000 }), status({ spentDkk: 5000 })])
    assert.equal(wire.validStatus(value), true, "the server's own amounts are shown as sent: " + JSON.stringify(value).slice(0, 80));
  assert.deepEqual(workspaceRequest("homeBriefingStatus", {}), { method: "GET", path: "/home/briefing/status" });
  assert.deepEqual(workspaceRequest("homeBriefingSettings", { expectedRevision: "s1", monthlyCeilingDkk: 0 }), { method: "PATCH", path: "/home/briefing/settings", body: { expectedRevision: "s1", monthlyCeilingDkk: 0 } });
  assert.equal(workspaceRequest("homeBriefingSettings", { expectedRevision: "s1", monthlyCeilingDkk: null }).body.monthlyCeilingDkk, null);
  assert.equal(workspaceRequest("homeBriefingSettings", { expectedRevision: "s1", monthlyCeilingDkk: 12.5 }).body.monthlyCeilingDkk, 12.5);
  for (const amount of [0.0001, 12.3456, 1000]) assert.equal(workspaceRequest("homeBriefingSettings", { expectedRevision: "s1", monthlyCeilingDkk: amount }).body.monthlyCeilingDkk, amount, "up to four decimals go out exactly as entered");
  for (const input of [{ monthlyCeilingDkk: 1 }, { expectedRevision: "s1" }, { expectedRevision: "", monthlyCeilingDkk: 1 }, { expectedRevision: "s1", monthlyCeilingDkk: -1 }, { expectedRevision: "s1", monthlyCeilingDkk: "5" },
    { expectedRevision: "s1", monthlyCeilingDkk: 1.23456 }, { expectedRevision: "s1", monthlyCeilingDkk: 1000.0001 }, { expectedRevision: "s1", monthlyCeilingDkk: Number.NaN }, { expectedRevision: "s1", monthlyCeilingDkk: 1, extra: 1 }])
    assert.throws(() => workspaceRequest("homeBriefingSettings", input), undefined, JSON.stringify(input));
});

test("the status words keep items first, tell never from quiet from expired, and show unknown amounts as unknown", () => {
  const base = { loading: false, refreshing: false, server: "empty", failure: null, items: [], generatedAt: null, readAt: null, pending: {}, notice: "", paused: false, coolUntil: 0, lastRefresh: null };
  const say = patch => briefingStatus({ ...base, ...patch }, T0, String);
  assert.match(say({ status: status({ assessment: "never", generatedAt: null }) }).headline, /has not made a Home briefing yet/);
  assert.match(say({ status: status({ assessment: "empty" }) }).headline, /looked .* and had nothing for Home/);
  assert.match(say({ status: status({ assessment: "expired" }) }).headline, /expired/);
  assert.match(say({ status: status({ assessment: "dismissed" }) }).headline, /dismissed/);
  // Messages that are still valid win over an assessment that found nothing new.
  const kept = say({ items: [item("a")], generatedAt: instant(T0), status: status({ assessment: "ready", run: "budget" }) });
  assert.match(kept.headline, /1 message on Home/);
  assert.match(kept.lines[0], /last looked/);
  assert.match(kept.run.join(" "), /budget is used up/);
  for (const [run, words] of [["queued", /queued/], ["running", /looking now/], ["failed", /did not finish/], ["paused", /paused/], ["budget", /budget/], ["unavailable", /cannot look/]])
    assert.match(say({ status: status({ run }) }).run.join(" "), words, run);
  assert.deepEqual(say({ status: status() }).run, [], "an idle run says nothing");
  assert.equal(say({}).budget, null, "no status, no budget claims");
  assert.match(say({ status: status({ monthlyCeilingDkk: null }) }).budget.ceiling, /existing limits/);
  assert.match(say({ status: status({ monthlyCeilingDkk: 0 }) }).budget.ceiling, /Off/);
  assert.equal(say({ status: status({ monthlyCeilingDkk: 25 }) }).budget.ceiling, "25 DKK a month");
  assert.equal(say({ status: status({ monthlyCeilingDkk: 12.3456 }) }).budget.ceiling, "12.3456 DKK a month", "four decimals are shown exactly, not rounded to cents");
  assert.equal(say({ status: status({ monthlyCeilingDkk: 0.0001 }) }).budget.ceiling, "0.0001 DKK a month");
  assert.match(say({ status: status({ spentDkk: 1.234567 }) }).budget.spent, /^about 1\.2346 DKK$/, "a finer amount is marked as approximate");
  const unknown = say({ status: status({ spentDkk: null, reservedDkk: 0 }) }).budget;
  assert.equal(unknown.spent, "not known");
  assert.equal(unknown.reserved, "0 DKK", "zero is a value, not unknown");
  assert.match(say({ watchEnd: "unconfirmed" }).run.join(" "), /not reported back/);
  assert.match(say({ watching: true }).run.join(" "), /Checking/);
});

// A look that is queued or coalesced: the store watches the free status a few times, never repeats the request.
const queuedHarness = (extra = {}) => {
  const box = { status: status({ run: "queued" }), served: feed([item("a")]) };
  const h = harness({
    homeBriefing: async () => box.served,
    homeBriefingRefresh: async () => refresh("queued", feed([item("a")]), null),
    homeBriefingStatus: async () => typeof box.status === "function" ? box.status() : box.status,
  }, extra);
  return { h, box };
};
const step = async (h, ms) => { h.c.advance(ms); await settle(); await settle(); };
const newer = instant(T0 + 60_000);

test("a queued look is watched at 2, 5, 10, 20 and 40 seconds and completes only when generatedAt advances, with one canonical read", async () => {
  const { h, box } = queuedHarness();
  await h.store.ensure(); h.store.subscribe(() => {});
  await h.store.refresh();
  assert.equal(h.store.getState().watching, true);
  await step(h, 1_999);
  assert.equal(h.count("homeBriefingStatus"), 0);
  await step(h, 1);
  assert.equal(h.count("homeBriefingStatus"), 1);
  await step(h, 4_999); assert.equal(h.count("homeBriefingStatus"), 1);
  box.status = status({ run: "running" });
  await step(h, 1); assert.equal(h.count("homeBriefingStatus"), 2);
  assert.equal(h.store.getState().watching, true, "running with the same instant is not done");
  box.served = feed([item("b")], { generatedAt: newer });
  box.status = status({ run: "idle", generatedAt: newer, assessment: "ready" });
  await step(h, 10_000);
  assert.equal(h.count("homeBriefingStatus"), 3);
  const state = h.store.getState();
  assert.equal(state.watchEnd, "completed");
  assert.equal(state.watching, false);
  assert.equal(h.reads(), 2, "one canonical read, no more");
  assert.deepEqual(state.items.map(i => i.id), ["b"]);
  assert.equal(state.generatedAt, newer);
  await step(h, 10 * 60_000);
  assert.equal(h.count("homeBriefingStatus"), 3);
  assert.equal(h.count("homeBriefingRefresh"), 1, "the request is never repeated");
});

test("idle with an unchanged generatedAt is not completion, and the watch ends after five reads", async () => {
  const { h } = queuedHarness();
  await h.store.ensure(); h.store.subscribe(() => {});
  await h.store.refresh();
  for (const wait of [2_000, 5_000, 10_000, 20_000, 40_000]) { await step(h, wait); if (!h.store.getState().watching) break; }
  assert.equal(h.count("homeBriefingStatus"), 5);
  assert.equal(h.store.getState().watchEnd, "unconfirmed");
  await step(h, 30 * 60_000);
  assert.equal(h.count("homeBriefingStatus"), 5, "polling is bounded");
  assert.equal(h.reads(), 1);
  assert.match(briefingStatus(h.store.getState(), h.c.now(), String).run.join(" "), /not reported back/);
});

test("paused, budget, failed and unavailable stop the watch; a newer generatedAt still earns one canonical read", async () => {
  for (const run of ["paused", "budget", "failed", "unavailable"]) {
    const plain = queuedHarness();
    await plain.h.store.ensure(); plain.h.store.subscribe(() => {});
    plain.box.status = status({ run });
    await plain.h.store.refresh(); await step(plain.h, 2_000);
    assert.equal(plain.h.store.getState().watchEnd, run, run);
    await step(plain.h, 30 * 60_000);
    assert.equal(plain.h.count("homeBriefingStatus"), 1, run + ": no more reads");
    assert.equal(plain.h.reads(), 1);

    const moved = queuedHarness();
    await moved.h.store.ensure(); moved.h.store.subscribe(() => {});
    moved.box.served = feed([item("b")], { generatedAt: newer });
    moved.box.status = status({ run, generatedAt: newer });
    await moved.h.store.refresh(); await step(moved.h, 2_000);
    assert.equal(moved.h.store.getState().watchEnd, "completed", run);
    assert.equal(moved.h.reads(), 2, run + ": exactly one canonical read");
    assert.deepEqual(moved.h.store.getState().items.map(i => i.id), ["b"]);
  }
});

test("Retry-After lengthens the next read, a 429 on a read is transient, and an old or offline server ends the watch", async () => {
  const { h, box } = queuedHarness();
  await h.store.ensure(); h.store.subscribe(() => {});
  box.status = status({ run: "queued", retryAfterSeconds: 30 });
  await h.store.refresh(); await step(h, 2_000);
  assert.equal(h.count("homeBriefingStatus"), 1);
  await step(h, 29_000); assert.equal(h.count("homeBriefingStatus"), 1, "waits the 30 seconds the server named");
  box.status = { refused: { status: 429, message: "", retryAfterSeconds: 20 } };
  await step(h, 1_000); assert.equal(h.count("homeBriefingStatus"), 2);
  assert.equal(h.store.getState().watching, true, "a 429 is transient");
  await step(h, 19_000); assert.equal(h.count("homeBriefingStatus"), 2);
  box.status = { refused: { status: 404, message: "" } };
  await step(h, 1_000);
  assert.equal(h.store.getState().watchEnd, "old");
  assert.equal(h.store.getState().statusFailure, "old");

  const off = queuedHarness();
  await off.h.store.ensure(); off.h.store.subscribe(() => {});
  off.box.status = () => { throw new Error("Jarvis could not reach the server."); };
  await off.h.store.refresh(); await step(off.h, 2_000);
  assert.equal(off.h.store.getState().watchEnd, "offline");
});

test("the watch stops, with its timer cleared, when the last page leaves, the window is hidden or the owner changes", async () => {
  const left = queuedHarness();
  await left.h.store.ensure();
  const unsubscribe = left.h.store.subscribe(() => {});
  const second = left.h.store.subscribe(() => {});
  await left.h.store.refresh();
  unsubscribe();
  assert.equal(left.h.store.getState().watching, true, "another page still shows it");
  second();
  assert.equal(left.h.store.getState().watching, false);
  assert.equal(left.h.store.getState().watchEnd, "stopped");
  await step(left.h, 30 * 60_000);
  assert.equal(left.h.count("homeBriefingStatus"), 0);

  let hidden = false;
  const away = queuedHarness({ awake: () => !hidden });
  await away.h.store.ensure(); away.h.store.subscribe(() => {});
  await away.h.store.refresh();
  hidden = true;
  await step(away.h, 2_000);
  assert.equal(away.h.store.getState().watchEnd, "stopped");
  assert.equal(away.h.count("homeBriefingStatus"), 0, "a hidden window reads nothing");
  assert.match(briefingStatus(away.h.store.getState(), away.h.c.now(), String).run.join(" "), /Stopped checking/);

  const gone = queuedHarness();
  await gone.h.store.ensure(); gone.h.store.subscribe(() => {});
  let release;
  gone.h.store.dispose();
  const held = harness({ homeBriefing: async () => feed([item("a")]), homeBriefingStatus: () => new Promise(resolve => { release = () => resolve(status({ generatedAt: newer })); }) });
  await held.store.ensure(); held.store.subscribe(() => {});
  const reading = held.store.readStatus(true);
  held.store.dispose();
  release(); await reading; await settle();
  assert.equal(held.reads(), 1, "an answer for a replaced owner reads nothing and changes nothing");
  assert.equal(held.store.getState().status, null);
  assert.equal(gone.h.count("homeBriefingStatus"), 0);
});

test("status reads are single-flight, never duplicate the canonical read, and ignore an older answer", async () => {
  let release;
  const slow = harness({
    homeBriefing: () => new Promise(resolve => { release = () => resolve(feed([item("a")], { generatedAt: newer })); }),
    homeBriefingStatus: async () => status({ generatedAt: newer }),
  });
  const opening = slow.store.ensure();
  const both = [slow.store.readStatus(), slow.store.readStatus()];
  await settle();
  release(); await opening; await Promise.all(both);
  assert.equal(slow.count("homeBriefingStatus"), 1, "two callers share one read");
  assert.equal(slow.reads(), 1, "the read already under way is the canonical one");
  await slow.store.readStatus();
  assert.equal(slow.count("homeBriefingStatus"), 1, "no second read straight after");
  await slow.store.readStatus(true);
  assert.equal(slow.reads(), 1, "the same instant is read once");

  const old = harness({ homeBriefing: async () => feed([item("a")], { generatedAt: newer }), homeBriefingStatus: async () => status({ generatedAt: instant(T0) }) });
  await old.store.ensure(); await old.store.readStatus(true);
  assert.equal(old.store.getState().status, null, "an older status is not shown");
  assert.equal(old.reads(), 1);
});

test("a server without the status keeps the existing behaviour, and a failed status read never blanks the messages", async () => {
  const h = harness({ homeBriefing: async () => feed([item("a")]), homeBriefingStatus: async () => ({ refused: { status: 404, message: "" } }) });
  await h.store.ensure(); await h.store.readStatus();
  assert.equal(h.store.getState().statusFailure, "old");
  assert.equal(h.store.getState().status, null);
  assert.deepEqual(h.store.getState().items.map(i => i.id), ["a"]);
  await h.store.readStatus();
  assert.equal(h.count("homeBriefingStatus"), 1, "no repeat read straight after a failure");
  const result = await h.store.saveCeiling(10);
  assert.equal(result, undefined);
  assert.equal(h.count("homeBriefingSettings"), 0, "nothing to save against without a status");
  const quiet = briefingStatus({ ...h.store.getState(), items: [], server: "empty", generatedAt: null }, h.c.now(), String);
  assert.match(quiet.headline, /has not made a Home briefing yet/, "without a status, null generatedAt means never");
});

test("a dismissal re-reads the status once when one was known, so Settings stops saying the look found nothing, and never when only Home is open", async () => {
  let assessment = "ready";
  const h = harness({
    homeBriefing: async () => feed([item("a")]),
    homeBriefingStatus: async () => status({ assessment }),
    homeBriefingFeedback: async () => feed([]),
  });
  await h.store.ensure(); await h.store.readStatus();
  assessment = "dismissed";
  await h.store.act("a", "dismiss"); await settle();
  assert.equal(h.count("homeBriefingStatus"), 2, "one re-read after the dismissal");
  assert.equal(h.store.getState().status.assessment, "dismissed");
  assert.deepEqual(h.store.getState().items, []);

  const homeOnly = harness({ homeBriefing: async () => feed([item("a")]), homeBriefingFeedback: async () => feed([]) });
  await homeOnly.store.ensure();
  await homeOnly.store.act("a", "dismiss"); await settle();
  assert.equal(homeOnly.count("homeBriefingStatus"), 0, "Home alone asks nothing extra");
});

test("an empty assessment keeps the still-valid messages; only expiry, dismissal or the server's canonical feed remove them", async () => {
  let served = feed([item("a"), item("b")]);
  const h = harness({
    homeBriefing: async () => served,
    homeBriefingStatus: async () => status({ assessment: "ready", run: "budget", generatedAt: newer }),
    homeBriefingFeedback: async () => feed([item("b")], { generatedAt: instant(T0 + 1000) }),
  });
  await h.store.ensure();
  await h.store.act("a", "dismiss");
  // The accepted assessment found nothing new: the server's canonical feed keeps what is valid, and the dismissed one stays gone.
  served = feed([item("a"), item("b")], { generatedAt: newer });
  await h.store.readStatus(true);
  assert.deepEqual(h.store.getState().items.map(i => i.id), ["b"]);
  assert.equal(h.store.getState().server, "ready");
  assert.equal(h.store.getState().failure, null);
  assert.match(briefingStatus(h.store.getState(), h.c.now(), String).headline, /1 message on Home/);
  // Items that expire locally are not resurrected from the status.
  h.c.advance(2 * 3_600_000);
  assert.equal(h.store.getState().items.length, 0);
  const expired = briefingStatus(h.store.getState(), h.c.now(), String);
  assert.match(expired.headline, /expired/);
  // A genuinely empty assessment reads differently: the server says empty and the status says it looked.
  const none = harness({ homeBriefing: async () => feed([], { generatedAt: newer }), homeBriefingStatus: async () => status({ assessment: "empty", generatedAt: newer }) });
  await none.store.ensure(); await none.store.readStatus(true);
  assert.match(briefingStatus(none.store.getState(), none.c.now(), String).headline, /looked .* and had nothing/);
  // A failed canonical read after a newer instant keeps the messages and marks them unconfirmed.
  const failing = harness({ homeBriefing: async (_i, n) => n === 1 ? feed([item("a")]) : { state: "unavailable", generatedAt: null, items: [] }, homeBriefingStatus: async () => status({ generatedAt: newer, run: "failed" }) });
  await failing.store.ensure(); await failing.store.readStatus(true);
  assert.deepEqual(failing.store.getState().items.map(i => i.id), ["a"]);
  assert.equal(failing.store.getState().failure, "error");
});

test("the Home ceiling is saved once against the revision read, null and zero stay different, and nothing retries", async () => {
  let reply = status({ revision: "s2", monthlyCeilingDkk: 0 });
  const h = harness({ homeBriefing: async () => feed([item("a")]), homeBriefingStatus: async () => status(), homeBriefingSettings: async () => { if (reply instanceof Error) throw reply; return reply; } });
  await h.store.ensure(); await h.store.readStatus();
  for (const bad of [-1, 1.23456, 1000.0001, Number.NaN, Infinity]) await h.store.saveCeiling(bad);
  assert.equal(h.count("homeBriefingSettings"), 0, "an invalid amount never leaves the app");
  await h.store.saveCeiling(0);
  assert.deepEqual(h.calls.find(c => c.operation === "homeBriefingSettings"), { operation: "homeBriefingSettings", expectedRevision: "s1", monthlyCeilingDkk: 0 });
  assert.equal(h.store.getState().status.monthlyCeilingDkk, 0, "zero is kept as zero");
  assert.equal(h.store.getState().status.revision, "s2");
  assert.equal(h.store.getState().ceilingNotice, "Saved.");
  reply = status({ revision: "s3", monthlyCeilingDkk: null });
  await h.store.saveCeiling(null);
  assert.equal(h.calls.filter(c => c.operation === "homeBriefingSettings")[1].expectedRevision, "s2");
  assert.equal(h.store.getState().status.monthlyCeilingDkk, null);
  reply = status({ revision: "s4", monthlyCeilingDkk: 5 });
  await h.store.saveCeiling(7);
  assert.match(h.store.getState().ceilingNotice, /different budget/);
  assert.equal(h.count("homeBriefingSettings"), 3);
  assert.equal(h.count("homeBriefingStatus"), 1, "no automatic read after a save");
});

test("a changed revision refetches once, an unconfirmed save is held until a read, and one save is in flight at a time", async () => {
  let reply = { refused: { status: 409, message: "" } };
  let current = status();
  const h = harness({ homeBriefing: async () => feed([item("a")]), homeBriefingStatus: async () => current, homeBriefingSettings: async () => { if (reply instanceof Error) throw reply; return reply; } });
  await h.store.ensure(); await h.store.readStatus();
  current = status({ revision: "s9", monthlyCeilingDkk: 40 });
  await h.store.saveCeiling(10);
  assert.equal(h.count("homeBriefingSettings"), 1, "no retry after a conflict");
  assert.equal(h.count("homeBriefingStatus"), 2, "exactly one refetch");
  assert.equal(h.store.getState().status.revision, "s9");
  assert.match(h.store.getState().ceilingNotice, /changed somewhere else/);

  reply = new Error("The server could not confirm the change. Refresh before retrying.");
  await h.store.saveCeiling(10);
  assert.equal(h.store.getState().ceilingHold, true);
  assert.match(h.store.getState().ceilingNotice, /could not confirm/);
  await h.store.saveCeiling(10);
  assert.equal(h.count("homeBriefingSettings"), 2, "an unconfirmed save is not replayed");
  assert.equal(h.count("homeBriefingStatus"), 2, "and nothing reads on its own");
  await h.store.readStatus(true);
  assert.equal(h.store.getState().ceilingHold, false);

  reply = { refused: { status: 404, message: "" } };
  await h.store.saveCeiling(10);
  assert.equal(h.store.getState().statusFailure, "old");
  await h.store.saveCeiling(10);
  assert.equal(h.count("homeBriefingSettings"), 3, "an old server is not asked again");

  let release;
  const racing = harness({ homeBriefing: async () => feed([item("a")]), homeBriefingStatus: async () => status(), homeBriefingSettings: () => new Promise(resolve => { release = () => resolve(status({ revision: "s2", monthlyCeilingDkk: 3 })); }) });
  await racing.store.ensure(); await racing.store.readStatus();
  const first = racing.store.saveCeiling(3), second = racing.store.saveCeiling(3);
  release(); await Promise.all([first, second]);
  assert.equal(racing.count("homeBriefingSettings"), 1, "a second click while saving sends nothing");
});

test("a stale save adopts the status the conflict names, reads once only when it names none or an older one, and never overwrites", async () => {
  const stale = { status: 409, message: "" };
  let reply = { refused: { ...stale, current: status({ revision: "s9", monthlyCeilingDkk: 40 }) } };
  const h = harness({ homeBriefing: async () => feed([item("a")]), homeBriefingStatus: async () => status({ revision: "s9", monthlyCeilingDkk: 40 }), homeBriefingSettings: async () => reply });
  await h.store.ensure(); await h.store.readStatus();
  await h.store.saveCeiling(10);
  assert.equal(h.count("homeBriefingSettings"), 1, "the save is sent once");
  assert.equal(h.count("homeBriefingStatus"), 1, "the current status in the answer is used, not read again");
  assert.equal(h.store.getState().status.revision, "s9");
  assert.equal(h.store.getState().status.monthlyCeilingDkk, 40);
  assert.match(h.store.getState().ceilingNotice, /Your entry is still here/);
  reply = { refused: { ...stale } };
  await h.store.saveCeiling(10);
  assert.equal(h.count("homeBriefingStatus"), 2, "no current status in the answer: exactly one read");
  reply = { refused: { ...stale, current: status({ revision: "s10", monthlyCeilingDkk: 5, generatedAt: instant(T0 - 60_000) }) } };
  await h.store.saveCeiling(10);
  assert.equal(h.count("homeBriefingStatus"), 3, "a current status older than what is known is read again, not adopted");
  assert.notEqual(h.store.getState().status.revision, "s10");
  reply = { refused: { ...stale, current: { ...status(), monthlyCeilingDkk: 5000 } } };
  await h.store.saveCeiling(10);
  assert.equal(h.count("homeBriefingStatus"), 4, "an invalid current status is not adopted");
  assert.equal(h.count("homeBriefingSettings"), 4);
});

test("a status refused with a wait holds reads the owner did not ask for, keeps what is shown, and an explicit reload goes through", async () => {
  let answer = status();
  const h = harness({ homeBriefing: async () => feed([item("a")]), homeBriefingStatus: async () => answer });
  await h.store.ensure(); await h.store.readStatus();
  assert.equal(h.store.getState().status.revision, "s1");
  h.c.advance(6_000);
  answer = { refused: { status: 429, message: "", retryAfterSeconds: 120 } };
  await h.store.readStatus();
  assert.equal(h.store.getState().statusFailure, "error");
  assert.equal(h.store.getState().status.revision, "s1", "the last good status stays");
  assert.deepEqual(h.store.getState().items.map(i => i.id), ["a"]);
  const reads = h.count("homeBriefingStatus");
  h.c.advance(60_000);
  await h.store.readStatus();
  assert.equal(h.count("homeBriefingStatus"), reads, "no read inside the named wait");
  h.c.advance(61_000);
  answer = status({ revision: "s2" });
  await h.store.readStatus();
  assert.equal(h.count("homeBriefingStatus"), reads + 1, "read again after the wait");
  assert.equal(h.store.getState().status.revision, "s2");
  answer = { refused: { status: 503, message: "", retryAfterSeconds: 3000 } };
  await h.store.readStatus(true);
  const held = h.count("homeBriefingStatus");
  answer = status({ revision: "s3" });
  await h.store.readStatus(true);
  await h.store.retry();
  assert.equal(h.count("homeBriefingStatus"), held, "a named wait holds the owner's own Reload too");
  assert.equal(h.count("homeBriefing"), 1, "and the feed is not read inside it");
  assert.deepEqual(h.store.getState().items.map(i => i.id), ["a"], "what is shown stays");
  h.c.advance(3_001_000);
  await h.store.readStatus(true);
  assert.equal(h.store.getState().status.revision, "s3", "Reload goes through once the wait is over");
  assert.equal(h.store.getState().statusFailure, null);
});

test("a wait the server named holds every free Home read and the save, without one repeated write or paid look; no named wait leaves Reload open", async () => {
  let feedReply = feed([item("a")]), statusReply = status();
  const h = harness({ homeBriefing: async () => feedReply, homeBriefingStatus: async () => statusReply, homeBriefingSettings: async () => status({ revision: "s2" }), homeBriefingRefresh: async () => refresh("queued", null) });
  await h.store.ensure(); await h.store.readStatus();
  h.c.advance(6_000);
  feedReply = { refused: { status: 429, message: "", retryAfterSeconds: 30 } };
  await h.store.retry();
  assert.equal(h.store.getState().holdUntil, h.c.now() + 30_000);
  assert.deepEqual(h.store.getState().items.map(i => i.id), ["a"], "a cached valid message stays through a 429 on the feed");
  const reads = h.calls.length;
  await h.store.retry(); await h.store.readStatus(true); await h.store.saveCeiling(10);
  assert.equal(h.calls.length, reads, "Reload and Save send nothing inside the named wait");
  assert.match(h.store.getState().ceilingNotice, /wait/);
  h.c.advance(30_000);
  feedReply = feed([item("a"), item("b")]);
  await h.store.retry();
  assert.deepEqual(h.store.getState().items.map(i => i.id), ["a", "b"], "Reload is open when the wait ends");
  feedReply = { refused: { status: 503, message: "" } };
  await h.store.retry();
  assert.ok(h.store.getState().holdUntil <= h.c.now(), "a 503 without a named wait holds nothing");
  const before = h.calls.length;
  await h.store.retry();
  assert.equal(h.calls.length, before + 1, "so Reload is allowed again");
  assert.equal(h.count("homeBriefingRefresh"), 0, "nothing here asks for a paid look");
  assert.equal(h.count("homeBriefingSettings"), 0, "nothing here writes the budget");
});

test("a status read still on its way when a save starts cannot overwrite the saved status", async () => {
  let release, slow = false;
  const h = harness({
    homeBriefing: async () => feed([item("a")]),
    homeBriefingStatus: () => slow ? new Promise(resolve => { release = () => resolve(status({ revision: "s1", monthlyCeilingDkk: null })); }) : Promise.resolve(status()),
    homeBriefingSettings: async () => status({ revision: "s2", monthlyCeilingDkk: 8 }),
  });
  await h.store.ensure(); await h.store.readStatus();
  slow = true;
  const reading = h.store.readStatus(true);
  await settle();
  await h.store.saveCeiling(8);
  release(); await reading;
  assert.equal(h.store.getState().status.revision, "s2");
  assert.equal(h.store.getState().status.monthlyCeilingDkk, 8);
});

test("after a refused Talk about this, a changed message is read at once and the old one is never sent again", async () => {
  const far = new Date(Date.now() + 3_600_000).toISOString();
  const card = (revision, headline) => item("a", { revision, headline, expiresAt: far });
  let current = card("r1", "Old words."), generated = Date.now() - 1_000, reads = 0, down = false;
  const { store } = briefingFor("retry", async () => { reads++; if (down) throw new Error("Jarvis could not reach the server."); return feed([current], { generatedAt: instant(generated) }); });
  await store.ensure();
  assert.equal((await store.confirm("a")).revision, "r1");
  current = card("r2", "New words."); generated = Date.now();
  assert.equal((await store.confirm("a")).revision, "r1", "a young copy is not read again on its own");
  assert.equal(reads, 1);

  // The server refuses the call as stale. The page was showing the old words; the press must not send the new ones unseen.
  forgetFollowUpOf("a");
  assert.equal(await store.confirm("a"), null);
  assert.equal(store.getState().items[0].headline, "New words.");
  assert.equal((await store.confirm("a")).revision, "r2");
  assert.equal(reads, 2, "one read after the refusal, not one per press");

  // When that read fails, the refused copy is not offered again.
  down = true; forgetFollowUpOf("a");
  assert.equal(await store.confirm("a"), null);
  assert.equal(await store.confirm("a"), null);
  forgetBriefing();
});

test("a confirmed dismissal lets go of that message's follow-up, and only that one", async () => {
  const far = new Date(Date.now() + 3_600_000).toISOString();
  let items = [item("a", { expiresAt: far }), item("b", { expiresAt: far }), item("c", { expiresAt: far })], refuse = true;
  const { store, handoff } = briefingFor("dismissal", async operation => {
    if (operation === "homeBriefingFeedback") {
      if (refuse) return { refused: { status: 503 } };
      items = items.slice(1);
    }
    return feed(items);
  });
  await store.ensure();
  handoff.begin(items[0]);
  await store.act("a", "dismiss");
  assert.equal(followUpRef("dismissal")?.id, "a", "an unconfirmed dismissal keeps it");
  refuse = false;
  await store.act("a", "dismiss");
  assert.equal(followUpRef("dismissal"), null);

  handoff.begin(items[1]);
  await store.act("b", "dismiss");
  assert.equal(followUpRef("dismissal")?.id, "c", "another message's dismissal keeps it");
  forgetBriefing();
});

test("a refusal that lands during a read gets one fresh read for a page on screen, and none without one or during a hold", async () => {
  const far = new Date(Date.now() + 3_600_000).toISOString();
  const card = revision => item("a", { revision, expiresAt: far });
  let current = card("r1"), generated = Date.now() - 10_000, reads = 0, release = null, slow = false, refusal = null;
  const { store } = briefingFor("in-flight", () => {
    reads++;
    if (refusal) return Promise.resolve(refusal);
    const answer = feed([current], { generatedAt: instant(generated) });
    return slow ? new Promise(done => { release = () => done(answer); }) : Promise.resolve(answer);
  });
  const settle = async () => { for (let i = 0; i < 4; i++) await new Promise(done => setImmediate(done)); };
  await store.ensure();
  const overtaken = async revision => {
    slow = true; const old = store.retry(); await settle();
    slow = false; current = card(revision); generated += 1_000; forgetFollowUpOf("a");
    return old;
  };

  // No page on screen: the refusal reads nothing; the next look waits for the dropped read, then reads once.
  let old = overtaken("r2"); await settle();
  assert.equal(reads, 2);
  const reopened = Promise.all([store.ensure(), store.ensure()]);
  release(); await old; await reopened;
  assert.deepEqual([reads, store.getState().items[0].revision], [3, "r2"]);

  // A page on screen gets it without another visit, once.
  const leave = store.subscribe(() => {});
  old = overtaken("r3"); await settle();
  release(); await old; await settle();
  assert.deepEqual([reads, store.getState().items[0].revision], [5, "r3"]);
  await store.ensure();
  assert.equal(reads, 5);

  // A named wait holds the read, and a failed read is not repeated.
  refusal = { refused: { status: 429, retryAfterSeconds: 60 } };
  forgetFollowUpOf("a"); await settle();
  forgetFollowUpOf("a"); await store.ensure(); await settle();
  assert.equal(reads, 6);
  leave();
  forgetBriefing();
});

test("a successful read that no longer has the chosen message marks it, and keeps the reference so words never go without it", async () => {
  const far = new Date(Date.now() + 3_600_000).toISOString();
  const card = (id, extra) => item(id, { expiresAt: far, ...extra });
  let items = [card("a"), card("b")], generated = Date.now() - 10_000, offline = false, reads = 0;
  const { store, handoff } = briefingFor("elsewhere", async () => {
    reads++;
    if (offline) throw new Error("Jarvis could not reach the server.");
    return feed(items, { generatedAt: instant(generated += 1_000) });
  });
  await store.ensure();
  handoff.begin(card("a"));
  const chosen = handoff.get();
  await store.retry();
  assert.equal(handoff.get(), chosen, "an unchanged feed changes nothing");

  items = [card("b")];
  offline = true; await store.retry();
  assert.equal(handoff.get().changed, undefined, "offline says nothing about it");
  offline = false; await store.retry();
  assert.equal(handoff.get().changed, true, "dismissed on another device");
  assert.deepEqual(followUpRef("elsewhere"), { id: "a", revision: "r1" });

  handoff.begin(card("b"));
  await store.retry();
  assert.equal(handoff.get().changed, undefined, "a newer selection is unaffected");
  items = [card("b", { revision: "r2", headline: "It is raining again." })];
  await store.retry();
  assert.deepEqual([handoff.get().changed, handoff.get().revision], [true, "r1"], "other words are not adopted");
  items = []; await store.retry();
  assert.equal(handoff.get().changed, true, "an empty feed is an answer too");
  assert.equal(reads, 7, "marking reads nothing of its own");
  forgetBriefing();
});

test("each owner has their own briefing and handoff, and a result for a replaced owner is dropped", async () => {
  let release;
  const slow = () => new Promise(resolve => { release = () => resolve(feed([item("dan")])); });
  const first = briefingFor("dan", slow);
  const pending = first.store.ensure();
  first.handoff.begin(item("dan"));
  assert.deepEqual(followUpRef("dan"), { id: "dan", revision: "r1" });
  assert.equal(followUpRef("other"), null, "never another owner's message");
  const far = new Date(Date.now() + 3_600_000).toISOString();
  const second = briefingFor("other", async () => feed([item("other", { expiresAt: far })]));
  assert.notEqual(second.store, first.store);
  assert.equal(second.handoff.get(), null);
  assert.equal(followUpRef("dan"), null);
  release(); await pending;
  assert.equal(first.store.getState().items.length, 0);
  await second.store.ensure();
  assert.deepEqual(second.store.getState().items.map(i => i.id), ["other"]);
  assert.equal(briefingFor("other", async () => { throw new Error("never"); }), second);
  forgetBriefing();
});

test("a follow-up needs a live, current message and keeps exactly the message that was open", async () => {
  const h = harness({ homeBriefing: async () => feed([item("a", { expiresAt: instant(T0 + 10_000) }), item("b")]), homeBriefingFeedback: async () => feed([item("a", { expiresAt: instant(T0 + 10_000), revision: "r2", feedback: "up" }), item("b")]) });
  const state = () => h.store.getState();
  assert.equal(await h.store.confirm("a") !== null, true, "confirm reads once when nothing is known yet");
  assert.equal(h.reads(), 1);
  assert.equal((await h.store.confirm("a")).revision, "r1");
  assert.equal(h.reads(), 1, "a good copy is not read again");
  assert.equal(await h.store.confirm("gone"), null);
  assert.equal(followUpReady({ ...state(), server: "empty" }, state().items[0], h.c.now()), false);
  assert.equal(followUpReady({ ...state(), failure: "offline" }, state().items[0], h.c.now()), false);
  assert.equal(followUpReady(state(), state().items[0], T0 + 10_000), false, "an expired message");

  const handoff = createHandoff();
  const shown = item("a");
  handoff.begin(shown);
  shown.headline = "Changed later";
  assert.deepEqual(handoff.get(), { id: "a", revision: "r1", headline: "Saturday has opened up.", body: item("a").body });
  assert.throws(() => { "use strict"; handoff.get().headline = "x"; });
  // A vote changes only the revision: the follow-up moves to it. Different words end it.
  handoff.reconcile([item("a", { revision: "r2" })]);
  assert.equal(handoff.get().revision, "r2");
  handoff.reconcile([item("a", { revision: "r3", headline: "Another thing entirely." })]);
  assert.equal(handoff.get().revision, "r2");
  handoff.clear();
  assert.equal(handoff.get(), null);

  // A refusal of an earlier turn clears only the selection that turn used, never a newer one.
  handoff.begin(item("a"));
  const earlier = handoff.selection();
  handoff.begin(item("b"));
  handoff.clear(earlier);
  assert.equal(handoff.get().id, "b");
  handoff.clear(handoff.selection());
  assert.equal(handoff.get(), null);
  // A call that lost its Home message (stale or unavailable) lets go of that message whichever revision it holds, and never of another message.
  handoff.begin(item("a", { revision: "r4" }));
  handoff.clearMessage("b");
  assert.equal(handoff.get().id, "a");
  handoff.clearMessage("a");
  assert.equal(handoff.get(), null);
  handoff.clearMessage("a");
  assert.equal(handoff.get(), null);
  for (const sentence of [wire.briefingCallRefusals.stale, wire.briefingCallRefusals.unavailable, wire.briefingCallNotices.stale, wire.briefingCallNotices.unavailable]) assert.equal(wire.isBriefingCallLoss(sentence), true, sentence);
  for (const sentence of [wire.briefingChatRefusals.stale, wire.briefingChatRefusals.unavailable, "Could not play Jarvis's voice.", "", null, undefined]) assert.equal(wire.isBriefingCallLoss(sentence), false, String(sentence));
  assert.equal(wire.briefingStreamRefusal({ error: "x", code: "briefing_unavailable" }), wire.briefingChatRefusals.unavailable);
  for (const value of [{ error: "x", code: "other" }, { error: "x" }, null, "stale_briefing"]) assert.equal(wire.briefingStreamRefusal(value), null);
});

test("the main process names each briefing request exactly and validates what it is given", () => {
  assert.deepEqual(workspaceRequest("homeBriefing", {}), { method: "GET", path: "/home/briefing" });
  assert.deepEqual(workspaceRequest("homeBriefingFeedback", { id: "item-1", expectedRevision: "r4", action: "dismiss" }), { method: "POST", path: "/home/briefing/item-1/feedback", body: { expectedRevision: "r4", action: "dismiss" } });
  assert.deepEqual(workspaceRequest("homeBriefingRefresh", {}), { method: "POST", path: "/home/briefing/refresh", body: {} });
  assert.throws(() => workspaceRequest("homeBriefingRefresh", { force: true }));
});

test("the real adapter takes any valid revision and id of 128 characters, and refuses a number, a dot segment or a separator", () => {
  const long = "v".repeat(128);
  const request = workspaceRequest("homeBriefingFeedback", { id: "item-1", action: "dismiss", expectedRevision: long });
  assert.equal(request.body.expectedRevision, long);
  assert.equal(workspaceRequest("homeBriefingFeedback", { id: "i".repeat(128), action: "up", expectedRevision: "r" }).path, "/home/briefing/" + "i".repeat(128) + "/feedback");
  // The id is one path component whatever its characters are.
  assert.equal(workspaceRequest("homeBriefingFeedback", { id: "a b?c#d%e", action: "up", expectedRevision: "r" }).path, "/home/briefing/a%20b%3Fc%23d%25e/feedback");
  const bad = [
    { id: "a", action: "up", expectedRevision: 3 }, { id: "a", action: "up", expectedRevision: "v".repeat(129) }, { id: "a", action: "up", expectedRevision: "" },
    { id: "a", action: "up", expectedRevision: " r" }, { id: "..", action: "up", expectedRevision: "r" }, { id: ".", action: "up", expectedRevision: "r" },
    { id: "a/b", action: "up", expectedRevision: "r" }, { id: "a\\b", action: "up", expectedRevision: "r" }, { id: "../x", action: "up", expectedRevision: "r" },
    { id: "refresh/..", action: "up", expectedRevision: "r" }, { id: "a\nb", action: "up", expectedRevision: "r" }, { id: "", action: "up", expectedRevision: "r" },
    { id: "a", action: "star", expectedRevision: "r" }, { id: "a", action: "up" }, { id: "a", action: "up", expectedRevision: "r", extra: 1 }, { action: "up", expectedRevision: "r" },
  ];
  for (const input of bad) assert.throws(() => workspaceRequest("homeBriefingFeedback", input), undefined, JSON.stringify(input));
});

// The pinned shared schemas: every rule the app checks by hand must give the same verdict. Skipped where the pinned package is not installed.
test("parity: the app's wire rules agree with the pinned shared schemas", async t => {
  let pinned;
  try { pinned = await import(process.env.HOME_BRIEFING_PIN_FILE ?? "@jarvis/contracts"); } catch { /* not installed */ }
  if (!pinned?.homeBriefingSchema) { t.skip("the pinned contracts package does not export the Home briefing schemas here"); return; }
  const same = (label, check, schema, value) => assert.equal(check(value), schema.safeParse(value).success, `${label}: ${JSON.stringify(value)?.slice(0, 100)}`);
  const specimen = { id: "item-1", revision: "v1", headline: "A new trail opens tomorrow", body: "It connects the two walks you saved. Want to compare routes?", highlights: ["new trail", "two walks"], expiresAt: "2026-04-04T20:00:00Z", feedback: null };
  const current = { state: "ready", generatedAt: "2026-04-04T10:00:00.000Z", items: [specimen] };
  const texts = ["x", "x".repeat(120), "x".repeat(121), "", " ", " x", "x ", "x\ny", "x\u0085", "x\u2028y", "x\u2029", "x\u00a0", "\u00a0x", "x\u200by", "x\ty", "ø😀", "x\u0000"];
  const instants = ["2026-04-04T20:00:00Z", "2026-04-04T20:00:00.123Z", "2026-04-04T20:00:00.1234567Z", "2026-04-04T20:00:00+02:00", "2026-04-04T20:00:00z", "2026-04-04T20:00Z", "2026-02-30T20:00:00Z", "2026-04-04T24:00:00Z", "2026-04-04 20:00:00Z", "2026-04-04T20:00:00", "2026-04-04", "", 1, null];
  const items = [specimen, ...texts.map(headline => ({ ...specimen, headline, body: "x", highlights: ["x"] })),
    ...texts.map(id => ({ ...specimen, id })), ...texts.map(revision => ({ ...specimen, revision })),
    { ...specimen, id: "i".repeat(128) }, { ...specimen, id: "i".repeat(129) }, { ...specimen, revision: "r".repeat(129) },
    ...instants.map(expiresAt => ({ ...specimen, expiresAt })),
    { ...specimen, highlights: ["New trail"] }, { ...specimen, highlights: ["trail", "trail"] }, { ...specimen, highlights: [] }, { ...specimen, highlights: ["a", "b", "c"] }, { ...specimen, highlights: ["x".repeat(64)] },
    { ...specimen, highlights: ["new trail", "Want to compare routes?"] }, { ...specimen, highlights: [""] }, { ...specimen, highlights: "trail" },
    { ...specimen, body: " " }, { ...specimen, evidence: "x" }, { ...specimen, feedback: "up" }, { ...specimen, feedback: "down" }, { ...specimen, feedback: "love" }, { ...specimen, feedback: undefined }, null, "item"];
  for (const value of items) same("item", wire.validItem, pinned.homeBriefingItemSchema, value);
  const feeds = [current, { state: "empty", generatedAt: null, items: [] }, { state: "unavailable", generatedAt: null, items: [] }, { state: "ready", generatedAt: null, items: [] },
    { state: "empty", generatedAt: null, items: [specimen] }, { state: "ready", generatedAt: null, items: [specimen, specimen] }, { state: "soon", generatedAt: null, items: [] },
    { state: "ready", generatedAt: null, items: Array.from({ length: 7 }, (_, i) => ({ ...specimen, id: "i" + i })) }, { state: "ready", generatedAt: null, items: Array.from({ length: 8 }, (_, i) => ({ ...specimen, id: "i" + i })) },
    ...instants.map(generatedAt => ({ ...current, generatedAt })), { ...current, extra: 1 }, { state: "ready", items: [specimen] }, null, []];
  for (const value of feeds) same("feed", wire.validBriefing, pinned.homeBriefingSchema, value);
  const refreshes = [{ outcome: "queued", retryAfterSeconds: null, current }, ...wire.refreshOutcomes.map(outcome => ({ outcome, retryAfterSeconds: 60, current })), { outcome: "later", retryAfterSeconds: null, current },
    { outcome: "queued", retryAfterSeconds: -1, current }, { outcome: "queued", retryAfterSeconds: 1.5, current }, { outcome: "queued", retryAfterSeconds: 0, current }, { outcome: "queued", retryAfterSeconds: "5", current },
    { outcome: "queued", retryAfterSeconds: null }, { outcome: "queued", current }, { outcome: "queued", retryAfterSeconds: null, current, extra: 1 }];
  for (const value of refreshes) same("refresh", wire.validRefresh, pinned.homeBriefingRefreshSchema, value);
  for (const value of [{ error: "stale_briefing", current }, { error: "other", current }, { error: "stale_briefing" }, { error: "stale_briefing", current, extra: 1 }])
    same("conflict", wire.validConflict, pinned.homeBriefingConflictSchema, value);
  for (const value of [{ expectedRevision: "r", action: "up" }, { expectedRevision: "r", action: "down" }, { expectedRevision: "r", action: "dismiss" }, { expectedRevision: "r", action: "star" }, { expectedRevision: "v".repeat(128), action: "up" },
    { expectedRevision: "v".repeat(129), action: "up" }, { expectedRevision: 3, action: "up" }, { expectedRevision: " r", action: "up" }, { action: "up" }, { expectedRevision: "r", action: "up", extra: 1 }])
    same("feedback", wire.validFeedback, pinned.homeBriefingFeedbackSchema, value);
  for (const value of [{ type: "jarvis.voice.home_briefing", status: "bound" }, { type: "jarvis.voice.home_briefing", status: "stale" }, { type: "jarvis.voice.home_briefing", status: "unavailable" },
    { type: "jarvis.voice.home_briefing", status: "gone" }, { type: "jarvis.voice.home_briefing" }, { status: "bound" }, { type: "jarvis.voice.home_briefing", status: "bound", extra: 1 }, { type: "other", status: "bound" }])
    same("voice status", wire.validVoiceStatus, pinned.homeBriefingVoiceStatusSchema, value);
  for (const value of [{ id: "a", revision: "b" }, { id: "a" }, { id: "a", revision: "b", extra: 1 }, { id: "", revision: "b" }, { id: "a", revision: 1 }])
    same("ref", wire.validRef, pinned.homeBriefingRefSchema, value);
});

test("parity: the status, the budget save and the settings conflict agree with the pinned shared schemas", async t => {
  let pinned;
  try { pinned = await import(process.env.HOME_BRIEFING_PIN_FILE ?? "@jarvis/contracts"); } catch { /* not installed */ }
  if (!pinned?.homeBriefingStatusSchema || !pinned.homeBriefingSettingsPatchSchema || !pinned.homeBriefingSettingsConflictSchema) { t.skip("the pinned contracts package does not export the Home briefing status schemas here"); return; }
  const same = (label, check, schema, value) => assert.equal(check(value), schema.safeParse(value).success, `${label}: ${JSON.stringify(value)?.slice(0, 120)}`);
  const base = { assessment: "ready", run: "idle", generatedAt: "2026-04-04T10:00:00.000Z", retryAfterSeconds: null, revision: "s1", monthlyCeilingDkk: null, spentDkk: 1.25, reservedDkk: 0 };
  const amounts = [0, 1000, 1000.0001, 1001, -0.01, -0, 0.1, 0.0001, 0.00001, 12.3456, 12.34567, 999.9999, 1e-7, 5e-5, 33.33333333, Number.MIN_VALUE, NaN, Infinity, -Infinity, "5", "", true, [], {}, undefined, null];
  const statuses = [base, ...amounts.map(monthlyCeilingDkk => ({ ...base, monthlyCeilingDkk })), ...amounts.map(spentDkk => ({ ...base, spentDkk })), ...amounts.map(reservedDkk => ({ ...base, reservedDkk })),
    ...wire.statusAssessments.map(assessment => ({ ...base, assessment })), ...wire.statusRuns.map(run => ({ ...base, run })), { ...base, assessment: "soon" }, { ...base, run: "sleeping" },
    ...[0, 1, 60, 3600, 2 ** 31, 2 ** 53 - 1, 2 ** 53, 1e300, -1, 1.5, NaN, Infinity, "5", undefined].map(retryAfterSeconds => ({ ...base, retryAfterSeconds })),
    { ...base, generatedAt: null }, { ...base, generatedAt: "2026-04-04T10:00:00+02:00" }, { ...base, generatedAt: "yesterday" }, { ...base, revision: "" }, { ...base, revision: " s" }, { ...base, revision: "r".repeat(129) },
    { ...base, extra: 1 }, { ...base, spentDkk: undefined }, { assessment: "never", run: "idle" }, null, [], "status"];
  for (const value of statuses) same("status", wire.validStatus, pinned.homeBriefingStatusSchema, value);
  const saves = [...amounts.map(monthlyCeilingDkk => ({ expectedRevision: "s1", monthlyCeilingDkk })), { expectedRevision: "s1" }, { monthlyCeilingDkk: 5 }, { expectedRevision: "", monthlyCeilingDkk: 5 },
    { expectedRevision: " s1", monthlyCeilingDkk: 5 }, { expectedRevision: "r".repeat(129), monthlyCeilingDkk: 5 }, { expectedRevision: 3, monthlyCeilingDkk: 5 }, { expectedRevision: "s1", monthlyCeilingDkk: 5, extra: 1 }, null, "save"];
  for (const value of saves) same("budget save", wire.validCeilingSave, pinned.homeBriefingSettingsPatchSchema, value);
  for (const value of [{ error: "stale_settings", current: base }, { error: "stale_settings", current: { ...base, monthlyCeilingDkk: 0 } }, { error: "stale_settings", current: { ...base, monthlyCeilingDkk: 1000.5 } },
    { error: "stale_settings" }, { error: "stale_briefing", current: base }, { error: "stale_settings", current: null }, { error: "stale_settings", current: { ...base, extra: 1 } }, { error: "stale_settings", current: base, extra: 1 }])
    same("settings conflict", wire.validSettingsConflict, pinned.homeBriefingSettingsConflictSchema, value);
});

test("the real owner service carries a stale settings conflict and the server's wait, asks once, and never repeats a read or a write", async () => {
  const { registerHooks } = await import("node:module");
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const ipc = globalThis.__homeTestIpc = { handlers: new Map() };
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== "electron") return next(specifier, context);
      const source = "const ipc=globalThis.__homeTestIpc;export const ipcMain={handle:(n,f)=>ipc.handlers.set(n,f),on(){},removeHandler(){}};export const net={isOnline:()=>true};"
        + "export const safeStorage={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>Buffer.from(b).toString()};export const desktopCapturer={};export const dialog={};";
      return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true };
    },
  });
  const dir = mkdtempSync(join(tmpdir(), "jarvis-home-owner-"));
  const realFetch = globalThis.fetch;
  try {
    writeFileSync(join(dir, "owner-session.dat"), JSON.stringify({ token: "tok-1", name: "Dan" }));
    const { registerOwnerService } = await import("../electron/owner-service.mjs");
    registerOwnerService({ owns: () => true, userData: dir, send() {}, artifacts: { clear() {} } });
    const requests = [];
    let reply = () => new Response("{}", { status: 200 });
    globalThis.fetch = async (url, init) => { requests.push({ path: new URL(url).pathname, method: init.method }); return reply(); };
    const call = (operation, input) => ipc.handlers.get("owner:workspace")({}, operation, input);
    const answer = (status, body, headers = {}) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
    const save = { expectedRevision: "s1", monthlyCeilingDkk: 10 };
    const current = status({ revision: "s9", monthlyCeilingDkk: 40 });

    reply = answer(409, { error: "stale_settings", current });
    assert.deepEqual(await call("homeBriefingSettings", save), { refused: { status: 409, message: "stale_settings", current } }, "the conflict names the current settings");
    reply = answer(409, { error: "stale_settings", current: { ...current, monthlyCeilingDkk: 5000 } });
    assert.deepEqual(await call("homeBriefingSettings", save), { refused: { status: 409, message: "stale_settings" } }, "an invalid current is not passed on");
    reply = answer(409, { error: "stale_settings" });
    assert.equal((await call("homeBriefingSettings", save)).refused.current, undefined);
    reply = answer(409, { error: "stale_briefing", current: feed([item("a")]) });
    assert.equal((await call("homeBriefingFeedback", { id: "a", action: "up", expectedRevision: "r1" })).refused.current.items[0].id, "a");
    reply = answer(409, { error: "stale_settings", current });
    assert.equal((await call("homeBriefingFeedback", { id: "a", action: "up", expectedRevision: "r1" })).refused.current, undefined, "another conflict kind is not a briefing");

    const inputs = { homeBriefing: undefined, homeBriefingStatus: undefined, homeBriefingRefresh: {}, homeBriefingSettings: save, homeBriefingFeedback: { id: "a", action: "up", expectedRevision: "r1" } };
    for (const [operation, input] of Object.entries(inputs)) for (const code of [429, 503]) {
      for (const [header, expected] of [["30", 30], ["99999", 3600], ["0", undefined], ["-5", undefined], ["1.5", undefined], ["Wed, 21 Oct 2026 07:28:00 GMT", undefined], [null, undefined]]) {
        reply = answer(code, { error: "busy" }, header === null ? {} : { "retry-after": header });
        requests.length = 0;
        const result = await call(operation, input);
        assert.equal(result.refused.status, code, operation);
        assert.equal(result.refused.retryAfterSeconds, expected, operation + " " + code + " " + header);
        assert.equal(requests.length, 1, operation + " " + code + " is sent once: no repeated read, no repeated write, no repeated paid look");
      }
    }
    assert.equal(requests[0].method, "POST", "the last call was the vote, sent once");

    // An older server has no Home routes: the read says so instead of failing.
    for (const code of [404, 405, 501]) for (const operation of ["homeBriefing", "homeBriefingStatus"]) {
      reply = answer(code, { error: "nope" });
      assert.equal((await call(operation)).refused.status, code);
    }
    // A free read told to wait does not start the shared slow-down, so another read goes out at once.
    reply = answer(429, {}, { "retry-after": "60" });
    await call("homeBriefing");
    reply = answer(200, { gate: "other" });
    requests.length = 0;
    assert.deepEqual(await call("graph"), { gate: "other" });
    assert.equal(requests.length, 1);
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});
