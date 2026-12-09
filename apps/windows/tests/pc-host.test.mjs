import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
/** What a retired PC bridge left behind: its settings.json (with a byte order mark, as its installer wrote it) and the model file. */
function retiredBridge(file, content, extra = {}) {
  const folder = mkdtempSync(join(tmpdir(), "pc-bridge-"));
  if (content !== null) writeFileSync(join(folder, file), content);
  const settings = join(folder, "settings.json");
  writeFileSync(settings, "\uFEFF" + JSON.stringify({ WakeWordModelPath: join(folder, file), ...extra }));
  return { folder, settings };
}
const choices = state => [state.controlPaused, state.chrome, state.wakeWord, state.wakeWordModelPath];

test("settings keep the wake word off without a keyword model", () => {
  assert.deepEqual(pcSettings(null), { controlPaused: false, chrome: true, wakeWord: false, wakeWordModelPath: null });
  assert.equal(pcSettings({ wakeWord: true }).wakeWord, false);
  assert.equal(pcSettings({ wakeWord: true, controlPaused: true }, "C:\\models\\wake.table").wakeWord, true);
});

test("the first start copies the retired bridge's wake word model and switches, and they outlive the bridge", async () => {
  const bridge = retiredBridge("wake.table", "keyword-model", { ControlPaused: true, BrowserEnabled: false });
  const userData = mkdtempSync(join(tmpdir(), "pc-host-"));
  const copy = join(userData, "pc-host", "wake-word.table");
  const first = createPcHost({ userData, appVersion: "1.0.0", legacySettings: bridge.settings });
  assert.deepEqual(choices(await first.settings()), [true, false, true, copy]);
  assert.equal(readFileSync(copy, "utf8"), "keyword-model");
  rmSync(bridge.folder, { recursive: true });
  const second = createPcHost({ userData, appVersion: "1.0.0", legacySettings: bridge.settings });
  assert.deepEqual(choices(await second.settings()), [true, false, true, copy]);
  await second.change({ controlPaused: false });
  assert.deepEqual(JSON.parse(readFileSync(join(userData, "pc-host.json"), "utf8")), { controlPaused: false, chrome: false, wakeWord: true });
});

test("a bridge wake word model the helper cannot load is not carried over", async () => {
  const unusable = [retiredBridge("wake.table", null), retiredBridge("wake.table", ""), retiredBridge("wake.wav", "model"),
    retiredBridge("wake.table", "model", { WakeWordModelPath: "wake.table" }), retiredBridge("wake.table", "model", { WakeWordModelPath: 7 })];
  for (const bridge of unusable) {
    const userData = mkdtempSync(join(tmpdir(), "pc-host-"));
    assert.deepEqual(choices(await createPcHost({ userData, appVersion: "1.0.0", legacySettings: bridge.settings }).settings()), [false, true, false, null]);
    assert.equal(existsSync(join(userData, "pc-host", "wake-word.table")), false);
  }
});

test("the bridge's switches are carried over once: saved switches win, no bridge means the defaults, and the model is still kept", async () => {
  const bridge = retiredBridge("wake.table", "keyword-model", { ControlPaused: true });
  const saved = mkdtempSync(join(tmpdir(), "pc-host-"));
  writeFileSync(join(saved, "pc-host.json"), JSON.stringify({ chrome: false }));
  const copy = join(saved, "pc-host", "wake-word.table");
  assert.deepEqual(choices(await createPcHost({ userData: saved, appVersion: "1.0.0", legacySettings: bridge.settings }).settings()), [false, false, false, copy]);
  assert.equal(readFileSync(copy, "utf8"), "keyword-model");
  const fresh = mkdtempSync(join(tmpdir(), "pc-host-"));
  assert.deepEqual(choices(await createPcHost({ userData: fresh, appVersion: "1.0.0", legacySettings: join(fresh, "none.json") }).settings()), [false, true, false, null]);
  assert.equal(existsSync(join(fresh, "pc-host.json")), false);
});

test("a model path saved by an earlier build of this app is copied into the app's folder, and a newer model there stays", async () => {
  const folder = mkdtempSync(join(tmpdir(), "pc-bridge-"));
  const source = join(folder, "wake.table");
  writeFileSync(source, "old-model");
  const userData = mkdtempSync(join(tmpdir(), "pc-host-"));
  const copy = join(userData, "pc-host", "wake-word.table");
  writeFileSync(join(userData, "pc-host.json"), JSON.stringify({ controlPaused: false, chrome: true, wakeWord: true, wakeWordModelPath: source }));
  assert.deepEqual(choices(await createPcHost({ userData, appVersion: "1.0.0" }).settings()), [false, true, true, copy]);
  assert.equal(readFileSync(copy, "utf8"), "old-model");
  rmSync(folder, { recursive: true });
  assert.deepEqual(choices(await createPcHost({ userData, appVersion: "1.0.0" }).settings()), [false, true, true, copy]);

  const newer = mkdtempSync(join(tmpdir(), "pc-host-"));
  mkdirSync(join(newer, "pc-host"));
  writeFileSync(join(newer, "pc-host", "wake-word.table"), "newer-model");
  writeFileSync(join(newer, "pc-host.json"), JSON.stringify({ wakeWordModelPath: join(userData, "pc-host", "wake-word.table") }));
  await createPcHost({ userData: newer, appVersion: "1.0.0" }).settings();
  assert.equal(readFileSync(join(newer, "pc-host", "wake-word.table"), "utf8"), "newer-model");
});

test("quick successive switches all persist", async () => {
  const userData = mkdtempSync(join(tmpdir(), "pc-host-"));
  const host = createPcHost({ userData, appVersion: "1.0.0" });
  await Promise.all([host.change({ controlPaused: true }), host.change({ chrome: false })]);
  assert.deepEqual(JSON.parse(readFileSync(join(userData, "pc-host.json"), "utf8")), { controlPaused: true, chrome: false, wakeWord: false });
  assert.deepEqual(choices(await host.settings()), [true, false, false, null]);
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
  await tick();
  assert.deepEqual(fake.written.filter(m => m.type === "command").map(m => m.command), ["media"]);
  fake.say({ id, type: "result", result: { controlled: true, action: "mute" }, error: null });
  fake.say({ id, type: "result", result: { controlled: true, action: "mute" }, error: null });
  await tick();
  const receipts = posts.filter(([path]) => path.endsWith("/receipt"));
  assert.deepEqual(receipts.map(([path, body]) => [path.split("/")[4], body.type, body.error ?? body.result]), [
    ["33333333-3333-4333-8333-333333333333", "error", "not_allowed"],
    [id, "result", { controlled: true, action: "mute" }],
  ]);
  host.stop();
});
