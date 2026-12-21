import test from "node:test";
import assert from "node:assert/strict";
import { workspaceFeed } from "../electron/workspace-feed.mjs";

const enc = new TextEncoder();
const lease = "11111111-1111-4111-8111-111111111111";
const session1 = "22222222-2222-4222-8222-222222222222";
const session2 = "33333333-3333-4333-8333-333333333333";
const session3 = "44444444-4444-4444-8444-444444444444";

function sse(name, data) {
  return enc.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
}

function harness(feedFactory, { onPost } = {}) {
  const events = [];
  const calls = [];
  const streams = [];
  const request = async (method, path, payload, headers, _allow, _raw, signal) => {
    calls.push({ method, path, payload, headers, signal });
    if (path === "/now/events") {
      let controller;
      const body = new ReadableStream({ start(c) { controller = c; } });
      const stream = {
        push(name, data) { controller.enqueue(sse(name, data)); },
        close() { try { controller.close(); } catch { /* already closed */ } },
      };
      signal.addEventListener("abort", () => stream.close(), { once: true });
      streams.push(stream);
      return new Response(body);
    }
    if (onPost) return await onPost({ method, path, payload, signal });
    return new Response(null, { status: 204 });
  };
  const api = feedFactory(request, e => events.push(e));
  return { api, events, calls, streams };
}

const flush = async (turns = 6) => { for (let i = 0; i < turns; i++) await new Promise(r => setImmediate(r)); };

const baseSnapshot = (controlContext) => ({
  windows: [],
  contextPanelOpen: false,
  device: { kind: "desktop" },
  ...(controlContext !== undefined ? { controlContext } : {}),
});

const sampleV2Context = {
  version: 2,
  revision: "rev-1",
  surface: "notes",
  showData: [
    { topic: "steps", periods: ["today", "week"] },
    { topic: "training", periods: ["week"], muscle: true },
    { topic: "note" },
  ],
  targets: [
    { ref: "n1", label: "Daily note", actions: ["open", "append", "replace", "save"] },
    { ref: "t1", label: "Quiet hours", actions: ["enable", "disable"], checked: false },
    { ref: "r1", label: "Recent chat", actions: ["select", "resume"] },
  ],
  recent: [
    { ref: "c1", label: "Pinned card", actions: ["open", "grow", "shrink"] },
    { ref: "v2only", label: "Auto-sync", actions: ["enable","disable"], checked:false },
  ],
};

test("a server without version negotiation gets only legacy controls through the installed validator", async () => {
  const h = harness(workspaceFeed);
  h.api.start(lease);
  await flush();
  h.streams[0].push("workspace-ready", { sessionId: session1 });
  await flush();

  assert.equal(h.events.at(-1).type, "ready");
  assert.equal(h.events.at(-1).windowsControlVersion, 1);

  await h.api.publish(lease, baseSnapshot(sampleV2Context));
  const statePost = h.calls.find(c => c.path === "/now/workspace/state");
  assert.deepEqual(statePost.payload.controlContext, {
    revision: "rev-1",
    surface: "notes",
    targets: [
      { ref: "n1", label: "Daily note", actions: ["open"] },
      { ref: "r1", label: "Recent chat", actions: ["select", "resume"] },
    ],
    recent: [
      { ref: "c1", label: "Pinned card", actions: ["open"] },
    ],
  });

  // Old snapshot without controlContext still publishes unchanged.
  await h.api.publish(lease, baseSnapshot());
  assert.equal(h.calls.filter(c => c.path === "/now/workspace/state").at(-1).payload.controlContext, undefined);

  // V2-only command is refused with a receipt and never emitted.
  const until = Date.now() + 60_000;
  h.streams[0].push("workspace-command", { command: { commandId: "sd-real-1", operation: "show-data", topic: "usage" }, expiresAt: until });
  await flush();
  assert.equal(h.events.filter(e => e.type === "command").length, 0);
  const ack = h.calls.find(c => c.path === "/now/workspace/commands/sd-real-1/ack");
  assert.equal(ack.payload.applied, false);
  assert.equal(ack.payload.outcome, "refused");
  h.api.stop(lease);
});

test("version negotiation requires numeric windowsControlVersion === 2, sends v2 including empty targets, enforces bounds and uses shared validator", async () => {
  // Non-numeric / non-2 advertisements must stay on v1 fallback.
  for (const badVersion of [undefined, null, 1, 3, "2", true]) {
    const h = harness(workspaceFeed);
    h.api.start(lease);
    await flush();
    h.streams[0].push("workspace-ready", { sessionId: session1, ...(badVersion !== undefined ? { windowsControlVersion: badVersion } : {}) });
    await flush();
    assert.equal(h.events.at(-1).windowsControlVersion, 1);

    await h.api.publish(lease, baseSnapshot(sampleV2Context));
    const sent = h.calls.find(c => c.path === "/now/workspace/state").payload;
    assert.equal(Object.hasOwn(sent.controlContext, "version"), false);
    assert.equal(Object.hasOwn(sent.controlContext, "showData"), false);
    assert.deepEqual(sent.controlContext.targets, [
      { ref: "n1", label: "Daily note", actions: ["open"] },
      { ref: "r1", label: "Recent chat", actions: ["select", "resume"] },
    ]);
    assert.deepEqual(sent.controlContext.recent, [
      { ref: "c1", label: "Pinned card", actions: ["open"] },
    ]);
    h.api.stop(lease);
  }

  // Numeric windowsControlVersion === 2 enables v2, including empty targets and max bounds (40 targets, 10 recent, 8 actions, optional checked).
  const h = harness(workspaceFeed);
  h.api.start(lease);
  await flush();
  h.streams[0].push("workspace-ready", { sessionId: session1, windowsControlVersion: 2 });
  await flush();
  assert.equal(h.events.at(-1).windowsControlVersion, 2);

  // Empty targets still sends version: 2 (even when caller omitted version).
  await h.api.publish(lease, baseSnapshot({ revision: "empty-1", surface: "home", targets: [], recent: [] }));
  assert.deepEqual(h.calls.filter(c => c.path === "/now/workspace/state").at(-1).payload.controlContext, {
    version: 2,
    revision: "empty-1",
    surface: "home",
    targets: [],
    recent: [],
  });

  // Max v2 bounds: 40 targets, 10 recent, 8 actions, optional checked.
  const eightActions = ["open", "select", "resume", "activate", "grow", "shrink", "move-before", "move-after"];
  const targets40 = Array.from({ length: 40 }, (_, i) => ({
    ref: `t${i}`,
    label: `Target ${i}`,
    actions: i === 0 ? eightActions : i % 2 === 0 ? ["enable", "disable"] : ["open"],
    ...(i && i % 2 === 0 ? { checked: i % 4 === 0 } : {}),
  }));
  const recent10 = Array.from({ length: 10 }, (_, i) => ({
    ref: `r${i}`,
    label: `Recent ${i}`,
    actions: ["open", "append"],
  }));
  await h.api.publish(lease, baseSnapshot({ version: 2, revision: "max-1", surface: "home", targets: targets40, recent: recent10, showData: [{ topic: "usage" }] }));
  const maxSent = h.calls.filter(c => c.path === "/now/workspace/state").at(-1).payload.controlContext;
  assert.equal(maxSent.version, 2);
  assert.equal(maxSent.targets.length, 40);
  assert.equal(maxSent.recent.length, 10);
  assert.equal(maxSent.targets[0].actions.length, 8);
  assert.equal(maxSent.targets[4].checked, true);
  assert.equal(Object.hasOwn(maxSent.targets[1], "checked"), false);
  assert.deepEqual(maxSent.showData, [{ topic: "usage" }]);

  // Bounds violations are rejected: 9 actions, 41 targets, 11 recent, non-boolean checked, wrong version.
  await assert.rejects(h.api.publish(lease, baseSnapshot({
    version: 2, revision: "bad-act", surface: "home",
    targets: [{ ref: "a1", label: "Too many", actions: [...eightActions, "save"] }], recent: [],
  })), /Invalid workspace snapshot/);
  await assert.rejects(h.api.publish(lease, baseSnapshot({
    version: 2, revision: "bad-t41", surface: "home",
    targets: [...targets40, { ref: "t40", label: "Overflow", actions: ["open"] }], recent: [],
  })), /Invalid workspace snapshot/);
  await assert.rejects(h.api.publish(lease, baseSnapshot({
    version: 2, revision: "bad-r11", surface: "home",
    targets: [], recent: [...recent10, { ref: "r10", label: "Overflow", actions: ["open"] }],
  })), /Invalid workspace snapshot/);
  await assert.rejects(h.api.publish(lease, baseSnapshot({
    version: 2, revision: "bad-chk", surface: "home",
    targets: [{ ref: "a1", label: "Bad checked", actions: ["enable"], checked: "true" }], recent: [],
  })), /Invalid workspace snapshot/);
  await assert.rejects(h.api.publish(lease, baseSnapshot({
    version: 3, revision: "bad-ver", surface: "home", targets: [], recent: [],
  })), /Invalid workspace snapshot/);

  h.api.stop(lease);
});

test("sensitive and unknown keys are rejected in both v1 and v2 modes and never sent", async () => {
  for (const advertisedVersion of [undefined, 2]) {
    const h = harness(workspaceFeed);
    h.api.start(lease);
    await flush();
    h.streams[0].push("workspace-ready", { sessionId: session1, ...(advertisedVersion ? { windowsControlVersion: advertisedVersion } : {}) });
    await flush();

    const protoEntry = JSON.parse('{"ref":"p1","label":"Proto","actions":["open"],"__proto__":{"polluted":true}}');
    const badSnapshots = [
      { ...baseSnapshot(), token: "secret-token" },
      baseSnapshot({ version: 2, revision: "s1", surface: "notes", targets: [], recent: [], body: "private note body" }),
      baseSnapshot({ version: 2, revision: "s2", surface: "notes", targets: [], recent: [], secret: "shh", authorization: "Bearer x" }),
      baseSnapshot({ version: 2, revision: "s3", surface: "notes", targets: [{ ref: "a1", label: "Note", actions: ["open"], noteBody: "draft content" }], recent: [] }),
      // Even on a v2-only entry that would otherwise be dropped on v1, sensitive keys must be rejected!
      baseSnapshot({ version: 2, revision: "s4", surface: "notes", targets: [{ ref: "a2", label: "Draft", actions: ["append"], text: "private draft", match: "old" }], recent: [] }),
      baseSnapshot({ version: 2, revision: "s5", surface: "notes", targets: [], recent: [{ ref: "r1", label: "Auth", actions: ["open"], password: "pw", cookie: "c=1" }] }),
      baseSnapshot({ version: 2, revision: "s6", surface: "notes", targets: [], recent: [], showData: [{ topic: "note", notePath: "Private/Diary.md" }] }),
      baseSnapshot({ version: 2, revision: "s7", surface: "notes", targets: [protoEntry], recent: [] }),
    ];

    for (const snap of badSnapshots) {
      await assert.rejects(h.api.publish(lease, snap), /Invalid workspace snapshot/);
    }
    assert.equal(h.calls.filter(c => c.path === "/now/workspace/state").length, 0);
    h.api.stop(lease);
  }
});

test("v2-only commands are refused when v2 is not advertised and accepted only when advertised and valid", async () => {
  const until = Date.now() + 60_000;

  // V1 session (string "2" must not count as v2).
  const h1 = harness(workspaceFeed);
  h1.api.start(lease);
  await flush();
  h1.streams[0].push("workspace-ready", { sessionId: session1, windowsControlVersion: "2" });
  await flush();

  h1.streams[0].push("workspace-command", { command: { commandId: "v2-show", operation: "show-data", topic: "steps", period: "today" }, expiresAt: until });
  h1.streams[0].push("workspace-command", { command: { commandId: "v2-act", operation: "control", revision: "r1", ref: "t1", action: "enable" }, expiresAt: until });
  h1.streams[0].push("workspace-command", { command: { commandId: "v2-args", operation: "control", revision: "r1", ref: "n1", action: "open", text: "extra" }, expiresAt: until });
  h1.streams[0].push("workspace-command", { command: { commandId: "v1-ok", operation: "control", revision: "r1", ref: "n1", action: "open" }, expiresAt: until });
  await flush();

  assert.deepEqual(h1.events.filter(e => e.type === "command").map(e => e.command.commandId), ["v1-ok"]);
  for (const id of ["v2-show", "v2-act", "v2-args"]) {
    const ack = h1.calls.find(c => c.path === `/now/workspace/commands/${id}/ack`);
    assert.ok(ack, `expected refusal receipt for ${id}`);
    assert.equal(ack.payload.applied, false);
    assert.equal(ack.payload.outcome, "refused");
  }
  h1.api.stop(lease);

  // V2 session accepts show-data and v2 control actions through the shared validator.
  const h2 = harness(workspaceFeed);
  h2.api.start(lease);
  await flush();
  h2.streams[0].push("workspace-ready", { sessionId: session1, windowsControlVersion: 2 });
  await flush();

  h2.streams[0].push("workspace-command", { command: { commandId: "v2-show-ok", operation: "show-data", topic: "steps", period: "today" }, expiresAt: until });
  h2.streams[0].push("workspace-command", { command: { commandId: "v2-act-ok", operation: "control", revision: "r1", ref: "n1", action: "append", text: "line" }, expiresAt: until });
  await flush();
  assert.deepEqual(h2.events.filter(e => e.type === "command").map(e => e.command.commandId), ["v2-show-ok", "v2-act-ok"]);

  // Shared command validator is never bypassed on v2 either.
    h2.streams[0].push("workspace-command", { command: { commandId: "v2-blocked", operation: "show-data", topic: "invalid" }, expiresAt: until });
    await flush();
  assert.deepEqual(h2.events.filter(e => e.type === "command").map(e => e.command.commandId), ["v2-show-ok", "v2-act-ok"]);
  assert.equal(h2.calls.find(c => c.path === "/now/workspace/commands/v2-blocked/ack")?.payload.applied, false);
  h2.api.stop(lease);
});

test("reconnect cancels outstanding commands for the renderer, aborts in-flight session writes, and drops v2 until re-advertised", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let releasePendingPublish;
  let publishSignal;
  const h = harness(workspaceFeed, {
    onPost({ path, signal }) {
      if (path === "/now/workspace/state" && !publishSignal) {
        publishSignal = signal;
        return new Promise((resolve, reject) => {
          releasePendingPublish = resolve;
          signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
        });
      }
      return new Response(null, { status: 204 });
    },
  });

  h.api.start(lease);
  await flush();
  h.streams[0].push("workspace-ready", { sessionId: session1, windowsControlVersion: 2 });
  await flush();

  const until = Date.now() + 60_000;
  h.streams[0].push("workspace-command", { command: { commandId: "cmd-old-1", operation: "show-data", topic: "usage" }, expiresAt: until });
  h.streams[0].push("workspace-command", { command: { commandId: "cmd-old-2", operation: "control", revision: "r1", ref: "t1", action: "enable" }, expiresAt: until });
  await flush();

  // Start a slow v2 publish right before disconnect.
  const inflightPublish = h.api.publish(lease, baseSnapshot(sampleV2Context));
  await flush();
  assert.equal(publishSignal.aborted, false);

  // Drop connection 1: must cancel both outstanding commands for renderer, abort in-flight write, and emit disconnected.
  const countBeforeDrop = h.events.length;
  h.streams[0].close();
  await assert.rejects(inflightPublish);
  await flush();
  assert.equal(publishSignal.aborted, true);

  const dropEvents = h.events.slice(countBeforeDrop);
  assert.deepEqual(
    dropEvents.map(e => e.type === "cancel" ? `cancel:${e.id}` : e.type),
    ["cancel:cmd-old-1", "cancel:cmd-old-2", "disconnected"],
  );

  // Late acks for old commands must send no receipt while disconnected.
  await h.api.ack(lease, "cmd-old-1", true);
  assert.equal(h.calls.filter(c => c.path.includes("cmd-old-1")).length, 0);

  // Reconnect on session 2 WITHOUT windowsControlVersion: 2 -> stays v1!
  t.mock.timers.tick(1000);
  await flush();
  h.streams[1].push("workspace-ready", { sessionId: session2 });
  await flush();
  assert.equal(h.events.at(-1).windowsControlVersion, 1);

  // Late ack for session 1's command still sends no receipt on session 2.
  await h.api.ack(lease, "cmd-old-2", true);
  assert.equal(h.calls.filter(c => c.path.includes("cmd-old-2")).length, 0);

  // Publishing the same v2 context now downgrades to v1 (no version: 2).
  await h.api.publish(lease, baseSnapshot(sampleV2Context));
  const downgraded = h.calls.filter(c => c.path === "/now/workspace/state").at(-1).payload;
  assert.equal(downgraded.sessionId, session2);
  assert.equal(Object.hasOwn(downgraded.controlContext, "version"), false);
  assert.deepEqual(downgraded.controlContext.targets.map(e => e.ref), ["n1", "r1"]);

  // V2-only command is refused on session 2, while legacy command is delivered.
  h.streams[1].push("workspace-command", { command: { commandId: "cmd-s2-v2", operation: "show-data", topic: "usage" }, expiresAt: until });
  h.streams[1].push("workspace-command", { command: { commandId: "cmd-s2-v1", operation: "control", revision: "r1", ref: "n1", action: "open" }, expiresAt: until });
  await flush();
  assert.equal(h.calls.find(c => c.path === "/now/workspace/commands/cmd-s2-v2/ack")?.payload.applied, false);
  assert.equal(h.events.filter(e => e.type === "command").at(-1).command.commandId, "cmd-s2-v1");

  // A new workspace-ready on the same stream also cancels session 2's outstanding command and upgrades cleanly when numeric 2 is advertised.
  const countBeforeReady3 = h.events.length;
  h.streams[1].push("workspace-ready", { sessionId: session3, windowsControlVersion: 2 });
  await flush();
  const upgradeEvents = h.events.slice(countBeforeReady3);
  assert.equal(upgradeEvents[0].type, "cancel");
  assert.equal(upgradeEvents[0].id, "cmd-s2-v1");
  assert.equal(upgradeEvents[1].type, "ready");
  assert.equal(upgradeEvents[1].windowsControlVersion, 2);

  await h.api.publish(lease, baseSnapshot({ revision: "s3-empty", surface: "home", targets: [], recent: [] }));
  assert.equal(h.calls.filter(c => c.path === "/now/workspace/state").at(-1).payload.controlContext.version, 2);

  releasePendingPublish?.(new Response(null, { status: 204 }));
  h.api.stop(lease);
});

test("the v2 feed separates verified free intervals from ordinary Calendar navigation", async () => {
  const h = harness(workspaceFeed);
  h.api.start(lease);
  await flush();
  h.streams[0].push("workspace-ready", { sessionId: session1, windowsControlVersion: 2 });
  await flush();
  const availability = {
    timeZone: "Europe/Copenhagen", minimumMinutes: 120,
    start: "2026-03-28T23:00:00.000Z", end: "2026-03-29T22:00:00.000Z",
    slots: [{ start: "2026-03-28T23:30:00.000Z", end: "2026-03-29T01:30:00.000Z" }],
  };
  const send = (commandId, extra) => h.streams[0].push("workspace-command", {
    command: { commandId, operation: "show-data", topic: "calendar", period: "today", ...extra },
    expiresAt: Date.now() + 5000,
  });
  send("day", {});
  send("spring", { filter: "free", availability });
  send("empty", { filter: "free", availability: { ...availability, slots: [] } });
  send("missing", { filter: "free" });
  send("unexpected", { availability });
  send("wrong-length", { filter: "free", availability: { ...availability, end: "2026-03-29T23:00:00.000Z" } });
  send("overlap", { filter: "free", availability: { ...availability, slots: [...availability.slots, ...availability.slots] } });
  await flush();
  assert.deepEqual(h.events.filter(e => e.type === "command").map(e => e.command.commandId), ["day","spring","empty"]);
  for (const id of ["missing","unexpected","wrong-length","overlap"]) {
    assert.equal(h.calls.find(c => c.path === "/now/workspace/commands/" + id + "/ack")?.payload.applied, false);
  }
  h.api.stop(lease);
});

test("a workspace replacement cancels continuous motion even after the start receipt", async t => {
  let signal;
  const h = harness((request, emit) => workspaceFeed(request, emit, async (_frame, current) => {
    signal = current;
    return { acted: true, action: "scroll", scrollState: "running" };
  }));
  h.api.start(lease);
  t.after(() => h.api.stop());
  await flush();
  const id = crypto.randomUUID(), tabId = "web-" + crypto.randomUUID();
  h.streams[0].push("workspace-ready", { sessionId: session1, windowsTurnOrigin: true });
  h.streams[0].push("windows-browser", { id, tabId, kind: "act", expiresAt: Date.now()+5000,
    input: { tabId, snapshotId: crypto.randomUUID(), action: "scroll", mode: "continuous", direction: "down", elementIndex: 0 } });
  await flush();
  assert.equal(h.calls.find(c => c.path.endsWith(id + "/receipt"))?.payload.result.scrollState, "running");
  assert.equal(signal.aborted, false);
  h.streams[0].push("workspace-ready", { sessionId: session2, windowsTurnOrigin: true });
  await flush();
  assert.equal(signal.aborted, true);
});

// Stopped places: each stop is kept as a compact record and lives exactly as long as its share and session.
function stopRig({ onPost } = {}) {
  const shares = new Map(), reads = [], gates = [], hooks = {}, runs = [];
  const record = (frame, motionId) => ({ tabId: frame.tabId, motionId, stopId: frame.id, grant: shares.get(frame.tabId),
    url: "https://example.org/doc", load: "1", passage: { anchor: { id: "line-120" }, digest: "d".repeat(32) } });
  let motion;
  const h = harness((request, emit) => workspaceFeed(request, emit, async (frame, _signal, _end, place) => {
    runs.push(frame.id);
    if (frame.input.mode === "continuous") { motion = frame.id; return { acted: true, action: "scroll", scrollState: "running" }; }
    // `tweak` changes the evidence this stop recorded (or drops it); `before` runs while the stop is still in the app.
    const found = hooks.tweak ? hooks.tweak(record(frame, motion), frame) : record(frame, motion);
    if (found) place(found);
    hooks.before?.(frame);
    return { acted: true, action: "scroll", scrollState: "stopped" };
  }, (tabId, grant) => shares.get(tabId) && (!grant || grant === shares.get(tabId)) ? { windowsTab: { id: tabId, grant: shares.get(tabId) } } : undefined,
  undefined, async (_tabId, rec) => {
    reads.push(rec.stopId);
    for (const gate of gates) await gate;
    hooks.afterRead?.(rec);
    return hooks.text ? hooks.text(rec) : "Organizer: Ada.";
  }), { onPost });

  const tab = () => "web-" + crypto.randomUUID();
  const stopOn = async (tabId) => {
    const start = crypto.randomUUID(), end = crypto.randomUUID(), expiresAt = Date.now() + 9000;
    const input = (mode) => ({ tabId, snapshotId: crypto.randomUUID(), action: "scroll", mode });
    h.streams.at(-1).push("windows-browser", { id: start, tabId, kind: "act", expiresAt, input: input("continuous") });
    await flush();
    h.streams.at(-1).push("windows-browser", { id: end, tabId, kind: "act", expiresAt, input: input("stop") });
    await flush();
    return { sessionId: h.session, tabId, motionId: start, stopId: end };
  };
  return { h, shares, reads, gates, hooks, runs, tab, stopOn };
}

test("a stop's place outlives any number of later stops and ends with its share, tab or session", async t => {
  const rig = stopRig(), { h } = rig;
  h.api.start(lease);
  t.after(() => h.api.stop());
  await flush();
  h.session = session1;
  h.streams[0].push("workspace-ready", { sessionId: session1, windowsTurnOrigin: true });
  const a = rig.tab(), b = rig.tab();
  rig.shares.set(a, "grant-a1");rig.shares.set(b, "grant-b1");
  const first = await rig.stopOn(a), other = await rig.stopOn(b);
  const later = [];
  for (let i = 0; i < 40; i++) later.push(await rig.stopOn(a));
  assert.equal(await h.api.resolveStoppedPassage(first), "Organizer: Ada.", "the first stop after more than 32 later ones");
  assert.equal(await h.api.resolveStoppedPassage(later[39]), "Organizer: Ada.");
  assert.equal(h.api.stoppedPassage(a).stopId, later[39].stopId, "the page's latest place is its latest stop");
  // Motion and stops on another page change nothing here.
  await rig.stopOn(b);
  assert.equal(await h.api.resolveStoppedPassage(first), "Organizer: Ada.");
  // The grant of one page is given again: its stops go, and the other page's stay.
  rig.shares.set(a, "grant-a2");
  h.api.pruneStops();
  rig.reads.length = 0;
  assert.equal(await h.api.resolveStoppedPassage(first), undefined);
  assert.equal(await h.api.resolveStoppedPassage(later[0]), undefined);
  assert.equal(h.api.stoppedPassage(a), undefined);
  assert.deepEqual(rig.reads, [], "a share that is gone is never read");
  assert.equal(await h.api.resolveStoppedPassage(other), "Organizer: Ada.");
  // A tab that closed or stopped being shared.
  rig.shares.delete(b);
  assert.equal(await h.api.resolveStoppedPassage(other), undefined);
  assert.equal(h.api.stoppedPassage(b), undefined);
  // The new share has its own stops; a new workspace session forgets them all.
  const fresh = await rig.stopOn(a);
  assert.equal(await h.api.resolveStoppedPassage(fresh), "Organizer: Ada.");
  h.streams[0].push("workspace-ready", { sessionId: session2, windowsTurnOrigin: true });
  await flush();
  assert.equal(await h.api.resolveStoppedPassage(fresh), undefined);
  assert.equal(h.api.stoppedPassage(a), undefined);
});

test("handing a passage over is the owner's request, checked before and after the read, and never delays revocation", async t => {
  const rig = stopRig(), { h } = rig;
  h.api.start(lease);
  t.after(() => h.api.stop());
  await flush();
  h.session = session1;
  h.streams[0].push("workspace-ready", { sessionId: session1, windowsTurnOrigin: true });
  const a = rig.tab();
  rig.shares.set(a, "g1");
  const stop1 = await rig.stopOn(a);
  assert.deepEqual(rig.reads, [], "a stop reads and copies nothing by itself");
  const draft = [];
  const deliver = text => draft.push(text);
  // After: the text handed over stays with whoever got it; the old share gives nothing more.
  assert.equal(await h.api.handOffStoppedPassage(stop1, deliver), true);
  assert.deepEqual(draft, ["Organizer: Ada."]);
  rig.shares.set(a, "g2");
  rig.reads.length = 0;
  assert.equal(await h.api.handOffStoppedPassage(stop1, deliver), false, "before: the old share is not read at all");
  assert.deepEqual(rig.reads, []);
  assert.deepEqual(draft, ["Organizer: Ada."], "what was handed over is not taken back");
  // During: the share ends while the read is in flight; revoking is immediate, and the read delivers nothing.
  const stop2 = await rig.stopOn(a);
  let release;rig.gates.push(new Promise(r => { release = r; }));
  const pending = h.api.handOffStoppedPassage(stop2, deliver);
  await flush();
  assert.deepEqual(rig.reads, [stop2.stopId], "the read is in flight");
  rig.shares.set(a, "g3");
  assert.equal(rig.shares.get(a), "g3", "revoking did not wait for the read");
  release();
  assert.equal(await pending, false);
  assert.equal(draft.length, 1);
  rig.gates.length = 0;
  // A delivery that fails reports it, and a missing callback is refused.
  const stop3 = await rig.stopOn(a);
  assert.equal(await h.api.handOffStoppedPassage(stop3, () => { throw Error("no draft"); }), false);
  assert.equal(await h.api.handOffStoppedPassage(stop3), false);
  assert.equal(await h.api.handOffStoppedPassage({ ...stop3, tabId: rig.tab() }, deliver), false);
  assert.equal(draft.length, 1);
});
test("a confirmed stop's receipt names where it ended with the pinned reference only", async t => {
  const rig = stopRig(), { h } = rig;
  h.api.start(lease);
  t.after(() => h.api.stop());
  await flush();
  h.session = session1;
  h.streams[0].push("workspace-ready", { sessionId: session1, windowsTurnOrigin: true });
  const a = rig.tab();
  rig.shares.set(a, "grant-secret");
  const stop = await rig.stopOn(a);
  const sent = h.calls.filter(c => c.path === "/now/windows/browser/" + stop.stopId + "/receipt");
  assert.equal(sent.length, 1);
  assert.deepEqual(Object.keys(sent[0].payload).sort(), ["result", "sessionId", "success", "tabId"], "the envelope is unchanged");
  assert.deepEqual(sent[0].payload.result, {
    acted: true, action: "scroll", scrollState: "stopped",
    stoppedPassage: { motionId: stop.motionId, tabId: a, load: "1", anchor: { id: "line-120" }, digest: "d".repeat(32) },
  });
  const wire = JSON.stringify(sent[0].payload);
  assert(!wire.includes("example.org") && !wire.includes("grant-secret") && !wire.includes("source") && !wire.includes("Organizer"), "no address, grant, source or text");
  assert.deepEqual(rig.reads, [], "the stop read nothing more");
  assert.equal(h.api.stoppedPassage(a).stopId, stop.stopId, "the accepted stop is kept for its own handoff");
  // The start's receipt carries none.
  const start = h.calls.find(c => c.path === "/now/windows/browser/" + stop.motionId + "/receipt").payload.result;
  assert.deepEqual(start, { acted: true, action: "scroll", scrollState: "running" });
});

test("a stop whose evidence is missing, stale or not in the pinned shape still stops, with no reference", async t => {
  const rig = stopRig(), { h } = rig;
  h.api.start(lease);
  t.after(() => h.api.stop());
  await flush();
  h.session = session1;
  h.streams[0].push("workspace-ready", { sessionId: session1, windowsTurnOrigin: true });
  const a = rig.tab();
  rig.shares.set(a, "g1");
  const cases = {
    "no evidence at all": () => null,
    "no anchor": r => ({ ...r, passage: null }),
    "an anchor without a digest": r => ({ ...r, passage: { anchor: r.passage.anchor } }),
    "an anchor with spaces": r => ({ ...r, passage: { ...r.passage, anchor: { id: "line 120" } } }),
    "an anchor over 128 characters": r => ({ ...r, passage: { ...r.passage, anchor: { id: "a".repeat(129) } } }),
    "an uppercase digest": r => ({ ...r, passage: { ...r.passage, digest: "D".repeat(32) } }),
    "a short digest": r => ({ ...r, passage: { ...r.passage, digest: "d".repeat(31) } }),
    "an empty load": r => ({ ...r, load: "" }),
    "a load over 64 characters": r => ({ ...r, load: "1".repeat(65) }),
    "a load with a space": r => ({ ...r, load: "1 2" }),
    "no motion": r => ({ ...r, motionId: undefined }),
    "a motion that is not an id": r => ({ ...r, motionId: "M1" }),
    "the stop as its own motion": (r, frame) => ({ ...r, motionId: frame.id }),
    "another stop": r => ({ ...r, stopId: crypto.randomUUID() }),
    "another tab": r => ({ ...r, tabId: "web-" + crypto.randomUUID() }),
    "another session": r => ({ ...r, sessionId: crypto.randomUUID() }),
  };
  for (const [name, tweak] of Object.entries(cases)) {
    rig.hooks.tweak = tweak;
    const stop = await rig.stopOn(a);
    const body = h.calls.find(c => c.path === "/now/windows/browser/" + stop.stopId + "/receipt")?.payload;
    assert.equal(body?.success, true, name + ": the stop is still confirmed");
    assert.deepEqual(body.result, { acted: true, action: "scroll", scrollState: "stopped" }, name + ": no reference");
  }
  // A reference is made only for the stop that was asked, so a later good stop is not affected by the earlier ones.
  rig.hooks.tweak = undefined;
  const good = await rig.stopOn(a);
  assert.equal(h.calls.find(c => c.path === "/now/windows/browser/" + good.stopId + "/receipt").payload.result.stoppedPassage.motionId, good.motionId);
});

test("a stop's reference needs the share while the receipt goes out, and its record needs an accepted receipt and the share after", async t => {
  const refused = new Set(), held = new Map();
  const rig = stopRig({ onPost: async ({ path }) => {
    await held.get(path);
    return refused.has(path) ? new Response(null, { status: 409 }) : new Response(null, { status: 204 });
  } }), { h } = rig;
  h.api.start(lease);
  t.after(() => h.api.stop());
  await flush();
  h.session = session1;
  h.streams[0].push("workspace-ready", { sessionId: session1, windowsTurnOrigin: true });
  const receiptOf = stop => h.calls.find(c => c.path === "/now/windows/browser/" + stop.stopId + "/receipt").payload.result;
  const a = rig.tab();
  rig.shares.set(a, "g1");
  // A receipt the server refuses (a 409 is no proof of anything) leaves no record to resolve.
  const stopPath = id => "/now/windows/browser/" + id + "/receipt";
  rig.hooks.before = frame => refused.add(stopPath(frame.id));
  const rejected = await rig.stopOn(a);
  assert(receiptOf(rejected).stoppedPassage, "the reference was sent");
  assert.equal(h.api.stoppedPassage(a), undefined, "a rejected receipt keeps nothing");
  assert.equal(await h.api.resolveStoppedPassage(rejected), undefined);
  assert.deepEqual(rig.reads, []);
  rig.hooks.before = undefined;
  // Revoked before the receipt goes out: the stop is still confirmed, with no reference and nothing kept.
  rig.hooks.before = () => rig.shares.set(a, "g2");
  const before = await rig.stopOn(a);
  assert.deepEqual(receiptOf(before), { acted: true, action: "scroll", scrollState: "stopped" });
  assert.equal(h.api.stoppedPassage(a), undefined);
  assert.equal(await h.api.resolveStoppedPassage(before), undefined);
  rig.hooks.before = undefined;
  // Revoked while the receipt is on its way: the reference left, but it can resolve nothing and nothing is kept.
  let release;
  rig.shares.set(a, "g3");
  rig.hooks.before = frame => held.set(stopPath(frame.id), new Promise(r => { release = r; }));
  const duringStop = await rig.stopOn(a);
  rig.hooks.before = undefined;
  assert(receiptOf(duringStop).stoppedPassage, "the reference was sent while the share stood");
  rig.shares.delete(a);
  release();
  await flush(12);
  assert.equal(h.api.stoppedPassage(a), undefined, "no record is kept for a share that ended");
  assert.equal(await h.api.resolveStoppedPassage(duringStop), undefined);
  // Revoked after it was accepted: the record is kept until its share ends, then it resolves nothing.
  rig.shares.set(a, "g4");
  const after = await rig.stopOn(a);
  assert.equal(await h.api.resolveStoppedPassage(after), "Organizer: Ada.");
  rig.shares.set(a, "g5");
  assert.equal(await h.api.resolveStoppedPassage(after), undefined);
});

// The recipient and the unsent draft belong to the conversation, not to Windows: here they are a stand-in that the
// handoff may fill and never touches otherwise (Chat and the iPhone own the real ones).
test("a handoff that finds the share revoked leaves the recipient and the unsent draft as they were", async t => {
  const rig = stopRig(), { h } = rig;
  h.api.start(lease);
  t.after(() => h.api.stop());
  await flush();
  h.session = session1;
  h.streams[0].push("workspace-ready", { sessionId: session1, windowsTurnOrigin: true });
  const cases = {
    authorized_throughout: { revokeAt: null, delivered: true },
    revoked_before_the_request: { revokeAt: "before", delivered: false },
    revoked_during_the_read: { revokeAt: "during", delivered: false },
    revoked_after_the_read_before_the_transfer: { revokeAt: "afterRead", delivered: false },
    revoked_after_the_transfer: { revokeAt: "after", delivered: true },
  };
  let n = 0;
  for (const [name, { revokeAt, delivered }] of Object.entries(cases)) {
    const a = rig.tab();
    rig.shares.set(a, "g" + n++);
    const stop = await rig.stopOn(a);
    const draft = { recipient: "Bo Bruun", sent: false, parts: ["Hi Bo,"] };
    const reads = rig.reads.length;
    rig.hooks.afterRead = revokeAt === "afterRead" ? () => rig.shares.delete(a) : undefined;
    let release;
    if (revokeAt === "during") rig.gates.push(new Promise(r => { release = r; }));
    if (revokeAt === "before") rig.shares.delete(a);
    const pending = h.api.handOffStoppedPassage(stop, text => draft.parts.push(text));
    if (revokeAt === "during") { await flush(); rig.shares.delete(a); release(); rig.gates.length = 0; }
    assert.equal(await pending, delivered, name);
    assert.deepEqual(draft.parts, delivered ? ["Hi Bo,", "Organizer: Ada."] : ["Hi Bo,"], name + ": the draft only gains what was verified");
    assert.equal(draft.recipient, "Bo Bruun", name);
    assert.equal(draft.sent, false, name + ": nothing was sent");
    assert.equal(rig.reads.length, reads + (revokeAt === "before" ? 0 : 1), name + ": a revoked share is never read");
    if (revokeAt === "after") {
      rig.shares.delete(a);
      assert.equal(await h.api.handOffStoppedPassage(stop, text => draft.parts.push(text)), false, "the old share gives nothing more");
      assert.deepEqual(draft.parts, ["Hi Bo,", "Organizer: Ada."], "what was handed over is not taken back");
    }
  }
});

// The owner's request arrives as a `windows-browser` frame of kind `passage` (pinned in bd6e421bc) and is answered on the one
// receipt route. The tests below run the real feed; the parity check runs it against the real backend channel and route.
async function passageRig(t) {
  const rig = stopRig(), { h } = rig;
  h.api.start(lease);
  t.after(() => h.api.stop());
  await flush();
  h.session = session1;
  h.streams[0].push("workspace-ready", { sessionId: session1, windowsTurnOrigin: true });
  const a = rig.tab(), grant = crypto.randomUUID();
  rig.shares.set(a, grant);
  const stop = await rig.stopOn(a);
  const ask = (over = {}, reference = {}) => ({
    id: crypto.randomUUID(), kind: "passage", tabId: a, expiresAt: Date.now() + 9000, grant,
    reference: { sessionId: stop.sessionId, stopId: stop.stopId, motionId: stop.motionId, tabId: a, load: "1", anchor: { id: "line-120" }, digest: "d".repeat(32), ...reference },
    ...over,
  });
  const send = async frame => { h.streams.at(-1).push("windows-browser", frame); await flush(); return frame.id; };
  const answers = id => h.calls.filter(c => c.path === "/now/windows/browser/" + id + "/receipt");
  return { ...rig, a, grant, stop, ask, send, answers };
}

test("a passage request is answered once with the text its one read returned, beside the stop and without touching it", async t => {
  const r = await passageRig(t);
  const runs = r.runs.length, stops = r.h.calls.filter(c => c.path.endsWith("/receipt")).length;
  const id = await r.send(r.ask());
  assert.deepEqual(r.answers(id).map(c => c.payload), [{ sessionId: session1, tabId: r.a, success: true, result: { status: "resolved", text: "Organizer: Ada." } }]);
  assert.equal(r.answers(id)[0].method, "POST");
  assert.deepEqual(r.reads, [r.stop.stopId]);
  assert.equal(r.runs.length, runs, "no browser command ran for it");
  assert.equal(r.h.calls.filter(c => c.path.endsWith("/receipt")).length, stops + 1);
  // Replayed or repeated: never answered twice, never read twice.
  await r.send(r.ask({ id }));
  assert.equal(r.answers(id).length, 1);
  assert.equal(r.reads.length, 1);
  assert.ok(!JSON.stringify(r.h.api.stoppedPassage(r.a)).includes("Ada"), "the text is not kept");
  // A stop stays immediate while a passage is still being read.
  let release;r.gates.push(new Promise(resolve => { release = resolve; }));
  const slow = await r.send(r.ask());
  const next = await r.stopOn(r.a);
  assert.equal(r.answers(slow).length, 0, "the read is in flight");
  assert.equal(r.h.calls.filter(c => c.path === "/now/windows/browser/" + next.stopId + "/receipt").length, 1, "the new stop was answered while it waited");
  release();await flush();
  assert.equal(r.answers(slow)[0].payload.result.status, "resolved");
});

test("a passage frame that is not exactly the pinned one is ignored: nothing is read and nothing is answered", async t => {
  const r = await passageRig(t);
  const frames = {
    another_tab_in_the_reference: r.ask({}, { tabId: "web-" + crypto.randomUUID() }),
    a_document_source: r.ask({}, { source: { documentId: "doc-q2-planning", revision: "R1" } }),
    the_page_address: r.ask({}, { url: "https://example.org/doc" }),
    the_text: r.ask({ text: "Organizer: Ada." }),
    no_grant: (({ grant, ...rest }) => rest)(r.ask()),
    another_kind: r.ask({ kind: "scroll" }),
    grant_not_a_uuid: r.ask({ grant: "g1" }),
    anchor_with_more: r.ask({}, { anchor: { id: "line-120", text: "x" } }),
    digest_not_hex: r.ask({}, { digest: "z".repeat(32) }),
    load_with_a_space: r.ask({}, { load: "1 2" }),
    already_expired: r.ask({ expiresAt: Date.now() - 1 }),
    expiry_far_away: r.ask({ expiresAt: Date.now() + 120_000 }),
    no_reference: r.ask({ reference: undefined }),
    reference_as_text: r.ask({ reference: "line-120" }),
  };
  for (const [name, frame] of Object.entries(frames)) {
    const calls = r.h.calls.length;
    await r.send(frame);
    assert.equal(r.h.calls.length, calls, name + ": no request of any kind");
  }
  assert.deepEqual(r.reads, [], "nothing was read");
});

test("a well-formed passage request that is not this app's own stop says unavailable, never why, and reads nothing", async t => {
  const r = await passageRig(t);
  const cases = {
    the_grant_of_a_later_share: r.ask({ grant: crypto.randomUUID() }),
    another_session: r.ask({}, { sessionId: session2 }),
    an_unknown_stop: r.ask({}, { stopId: crypto.randomUUID() }),
    another_motion: r.ask({}, { motionId: crypto.randomUUID() }),
    another_load: r.ask({}, { load: "2" }),
    another_anchor: r.ask({}, { anchor: { id: "line-121" } }),
    another_digest: r.ask({}, { digest: "e".repeat(32) }),
  };
  for (const [name, frame] of Object.entries(cases)) {
    const id = await r.send(frame);
    assert.deepEqual(r.answers(id).map(c => c.payload.result), [{ status: "unavailable" }], name);
    assert.deepEqual(Object.keys(r.answers(id)[0].payload).sort(), ["result", "sessionId", "success", "tabId"], name);
  }
  assert.deepEqual(r.reads, [], "no read for any of them");
  // The page changed or went: the read itself gives nothing, which is also only unavailable.
  for (const text of [undefined, "", "x".repeat(4001), 7]) {
    r.hooks.text = () => text;
    const id = await r.send(r.ask());
    assert.deepEqual(r.answers(id).map(c => c.payload.result), [{ status: "unavailable" }], String(text).slice(0, 8));
  }
});

test("a passage request needs its original share before the read, after it and when the receipt goes out", async t => {
  const r = await passageRig(t);
  const draft = { recipient: "Bo Bruun", parts: ["Hi Bo,"], sent: false };
  const outcomes = {};
  // Before: the share was given again after the stop.
  const rotated = crypto.randomUUID();
  r.shares.set(r.a, rotated);
  let id = await r.send(r.ask());
  outcomes.before = r.answers(id).map(c => c.payload.result.status);
  assert.deepEqual(r.reads, [], "the old share is never read");
  r.shares.set(r.a, r.grant);
  // During: it ends while the read is in flight.
  let release;r.gates.push(new Promise(resolve => { release = resolve; }));
  id = await r.send(r.ask());
  assert.equal(r.reads.length, 1);
  r.shares.delete(r.a);release();r.gates.length = 0;await flush();
  outcomes.during = r.answers(id).map(c => c.payload.result.status);
  r.shares.set(r.a, r.grant);
  // After the read, just before the receipt.
  r.hooks.afterRead = () => r.shares.delete(r.a);
  id = await r.send(r.ask());
  outcomes.afterRead = r.answers(id).map(c => c.payload.result.status);
  r.hooks.afterRead = undefined;r.shares.set(r.a, r.grant);
  // After the receipt: what was answered is not taken back and nothing more follows.
  id = await r.send(r.ask());
  r.shares.delete(r.a);await flush();
  outcomes.after = r.answers(id).map(c => c.payload.result.status);
  assert.deepEqual(outcomes, { before: ["unavailable"], during: ["unavailable"], afterRead: ["unavailable"], after: ["resolved"] });
  assert.ok(r.h.calls.every(c => !JSON.stringify(c.payload ?? "").includes("Ada") || c.payload.result?.status === "resolved"), "text only ever in a resolved answer");
  assert.deepEqual(draft, { recipient: "Bo Bruun", parts: ["Hi Bo,"], sent: false });
});

test("a cancelled, expired or orphaned passage request is never answered, and nothing is delivered late", async t => {
  const r = await passageRig(t);
  const hold = () => { let release;r.gates.push(new Promise(resolve => { release = resolve; }));return () => { release();r.gates.length = 0; }; };
  // Cancelled by the server (the share was revoked there) while the read is in flight.
  let open = hold();
  let id = await r.send(r.ask());
  r.h.streams.at(-1).push("windows-browser-cancel", { id });
  await flush();open();await flush();
  assert.equal(r.answers(id).length, 0, "cancelled");
  // Expired while it was waiting.
  open = hold();
  id = await r.send(r.ask({ expiresAt: Date.now() + 120 }));
  await new Promise(resolve => setTimeout(resolve, 220));
  open();await flush();
  assert.equal(r.answers(id).length, 0, "expired");
  // The workspace session was replaced (a reload or reconnect): the old command ends with it.
  open = hold();
  id = await r.send(r.ask());
  r.h.streams.at(-1).push("workspace-ready", { sessionId: session2, windowsTurnOrigin: true });
  await flush();open();await flush();
  assert.equal(r.answers(id).length, 0, "session replaced");
  // The new session has none of the old stops, so the same request there is unavailable.
  r.h.session = session2;
  id = await r.send(r.ask({}, { sessionId: session2 }));
  assert.deepEqual(r.answers(id).map(c => c.payload.result), [{ status: "unavailable" }]);
  // A frame meant for another tab's stop does not touch a motion that is running.
  const other = r.tab();r.shares.set(other, crypto.randomUUID());
  const runs = r.runs.length;
  await r.send(r.ask({ tabId: other }, { tabId: other }));
  assert.equal(r.runs.length, runs);
});

test("settings change notifications forward only the refresh signal",async()=>{
  const h=harness(workspaceFeed);
  h.api.start(lease);
  try{
    await flush();
    h.streams[0].push("workspace-ready",{sessionId:session1});
    h.streams[0].push("settings_changed",{ignored:true});
    await flush();
    assert.deepEqual(h.events.at(-1),{type:"settings_changed"});
  }finally{h.api.stop(lease);}
});

test("reading ends once after its accepted start and stays scoped to the original connection", async () => {
  const tabId="web-"+lease;
  for (const scenario of ["early","late","replaced","conflict","reconnect"]) {
    const ends=[];
    let release;
    const pending=new Promise(resolve=>{release=resolve;});
    const h=harness((request,emit)=>workspaceFeed(request,emit,async(frame,signal,end)=>{
      ends.push(end);
      return {acted:true,action:"scroll",scrollState:"running"};
    }),{onPost:async({path})=>path.endsWith("/receipt")?pending:new Response(null,{status:404})});
    h.api.start(lease);
    try {
      await flush();
      const push=h.streams[0].push;
      push("workspace-ready",{sessionId:session1,windowsTurnOrigin:true});
      const start=id=>push("windows-browser",{id,kind:"act",tabId,expiresAt:Date.now()+9000,input:{action:"scroll",mode:"continuous"}});
      start(session2);
      await flush();
      if(scenario==="early")ends[0]();
      if(scenario==="replaced")start(session3);
      await flush();
      assert.equal(h.calls.filter(c=>c.path.endsWith("/scroll-ended")).length,0);
      release(new Response(null,{status:scenario==="conflict"?409:204}));
      await flush();
      if(scenario==="reconnect")push("workspace-ready",{sessionId:session3,windowsTurnOrigin:true});
      await flush();
      ends[0]();ends[0]();
      await flush();
      const sent=h.calls.filter(c=>c.path.endsWith("/scroll-ended"));
      assert.equal(sent.length,["conflict","reconnect"].includes(scenario)?0:1,scenario);
      if(sent.length){
        assert.equal(sent[0].path,"/now/windows/browser/"+session2+"/scroll-ended");
        assert.deepEqual(sent[0].payload,{sessionId:session1,tabId});
      }
    } finally { h.api.stop(); }
  }
});

test("acknowledged and cancelled commands and browser clicks cannot replay across workspace replacement", async t => {
  let clicks = 0;
  const h = harness((request, emit) => workspaceFeed(request, emit, async () => {
    clicks++;
    return { acted: true, action: "click" };
  }));
  h.api.start(lease);
  t.after(() => h.api.stop());
  await flush();
  const stream = h.streams[0], expiresAt = Date.now()+10000;
  const ready = sessionId => stream.push("workspace-ready", { sessionId, windowsTurnOrigin: true });
  const open = commandId => stream.push("workspace-command", {
    command: { commandId, operation: "control", revision: "r1", ref: "n1", action: "open" }, expiresAt
  });
  const tabId = "web-" + crypto.randomUUID();
  const frame = { id: crypto.randomUUID(), tabId, kind: "act", expiresAt,
    input: { tabId, snapshotId: crypto.randomUUID(), action: "click", elementIndex: 1 } };
  ready(session1);
  open("first");
  open("second");
  stream.push("windows-browser", frame);
  await flush();
  await h.api.ack(lease, "first", true);
  stream.push("workspace-cancel", { commandId: "second" });
  open("first");
  open("second");
  ready(session2);
  open("first");
  stream.push("windows-browser", frame);
  open("third");
  await flush();
  assert.deepEqual(h.events.filter(e => e.type === "command").map(e => e.command.commandId), ["first","second","third"]);
  assert.equal(clicks, 1);
});

const uiBinding = "uibind_" + "A".repeat(32);
const uiHarness = (answer = capability => new Response(JSON.stringify({ version: 1, negotiated: true, sessionId: session1, deviceInstanceId: capability.deviceInstanceId, bindingToken: uiBinding, platform: "windows", supportedRoutes: capability.supportedRoutes, supportedCommands: capability.supportedCommands }))) => {
  const h = harness(workspaceFeed, { onPost: async ({ path, payload }) => {
    if (path === "/ui-navigation/capabilities") return answer(payload.capability, payload);
    return new Response(JSON.stringify({}), { status: 200 });
  } });
  h.ui = () => h.calls.filter(c => c.path.startsWith("/ui-navigation"));
  return h;
};
const navigateCommand = (h, over = {}) => ({ version: 1, commandId: crypto.randomUUID(), turnId: crypto.randomUUID(), sessionId: session1,
  deviceInstanceId: h.ui()[0].payload.capability.deviceInstanceId, revision: "nav_rev_0001", action: "navigate", route: "usage/github", expiresAt: Date.now() + 20_000, ...over });

test("an older server that does not know UI navigation leaves the app without a binding", async t => {
  const h = uiHarness(() => new Response(null, { status: 404 }));
  h.api.start(lease);
  t.after(() => h.api.stop());
  await flush();
  h.streams[0].push("workspace-ready", { sessionId: session1, windowsTurnOrigin: true });
  await flush();
  assert.equal(h.events.some(e => e.type === "ui-ready"), false);
  await assert.rejects(h.api.publishUi(lease, "chat", true));
  assert.equal(await h.api.uiHeaders({ lease }), undefined);
  assert.equal(h.ui().length, 1);
});

test("UI navigation offers only what Windows applies and delivers a usage command once, with its receipt before the next context", async t => {
  const h = uiHarness();
  h.api.start(lease);
  t.after(() => h.api.stop());
  await flush();
  const stream = h.streams[0];
  stream.push("workspace-ready", { sessionId: session1, windowsTurnOrigin: true });
  await flush();
  const offer = h.ui()[0].payload.capability;
  assert.equal(offer.platform, "windows");
  assert.deepEqual(offer.supportedCommands, ["navigate"]);
  assert.ok(offer.supportedRoutes.includes("usage/github") && !offer.supportedRoutes.includes("voice"));
  assert.equal(h.events.at(-1).type, "ui-ready");
  assert.equal(await h.api.uiHeaders({ lease }), undefined, "no binding before the app has said which page it shows");

  await h.api.publishUi(lease, "chat", true);
  assert.deepEqual(await h.api.uiHeaders({ lease }), { "x-jarvis-ui-session": session1, "x-jarvis-ui-device": offer.deviceInstanceId, "x-jarvis-ui-binding": uiBinding });
  await h.api.publishUi(lease, null, true);
  assert.equal(await h.api.uiHeaders({ lease }), undefined, "a page without a contract route is not in the foreground");
  await h.api.publishUi(lease, "chat", true);

  const command = navigateCommand(h);
  const send = data => { stream.push("ui-navigation-command", data); return flush(); };
  await send(command);
  await send(command);
  assert.deepEqual(h.events.filter(e => e.type === "ui-command").map(e => e.navigation), [{ commandId: command.commandId, route: "usage/github" }], "a replayed id is delivered once");
  await send(navigateCommand(h, { expiresAt: Date.now() - 1 }));
  await send(navigateCommand(h, { deviceInstanceId: "someone-else" }));
  await send(navigateCommand(h, { expiresAt: Date.now() + 120_000 }));
  assert.equal(h.events.filter(e => e.type === "ui-command").length, 1, "expired, foreign and far-future commands are dropped");

  const before = h.ui().length;
  await h.api.receiptUi(lease, "not-delivered", "applied", "usage/github");
  assert.equal(h.ui().length, before, "no receipt for a command the app never received");
  await h.api.receiptUi(lease, command.commandId, "applied", "usage/github");
  await h.api.publishUi(lease, "usage/github", true);
  const sent = h.ui().slice(before);
  assert.deepEqual(sent.map(c => c.path), ["/ui-navigation/receipt", "/ui-navigation/context"]);
  assert.equal(sent[0].payload.outcome, "applied");
  assert.equal(sent[0].payload.appliedRoute, "usage/github");
  assert.equal(sent[0].headers["x-jarvis-ui-binding"], uiBinding);
  await h.api.receiptUi(lease, command.commandId, "applied", "usage/github");
  assert.equal(h.ui().length, before + 2, "a command is answered once");

  const unsupported = navigateCommand(h, { route: "voice" });
  await send(unsupported);
  assert.equal(h.events.filter(e => e.type === "ui-command").length, 1, "an unadvertised route never reaches the page");
  const refusal = h.ui().at(-1);
  assert.equal(refusal.path, "/ui-navigation/receipt");
  assert.equal(refusal.payload.outcome, "unsupported");
  assert.equal(refusal.payload.commandId, unsupported.commandId);
});

test("a manual page change cancels a pending UI command and a server cancel reaches the page", async t => {
  const h = uiHarness();
  h.api.start(lease);
  t.after(() => h.api.stop());
  await flush();
  const stream = h.streams[0];
  stream.push("workspace-ready", { sessionId: session1, windowsTurnOrigin: true });
  await flush();
  await h.api.publishUi(lease, "chat", true);
  const first = navigateCommand(h), second = navigateCommand(h, { route: "notes" });
  stream.push("ui-navigation-command", first);
  stream.push("ui-navigation-command", second);
  await flush();
  await h.api.publishUi(lease, "tasks", true);
  assert.deepEqual(h.events.filter(e => e.type === "ui-cancel").map(e => e.id).sort(), [first.commandId, second.commandId].sort());
  const before = h.ui().length;
  await h.api.receiptUi(lease, first.commandId, "applied", "usage/github");
  assert.equal(h.ui().length, before, "a cancelled command gets no receipt");
});
