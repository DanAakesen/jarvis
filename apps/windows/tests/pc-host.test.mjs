import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPcHost, pcSettings } from "../electron/pc-host.mjs";

const tick = () => new Promise(done => setTimeout(done, 30));
/** A stand-in for the helper program: it records what the app writes and lets the test answer. */
function helper() {
  const child = new EventEmitter(), written = [];
  child.stdin = new PassThrough(); child.stdout = new PassThrough();
  let buffer = "";
  child.stdin.on("data", chunk => { buffer += chunk; const lines = buffer.split("\n"); buffer = lines.pop(); for (const line of lines) written.push(JSON.parse(line)); });
  return { child, written, say: message => child.stdout.write(JSON.stringify(message) + "\n") };
}

test("settings keep the wake word off without a keyword model", () => {
  assert.deepEqual(pcSettings(null), { controlPaused: false, chrome: true, wakeWord: false, wakeWordModelPath: null });
  assert.equal(pcSettings({ wakeWord: true, controlPaused: true }, "C:\models\wake.table").wakeWord, true);
});

test("a PC command runs in the helper and gets exactly one receipt", { skip: process.platform !== "win32" }, async () => {
  const fake = helper(), posts = [];
  const host = createPcHost({ userData: mkdtempSync(join(tmpdir(), "pc-host-")), appVersion: "1.0.0", start: () => fake.child });
  await host.start();
  host.attach("11111111-1111-4111-8111-111111111111", async (path, body) => { posts.push([path, body]); });
  await tick();
  assert.equal(posts[0][0], "/now/windows/pc/status");
  assert.deepEqual(posts[0][1].capabilities, ["apps", "media", "clipboard", "windows", "chrome"]);
  const id = "22222222-2222-4222-8222-222222222222";
  host.command({ id, command: "media", arguments: { action: "mute" }, expiresAt: Date.now() + 15000 });
  host.command({ id: "33333333-3333-4333-8333-333333333333", command: "format_disk", arguments: {}, expiresAt: Date.now() + 15000 });
  host.command({ id: "44444444-4444-4444-8444-444444444444", command: "media", arguments: { action: "mute" }, expiresAt: Date.now() - 1 });
  // A backend that accepts window and tab ids says so, and the helper must hear it.
  host.command({ id: "55555555-5555-4555-8555-555555555555", command: "active_window", arguments: {}, expiresAt: Date.now() + 15000, windowIdentity: true, tabIdentity: true });
  host.command({ id: "66666666-6666-4666-8666-666666666666", command: "uia_snapshot", arguments: {}, expiresAt: Date.now() + 15000, controlIdentity: true });
  await tick();
  assert.deepEqual(fake.written.filter(m => m.type === "command").map(m => [m.command, m.windowIdentity, m.tabIdentity, m.controlIdentity]),
    [["media", undefined, undefined, undefined], ["active_window", true, true, undefined], ["uia_snapshot", undefined, undefined, true]]);
  fake.say({ id, type: "result", result: { controlled: true, action: "mute" }, error: null });
  fake.say({ id, type: "result", result: { controlled: true, action: "mute" }, error: null });
  const open = "77777777-7777-4777-8777-777777777777";
  host.command({ id: open, command: "open_url", arguments: { url: "https://example.com/" }, expiresAt: Date.now() + 15000 });
  fake.say({ id: open, type: "error", error: "not_created" });
  await tick();
  const receipts = posts.filter(([path]) => path.endsWith("/receipt"));
  assert.deepEqual(receipts.map(([path, body]) => [path.split("/")[4], body.type, body.error ?? body.result]), [
    ["33333333-3333-4333-8333-333333333333", "error", "not_allowed"],
    [id, "result", { controlled: true, action: "mute" }],
    [open, "error", "not_created"],
  ]);
  host.stop();
});

test("a replayed PC command never runs twice, even after its receipt was lost", { skip: process.platform !== "win32" }, async () => {
  const helpers = [], receipts = [];
  const host = createPcHost({ userData: mkdtempSync(join(tmpdir(), "pc-host-")), appVersion: "1.0.0",
    start: () => { helpers.push(helper()); return helpers.at(-1).child; } });
  const connect = sessionId => host.attach(sessionId, async (path, body) => {
    if (!path.endsWith("/receipt")) return;
    receipts.push(body);
    throw new Error("offline");
  });
  const request = digit => ({ id: `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`,
    command: "open_url", arguments: { url: "https://example.com/" }, expiresAt: Date.now() + 15000 });
  const open = request("2"), cancelled = request("3"), timedOut = request("4"), fresh = request("5");
  const dropped = request("8"), signedOut = request("9");
  await host.start();
  connect("11111111-1111-4111-8111-111111111111");
  host.command(open);
  host.command(open); // Still running.
  await tick();
  helpers[0].say({ id: open.id, type: "result", result: { opened: true } });
  await tick();
  host.command(open); // Done, but the backend never got the receipt.
  host.command({ ...open, arguments: { url: "https://example.org/" }, expiresAt: Date.now() + 20000 });
  host.command(cancelled);
  host.cancel(cancelled.id);
  host.command(cancelled);
  host.command({ ...timedOut, expiresAt: Date.now() + 5 });
  await tick();
  host.command(timedOut);
  host.command(dropped); // Still running when the feed drops.
  host.detach();
  connect("66666666-6666-4666-8666-666666666666");
  host.command(open);
  host.command(cancelled);
  host.command(dropped);
  host.command(signedOut); // Still running at sign-out.
  host.stop();
  await host.start();
  connect("77777777-7777-4777-8777-777777777777");
  host.command(open);
  host.command(signedOut);
  host.command(fresh); // The same page asked for again is a new request.
  await tick();
  assert.deepEqual(helpers.flatMap(h => h.written).filter(m => m.type === "command").map(m => m.id),
    [open.id, cancelled.id, timedOut.id, dropped.id, signedOut.id, fresh.id]);
  // Nothing from the first answer is sent again, least of all to a later session.
  assert.deepEqual(receipts.map(body => body.sessionId), ["11111111-1111-4111-8111-111111111111"]);
  host.stop();
});

test("a running PC command stays guarded however many others pass, and after its late receipt", { skip: process.platform !== "win32" }, async () => {
  const fake = helper(), receipts = [];
  const host = createPcHost({ userData: mkdtempSync(join(tmpdir(), "pc-host-")), appVersion: "1.0.0", start: () => fake.child });
  await host.start();
  host.attach("11111111-1111-4111-8111-111111111111", async path => { if (path.endsWith("/receipt")) receipts.push(path.split("/")[4]); });
  const open = { id: "22222222-2222-4222-8222-222222222222", command: "open_url", arguments: { url: "https://example.com/" }, expiresAt: Date.now() + 15000 };
  host.command(open);
  for (let i = 0; i < 1024; i++) {
    const id = `33333333-3333-4333-8333-${String(i).padStart(12, "0")}`;
    host.command({ id, command: "active_window", arguments: {}, expiresAt: Date.now() + 15000 });
    fake.say({ id, type: "result", result: {} });
    await new Promise(setImmediate);
  }
  host.command(open);
  await tick();
  assert.equal(fake.written.filter(m => m.command === "active_window").length, 1024);
  assert.equal(fake.written.filter(m => m.id === open.id).length, 1);
  fake.say({ id: open.id, type: "result", result: { opened: true } });
  await tick();
  host.command(open);
  await tick();
  assert.equal(fake.written.filter(m => m.id === open.id).length, 1);
  assert.equal(receipts.filter(id => id === open.id).length, 1);
  host.stop();
});

test("a command refused while the helper was away is not run when delivered again", { skip: process.platform !== "win32" }, async () => {
  const fake = helper(), posts = [];
  const host = createPcHost({ userData: mkdtempSync(join(tmpdir(), "pc-host-")), appVersion: "1.0.0", start: () => fake.child });
  host.attach("11111111-1111-4111-8111-111111111111", async (path, body) => { posts.push([path, body]); });
  const frame = { id: "22222222-2222-4222-8222-222222222222", command: "media", arguments: { action: "next" }, expiresAt: Date.now() + 15000 };
  host.command(frame);
  await host.start();
  host.command(frame);
  await tick();
  assert.deepEqual(fake.written.filter(m => m.type === "command"), []);
  assert.deepEqual(posts.filter(([path]) => path.endsWith("/receipt")).map(([, body]) => body.error), ["failed"]);
  host.stop();
});

test("a window-only recheck reaches the helper only as a true flag on a window snapshot", { skip: process.platform !== "win32" }, async () => {
  const fake = helper();
  const host = createPcHost({ userData: mkdtempSync(join(tmpdir(), "pc-host-")), appVersion: "1.0.0", start: () => fake.child });
  await host.start();
  host.attach("11111111-1111-4111-8111-111111111111", async () => {});
  const sent = [["uia_snapshot", true], ["uia_snapshot", "true"], ["uia_snapshot", 1], ["window_capture", true], ["uia_act", true]];
  sent.forEach(([command, windowOnly], index) => host.command({ id: `22222222-2222-4222-8222-22222222222${index}`, command,
    arguments: {}, expiresAt: Date.now() + 15000, controlIdentity: true, windowOnly }));
  await tick();
  assert.deepEqual(fake.written.filter(m => m.type === "command").map(m => m.windowOnly),
    [true, undefined, undefined, undefined, undefined]);
  host.stop();
});

test("Dan's input count travels to the helper and back with the receipt", { skip: process.platform !== "win32" }, async () => {
  const fake = helper(), posts = [];
  const host = createPcHost({ userData: mkdtempSync(join(tmpdir(), "pc-host-")), appVersion: "1.0.0", start: () => fake.child });
  await host.start();
  host.attach("11111111-1111-4111-8111-111111111111", async (path, body) => { posts.push([path, body]); });
  const id = "22222222-2222-4222-8222-222222222222", second = "33333333-3333-4333-8333-333333333333";
  const point = { snapshotId: "a".repeat(32), x: 1, y: 1 };
  host.command({ id, command: "click_point", arguments: point, expiresAt: Date.now() + 15000, userInput: true });
  host.command({ id: second, command: "click_point", arguments: point, expiresAt: Date.now() + 15000, userInput: true, inputSince: 7340032 });
  await tick();
  assert.deepEqual(fake.written.filter(m => m.type === "command").map(m => [m.userInput, m.inputSince]),
    [[true, undefined], [true, 7340032]]);
  fake.say({ id, type: "result", result: { acted: true, action: "click" }, userInput: 7340032 });
  fake.say({ id: second, type: "error", error: "user_input", userInput: 7340033 });
  await tick();
  assert.deepEqual(posts.filter(([path]) => path.endsWith("/receipt")).map(([, body]) => [body.error ?? body.type, body.userInput]),
    [["result", 7340032], ["user_input", 7340033]]);
  host.stop();
});
