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
function helper(answer = () => null) {
  const child = new EventEmitter(), written = [];
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.kill = () => child.emit("exit", 1);
  child.stdin.on("finish", () => child.emit("exit", 0));
  child.stdin.on("data", lineDecoder(message => {
    written.push(message);
    // An answer may be a promise, so a test can hold a reply (a page still loading).
    void Promise.resolve(answer(message)).then(value => child.stdout.write(JSON.stringify({ type: "reply", id: message.id, ok: true, value }) + "\n"));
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

test("inspect reads a readable tab while subresources are still loading, but waits while the main document is not ready", async () => {
  const owner = {}, events = [];
  let call, fake, currentUrl = "https://example.com/slow";
  const window = { isDestroyed: () => false, getContentSize: () => [1000, 700], getNativeWindowHandle: () => Buffer.alloc(8), on() {},
    webContents: { send: (_channel, value) => events.push(value), focus() {}, getZoomFactor: () => 1 } };
  const panel = registerPanelBrowser({ window, owns: event => event === owner, allowed: () => true, userData: mkdtempSync(join(tmpdir(), "panel-browser-")),
    ipcMain: { handle: (_channel, fn) => { call = fn; } },
    startHost: options => startBrowserHost({ ...options, spawn: () => {
      fake = helper(m => m.op === "evaluate" ? { snapshotId: "11111111-1111-4111-8111-111111111111", title: "Slow", url: currentUrl,
        elements: [{ index: 0, role: "heading", name: "Ready" }] } : null);
      setImmediate(() => fake.say({ type: "ready" }));
      return fake.child;
    } }) });
  const tab = "web-" + crypto.randomUUID(), signal = new AbortController().signal;
  await call(owner, tab, "navigate", currentUrl);

  fake.say({ type: "state", tab, url: currentUrl, title: "Slow", back: false, forward: false, loading: true, readable: true });
  await tick();
  assert.equal(events.findLast(e => e.id === tab && "loading" in e)?.loading, true);
  const first = await panel.runDecision({ kind: "inspect", tabId: tab, expiresAt: Date.now() + 10000 }, signal);
  assert.equal(first.url, currentUrl);
  assert.equal(first.elements[0].name, "Ready");

  currentUrl = "https://example.com/next";
  fake.say({ type: "state", tab, url: currentUrl, title: "", back: true, forward: false, loading: true, readable: false });
  await tick();
  const evalsBefore = fake.written.filter(m => m.op === "evaluate").length;
  const waiting = panel.runDecision({ kind: "inspect", tabId: tab, expiresAt: Date.now() + 10000 }, signal);
  await tick();
  assert.equal(fake.written.filter(m => m.op === "evaluate").length, evalsBefore, "inspect should wait before the main document is readable");

  fake.say({ type: "state", tab, url: currentUrl, title: "Next", back: true, forward: false, loading: true, readable: true });
  const second = await waiting;
  assert.equal(second.url, currentUrl);
  await panel.reset();
});

test("an open in an existing tab shows it first, navigates it once, and never closes it on failure", async () => {
  const owner = {}, events = [];
  let call, fake, hold = null;
  const window = { isDestroyed: () => false, getContentSize: () => [1000, 700], getNativeWindowHandle: () => Buffer.alloc(8), on() {},
    webContents: { send: (_channel, value) => events.push(value), focus() {}, getZoomFactor: () => 1 } };
  const panel = registerPanelBrowser({ window, owns: event => event === owner, allowed: () => true, userData: mkdtempSync(join(tmpdir(), "panel-browser-")),
    ipcMain: { handle: (_channel, fn) => { call = fn; } },
    startHost: options => startBrowserHost({ ...options, spawn: () => { fake = helper(m => m.op === "navigate" ? hold : null); setImmediate(() => fake.say({ type: "ready" })); return fake.child; } }) });
  const tab = "web-" + crypto.randomUUID(), ops = () => fake.written.map(m => m.op);
  const open = url => ({ kind: "open", tabId: tab, create: false, url, expiresAt: Date.now() + 10000 });
  // A blank tab the owner opened but never placed, as on Home or behind a result.
  await call(owner, tab, "register");
  await tick();
  const opening = panel.runDecision(open("https://example.com/a"), new AbortController().signal);
  await tick();
  const reveal = events.find(e => e.reveal);
  assert.deepEqual(reveal, { id: tab, reveal: reveal.reveal, revealUrl: "https://example.com/a" });
  assert.ok(!events.some(e => e.openUrl), "an existing tab is not opened again");
  // A placement without this reveal's token (sent before it) does not count: nothing loads yet.
  await call(owner, tab, "bounds", { x: 0, y: 0, width: 100, height: 100 });
  await call(owner, tab, "hide");
  await tick();
  assert.ok(!ops().includes("navigate"));
  await call(owner, tab, "bounds", { x: 0, y: 0, width: 100, height: 100, reveal: reveal.reveal });
  assert.deepEqual(await opening, { tabId: tab });
  assert.equal(fake.written.filter(m => m.op === "navigate").length, 1);
  assert.equal(fake.written.find(m => m.op === "navigate").url, "https://example.com/a");

  // Hidden again; the next open is cancelled before the pane shows it. The tab stays, unloaded, and the pane shows its real state.
  await call(owner, tab, "hide");
  fake.say({ type: "state", tab, url: "https://example.com/a", title: "A", back: false, forward: false, loading: false, readable: true });
  await tick();
  const stop = new AbortController();
  const refused = panel.runDecision(open("https://example.com/b"), stop.signal);
  await tick();
  stop.abort();
  await assert.rejects(refused);
  assert.equal(fake.written.filter(m => m.op === "navigate").length, 1);
  assert.ok(!ops().includes("close") && !events.some(e => e.closed));
  assert.equal(events.findLast(e => e.id === tab && "url" in e).url, "https://example.com/a");

  // Shown, then left while the page loads: the earlier placement does not count, and the open does not succeed.
  let loaded = () => {};
  hold = new Promise(done => { loaded = done; });
  const late = new AbortController();
  let settled = false;
  const leaving = panel.runDecision(open("https://example.com/b"), late.signal);
  leaving.then(() => { settled = true; }, () => { settled = true; });
  await tick();
  await call(owner, tab, "bounds", { x: 0, y: 0, width: 100, height: 100, reveal: events.findLast(e => e.reveal).reveal });
  await tick();
  assert.equal(fake.written.filter(m => m.op === "navigate").length, 2);
  await call(owner, tab, "hide");
  loaded();
  await tick();
  assert.equal(settled, false, "a tab hidden while loading is not reported as opened");
  late.abort();
  await assert.rejects(leaving);
  assert.ok(!ops().includes("close"));
  hold = null;
  // An explicit new tab is never applied to a tab that exists.
  await assert.rejects(panel.runDecision({ ...open("https://example.com/c"), create: true }, new AbortController().signal), /Tab already exists/);
  await panel.reset();
});

test("reading motion is local to the visible share and stops with its session, grant or tab", async () => {
  const { stopReadingScript } = await import("../electron/panel-reading.mjs");
  const owner = {}, tab = "web-" + crypto.randomUUID(), url = "https://example.com/article";
  let call, fake;
  let releaseRead;
  const heldRead = new Promise(resolve => { releaseRead = resolve; });
  let hold=false;
  const window = { isDestroyed: () => false, getContentSize: () => [1000, 700], getNativeWindowHandle: () => Buffer.alloc(8), on() {},
    webContents: { send() {}, focus() {}, getZoomFactor: () => 1 } };
  const panel = registerPanelBrowser({ window, owns: event => event === owner, allowed: () => true,
    userData: mkdtempSync(join(tmpdir(), "panel-browser-")), ipcMain: { handle: (_channel, fn) => { call = fn; } },
    startHost: options => startBrowserHost({ ...options, spawn: () => {
      fake = helper(m => m.op !== "evaluate" ? null : m.script.includes("s.ended") ? new Promise(()=>{}) : m.script.includes('(...["inspect",') ?
        (hold ? heldRead : {url,snapshotId:input.snapshotId,elements:[]}) : true);
      setImmediate(() => fake.say({type:"ready"}));
      return fake.child;
    } }) });
  const bounds = () => call(owner,tab,"bounds",{x:1,y:1,width:800,height:500});
  await call(owner,tab,"navigate",url);
  fake.say({type:"state",tab,url,loading:false,readable:true});
  await bounds();
  const share = () => call(owner,tab,"share",true);
  await share();
  const grant = () => panel.sharedContext(tab).windowsTab.grant;
  const input = { action:"scroll",mode:"continuous",direction:"down",elementIndex:0,tabId:tab,snapshotId:crypto.randomUUID() };
  const start = (signal=new AbortController().signal,key=grant()) => panel.runDecision({
    kind:"act",tabId:tab,grant:key,input,expiresAt:Date.now()+5000
  },signal);
  const stops=()=>fake.written.filter(m=>m.op==="evaluate"&&m.script===stopReadingScript).length;
  try {
    const inspect=(key)=>panel.runDecision({kind:"inspect",tabId:tab,grant:key,expiresAt:Date.now()+5000},new AbortController().signal);
    assert.equal((await inspect()).supportsContinuousScroll,undefined);
    assert.equal((await inspect(grant())).supportsContinuousScroll,true);
    await assert.rejects(panel.runDecision({kind:"act",tabId:tab,grant:grant(),expiresAt:Date.now()+5000,
      input:{tabId:tab,snapshotId:crypto.randomUUID(),action:"scroll",mode:"stop"}},new AbortController().signal),/page changed/);
    hold=true;
    const read=panel.runDecision({kind:"inspect",tabId:tab,grant:grant(),expiresAt:Date.now()+5000},new AbortController().signal);
    await tick();
    const blocked=assert.rejects(start(),/expired/);
    const stop=()=>panel.runDecision({kind:"act",tabId:tab,grant:grant(),expiresAt:Date.now()+5000,
      input:{tabId:tab,snapshotId:input.snapshotId,action:"scroll",mode:"stop"}},new AbortController().signal);
    try {
      for(let i=0;i<2;i++)assert.equal((await stop()).scrollState,"stopped");
    } finally {
      releaseRead({url,snapshotId:input.snapshotId,elements:[]});
      await Promise.all([read,blocked]);
    }
    const session=new AbortController();
    assert.equal((await start(session.signal)).scrollState,"running");
    assert.equal(stops(),0);
    session.abort();await tick();assert.equal(stops(),1);
    await start();
    const old=grant();
    panel.revokeShare(tab,old);await tick();assert.equal(stops(),2);
    await assert.rejects(start(undefined,old),/Sharing ended/);
    await start();
    const live=grant();
    await call(owner,tab,"hide");await tick();assert.equal(stops(),3);
    await assert.rejects(start(undefined,live),/Sharing ended|unavailable/);
    await bounds();
    await start();
    await call(owner,tab,"share",false);await tick();assert.equal(stops(),4);
    await share();
    await start();
    await call(owner,tab,"navigate","https://example.com/next");await tick();assert.equal(stops(),5);
  } finally { await panel.reset(); }
});
