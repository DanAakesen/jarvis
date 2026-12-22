import test from "node:test";
import assert from "node:assert/strict";
import { isChatBlock, isWorkspaceCommand } from "@jarvis/contracts";
import { workspaceFeed } from "../electron/workspace-feed.mjs";
import { exactVersion, hidesBlock, validDelivery } from "../shared/html-delivery.mjs";
import { fixture, fixtureMissing } from "./html-delivery-fixture.mjs";

const enc = new TextEncoder();
const lease = "11111111-1111-4111-8111-111111111111";
const clock = 1799999990000; // ten seconds before every fixture frame expires

const sse = (name, data) => enc.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
const flush = async (turns = 6) => { for (let i = 0; i < turns; i++) await new Promise(r => setImmediate(r)); };

function harness() {
  const events = [], calls = [], streams = [];
  const request = async (method, path, payload, headers, _allow, _raw, signal) => {
    calls.push({ method, path, headers });
    if (path !== "/now/events") return new Response(null, { status: 204 });
    let controller;
    const body = new ReadableStream({ start(c) { controller = c; } });
    const stream = { push: (name, data) => controller.enqueue(sse(name, data)), close() { try { controller.close(); } catch { /* closed */ } } };
    signal.addEventListener("abort", () => stream.close(), { once: true });
    streams.push(stream);
    return new Response(body);
  };
  const api = workspaceFeed(request, e => events.push(e));
  return { api, events, calls, streams, commands: () => events.filter(e => e.type === "command") };
}

const clocked = new WeakSet();
/** A running feed on a controlled clock; a ready event is pushed per session so each test says which kind of server it talks to. */
async function connect(t, ready) {
  if (!clocked.has(t)) { t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: clock }); clocked.add(t); }
  const h = harness();
  h.api.start(lease);
  await flush();
  if (ready) { h.streams[0].push("workspace-ready", ready); await flush(); }
  t.after(() => h.api.stop(lease));
  return h;
}

const claimsOf = (...deliveries) => new Map(deliveries.map(d => [d.deliveryId, { artifactId: d.artifactId, version: d.artifactVersion }]));

test("a delivery is matched by block id, artifact and the top-level artifactVersion only, never by block.version or a missing one", () => {
  const artifactId = "3b6f0a52-8c1d-4e5a-9f0b-2a6d9e4b1c07", id = "da8acb22-b1b0-4075-996c-1d35a8a315e5";
  const block = (extra = {}) => ({ version: 1, type: "voice-window", id, data: { view: { renderer: "html-app", data: { artifactId } } }, artifactVersion: 7, ...extra });
  const claims = new Map([[id, { artifactId, version: 7 }]]);
  assert.equal(hidesBlock(block(), claims), true, "schema version 1 with artifactVersion 7 hides");
  const { artifactVersion: _gone, ...unversioned } = block();
  assert.equal(hidesBlock(unversioned, new Map([[id, { artifactId, version: 1 }]])), false, "schema 1 against live revision 1 must not hide a block with no artifactVersion");
  assert.equal(hidesBlock({ ...unversioned, version: 7 }, claims), false, "block.version is never read as the artifact version");
  assert.equal(hidesBlock(block({ artifactVersion: 8 }), claims), false, "another revision");
  assert.equal(hidesBlock(block({ id: id.replace("da", "db") }), claims), false, "another delivery id");
  assert.equal(hidesBlock(block({ type: "view" }), claims), false, "only a Voice window block");
  assert.equal(hidesBlock(block({ data: { view: { renderer: "html-app", data: { artifactId: "c92e7d14-5a38-4b6f-8d01-7e3a9c5b2f48" } } } }), claims), false, "another artifact");
  assert.equal(hidesBlock(block({ data: { view: { renderer: "image", data: { artifactId } } } }), claims), false, "not a document");
  assert.equal(hidesBlock(block(), new Map()), false, "no live view");
  assert.deepEqual([0, 1.5, "1", 2147483648, 1].map(exactVersion), [undefined, undefined, undefined, undefined, 1]);
  assert.equal(validDelivery({ id, artifactVersion: 2, extra: 1 }), undefined, "exact keys");
  assert.equal(validDelivery({ id: "not-an-id", artifactVersion: 2 }), undefined);
  assert.equal(validDelivery({ id, artifactVersion: 0 }), undefined);
});

test("the pinned backend fixture is what the real validators accept, byte for byte", { skip: fixtureMissing }, () => {
  for (const d of fixture.deliveries) {
    assert.equal(isWorkspaceCommand(d.negotiatedFrame.command), true, d.name);
    assert.equal(isWorkspaceCommand(d.legacyFrame.command), true, d.name);
    assert.equal(isChatBlock(d.historyBlock), true, d.name);
    assert.equal(d.negotiatedFrame.delivery.id, d.historyBlock.id, d.name + ": the frame's delivery id is the history block id");
    assert.equal(d.negotiatedFrame.delivery.artifactVersion, d.historyBlock.artifactVersion, d.name);
    assert.deepEqual(d.negotiatedFrame.command, d.legacyFrame.command, d.name + ": identity is beside the command, never in it");
  }
  assert.equal(isChatBlock(fixture.legacyHistoryBlock), true);
  assert.ok(fixture.deliveries.some(d => d.historyBlock.version !== d.artifactVersion), "the schema version differs from the artifact version");
});

test("the feed asks for delivery identities on every connection, including after a reconnect", { skip: fixtureMissing }, async t => {
  const h = await connect(t, fixture.ready.negotiated);
  const asks = () => h.calls.filter(c => c.path === "/now/events").map(c => c.headers["x-jarvis-html-delivery"]);
  assert.deepEqual(asks(), ["1"]);
  h.streams[0].close();
  await flush();
  t.mock.timers.tick(1000);
  await flush();
  assert.deepEqual(asks(), ["1", "1"], "the reconnect asks again");
});

test("a negotiated session carries each fixture delivery beside an untouched command, and an old server never does", { skip: fixtureMissing }, async t => {
  const negotiated = await connect(t, fixture.ready.negotiated);
  assert.equal(negotiated.events.at(-1).type, "ready");
  assert.equal(negotiated.events.at(-1).htmlDelivery, true);
  for (const d of fixture.deliveries) negotiated.streams[0].push("workspace-command", d.negotiatedFrame);
  await flush();
  const seen = negotiated.commands();
  assert.equal(seen.length, fixture.deliveries.length);
  seen.forEach((event, i) => {
    const d = fixture.deliveries[i];
    assert.deepEqual(event.command, d.negotiatedFrame.command, d.name + ": the command is unchanged");
    assert.deepEqual(event.delivery, { id: d.deliveryId, artifactVersion: d.artifactVersion }, d.name);
    assert.equal(event.delivery.id, d.historyBlock.id, d.name);
  });

  const legacy = await connect(t, fixture.ready.legacy);
  assert.equal(legacy.events.at(-1).htmlDelivery, false, "an older server never says it negotiated");
  for (const d of fixture.deliveries) legacy.streams[0].push("workspace-command", d.legacyFrame);
  // A frame that carries an identity on a session that never negotiated one is not believed.
  legacy.streams[0].push("workspace-command", { ...fixture.deliveries[0].negotiatedFrame, command: { ...fixture.deliveries[0].negotiatedFrame.command, commandId: "9a1b2c3d-4e5f-4a7b-8c9d-0e1f2a3b4c5d" } });
  await flush();
  assert.equal(legacy.commands().length, fixture.deliveries.length + 1);
  assert.ok(legacy.commands().every(e => e.delivery === undefined), "legacy sessions apply every command with no identity");

  const mixed = await connect(t, fixture.ready.negotiated);
  mixed.streams[0].push("workspace-command", fixture.deliveries[0].legacyFrame);
  await flush();
  assert.equal(mixed.commands()[0].delivery, undefined, "a negotiated session still applies a frame with no identity as before");
});

test("a malformed identity, or one on anything but a document create or update, is dropped and the command still applies", { skip: fixtureMissing }, async t => {
  const h = await connect(t, fixture.ready.negotiated);
  const base = fixture.deliveries[0].negotiatedFrame;
  const variants = [
    { ...base.delivery, extra: true },
    { id: "nope", artifactVersion: 1 },
    { id: base.delivery.id, artifactVersion: 0 },
    { id: base.delivery.id, artifactVersion: "1" },
    { id: base.delivery.id },
    "x",
  ];
  variants.forEach((delivery, i) => h.streams[0].push("workspace-command", { ...base, command: { ...base.command, commandId: `0a1b2c3d-4e5f-4a7b-8c9d-0e1f2a3b4c${(10 + i).toString(16)}` }, delivery }));
  await flush();
  assert.equal(h.commands().length, variants.length);
  assert.ok(h.commands().every(e => e.delivery === undefined));
  // The same identity on a command that is not a document create or update is not carried either.
  h.streams[0].push("workspace-command", { command: { commandId: "7a1b2c3d-4e5f-4a7b-8c9d-0e1f2a3b4c5d", operation: "close", target: "all", viewId: base.command.viewId }, expiresAt: base.expiresAt, delivery: base.delivery });
  await flush();
  assert.equal(h.commands().at(-1).delivery, undefined);
});

test("a new session ends the old one's identities, so a reconnect can hide nothing until it is told again", { skip: fixtureMissing }, async t => {
  const h = await connect(t, fixture.ready.negotiated);
  h.streams[0].push("workspace-command", fixture.deliveries[0].negotiatedFrame);
  await flush();
  assert.ok(h.commands()[0].delivery);
  h.streams[0].close();
  await flush();
  assert.equal(h.events.at(-1).type, "disconnected");
  t.mock.timers.tick(1000);
  await flush();
  h.streams[1].push("workspace-ready", fixture.ready.legacy);
  await flush();
  assert.equal(h.events.at(-1).htmlDelivery, false, "the new session did not negotiate");
  h.streams[1].push("workspace-command", fixture.deliveries[1].negotiatedFrame);
  await flush();
  assert.equal(h.commands().at(-1).delivery, undefined);
});

test("each fixture history block is hidden only by its own live delivery: same turn, later turn, reused window, legacy", { skip: fixtureMissing }, () => {
  const [first, revised, later, other] = fixture.deliveries;
  const hides = (block, ...live) => hidesBlock(block, claimsOf(...live));
  for (const d of fixture.deliveries) assert.equal(hides(d.historyBlock, d), true, d.name + " hides itself");
  assert.equal(hides(first.historyBlock, revised), false, "the revised version never hides the first row");
  assert.equal(hides(revised.historyBlock, first), false, "the first version never hides the revised row");
  assert.equal(hides(revised.historyBlock, later), false, "a later turn with the same artifact and version has its own row");
  assert.equal(hides(later.historyBlock, revised), false, "and its live view does not hide the earlier turn's row");
  assert.equal(hides(other.historyBlock, first, revised, later), false, "a reused window with another artifact hides only its own row");
  assert.equal(hides(first.historyBlock, other), false);
  assert.equal(hidesBlock(other.historyBlock, new Map([[other.deliveryId, { artifactId: first.artifactId, version: other.artifactVersion }]])), false, "a claim for another artifact under the same id");
  assert.equal(hidesBlock(revised.historyBlock, new Map([[revised.deliveryId, { artifactId: revised.artifactId, version: 1 }]])), false, "a live revision that is not the block's");
  for (const d of fixture.deliveries) {
    assert.equal(hidesBlock(fixture.legacyHistoryBlock, new Map([[fixture.legacyHistoryBlock.id, { artifactId: d.artifactId, version: 1 }]])), false, "the legacy block has no artifactVersion and is never hidden");
    assert.equal(hides(fixture.legacyHistoryBlock, d), false);
  }
});
