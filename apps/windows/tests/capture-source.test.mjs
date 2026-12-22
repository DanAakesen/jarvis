import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureChoices, capturedMatches } from "../shared/capture-source.mjs";

const window = (id, name) => ({ id, name, display_id: "" });
const screen = (id, display_id, name = "Screen") => ({ id, name, display_id });
const display = (id, x, width, height, scaleFactor = 1) => ({ id, bounds: { x, y: 0, width, height }, size: { width, height }, scaleFactor });
const jarvis = "window:100:0";
const sources = () => [
  window("window:200:0", "Jarvis"),
  window(jarvis, "Jarvis"),
  window("window:300:0", "Bank – Microsoft Edge"),
  screen("screen:2:0", "22"),
  screen("screen:1:0", "11"),
];
const displays = [display(11, 0, 2560, 1440), display(22, 2560, 1920, 1080)];

test("only the app window, by its own id, and the displays are offered", () => {
  const choices = captureChoices(sources(), { jarvis, displays, primary: 11 });
  assert.deepEqual(choices.map(({ kind, id, name }) => [kind, id, name]), [
    ["jarvis", jarvis, "Jarvis window"],
    ["screen", "screen:1:0", "Screen 1 · 2560×1440 · main"],
    ["screen", "screen:2:0", "Screen 2 · 1920×1080"],
  ]);
});

test("a window that only looks like Jarvis is never used in its place", () => {
  const choices = captureChoices(sources().filter(source => source.id !== jarvis), { jarvis, displays: [displays[0]] });
  assert.deepEqual(choices.map(choice => [choice.kind, choice.id, choice.name]), [["screen", "screen:1:0", "Entire screen"]]);
  assert.equal(captureChoices(sources(), { displays }).some(choice => choice.kind === "jarvis"), false);
});

test("the outbound track has to be the chosen display or window", () => {
  const whole = { kind: "screen", id: "screen:1:0" }, app = { kind: "jarvis", id: jarvis };
  assert.equal(capturedMatches(whole, { displaySurface: "monitor", deviceId: "screen:1:0" }), true);
  assert.equal(capturedMatches(app, { displaySurface: "window", deviceId: jarvis }), true);
  assert.equal(capturedMatches(whole, { displaySurface: "window", deviceId: jarvis }), false, "the app window is not the screen");
  assert.equal(capturedMatches(whole, { displaySurface: "monitor", deviceId: "screen:2:0" }), false, "another monitor");
  assert.equal(capturedMatches(app, { displaySurface: "window", deviceId: "window:200:0" }), false, "another window");
  assert.equal(capturedMatches(whole, {}), false, "an unidentified track is refused");
});

test("the main process grants exactly the chosen source once, and nothing for a gone screen", async () => {
  const ipc = globalThis.__captureIpc = { handlers: new Map(), sources: sources() };
  registerHooks({ resolve(specifier, context, next) {
    if (specifier !== "electron") return next(specifier, context);
    const source = "const ipc=globalThis.__captureIpc;export const ipcMain={handle:(n,f)=>ipc.handlers.set(n,f),on(){},removeHandler(){}};export const net={isOnline:()=>true};"
      + "export const safeStorage={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>Buffer.from(b).toString()};export const desktopCapturer={getSources:async()=>ipc.sources};export const dialog={};";
    return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true };
  } });
  const dir = mkdtempSync(join(tmpdir(), "jarvis-capture-"));
  let connected = [...displays];
  try {
    writeFileSync(join(dir, "owner-session.dat"), JSON.stringify({ token: "tok-1", name: "Dan" }));
    const { registerOwnerService } = await import("../electron/owner-service.mjs");
    const service = registerOwnerService({ owns: () => true, userData: dir, send() {}, artifacts: { clear() {} },
      jarvisSource: () => jarvis, monitors: { getAllDisplays: () => connected, getPrimaryDisplay: () => displays[0] } });
    const list = () => ipc.handlers.get("owner:display-list")({});
    const choose = id => ipc.handlers.get("owner:display-select")({}, id);
    const offered = await list();
    assert.deepEqual(offered.map(choice => choice.id), [jarvis, "screen:1:0", "screen:2:0"]);
    assert.ok(offered.every(choice => !("source" in choice)), "the page gets no native source object");
    await assert.rejects(async () => choose("window:300:0"), /Choose what to share again/);
    assert.equal(service.takeDisplay(), undefined);
    await choose("screen:2:0");
    assert.equal(service.takeDisplay(), ipc.sources.find(source => source.id === "screen:2:0"));
    assert.equal(service.takeDisplay(), undefined, "one grant per choice");
    await list();
    connected = [displays[0]];
    await assert.rejects(async () => choose("screen:2:0"), /no longer connected/);
    assert.equal(service.takeDisplay(), undefined, "no other source stands in");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
