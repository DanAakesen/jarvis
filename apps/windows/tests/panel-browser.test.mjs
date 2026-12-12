import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lineDecoder, restartGate, startBrowserHost, startFailure } from "../electron/browser-host.mjs";
import { fitPanelBounds, pixelBounds, registerPanelBrowser } from "../electron/panel-browser.mjs";

/** Lets the fake helper's streams deliver what is queued; no clock is involved. */
const tick = async () => { for (let i = 0; i < 10; i++) await new Promise(done => setImmediate(done)); };

test("helper output is read as one JSON object per line, however it is cut", () => {
  const seen = [], read = lineDecoder(message => seen.push(message), 40);
  read('{"type":"ready"}\r\n{"type":"st');
  read('ate","tab":"a"}\nnot json\n[1]\n');
  read('{"type":"' + "x".repeat(60));
  read('"}\n{"type":"after"}\n');
  assert.deepEqual(seen, [{ type: "ready" }, { type: "state", tab: "a" }, { type: "after" }]);
});

test("the pane's place becomes exact window pixels, with app zoom and the display's scale", () => {
  assert.deepEqual(fitPanelBounds({ x: 400, y: 60, width: 500, height: 900 }, [1000, 700], 1.25), { x: 500, y: 75, width: 500, height: 625 });
  assert.equal(fitPanelBounds({ x: 1200, y: 0, width: 100, height: 100 }, [1000, 700]), null);
  assert.equal(fitPanelBounds({ x: 0, y: 0, width: Number.NaN, height: 1 }, [1000, 700]), null);
  // Two panes that touch in DIPs touch in pixels too at 151 %.
  const left = pixelBounds({ x: 20, y: 70, width: 470.3, height: 600 }, 1.51), right = pixelBounds({ x: 490.3, y: 70, width: 470, height: 600 }, 1.51);
  assert.equal(left.x + left.width, right.x);
  assert.deepEqual(left, { x: 30, y: 106, width: 710, height: 906 });
});

test("a helper that keeps crashing waits a minute; one that cannot start says why", () => {
  let now = 0;
  const gate = restartGate(() => now);
  gate.failed(); now = 10000; gate.failed();
  assert.equal(gate.wait(), 0);
  now = 20000; gate.failed();
  assert.equal(gate.wait(), 40000);
  now = 60000;
  assert.equal(gate.wait(), 0);
  // 0x80008096: the .NET host found no matching runtime. Node may report it signed.
  assert.match(startFailure(0x80008096 | 0), /\.NET 10 Desktop Runtime/);
  assert.match(startFailure(1, "webview2"), /WebView2 Runtime/);
  assert.equal(startFailure(1), "The browser could not start. Open the tab again.");
});

/** A stand-in for the helper program: it answers every request and lets the test send events. */
function helper() {
  const child = new EventEmitter(), written = [];
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.kill = () => child.emit("exit", 1);
  child.stdin.on("data", lineDecoder(message => {
    written.push(message);
    child.stdout.write(JSON.stringify({ type: "reply", id: message.id, ok: true, value: null }) + "\n");
  }));
  return { child, written, say: message => child.stdout.write(JSON.stringify(message) + "\n") };
}

test("tabs live in the helper: popups open as tabs only from a click, and a crash or missing runtime reaches the tab", async () => {
  const owner = {}, events = [], helpers = [];
  let call, starts = true;
  const window = { isDestroyed: () => false, getContentSize: () => [1000, 700], getNativeWindowHandle: () => Buffer.alloc(8), on() {},
    webContents: { send: (_channel, value) => events.push(value), focus() {}, getZoomFactor: () => 1 } };
  registerPanelBrowser({ window, owns: event => event === owner, allowed: () => true, userData: mkdtempSync(join(tmpdir(), "panel-browser-")),
    scale: () => 1.5, ipcMain: { handle: (_channel, fn) => { call = fn; } },
    startHost: options => startBrowserHost({ ...options, spawn: () => { const fake = helper(); helpers.push(fake); if (starts) setImmediate(() => fake.say({ type: "ready" })); return fake.child; } }) });
  const tab = "web-" + crypto.randomUUID();
  await assert.rejects(call({}, tab, "navigate", "https://example.com/"));
  await call(owner, tab, "navigate", "https://example.com/");
  await call(owner, tab, "bounds", { x: 10, y: 20, width: 100, height: 50 });
  const [first] = helpers;
  assert.deepEqual(first.written.map(m => m.op), ["create", "navigate", "bounds"]);
  assert.deepEqual(first.written[2], { id: 3, op: "bounds", tab, x: 15, y: 30, width: 150, height: 75 });

  first.say({ type: "popup", tab, request: 1, url: "https://accounts.example.com/", user: false });
  first.say({ type: "popup", tab, request: 2, url: "https://accounts.example.com/", user: true });
  await tick();
  assert.deepEqual(first.written.slice(3).map(m => [m.op, m.request]), [["refuse", 1], ["adopt", 2]]);
  const popup = first.written.at(-1).tab;
  assert.deepEqual(events.find(e => e.openUrl), { id: popup, openUrl: "https://accounts.example.com/" });

  first.child.emit("exit", 1);
  await tick();
  for (const id of [tab, popup]) assert.ok(events.some(e => e.id === id && e.error === "This tab stopped responding. Enter its address to reopen it."));

  // The next address starts a new helper; this one finds no .NET runtime.
  starts = false;
  const started = call(owner, tab, "navigate", "https://example.com/");
  await tick();
  const [, second] = helpers;
  second.child.emit("exit", 0x80008096 | 0);
  await assert.rejects(started, /needs the \.NET 10 Desktop Runtime/);
  assert.ok(events.some(e => e.id === tab && /\.NET 10 Desktop Runtime/.test(e.error ?? "")));
});
