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
  // A create under a new ID loads there only: nothing is sent to the tab that was already open.
  const other = "web-" + crypto.randomUUID(), before = fake.written.length;
  const created = panel.runDecision({ ...open("https://example.com/d"), tabId: other, create: true }, new AbortController().signal);
  await tick();
  assert.deepEqual(events.findLast(e => e.openUrl), { id: other, openUrl: "https://example.com/d" });
  await call(owner, other, "bounds", { x: 0, y: 0, width: 100, height: 100 });
  assert.deepEqual(await created, { tabId: other });
  const sentAfter = fake.written.slice(before);
  assert.ok(sentAfter.some(m => m.op === "navigate" && m.url === "https://example.com/d"));
  assert.ok(sentAfter.every(m => m.tab === other));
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
        (hold ? heldRead : {url,snapshotId:input.snapshotId,elements:[]}) : m.script.includes('(...["stop",') ? {moved:false} : true);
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
      // The first stop cancels the start still waiting behind the read; with nothing left to cancel, the next one is refused.
      assert.equal((await stop()).scrollState,"stopped");
      await assert.rejects(stop(),/Nothing was moving/);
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

test("an owner Stop is credited only for what it cancelled and names only the motion that was confirmed and had moved", async () => {
  const { stopReadingScript } = await import("../electron/panel-reading.mjs");
  const { browserReason } = await import("../electron/browser-reasons.mjs");
  const owner = {}, tab = "web-" + crypto.randomUUID(), url = "https://example.com/article", uuid = () => crypto.randomUUID();
  // `reading` is what the page answers a lookup with, `latest` the lookup the owner's pane last completed: a stop carries that one.
  let call, fake, reading = uuid(), latest = "", pageStop = { moved: false }, startAnswer = true, heldRead = null, release = () => {}, confirm = () => {};
  const ends = [], heard = [];
  const window = { isDestroyed: () => false, getContentSize: () => [1000, 700], getNativeWindowHandle: () => Buffer.alloc(8), on() {},
    webContents: { send() {}, focus() {}, getZoomFactor: () => 1 } };
  const panel = registerPanelBrowser({ window, owns: event => event === owner, allowed: () => true,
    userData: mkdtempSync(join(tmpdir(), "panel-browser-")), ipcMain: { handle: (_channel, fn) => { call = fn; } },
    startHost: options => startBrowserHost({ ...options, spawn: () => {
      fake = helper(m => {
        if (m.op !== "evaluate") return null;
        if (m.script.includes("s.ended")) return new Promise(done => ends.push(done));
        if (m.script.includes('(...["inspect",')) return heldRead ?? { url, snapshotId: reading, elements: [] };
        if (m.script.includes('(...["stop",')) return pageStop;
        if (m.script.includes('(...["continuous",')) return startAnswer;
        return true;
      });
      setImmediate(() => fake.say({ type: "ready" }));
      return fake.child;
    } }) });
  await call(owner, tab, "navigate", url);
  fake.say({ type: "state", tab, url, loading: false, readable: true });
  await call(owner, tab, "bounds", { x: 1, y: 1, width: 800, height: 500 });
  await call(owner, tab, "share", true);
  const grant = () => panel.sharedContext(tab).windowsTab.grant, deadline = () => Date.now() + 5000;
  const look = async () => {
    reading = uuid();
    const read = await panel.runDecision({ kind: "inspect", tabId: tab, grant: grant(), expiresAt: deadline() }, new AbortController().signal);
    latest = read.snapshotId;
    return read;
  };
  const begin = (id, key = grant()) => panel.runDecision({ kind: "act", id, tabId: tab, grant: key, expiresAt: deadline(),
    input: { action: "scroll", mode: "continuous", direction: "down", elementIndex: 0, tabId: tab, snapshotId: latest } },
    new AbortController().signal, () => heard.push(["ended", id]));
  const halt = (id, { key = grant(), at = latest } = {}) => panel.runDecision({ kind: "act", id, tabId: tab, grant: key, expiresAt: deadline(),
    input: { tabId: tab, snapshotId: at, action: "scroll", mode: "stop" } }, new AbortController().signal, undefined, place => heard.push(["stopped", place]));
  const evals = name => fake.written.filter(m => m.op === "evaluate" && m.script.includes('(...["' + name + '",')).length;
  const hardStops = () => fake.written.filter(m => m.op === "evaluate" && m.script === stopReadingScript).length;
  const take = () => heard.splice(0);
  const refused = async (run, message, reason) => {
    const error = await run.then(() => null, caught => caught);
    assert.match(error?.message ?? "credited", message);
    assert.equal(browserReason(error), reason);
  };
  // What the page's own stop answers for a motion it cancelled: the snapshot the motion began with, whether it had moved, and the top edge.
  const cancelled = (started, over = {}) => ({ moved: true, started, began: true, url, load: "load-1", anchor: { id: "top-" + started.slice(0, 4) }, text: "The line at the top edge.", ...over });
  const running = { acted: true, action: "scroll", scrollState: "running" }, stopped = { acted: true, action: "scroll", scrollState: "stopped" };
  const placeKeys = ["grant", "load", "motionId", "passage", "stopId", "tabId", "url"];
  try {
    // Nothing moving: refused with a reason that clears nothing the broker keeps, never credited, never named.
    await look();
    await refused(halt(uuid()), /Nothing was moving/, "failed");
    assert.deepEqual([evals("stop"), take()], [1, []]);

    // A motion that ended on its own before the stop arrived: its end was told once, and the stop finds nothing to cancel.
    const early = uuid();
    await look();
    assert.deepEqual(await begin(early), running);
    await tick(); ends.at(-1)(true); await tick();
    assert.deepEqual(take(), [["ended", early]]);
    await refused(halt(uuid()), /Nothing was moving/, "failed");
    assert.deepEqual([evals("stop"), take()], [2, []]);

    // A motion replaced by the next one: a lookup between does not touch it, the replaced one ends once, and a stop that
    // still carries the replaced one's snapshot is refused without touching the page or the motion that runs now.
    const [replaced, current] = [uuid(), uuid()];
    await look(); const old = latest;
    await begin(replaced); await tick();
    await look();
    assert.deepEqual([take(), hardStops()], [[], 0]);
    await begin(current); await tick();
    assert.deepEqual([take(), hardStops()], [[["ended", replaced]], 1]);
    await refused(halt(uuid(), { at: old }), /page changed/, "page_changed");
    assert.deepEqual([evals("stop"), take()], [2, []]);
    // The stop with the newest lookup cancels the motion that runs now and names it, never the replaced one.
    pageStop = cancelled(latest);
    const stopId = uuid();
    assert.deepEqual(await halt(stopId), stopped);
    const [gone, said] = take();
    assert.deepEqual(gone, ["ended", current]);
    assert.deepEqual(Object.keys(said[1]).sort(), placeKeys);
    assert.deepEqual({ ...said[1], passage: undefined }, { tabId: tab, motionId: current, stopId, grant: grant(), url, load: "load-1", passage: undefined });
    assert.deepEqual(said[1].passage.anchor, { id: "top-" + latest.slice(0, 4) });
    assert.match(said[1].passage.digest, /^[a-f0-9]{32}$/);
    assert.ok(!JSON.stringify(said[1]).includes("The line at the top edge."));

    // Active and exact but with no readable anchor: credited and named, with no passage.
    const bare = uuid();
    await look(); await begin(bare); await tick();
    pageStop = cancelled(latest, { anchor: null, text: "" });
    assert.deepEqual(await halt(uuid()), stopped);
    const [, bareSaid] = take();
    assert.deepEqual([bareSaid[1].motionId, bareSaid[1].passage, Object.keys(bareSaid[1]).sort()], [bare, null, placeKeys]);

    // A start that was sent and is not confirmed yet is cancelled by the owner's Stop at once, credited and never named, even if
    // the page had moved: it does not wait for the start, retarget the next motion or hide the Stop. The start ends as expired.
    const [before, pending] = [uuid(), uuid()];
    await look(); await begin(before); await tick();
    const acked = ends.length;
    startAnswer = new Promise(done => { confirm = () => done(true); });
    await look();
    const late = begin(pending).then(() => "started", error => error.message);
    await tick();
    assert.deepEqual(take(), [["ended", before]]);
    pageStop = cancelled(latest);
    assert.deepEqual(await halt(uuid()), stopped);
    assert.deepEqual(take(), []);
    confirm(); startAnswer = true;
    assert.equal(await late, "The browser operation expired.");
    await tick();
    assert.deepEqual([take(), ends.length], [[], acked]);

    // A start still waiting in the line behind a lookup is cancelled by the Stop too: credited, never named, one time only.
    // The lookup survives, and the queued start never reaches the page.
    await look();
    heldRead = new Promise(done => { release = () => done({ url, snapshotId: reading, elements: [] }); });
    const lookup = look();
    await tick();
    const queued = begin(uuid()).then(() => "started", error => error.message), sent = evals("continuous");
    await tick();
    pageStop = { moved: false };
    assert.deepEqual(await halt(uuid()), stopped);
    await refused(halt(uuid()), /Nothing was moving/, "failed");
    assert.deepEqual(take(), []);
    release(); heldRead = null;
    assert.equal((await lookup).snapshotId, reading);
    assert.equal(await queued, "The browser operation expired.");
    assert.equal(evals("continuous"), sent);

    // The next movement works and is the one a later stop names.
    const next = uuid();
    await look();
    assert.deepEqual(await begin(next), running); await tick();
    pageStop = cancelled(latest);
    await halt(uuid());
    assert.equal(take().at(-1)[1].motionId, next);

    // A new share: the old holder's Stop is refused before the page, cancels nothing and credits nothing, and the motion of the new share keeps going.
    const [kept, fresh] = [uuid(), uuid()], oldGrant = grant();
    await look(); await begin(kept); await tick();
    panel.revokeShare(tab, oldGrant); await tick();
    assert.deepEqual(take(), [["ended", kept]]);
    const asked = evals("stop");
    await refused(halt(uuid(), { key: oldGrant }), /Sharing ended/, "sharing_ended");
    await look(); await begin(fresh); await tick();
    await refused(halt(uuid(), { key: oldGrant }), /Sharing ended/, "sharing_ended");
    assert.deepEqual([evals("stop") - asked, take()], [0, []]);
    pageStop = cancelled(latest);
    await halt(uuid());
    assert.equal(take().at(-1)[1].motionId, fresh);
  } finally { confirm(); release(); await panel.reset(); }
});
