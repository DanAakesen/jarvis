import test from "node:test";
import assert from "node:assert/strict";
import { once, EventEmitter } from "node:events";
import { workspaceFeed } from "../electron/workspace-feed.mjs";
import { workspaceRequest } from "../electron/workspace-request.mjs";
import { createArtifactStore, themed } from "../electron/artifact-store.mjs";
import { allowsRequest, permissionGuards, guardArtifactFrames, guardOwnerFrames } from "../electron/artifact-guard.mjs";
import { createSeen } from "../src/chat/html-identity.mjs";
import { allocation, blankWatch, clearRegion, crashBudget, createSnapshots, gapOf, visibleIn } from "../src/chat/artifact-viewport.mjs";
import { createFrameStates, validSnapshot, stateKey } from "../src/chat/frame-state.mjs";
import { themeCss, insertionPoint, artifactPrelude } from "../electron/artifact-prelude.mjs";
import { createArtifactViews } from "../electron/artifact-view.mjs";
import ledgerModule from "../scripts/artifact-ledger.cjs";
import vm from "node:vm";

const { createLedger } = ledgerModule;

test("the prelude goes after the doctype and head, never inside a comment or attribute, and leaves the document untouched",()=>{
  const body="<p>x</p>";
  const cases={
    "<!doctype html><html><head><title>t</title></head><body>":"<!doctype html><html><head>",
    "<!-- <head> --><!DOCTYPE html><html lang=\"a>b\"><body>":"<!-- <head> --><!DOCTYPE html><html lang=\"a>b\">",
    "<html><body>":"<html>",
    "<p>plain</p>":"",
  };
  for(const [html,before] of Object.entries(cases)){
    const at=insertionPoint(html+body);
    assert.equal(html.slice(0,at),before,html);
    const out=themed(html+body,{dark:true,ink:"#fff",accent:"#f90",surface:"#000"});
    assert.ok(out.startsWith(before)&&out.endsWith(html.slice(at)+body),"nothing of the document is changed or reordered");
    assert.equal(out.split("<script data-jarvis-prelude>").length,2);
  }
  assert.ok(themed("<p>a</p>").includes(artifactPrelude)&&!themed("<p>a</p>").includes("<style data-jarvis-theme>"),"locked without a theme");
});
test("a theme can carry only colours",()=>{
  assert.equal(themeCss(null),"");
  const css=themeCss({dark:false,ink:"red;}</style><script>x</script>",accent:"url(http://x)",surface:"rgb(1, 2, 3)"});
  assert.ok(!/script|url\(|http/i.test(css)&&css.includes("rgb(1, 2, 3)")&&css.includes("color-scheme:light"));
});
test("typed values come back only for the same account, the same document and a well-formed report",()=>{
  const states=createFrameStates(), key=stateKey("inline_1","doc",2), snap={type:"jarvis-state",sig:"input:text:a",values:["hello"]};
  states.remember("me",key,validSnapshot(snap));
  assert.deepEqual(states.recall("me",key)?.values,["hello"]);
  assert.equal(states.recall("me",stateKey("inline_1","doc",3)),null,"another revision");
  assert.equal(states.recall("you",key),null,"another account");
  states.remember("you",stateKey("x"),validSnapshot(snap));
  assert.equal(states.recall("me",key),null,"switching account clears the first account's values");
  states.remember("you",key,{sig:"",values:[]});
  assert.equal(states.recall("you",key),null,"a report of nothing keepable forgets");
  for(const bad of [null,{type:"x",sig:"",values:[]},{...snap,values:"no"},{...snap,values:[1]},{...snap,values:Array(65).fill("a")},{...snap,values:["a".repeat(20001)]},{...snap,values:Array(6).fill("a".repeat(20000))}])assert.equal(validSnapshot(bad),null);
  for(let i=0;i<300;i++)states.remember("you",stateKey(i),validSnapshot(snap));
  assert.ok(states.size()<=200,"bounded");
});
test("the owner window keeps its real-time media; only a document's own view gets the UDP policy",()=>{
  const calls=[];
  const contents=()=>({setWindowOpenHandler(){},on(){},setWebRTCIPHandlingPolicy:p=>calls.push(p)});
  const store={has:()=>true,arm(){}};
  guardOwnerFrames(contents());
  assert.deepEqual(calls,[],"the host and Voice keep their own real-time media");
  guardArtifactFrames(contents(),store);
  assert.deepEqual(calls,["disable_non_proxied_udp"]);
});

test("a command delivered twice is remembered, within a bound",()=>{
  const seen=createSeen(2);
  seen.add("a");seen.add("b");assert.equal(seen.has("a"),true);
  seen.add("c");assert.equal(seen.has("a"),false);assert.equal(seen.has("c"),true);
});
test("a document gets a view only near the screen and keeps it until it has been far away for a while",()=>{
  const scroller=[{x:0,y:100,width:800,height:600}];
  const at=y=>({x:0,y,width:800,height:300});
  assert.equal(gapOf(at(150),scroller),0);
  assert.equal(gapOf(at(1000),scroller),300);
  assert.equal(gapOf(at(-400),scroller),200);
  assert.equal(gapOf({x:0,y:0,width:0,height:0},scroller),Infinity,"a hidden placeholder is never near");
  assert.deepEqual(visibleIn(at(500),scroller),{x:0,y:500,width:800,height:200});
  assert.equal(allocation({gap:150,opened:false,since:null,now:0}).open,true);
  assert.equal(allocation({gap:900,opened:false,since:null,now:0}).open,false);
  let plan=allocation({gap:900,opened:true,since:null,now:1000});
  assert.equal(plan.release,false,"not at once");
  plan=allocation({gap:900,opened:true,since:plan.since,now:3000});
  assert.equal(plan.release,true);
  plan=allocation({gap:300,opened:true,since:1000,now:3000});
  assert.deepEqual([plan.release,plan.since],[false,null],"coming back cancels the release");
  const crash=crashBudget(2,1000);
  assert.deepEqual([crash(0),crash(10),crash(20),crash(5000)],[true,true,false,true]);
});
test("a blank document is told from a slow one and a working one; only a blank one is opened again, and the wait always ends",()=>{
  const health=(at,over={})=>({at,exists:true,pending:false,loaded:false,busy:false,...over});
  // Genuinely blank: nothing in progress when asked. Opened again after the loading wait, twice, then failed.
  const blank=blankWatch({loading:5000,slowAfter:2000,attempts:2});
  assert.equal(blank.check(0,true,false,false),"wait");
  assert.equal(blank.slow,false);
  assert.equal(blank.check(2000,true,false,false),"wait");
  assert.equal(blank.slow,true,"Try again is offered long before anything gives up");
  assert.equal(blank.check(5000,true,false,false),"probe","asked before it is judged");
  assert.equal(blank.check(5100,true,false,false,health(4000)),"probe","an answer from before the wait began does not count");
  assert.equal(blank.check(5200,true,false,false,health(5100)),"recover");
  assert.equal(blank.check(5300,true,false,false),"wait","a new wait starts after each try");
  assert.equal(blank.check(10400,true,false,false),"probe");
  assert.equal(blank.check(10500,true,false,false,health(10450)),"recover");
  assert.equal(blank.check(10600,true,false,false),"wait");
  assert.equal(blank.check(15700,true,false,false,health(15650)),"fail","bounded: about 3 x the loading wait");
  // Slow but moving: waited for, not restarted, up to the ceiling.
  const slow=blankWatch({loading:5000,ceiling:30000,attempts:2});
  assert.equal(slow.check(0,true,false,false),"wait");
  assert.equal(slow.check(5000,true,false,false,health(4900,{busy:true})),"probe","not yet fresh");
  assert.equal(slow.check(5200,true,false,false,health(5200,{busy:true})),"wait","progress: given another period");
  assert.equal(slow.check(10200,true,false,false,health(10200,{busy:true})),"wait");
  assert.equal(slow.check(25200,true,false,false,health(25200,{busy:true})),"wait");
  assert.equal(slow.check(30200,true,false,false,health(30200,{busy:true})),"recover","progress no longer counts past the ceiling");
  const opening=blankWatch({loading:5000});
  opening.check(0,true,false,false);
  assert.equal(opening.check(5000,true,false,false,health(5000,{pending:true,exists:false})),"wait","an open still in flight is waited for");
  // Loaded but not shown: placed again, never closed, unless the main process lost it.
  const placed=blankWatch({grace:1000,places:2});
  assert.equal(placed.check(0,true,false,true),"wait");
  assert.equal(placed.check(1000,true,false,true),"probe");
  assert.equal(placed.check(1100,true,false,true,health(1100,{loaded:true})),"place");
  assert.equal(placed.check(2200,true,false,true,health(2200,{loaded:true})),"place");
  assert.equal(placed.check(3300,true,false,true,health(3300,{loaded:true})),"wait","no third placing: the page is left to its Try again");
  assert.equal(placed.check(9000,true,false,true,health(8900,{loaded:true})),"wait","and a working document is never closed");
  assert.equal(placed.check(9100,true,true,true),"ok");
  const lost=blankWatch({grace:1000});
  lost.check(0,true,false,true);
  assert.equal(lost.check(1000,true,false,true),"probe");
  assert.equal(lost.check(1100,true,false,true,health(1100,{exists:false})),"recover","a view the main process no longer has is opened again");
  // Nothing expected clears the wait but not the tries; showing clears both.
  const away=blankWatch({loading:1000,attempts:1});
  away.check(0,true,false,false);
  assert.equal(away.check(1000,true,false,false,null),"probe");
  assert.equal(away.check(1100,true,false,false,health(1100)),"recover");
  assert.equal(away.check(1200,false,false,false),"ok");
  assert.equal(away.slow,false);
  away.check(1300,true,false,false);
  assert.equal(away.check(2300,true,false,false,health(2300)),"fail");
});

/** The page's watch and the main process's view side by side on a fake clock (100 ms ticks, a probe answered 50 ms after it is asked). Each open reaches
 *  dom-ready `domReady` ms after it is made (null: never) and the page hears of it `lag` ms later (a number for every open, or a list by open number);
 *  the reports of the opens in `lost` never arrive. The log holds every open, dom-ready, report, probe, close and verdict with its time, so a failure says
 *  which of them crossed which deadline. */
function replay({ domReady, lag = 0, lost = [], span = 300000, ...rules }) {
  const watch = blankWatch(rules), log = [], live = new Set(), past = [];
  let opens = 0, view = null, loaded = false, health = null, answerAt = null, openAt = 0, shownAt = null, failedAt = null, mostLive = 0;
  const note = (at, what) => log.push(at + " " + what);
  const lagOf = n => (Array.isArray(lag) ? lag[n - 1] : lag) ?? 0;
  const open = at => {
    view = { n: ++opens, at, domReadyAt: domReady === null ? Infinity : at + domReady, reported: false };
    view.reportAt = view.domReadyAt + lagOf(view.n);
    loaded = false; health = null; answerAt = null; live.add(view.n); mostLive = Math.max(mostLive, live.size);
    note(at, "open " + view.n);
  };
  open(0);
  for (let now = 100; now <= span && shownAt === null && failedAt === null; now += 100) {
    for (const old of past) if (!old.reported && !lost.includes(old.n) && now >= old.reportAt) { old.reported = true; note(now, "report " + old.n + " ignored: the page has moved on"); }
    if (now < openAt) continue;
    if (!view.seen && now >= view.domReadyAt) { view.seen = true; note(now, "dom-ready " + view.n); }
    if (!loaded && !lost.includes(view.n) && now >= view.reportAt) { loaded = true; health = null; note(now, "report " + view.n); }
    if (answerAt !== null && now >= answerAt) {
      const main = view.domReadyAt <= now;
      health = { at: now, exists: true, pending: false, loaded: main, busy: !main && domReady !== null };
      note(now, "answer loaded=" + main + " busy=" + health.busy); answerAt = null;
    }
    const verdict = watch.check(now, true, loaded, loaded, health);
    if (verdict === "ok") { shownAt = now; note(now, "shown " + view.n); }
    else if (verdict === "probe" && answerAt === null) { answerAt = now + 50; note(now, "probe"); }
    else if (verdict === "recover" || verdict === "fail") {
      note(now, verdict + " " + view.n); live.delete(view.n); past.push(view); answerAt = null;
      if (verdict === "fail") failedAt = now;
      else { openAt = now + 300; open(openAt); }
    }
  }
  return { log, opens, shownAt, failedAt, mostLive, text: log.join("\n") };
}

test("a report that arrives late is waited for once and a lost one is not, in bounded time and never with two live views", () => {
  // Rules as shipped: 20 s loading wait, 8 s grace, two retries.
  const shipped = { domReady: 10000 };
  const early = replay({ ...shipped, lag: 3000 });
  assert.deepEqual([early.opens, early.shownAt], [1, 13000], early.text);
  // The view reaches dom-ready at 17.3 s on a loaded machine and its report is 3 s late: it lands at 20.3 s, just past the loading wait. The main process
  // already has the view loaded when the page asks, so the report is on its way and the document is not opened a second time.
  const crossing = replay({ domReady: 17300, lag: 3000 });
  assert.equal(crossing.opens, 1, "a report that crosses the deadline is not a lost one\n" + crossing.text);
  assert.ok(crossing.shownAt > 20000 && crossing.shownAt <= 20500, crossing.text);
  assert.equal(crossing.mostLive, 1);
  // A report that is more than the grace behind the deadline is taken as lost: the document is opened again (once, the first one's late report is ignored).
  const tooLate = replay({ domReady: 10000, lag: [25000, 0] });
  assert.equal(tooLate.opens, 2, tooLate.text);
  assert.match(tooLate.text, /report 1 ignored/);
  assert.equal(tooLate.mostLive, 1, "the first view is closed before the second is opened");
  assert.ok(tooLate.shownAt < 60000, tooLate.text);
  // Lost once: opened again after the loading wait and the grace, and drawn.
  const once = replay({ ...shipped, lost: [1] });
  assert.equal(once.opens, 2, once.text);
  assert.equal(once.mostLive, 1);
  assert.ok(once.shownAt < 90000, "within the 90 s the check allows\n" + once.text);
  // Never comes: three opens at most, then failed, within 3 x (loading wait + grace) and the asking.
  const never = replay({ ...shipped, lost: [1, 2, 3, 4] });
  assert.equal(never.opens, 3, never.text);
  assert.equal(never.mostLive, 1);
  assert.ok(never.failedAt !== null && never.failedAt <= 3 * (20000 + 8000) + 2000, never.text);
  // A view that never reaches dom-ready is not waited for more than before: no grace, since the main process does not have it loaded.
  const hung = replay({ domReady: null });
  assert.equal(hung.opens, 3, hung.text);
  assert.ok(hung.failedAt <= 3 * 20000 + 2000, hung.text);
  // A slow but working load is still waited for.
  const slow = replay({ domReady: 45000 });
  assert.deepEqual([slow.opens, slow.shownAt], [1, 45000], slow.text);
});

/** A manager of views over fakes: no window, no process, no clock of its own. */
function fakeViews(over = {}) {
  const made = [];
  class Contents extends EventEmitter {
    loading = true;
    setWindowOpenHandler() {}
    setWebRTCIPHandlingPolicy() {}
    loads = [];
    loadURL(url) { this.loads.push(url); return new Promise(() => {}); }
    isLoading() { return this.loading; }
    isDestroyed() { return false; }
    isFocused() { return false; }
    setZoomFactor() {}
    close() {}
    executeJavaScriptInIsolatedWorld(_world, [{ code }]) { return Promise.resolve(String(code).includes("__jarvisView") ? this.document ?? null : null); }
    document = null;
  }
  class WebContentsView { webContents = new Contents(); setBounds() {} getBounds() { return {}; } constructor() { made.push(this); } }
  class View { addChildView() {} setVisible() {} setBounds() {} getBounds() { return {}; } }
  const ses = { protocol: { handle() {} }, webRequest: { onBeforeRequest() {} }, setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, setDevicePermissionHandler() {}, setDisplayMediaRequestHandler() {}, setSpellCheckerEnabled() {}, clearStorageData: async () => {}, clearCache: async () => {} };
  const sent = [];
  const views = createArtifactViews({
    WebContentsView, View, session: { fromPartition: () => ses }, images: false,
    window: { contentView: { addChildView() {}, removeChildView() {} }, webContents: { getZoomFactor: () => 1, focus() {}, isDestroyed: () => false }, isDestroyed: () => false },
    artifacts: { has: () => true, arm() {}, serve() {} }, send: (_channel, report) => sent.push(report), ...over,
  });
  return { views, made, sent };
}
const spot = { x: 0, y: 0, width: 400, height: 300 };
const doc = "jarvis-artifact://d/1";

test("a close or a newer open overtakes an older open: no late view, no second view, no revived view, and no report from a closed one", async () => {
  const { views, made, sent } = fakeViews();
  // The page gave up through 5: an open numbered 3 (late) is refused and makes nothing.
  await views.close({ id: "a", through: 5 });
  await assert.rejects(views.open({ id: "a", url: doc, rect: spot, token: 3 }), /Superseded/);
  assert.equal(made.length, 0);
  // Two opens in flight: only the newer makes a view.
  const older = views.open({ id: "b", url: doc, rect: spot, token: 1 }), newer = views.open({ id: "b", url: doc, rect: spot, token: 2 });
  await assert.rejects(older, /Superseded/);
  await newer;
  assert.equal(views.size(), 1);
  assert.equal(made.length, 1);
  // A close for the older open leaves the newer view; the same number cannot be opened again once closed.
  await views.close({ id: "b", through: 1 });
  assert.equal(views.size(), 1);
  const contents = views.contents("b");
  contents.emit("dom-ready");
  assert.deepEqual(sent.splice(0), [{ id: "b", state: "loaded", token: 2 }], "a report names the open it is about");
  await views.close({ id: "b", through: 2 });
  assert.equal(views.size(), 0);
  await assert.rejects(views.open({ id: "b", url: doc, rect: spot, token: 2 }), /Superseded/);
  contents.emit("dom-ready");contents.emit("render-process-gone");
  assert.deepEqual(sent, [], "a closed view reports nothing, so it cannot bring a placeholder back");
  // A later open of the same placeholder is new and works.
  await views.open({ id: "b", url: doc, rect: spot, token: 3 });
  assert.equal(views.size(), 1);
});

test("opening again over a report that was late keeps what was typed and leaves one live view; the closed view reports nothing more", async () => {
  const { views, made, sent } = fakeViews();
  await views.open({ id: "n", url: doc, rect: spot, token: 1 });
  const first = views.contents("n");
  first.emit("dom-ready");
  first.document = { type: "jarvis-state", sig: "note", values: ["typed before the page heard of the load"] };
  assert.deepEqual(sent.splice(0), [{ id: "n", state: "loaded", token: 1 }]);
  // A report is not a load: a repeated dom-ready on the same view is no second report, and one view makes one load, so two reports for a document can
  // only come from two views.
  first.emit("dom-ready");
  assert.deepEqual(sent, []);
  assert.deepEqual(first.loads, [doc]);
  // The page gave up waiting for that report: it closes through 1 and opens 2 without waiting for the close, as it does.
  const closing = views.close({ id: "n", keep: true, through: 1 }), opening = views.open({ id: "n", url: doc, rect: spot, token: 2 });
  assert.deepEqual(await closing, { sig: "note", values: ["typed before the page heard of the load"] }, "what was typed comes back with the close, for the page to restore");
  await opening;
  assert.equal(views.size(), 1, "never two live views");
  assert.equal(made.length, 2);
  assert.notEqual(views.contents("n"), first);
  // A report already on its way names token 1, which the page has moved past and ignores; the closed view sends nothing further. The second one names 2.
  first.emit("dom-ready");
  assert.deepEqual(sent, []);
  views.contents("n").emit("dom-ready");
  assert.deepEqual(sent.splice(0), [{ id: "n", state: "loaded", token: 2 }]);
  assert.deepEqual(views.contents("n").loads, [doc], "the reopened document was loaded once, by its own view");
});

// The shipped prelude runs against a small stand-in for the document: the controls a test builds and the events the browser would send them.
function preludeDocument(build) {
  const script = artifactPrelude.replace(/^<script[^>]*>/, "").replace(/<\/script>$/, "");
  const listeners = {}, posted = [], timers = [], parent = { postMessage: message => posted.push(message) };
  const make = (localName, type, name, value, extra = {}) => {
    const c = { localName, type, name, value, checked: false, dispatchEvent(event) { event.target = c; for (const fn of listeners[event.type] ?? []) fn(event); return true; }, ...extra };
    return c;
  };
  const controls = build(make);
  vm.runInContext(script, vm.createContext({
    window: {}, parent, document: { querySelectorAll: () => controls },
    addEventListener: (type, fn) => { (listeners[type] ??= []).push(fn); }, setTimeout: fn => timers.push(fn),
    Event: class { constructor(type) { this.type = type; this.isTrusted = false; } },
  }));
  const sig = controls.map(c => c.localName + ":" + (c.type || "") + ":" + (c.name || c.id || "")).join("|");
  const restore = values => { for (const fn of listeners.message) fn({ source: parent, data: { type: "jarvis-restore", sig, values } }); };
  const person = (c, change) => { Object.assign(c, change); c.dispatchEvent({ type: "input", isTrusted: true }); };
  // Runs the pending report timer and returns what the document then told the page, as the page would receive it.
  const flush = () => { timers.splice(0).forEach(fn => fn()); return JSON.parse(JSON.stringify(posted.at(-1))); };
  return { controls, sig, restore, person, flush };
}

// A radio group is the browser's: the same tree, the same form owner (or none) and the same non-empty name, and choosing one radio clears the rest of its group.
// Form one (A, B, C), an independent form with the same name (D, E), no form (F, G), two unnamed radios (U, V) and one of the same name and form in another tree (H).
function radioPage() {
  const f1 = {}, f2 = {}, page = {}, shadow = {};
  return preludeDocument(make => {
    const all = [];
    const radio = (id, name, form, tree = page) => {
      const c = make("input", "radio", name, "on", { id, form, getRootNode: () => tree });
      let on = false;
      Object.defineProperty(c, "checked", { get: () => on, set: value => { on = Boolean(value); if (on) all.filter(o => o !== c && o.name && o.name === name && o.form === form && o.getRootNode() === tree).forEach(o => o.clear()); } });
      c.clear = () => { on = false; };
      all.push(c);
      return c;
    };
    return [radio("A", "size", f1), radio("B", "size", f1), radio("C", "size", f1), radio("D", "size", f2), radio("E", "size", f2), radio("F", "size", null),
      radio("G", "size", null), radio("U", "", null), radio("V", "", null), radio("H", "size", f1, shadow)];
  });
}
const radiosOn = d => d.controls.filter(c => c.checked).map(c => c.id).join("");
const radioValues = on => [..."ABCDEFGUVH"].map(id => (on.includes(id) ? "1" : "0"));

test("a late restore puts back what was kept, but never over what the person changed in the meantime", () => {
  const sig = "input:text:note|input:checkbox:ok|select:select-one:pick";
  function document_() {
    const d = preludeDocument(make => [make("input", "text", "note", ""), make("input", "checkbox", "ok", "on"), make("select", "select-one", "pick", "Morning")]);
    const [note, ok, pick] = d.controls;
    return { note, ok, pick, restore: d.restore, person: d.person, flush: d.flush, state: () => [note.value, ok.checked ? "1" : "0", pick.value] };
  }
  const kept = ["late edit", "0", "Evening"];
  const plain = document_();
  plain.restore(kept);
  assert.deepEqual(plain.state(), kept, "an untouched document gets everything back");
  const edited = document_();
  edited.person(edited.note, { value: "+typed" });
  edited.person(edited.ok, { checked: true });
  assert.deepEqual(edited.flush().edited, [0, 1], "until it has been given its saved values, a document's report names the controls the person changed");
  edited.restore(kept);
  assert.deepEqual(edited.state(), ["+typed", "1", "Evening"], "what the person typed and ticked stays; the control they left alone is restored");
  assert.deepEqual(edited.flush(), { type: "jarvis-state", sig, values: ["+typed", "1", "Evening"] }, "and what is kept next is the merged state, in full");
  const scripted = document_();
  scripted.pick.value = "Noon";
  scripted.pick.dispatchEvent({ type: "change", isTrusted: false });
  assert.deepEqual(scripted.flush().edited, [], "a change the document's own script made is not the person's");
  scripted.restore(kept);
  assert.equal(scripted.pick.value, "Evening", "and the late restore puts the saved value back");
});

test("a late restore never clears a radio the person chose, and still restores every group they left alone", () => {
  const kept = radioValues("AEFVH");
  const plain = radioPage();
  plain.restore(kept);
  assert.equal(radiosOn(plain), "AEFVH", "an untouched document gets every group back");
  const picked = radioPage();
  picked.person(picked.controls[1], { checked: true });
  assert.equal(radiosOn(picked), "B");
  assert.deepEqual(picked.flush().edited, [0, 1, 2], "the report names the whole group the person chose in, and no other");
  picked.restore(kept);
  assert.equal(radiosOn(picked), "BEFVH", "B stays and A is not put back; the other form, the radios without a form, the unnamed one and the other tree are restored as usual");
  const captured = picked.flush();
  assert.deepEqual(captured.values, radioValues("BEFVH"), "and what is kept next is B");
  assert.equal(captured.edited, undefined, "a document that has been given its saved values reports its whole state, as before");
  const reopened = radioPage();
  reopened.restore(captured.values);
  assert.equal(radiosOn(reopened), "BEFVH", "a reopened document gets B back, with the rest");
  const loose = radioPage();
  loose.person(loose.controls[6], { checked: true });
  loose.restore(kept);
  assert.equal(radiosOn(loose), "AEGVH", "a choice among the radios without a form is kept as its own group, apart from the forms");
  const alone = radioPage();
  alone.person(alone.controls[7], { checked: true });
  alone.restore(kept);
  assert.equal(radiosOn(alone), "AEFUVH", "an unnamed radio is its own group, so the other unnamed one is still restored");
  const scripted = radioPage();
  scripted.controls[1].checked = true;
  scripted.controls[1].dispatchEvent({ type: "change", isTrusted: false });
  assert.deepEqual(scripted.flush().edited, [], "a choice the document's own script made is not the person's");
  scripted.restore(kept);
  assert.equal(radiosOn(scripted), "AEFVH", "and the late restore puts the saved one back");
});

test("a document that was never given its saved values cannot replace them with its own defaults", () => {
  const states = createFrameStates(), key = stateKey("inline_1", "doc", 1);
  const keep = report => states.remember("me", key, validSnapshot(report));
  const now = () => states.recall("me", key)?.values;
  const sig = "input:text:a|input:text:b|input:text:c";
  keep({ type: "jarvis-state", sig, values: ["a", "b", "c"] });
  keep({ type: "jarvis-state", sig, values: ["0", "B", "0"], edited: [1] });
  assert.deepEqual(now(), ["a", "B", "c"], "the edited control is taken; the ones left alone keep what was kept");
  keep({ type: "jarvis-state", sig, values: ["0", "0", "0"], edited: [] });
  assert.deepEqual(now(), ["a", "B", "c"], "a report that names nothing replaces nothing");
  keep({ type: "jarvis-state", sig, values: ["x", "y", "z"] });
  assert.deepEqual(now(), ["x", "y", "z"], "a report of the whole state replaces it");
  keep({ type: "jarvis-state", sig: "input:text:other", values: ["0"], edited: [0] });
  assert.deepEqual(now(), ["0"], "a changed document has nothing to merge with");
  states.remember("me", stateKey("inline_1", "doc", 2), validSnapshot({ type: "jarvis-state", sig, values: ["0", "B", "0"], edited: [1] }));
  assert.deepEqual(states.recall("me", stateKey("inline_1", "doc", 2))?.values, ["0", "B", "0"], "with nothing kept before, the report stands as it is");
  assert.equal(states.recall("me", stateKey("inline_1", "doc", 2))?.edited, undefined, "only values are kept");
  const wide = "input:text:a|input:text:b|input:text:c|input:text:d|input:text:e|input:text:f", big = "a".repeat(20000);
  keep({ type: "jarvis-state", sig: wide, values: [big, big, big, big, "", ""] });
  keep({ type: "jarvis-state", sig: wide, values: ["", "", "", "", big, big], edited: [4, 5] });
  assert.equal(now(), undefined, "a merge past the size limit keeps nothing");
  for (const edited of ["0", [1], [-1], [0.5], ["0"], [0, 0, 0, 0]]) assert.equal(validSnapshot({ type: "jarvis-state", sig, values: ["a"], edited }), null, "a malformed edited list is refused");

  // The whole path: the document that lost its report is edited, closed, and reopened.
  const chain = (steps) => {
    const kept = createFrameStates(), keyed = stateKey("inline_1", "doc", 3), d1 = radioPage();
    kept.remember("me", keyed, { sig: d1.sig, values: radioValues("AEFVH") });
    const d2 = radioPage();
    steps(d2, kept.recall("me", keyed));
    kept.remember("me", keyed, validSnapshot(d2.flush()));
    const d3 = radioPage();
    d3.restore(kept.recall("me", keyed).values);
    return radiosOn(d3);
  };
  assert.equal(chain((d, saved) => d.person(d.controls[1], { checked: true })), "BEFVH", "saved A, B chosen before any restore: B and every earlier choice survive a reopen");
  assert.equal(chain((d, saved) => { d.restore(saved.values); d.person(d.controls[1], { checked: true }); }), "BEFVH", "restore first, then B");
  assert.equal(chain((d, saved) => { d.person(d.controls[1], { checked: true }); d.restore(saved.values); }), "BEFVH", "B, then the held restore arrives");
});

test("the hidden check's ledger counts loads apart from reports, so a second report is not taken for a second load", async () => {
  let tick = 0;
  const ledger = createLedger({ now: () => ++tick, clock: 0 });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const contentsOf = (id) => Object.assign(new EventEmitter(), { id, getOSProcessId: () => 900 + id, executeJavaScript: async () => id / 100, isDestroyed: () => false });
  const frame = { processId: 7, routingId: 2, frameTreeNodeId: 3 };
  const navigate = (contents, url = doc, over = {}) => contents.emit("did-start-navigation", { url, isMainFrame: true, isSameDocument: false, frame, ...over });
  // One view: one navigation, one dom-ready; a hash change, a sub-frame and a page that is not a stored document are not loads.
  const one = contentsOf(11);
  ledger.adopt(one);
  ledger.opened({ id: "d8", url: doc, token: 1 });
  navigate(one);
  navigate(one, doc + "#x", { isSameDocument: true });
  navigate(one, doc, { isMainFrame: false });
  navigate(one, "about:blank");
  one.emit("did-navigate");
  one.emit("dom-ready");
  one.emit("did-finish-load");
  await settle();
  // The phases of the load come in order on the one clock, and say which process the view was in; what the processes and the loop were doing over the
  // same stretch is read from the samples that fall inside it.
  const [page] = ledger.marks.pages, [ask] = ledger.marks.asked;
  assert.ok(ask.at <= page.t.start && page.t.start < page.t.commit && page.t.commit < page.t.dom && page.t.dom < page.t.finish, JSON.stringify(page.t));
  assert.deepEqual([page.pidStart, page.pidCommit, page.pid], [911, 911, 911]);
  // The same phases as one row of the timing line, each in ms after the open request that asked for the document.
  assert.deepEqual(ledger.spans().map(s => [s.doc, s.at, s.start, s.commit, s.dom, s.finish, s.report]), [["d8", ask.at, page.t.start - ask.at, page.t.commit - ask.at, page.t.dom - ask.at, page.t.finish - ask.at, null]]);
  const why = ledger.why("d8", 0, { samples: [{ at: ask.at, cpu: 40, browser: 10, gpu: 5, tabs: 2 }, { at: page.t.dom + 50, cpu: 99, tabs: 9 }], lag: [{ at: ask.at, drift: 700 }, { at: page.t.dom + 50, drift: 9000 }] });
  assert.deepEqual([why.waited, why.domReady, why.phases.dom, why.processes, why.loop], [page.t.dom - ask.at, true, page.t.dom - ask.at, { samples: 1, cpu: 40, browser: 10, gpu: 5, tabs: 2 }, { late: 1, worst: 700 }], "only the stretch up to dom-ready is looked at");
  assert.equal(ledger.why("none"), null);
  // The same view reports twice (a repeat on one load, as a late and a retried report would be): two reports, still one load.
  const held = ledger.reported({ id: "d8", token: 1 }, one, "held");
  ledger.reported({ id: "d8", token: 1 }, one, "sent");
  held.deliveredAt = held.at + 40;
  assert.deepEqual(ledger.spans().map(s => [s.report, s.delivered]), [[Math.round(held.at - ask.at), Math.round(held.at + 40 - ask.at)]], "the first report of the view and when it was released");
  assert.deepEqual(ledger.tally("d8"), { asked: 1, closed: 0, pages: 1, loads: 1, domReady: 1, reports: 2, alive: 1, boots: 1, cause: "one load, reported more than once" });
  assert.equal(ledger.marks.pages[0].frame, "7/2/3");
  assert.equal(ledger.marks.pages[0].pid, 911);
  // The page gives up on it, keeps what was typed and opens again: a second WebContents, a second navigation, a second report, and one view still alive.
  ledger.forget();
  assert.deepEqual(ledger.spans().map(s => s.doc), ["d8"], "a load stays in the timing line after the count is cleared");
  ledger.opened({ id: "d8", url: doc, token: 1 });
  const first = contentsOf(12);
  ledger.adopt(first);
  navigate(first);
  first.emit("dom-ready");
  await settle();
  ledger.reported({ id: "d8", token: 1 }, first, "sent");
  ledger.closed({ id: "d8", keep: true, through: 1 });
  ledger.opened({ id: "d8", url: doc, token: 2 });
  const second = contentsOf(13);
  ledger.adopt(second);
  navigate(second);
  second.emit("dom-ready");
  await settle();
  ledger.reported({ id: "d8", token: 2 }, second, "sent");
  first.isDestroyed = () => true;
  assert.deepEqual(ledger.tally("d8"), { asked: 2, closed: 1, pages: 2, loads: 2, domReady: 2, reports: 2, alive: 1, boots: 2, cause: "a second load was requested" });
  // A view that was there before the count was cleared and navigates again is counted afresh, not lost from the count.
  ledger.forget();
  navigate(second);
  assert.equal(ledger.tally("d8").loads, 1);
  // A second navigation of one WebContents is a second load too, whatever the reports say.
  ledger.forget();
  ledger.opened({ id: "d7", url: doc, token: 1 });
  const reloaded = contentsOf(14);
  ledger.adopt(reloaded);
  navigate(reloaded);
  navigate(reloaded);
  assert.deepEqual([ledger.tally("d7").pages, ledger.tally("d7").loads, ledger.tally("d7").cause], [1, 2, "a second load was requested"]);
  // A navigation to a document nobody asked for is seen but takes the id of the report that comes from its view.
  const stray = contentsOf(15);
  ledger.adopt(stray);
  navigate(stray, "jarvis-artifact://d/2");
  ledger.reported({ id: "d9", token: 1 }, stray, "sent");
  assert.deepEqual([ledger.tally("d9").loads, ledger.tally("d9").reports], [1, 1]);
  assert.equal(ledger.tally("none").cause, "no load seen");
  // A lean ledger only stamps: the phases are the same and nothing is read from the document.
  const lean = createLedger({ now: () => ++tick, clock: 0, readBoot: false });
  let reads = 0;
  const quiet = Object.assign(contentsOf(16), { executeJavaScript: async () => { reads++; } });
  lean.adopt(quiet);
  lean.opened({ id: "d6", url: doc, token: 1 });
  navigate(quiet);
  quiet.emit("did-navigate");
  quiet.emit("dom-ready");
  quiet.emit("did-finish-load");
  await settle();
  assert.deepEqual([reads, lean.marks.pages[0].boot, lean.spans()[0].dom != null, lean.spans()[0].finish != null], [0, null, true, true]);
});

test("a view's status tells a slow load from a stuck one, a working view from a lost one, without touching the document", async t => {
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const { views } = fakeViews({ waits: { quiet: 100 } });
  assert.deepEqual(views.status({ id: "x" }), { exists: false, pending: false, loaded: false, busy: false, quiet: 0 });
  const opening = views.open({ id: "x", url: doc, rect: spot, token: 1 });
  assert.deepEqual(views.status({ id: "x" }), { exists: false, pending: true, loaded: false, busy: true, quiet: 0 }, "an open in flight is not a lost view");
  await opening;
  const contents = views.contents("x");
  assert.equal(views.status({ id: "x" }).busy, true, "loading");
  contents.loading = false;
  now += 50;
  assert.equal(views.status({ id: "x" }).busy, true, "quiet for less than the limit");
  now += 100;
  assert.deepEqual(views.status({ id: "x" }), { exists: true, pending: false, loaded: false, busy: false, quiet: 150 }, "no progress for long: stuck");
  contents.emit("did-navigate");
  assert.equal(views.status({ id: "x" }).busy, true, "a sign of progress makes it slow, not stuck");
  contents.emit("dom-ready");
  assert.deepEqual(views.status({ id: "x" }), { exists: true, pending: false, loaded: true, busy: false, quiet: 0 });
  await views.close({ id: "x" });
  assert.equal(views.status({ id: "x" }).exists, false);
});

test("something of the page over a document cuts it instead of covering it",()=>{
  const part={x:0,y:0,width:400,height:400};
  assert.deepEqual(clearRegion(part,()=>true),part);
  // A floating bar over the middle of the bottom edge, as the composer is.
  const bar=(x,y)=>!(y>=300&&x>=100&&x<=300);
  const cut=clearRegion(part,bar);
  assert.equal(cut.y,0);assert.ok(cut.height<=300&&cut.height>=284,"cut at the bar: "+cut.height);
  assert.equal(clearRegion(part,()=>false),null);
  // A band across the top, as a notice is: the document starts below it.
  const notice=clearRegion(part,(x,y)=>y>=60);
  assert.ok(notice.y>=60&&notice.y<=68&&notice.y+notice.height===400);
  assert.equal(clearRegion(part,(x,y)=>y<20),null,"too little left shows nothing");
  // A toast in a corner, with a margin, touches neither the middle column nor the edges: it still cuts the document.
  const toast=(x,y)=>!(y>=8&&y<=54&&x>=230&&x<=390);
  const below=clearRegion(part,toast);
  assert.ok(below&&below.y>=48&&below.y<=60&&below.y+below.height===400,"starts below the toast: "+JSON.stringify(below));
});
test("the last picture of a document is kept for one account at a time and in a bounded number",()=>{
  const pictures=createSnapshots(2);
  pictures.set("a","1","x");pictures.set("a","2","y");pictures.set("a","3","z");
  assert.equal(pictures.get("a","1"),null);assert.equal(pictures.get("a","3"),"z");
  assert.equal(pictures.get("b","3"),null,"another account never sees it");
  pictures.set("b","3","w");assert.equal(pictures.get("a","3"),null);
});
test("generated documents load nothing outside the app and are never granted a device",()=>{
  const artifacts={has:url=>url==="jarvis-artifact://view/1"};
  assert.equal(allowsRequest("jarvis-artifact://view/1",{artifacts}),true);
  assert.equal(allowsRequest("jarvis-artifact://view/2",{artifacts}),false);
  for(const url of ["https://example.test/a","http://127.0.0.1:5178/","wss://example.test/","data:text/html,x"])assert.equal(allowsRequest(url,{artifacts}),false);
  assert.equal(allowsRequest("http://127.0.0.1:5178/",{artifacts,development:true}),true);
  const owner={},frame={};
  const guards=permissionGuards({isOwnerContents:c=>c===owner,ownerUrl:()=>"file:///app",canShare:()=>true,canUseCamera:()=>true,canUseMicrophone:()=>true});
  const ask=(contents,permission,details)=>{let result;guards.request(contents,permission,r=>{result=r;},details);return result;};
  assert.equal(ask(owner,"media",{isMainFrame:true,requestingUrl:"file:///app",mediaTypes:["audio"]}),true);
  for(const permission of ["media","display-capture","geolocation","notifications"])
    assert.equal(ask(frame,permission,{isMainFrame:false,requestingUrl:"jarvis-artifact://view/1",mediaTypes:["video"]}),false,permission);
  assert.equal(ask(owner,"media",{isMainFrame:false,requestingUrl:"jarvis-artifact://view/1",mediaTypes:["audio"]}),false,"a frame inside the owner page");
});

test("Factory accepts real SQL project IDs and rejects invalid or overflowing identifiers",()=>{
  assert.equal(workspaceRequest("factoryBoard",{project:"42"}).path,"/factory/board?project=42");
  assert.equal(workspaceRequest("factoryOverview",{project:"42"}).path,"/factory/overview?project=42&include=tests");
  for(const id of ["0","11/notes","9223372036854775808","1d"]){
    assert.throws(()=>workspaceRequest("factoryTask",{id}));
    assert.throws(()=>workspaceRequest("factoryOverview",{project:id}));
  }
});
test("removed Windows pages expose no catalog or inbox actions",()=>{
  for (const op of ["savedWorkspaces","openWorkspace","renameWorkspace","deleteWorkspace","pinWorkspace","proactiveItems","proactiveFeedback"]) {
    assert.throws(()=>workspaceRequest(op,{}));
  }
});
test("rendered artifacts have an isolated origin, bounded lifetimes and a script sandbox",async()=>{
  const store=createArtifactStore();
  assert.throws(()=>store.html("<p>Early</p>"),/protected/);
  store.arm();
  const doc=store.html("<p>Test artifact</p>");
  assert.ok(store.has(doc));
  const result=store.serve(new Request(doc));
  assert.equal(result.status,200);assert.ok((await result.text()).endsWith("<p>Test artifact</p>"),"the document body is untouched; only the prelude comes before it");
  assert.match(result.headers.get("content-security-policy"),/sandbox allow-scripts;/);
  assert.match(result.headers.get("content-security-policy"),/connect-src 'none'/);
  assert.doesNotMatch(result.headers.get("content-security-policy"),/allow-same-origin/);
  store.release(doc);assert.equal(store.serve(new Request(doc)).status,404);
});
test("only a delivered, unexpired command may receive a receipt on its originating connection",async()=>{
  const events=new EventEmitter(),calls=[],lease=crypto.randomUUID(),sessionId=crypto.randomUUID(),id=crypto.randomUUID();
  let stream;
  const body=new ReadableStream({start(c){stream=c;}});
  const api=workspaceFeed(async(method,path,payload,_headers,_accepted,_stream,signal)=>{
    if(!path.startsWith("/ui-navigation"))calls.push({path,payload});
    if(path==="/now/events"){signal.addEventListener("abort",()=>stream.close(),{once:true});return new Response(body);}
    return new Response(null,{status:204});
  },event=>events.emit(event.type,event));
  const write=(name,data)=>stream.enqueue(new TextEncoder().encode("event: "+name+"\ndata: "+JSON.stringify(data)+"\n\n"));
  try{
    const ready=once(events,"ready");api.start(lease);write("workspace-ready",{sessionId});await ready;
    const cmd={operation:"navigate",page:"home",commandId:id};
    const delivered=once(events,"command");write("workspace-command",{command:cmd,expiresAt:Date.now()+10000});
    assert.deepEqual((await delivered)[0].command,cmd);
    assert.equal(calls.length,1);
    await api.ack(lease,"unknown",true);
    assert.equal(calls.length,1);
    await api.publish(lease,{device:{kind:"desktop",label:"Jarvis Windows"},windows:[],contextPanelOpen:false});
    assert.equal(calls.at(-1).payload.sessionId,sessionId);
    await api.ack(lease,id,true);await api.ack(lease,id,true);
    assert.equal(calls.filter(c=>c.path.endsWith("/ack")).length,1);
    assert.deepEqual(calls.at(-1).payload,{applied:true,sessionId});
    api.stop();await assert.rejects(api.ack(lease,id,true));
  }finally{api.stop();}
});

import { isWorkspaceSnapshot } from "@jarvis/contracts";
import { backItems, createWorkspaceControl, railItems, recordEdit, renameEdit, sideChatControlLabel, statusItems, workspacePage } from "../src/control/workspace-control.mjs";

const counter = () => { let n = 0; return () => "id" + ++n; };
const token = /^[A-Za-z0-9_-]{1,64}$/;
/** A page whose state changes only when it next draws, as React does after a handler runs. */
function tasksPage(control) {
  const page = { scope: "All", selected: null, runs: 0, next: null, rows: ["a", "b", "c"] };
  page.draw = () => {
    if (page.next) { Object.assign(page, page.next); page.next = null; }
    control.publish("tasks", [
      ...["All", "Work"].map(value => ({ key: "scope:" + value, label: "Task scope · " + value, action: "select", run: () => { page.runs++; page.next = { scope: value }; }, check: s => s.parts.tasks?.scope === value })),
      ...page.rows.filter(id => page.scope === "All" || id !== "b").map(id => ({ key: "task:" + id, label: "Today · " + id, action: "open", run: () => { page.runs++; page.next = { selected: id }; }, check: s => s.surface === "tasks" && s.parts.tasks?.selected === id })),
    ], { scope: page.scope, selected: page.selected });
  };
  page.draw();
  return page;
}
const refOf = (control, label) => [...control.context().targets, ...control.context().recent].find(entry => entry.label === label)?.ref;

test("the control context lists what is on screen in order, within the contract bounds, with refs for one revision", () => {
  const control = createWorkspaceControl({ id: counter() });
  control.setAccount("owner@example.test"); control.setSurface("tasks");
  const item = (key, label, action = "open") => ({ key, label, action, run() {}, check: () => true });
  control.publish("tasks", Array.from({ length: 45 }, (_, i) => item("task:" + i, i === 0 ? "Line\u0000one\n" + "x".repeat(300) : i === 1 ? " \t " : "Task " + i)));
  control.publish("recent", [item("task:3", "Last edited · Task 3", "resume"), ...Array.from({ length: 11 }, (_, i) => item("note:" + i, "Edited · Note " + i, "resume"))]);
  const { revision, surface, targets, recent } = control.context();
  assert.ok(token.test(revision)); assert.equal(surface, "tasks");
  assert.equal(targets.length, 40); assert.equal(recent.length, 10);
  assert.deepEqual(targets.slice(2, 5).map(entry => entry.label), ["Task 2", "Task 3", "Task 4"]);
  for (const entry of [...targets, ...recent]) {
    assert.deepEqual(Object.keys(entry), ["ref", "label", "actions"]);
    assert.ok(token.test(entry.ref));
    assert.ok(entry.label.length >= 1 && entry.label.length <= 120 && entry.label.trim() && !/[\u0000-\u001f\u007f-\u009f]/.test(entry.label));
  }
  assert.equal(targets[1].label, "Untitled");
  for (const list of [targets, recent]) assert.equal(new Set(list.map(entry => entry.ref)).size, list.length);
  // The same item keeps one ref across both lists; different items never share one.
  assert.equal(recent[0].ref, targets[3].ref);
  assert.equal(recent.filter(entry => targets.some(other => other.ref === entry.ref)).length, 1);
  control.publish("tasks", Array.from({ length: 45 }, (_, i) => item("task:" + i, i === 0 ? "Line\u0000one\n" + "x".repeat(300) : i === 1 ? " \t " : "Task " + i)));
  assert.equal(control.context().revision, revision, "an unchanged screen keeps its revision");
  control.publish("tasks", [item("task:9", "Task 9")]);
  assert.notEqual(control.context().revision, revision);
  assert.ok(!control.context().targets.some(entry => targets.some(old => old.ref === entry.ref)), "refs are new with each revision");
});

test("a control command acts once through the page's handler and succeeds only on the state the page then draws", async () => {
  const control = createWorkspaceControl({ id: counter() });
  control.setAccount("owner@example.test"); control.setSurface("tasks");
  const page = tasksPage(control);
  const clock = { valid: () => true, wait: async () => page.draw() };
  // "Open the second one": the second row as drawn.
  const second = control.context().targets.filter(entry => entry.actions.includes("open"))[1];
  assert.equal(second.label, "Today · b");
  assert.equal(await control.execute({ operation: "control", revision: control.context().revision, ref: second.ref, action: "open" }, clock), "");
  assert.equal(page.selected, "b"); assert.equal(page.runs, 1);
  // "Switch to Work" goes through the scope control; the row it hides drops out with the revision.
  const before = control.context().revision;
  assert.equal(await control.execute({ revision: before, ref: refOf(control, "Task scope · Work"), action: "select" }, clock), "");
  assert.equal(page.scope, "Work"); assert.equal(page.runs, 2);
  assert.deepEqual(control.context().targets.map(entry => entry.label).slice(2), ["Today · a", "Today · c"]);
  // A command chosen from the older screen, an unknown ref or an action the item lacks does nothing.
  assert.match(await control.execute({ revision: before, ref: second.ref, action: "open" }, clock), /screen changed/);
  const now = control.context();
  assert.match(await control.execute({ revision: now.revision, ref: "missing", action: "open" }, clock), /no longer on screen/);
  assert.match(await control.execute({ revision: now.revision, ref: now.targets[2].ref, action: "resume" }, clock), /not available/);
  assert.match(await control.execute({ revision: now.revision, ref: now.targets[2].ref, action: "close" }, clock), /incomplete/);
  assert.equal(page.runs, 2);
  // A handler whose result is never drawn is not repeated and is not reported as done.
  let waits = 0;
  const stuck = { valid: () => waits < 3, wait: async () => { waits++; } };
  assert.match(await control.execute({ revision: now.revision, ref: now.targets[3].ref, action: "open" }, stuck), /not seen/);
  assert.equal(page.runs, 3); assert.equal(page.selected, "b");
});

test("the desktop rail offers Search, full Chat, Tasks and Proactive after the page's own items, and only the drawn page confirms it", async () => {
  const control = createWorkspaceControl({ id: counter() });
  control.setAccount("owner@example.test"); control.setSurface("notes");
  let surface = "notes", drawn = "";
  const opened = [];
  const rail = () => control.publish("rail", railItems(surface, id => { opened.push(id); surface = id; }));
  rail();
  control.publish("notes", Array.from({ length: 45 }, (_, i) => ({ key: "note:" + i, label: "Note " + i, action: "open", run() {}, check: () => true })));
  const old = control.context();
  assert.equal(old.targets.length, 40);
  assert.deepEqual(old.targets.slice(0, 36).map(entry => entry.label), Array.from({ length: 36 }, (_, i) => "Note " + i), "the page's own items keep their order and ordinals");
  assert.deepEqual(old.targets.slice(36).map(({ label, actions }) => [label, actions]), [
    ["Go to Search page in Jarvis", ["select"]],
    ["Go to full Chat page in Jarvis", ["select"]],
    ["Go to Tasks page in Jarvis", ["select"]],
    ["Go to Proactive page in Jarvis", ["select"]],
  ]);
  // Done only once the Tasks page has drawn, not when the page name alone has changed.
  const draws = [() => { control.setSurface(surface); rail(); }, () => { drawn = "tasks"; tasksPage(control); }];
  assert.equal(await control.execute({ revision: old.revision, ref: old.targets[38].ref, action: "select" },
    { valid: () => true, wait: async () => draws.shift()?.() }), "");
  assert.ok(drawn === "tasks" && draws.length === 0); assert.deepEqual(opened, ["tasks"]);
  // On Tasks the scope choices still come first; the rail offers the other destinations after the rows.
  const onTasks = control.context();
  assert.deepEqual(onTasks.targets.map(entry => entry.label), [
    "Task scope · All", "Task scope · Work", "Today · a", "Today · b", "Today · c",
    "Go to Search page in Jarvis", "Go to full Chat page in Jarvis", "Go to Proactive page in Jarvis",
  ]);
  assert.match(await control.execute({ revision: old.revision, ref: old.targets[39].ref, action: "select" }, { valid: () => true, wait: async () => {} }), /screen changed/);
  assert.deepEqual(opened, ["tasks"], "a stale command never runs the handler");
  // Proactive is confirmed by its own part, which a signed-out page never draws.
  let waits = 0;
  control.remove("tasks");
  const proactive = control.context().targets.at(-1);
  assert.match(await control.execute({ revision: control.context().revision, ref: proactive.ref, action: "select" },
    { valid: () => waits < 3, wait: async () => { waits++; control.setSurface(surface); rail(); } }), /not seen/);
  assert.deepEqual(opened, ["tasks", "proactive"]);
  surface = "tasks"; control.setSurface("tasks"); rail();
  const again = control.context().targets.at(-1);
  assert.equal(await control.execute({ revision: control.context().revision, ref: again.ref, action: "select" },
    { valid: () => true, wait: async () => { control.setSurface(surface); rail(); control.publish("proactive", [], null); } }), "");
  assert.equal(control.context().surface, "proactive");
  assert.deepEqual(control.context().targets.map(entry => entry.label), [
    "Go to Search page in Jarvis", "Go to full Chat page in Jarvis", "Go to Tasks page in Jarvis",
  ]);
  // The widget never offers the rail, even while the desktop rail is still mounted.
  assert.deepEqual(railItems("widget", () => {}), []);
  surface = "home"; control.setSurface("widget"); rail();
  assert.deepEqual(control.context().targets, []);
  assert.equal(opened.length, 3);
});

test("the title bar's Back is a choice naming the page before, done once that page has drawn and refused mid-edit", async () => {
  const control = createWorkspaceControl({ id: counter() });
  control.setAccount("owner@example.test"); control.setSurface("calendar");
  control.publish("rail", railItems("calendar", () => {}));
  const rail = control.context().targets.map(entry => entry.label);
  control.publish("back", backItems(undefined, undefined, () => {}));
  assert.deepEqual(control.context().targets.map(entry => entry.label), rail, "nothing to go back to on the first page");
  assert.equal(backItems("chat", "Chat", () => {})[0].label, "Back to full Chat page in Jarvis");
  let went = 0;
  control.publish("back", backItems("tasks", "Tasks", () => { went++; }));
  const now = control.context(), back = now.targets.at(-1);
  assert.deepEqual(now.targets.map(entry => entry.label), [...rail, "Back to Tasks page in Jarvis"], "the other choices keep their places");
  const command = { revision: now.revision, ref: back.ref, action: "select" };
  assert.match(await control.execute(command, { valid: () => true, wait: async () => {}, dirty: () => true }), /Finish the current edit/);
  assert.equal(went, 0);
  const draws = [() => control.setSurface("tasks"), () => tasksPage(control)];
  assert.equal(await control.execute(command, { valid: () => true, wait: async () => draws.shift()() }), "");
  assert.equal(went, 1); assert.equal(draws.length, 0);
});

test("full Chat and Search rail actions confirm actual destinations, active call from Home with beside open, and knowledge alias", async () => {
  const control = createWorkspaceControl({ id: counter() });
  control.setAccount("owner@example.test"); control.setSurface("home");
  let surface = "home", beside = true, voice = true;
  const opened = [];
  const rail = () => control.publish("rail", railItems(surface, id => { opened.push(id); surface = id; }));
  rail();
  // Active call from Home with Chat beside open: surface change or beside-only state must not fake success.
  const onHome = control.context();
  const chatRef = refOf(control, "Go to full Chat page in Jarvis");
  assert.ok(chatRef);
  let waits = 0;
  assert.match(await control.execute({ revision: onHome.revision, ref: chatRef, action: "select" }, {
    valid: () => waits < 3,
    wait: async () => { waits++; control.setSurface(surface); rail(); if (waits === 2) control.publish("chat", [], { beside: true }); },
  }), /not seen/);
  assert.deepEqual(opened, ["chat"]);
  // Once full Chat draws with beside closed, the command confirms and keeps the active call.
  control.remove("chat"); surface = "home"; control.setSurface("home"); rail();
  const fromHome = control.context();
  const draws = [
    () => { control.setSurface(surface); rail(); },
    () => { beside = false; control.publish("chat", [], { beside: false }); },
  ];
  assert.equal(await control.execute({ revision: fromHome.revision, ref: refOf(control, "Go to full Chat page in Jarvis"), action: "select" },
    { valid: () => true, wait: async () => draws.shift()?.() }), "");
  assert.equal(draws.length, 0); assert.equal(beside, false); assert.equal(voice, true);
  assert.equal(control.context().surface, "chat");
  assert.deepEqual(control.context().targets.map(entry => entry.label), [
    "Go to Search page in Jarvis", "Go to Tasks page in Jarvis", "Go to Proactive page in Jarvis",
  ]);
  // Search requires its drawn part (e.g. after Suspense / signed-in guard), and accepts the knowledge alias.
  let searchWaits = 0;
  const searchRef = refOf(control, "Go to Search page in Jarvis");
  assert.match(await control.execute({ revision: control.context().revision, ref: searchRef, action: "select" }, {
    valid: () => searchWaits < 2,
    wait: async () => { searchWaits++; control.setSurface(surface); rail(); },
  }), /not seen/);
  surface = "chat"; control.setSurface("chat"); rail();
  assert.equal(await control.execute({ revision: control.context().revision, ref: refOf(control, "Go to Search page in Jarvis"), action: "select" }, {
    valid: () => true,
    wait: async () => { surface = "knowledge"; control.setSurface("knowledge"); control.publish("search", [], null); },
  }), "");
  // On the knowledge alias, lists() excludes Search even before the rail re-publishes, and railItems() excludes it too.
  assert.deepEqual(control.context().targets.map(entry => entry.label), [
    "Go to Tasks page in Jarvis", "Go to Proactive page in Jarvis",
  ]);
  rail();
  assert.deepEqual(control.context().targets.map(entry => entry.label), [
    "Go to full Chat page in Jarvis", "Go to Tasks page in Jarvis", "Go to Proactive page in Jarvis",
  ]);
  assert.deepEqual(railItems("knowledge", () => {}).map(item => item.label), [
    "Go to full Chat page in Jarvis", "Go to Tasks page in Jarvis", "Go to Proactive page in Jarvis",
  ]);
});

test("Service status switches between all services and those needing attention through its own toggle", async () => {
  const control = createWorkspaceControl({ id: counter() });
  control.setAccount("owner@example.test"); control.setSurface("status");
  const page = { issues: false, next: null, runs: 0 };
  const draw = () => {
    if (page.next !== null) { page.issues = page.next; page.next = null; }
    control.publish("status", statusItems(page.issues, value => { page.runs++; page.next = value; }), { issues: page.issues });
    control.publish("rail", railItems("status", () => {}));
  };
  draw();
  const before = control.context();
  assert.deepEqual(before.targets.map(entry => entry.label), [
    "Service status · All services (shown)", "Service status · Needs attention",
    "Go to Search page in Jarvis", "Go to full Chat page in Jarvis", "Go to Tasks page in Jarvis", "Go to Proactive page in Jarvis",
  ]);
  // "Show only what needs attention": done once the page has drawn that choice, not when the handler ran.
  let drawsBefore = 0;
  assert.equal(await control.execute({ revision: before.revision, ref: before.targets[1].ref, action: "select" }, { valid: () => true, wait: async () => { drawsBefore++; draw(); } }), "");
  assert.equal(page.issues, true); assert.equal(page.runs, 1); assert.ok(drawsBefore >= 1);
  assert.equal(control.context().targets[1].label, "Service status · Needs attention (shown)");
  assert.match(await control.execute({ revision: before.revision, ref: before.targets[0].ref, action: "select" }, { valid: () => true, wait: async () => draw() }), /screen changed/);
  assert.equal(page.runs, 1);
  const now = control.context();
  assert.equal(await control.execute({ revision: now.revision, ref: now.targets[0].ref, action: "select" }, { valid: () => true, wait: async () => draw() }), "");
  assert.equal(page.issues, false); assert.equal(page.runs, 2);
});

test("every desktop page sends a snapshot the shared contract accepts, Proactive without a page name", () => {
  const control = createWorkspaceControl({ id: counter() });
  control.setAccount("owner@example.test");
  const expected = { home: "home", search: "knowledge", knowledge: "knowledge", chat: "home", notes: "notes", tasks: "notes", calendar: "daily", proactive: undefined,
    factory: "factory", health: "health", usage: "usage", status: "status", settings: "settings", appearance: "settings", widget: "home" };
  for (const [surface, page] of Object.entries(expected)) {
    assert.equal(workspacePage(surface), page, surface);
    control.setSurface(surface); control.publish("rail", surface === "widget" ? [] : railItems(surface, () => {}));
    const snapshot = { device: { kind: "desktop", label: "Jarvis Windows" }, windows: [], contextPanelOpen: false, ...(page ? { view: { page } } : {}), controlContext: control.context() };
    assert.ok(isWorkspaceSnapshot(snapshot), surface);
  }
  // The name the page used to send made the contract refuse the whole snapshot, control context and all.
  assert.equal(isWorkspaceSnapshot({ device: { kind: "desktop" }, windows: [], contextPanelOpen: false, view: { page: "proactive" } }), false);
});

test("recent edits belong to one account, and a new account sees none of the old screen", async () => {
  let recent = recordEdit({ account: null, ids: [] }, "a@example.test", "Work/one.md");
  recent = recordEdit(recent, "a@example.test", "two.md");
  recent = recordEdit(recent, "a@example.test", "Work/one.md");
  assert.deepEqual(recent.ids, ["Work/one.md", "two.md"]);
  assert.deepEqual(renameEdit(recent, "two.md", "Personal/two.md").ids, ["Work/one.md", "Personal/two.md"]);
  assert.deepEqual(recordEdit(recent, "b@example.test", "three.md"), { account: "b@example.test", ids: ["three.md"] });
  assert.deepEqual(recordEdit(recent, null, "three.md"), { account: null, ids: [] });

  const control = createWorkspaceControl({ id: counter() });
  control.setAccount("a@example.test"); control.setSurface("home");
  let selected = null, surface = "home";
  control.publish("recent", [{ key: "note:Work/one.md", label: "Last edited, unsaved · One", action: "resume",
    run: () => { surface = "notes"; selected = "Work/one.md"; }, check: s => s.surface === "notes" && s.parts.notes?.selected === "Work/one.md" }]);
  const old = control.context();
  // "Go back to the note I was editing" from another page: done only once Notes shows that note.
  const draw = async () => { control.setSurface(surface); control.publish("notes", [], { selected }); };
  assert.equal(await control.execute({ revision: old.revision, ref: old.recent[0].ref, action: "resume" }, { valid: () => true, wait: draw }), "");
  assert.equal(control.context().surface, "notes");
  control.setAccount("b@example.test");
  assert.deepEqual([control.context().targets, control.context().recent], [[], []]);
  assert.match(await control.execute({ revision: old.revision, ref: old.recent[0].ref, action: "resume" }, { valid: () => true, wait: draw }), /screen changed/);
});

test("the control context reaches the server only through the shared snapshot validator", async () => {
  const calls = [], lease = crypto.randomUUID(), sessionId = crypto.randomUUID(), events = new EventEmitter();
  let stream;
  const body = new ReadableStream({ start(c) { stream = c; } });
  const api = workspaceFeed(async (method, path, payload, _h, _a, _s, signal) => {
    calls.push({ path, payload });
    if (path === "/now/events") { signal.addEventListener("abort", () => stream.close(), { once: true }); return new Response(body); }
    return new Response(null, { status: 204 });
  }, event => events.emit(event.type, event));
  try {
    const ready = once(events, "ready"); api.start(lease);
    stream.enqueue(new TextEncoder().encode("event: workspace-ready\ndata: " + JSON.stringify({ sessionId }) + "\n\n")); await ready;
    const legacy = { device: { kind: "desktop", label: "Jarvis Windows" }, windows: [], contextPanelOpen: false, view: { page: "notes" } };
    const full = { ...legacy, controlContext: { revision: "r1", surface: "tasks", targets: [{ ref: "a1", label: "Today · Review", actions: ["open"] }], recent: [] } };
    await api.publish(lease, full);
    const sent = calls.at(-1).payload;
    assert.ok(isWorkspaceSnapshot(full), "Reinstall Windows dependencies if the bundled workspace contract is stale");
    assert.deepEqual(sent, { ...full, sessionId });
    const command = { commandId: crypto.randomUUID(), operation: "control", revision: "r1", ref: "a1", action: "open" };
    const delivered = once(events, "command", { signal: AbortSignal.timeout(3000) });
    stream.enqueue(new TextEncoder().encode("event: workspace-command\ndata: " + JSON.stringify({ command, expiresAt: Date.now()+10000 }) + "\n\n"));
    assert.deepEqual((await delivered)[0].command, command);
    await api.ack(lease, command.commandId, true);
    assert.deepEqual(calls.at(-1), { path: "/now/workspace/commands/" + command.commandId + "/ack", payload: { sessionId, applied: true } });
    await api.publish(lease, legacy);
    assert.deepEqual(calls.at(-1).payload, { ...legacy, sessionId });
    await assert.rejects(api.publish(lease, { ...full, controlContext: { ...full.controlContext, revision: "" } }));
    await assert.rejects(api.publish(lease, { ...full, windows: "bad" }));
  } finally { api.stop(); }
});

/** A small stand-in for the document: elements with attributes, text and a click handler, and what is "visible". */
function element(tag, attrs = {}, children = [], text = "") {
  const node = {
    tagName: tag.toUpperCase(), id: attrs.id ?? "", attrs: { ...attrs }, children: [], parentElement: null, isConnected: true, clicks: 0, onClick: null,
    get disabled() { return "disabled" in this.attrs; },
    get textContent() { return text + this.children.map(child => child.textContent).join(""); },
    getAttribute(name) { return name in this.attrs ? String(this.attrs[name]) : null; },
    hasAttribute(name) { return name in this.attrs; },
    contains(other) { for (let at = other; at; at = at.parentElement) if (at === this) return true; return false; },
    click() { this.clicks++; this.onClick?.(); },
  };
  for (const child of children) { child.parentElement = node; node.children.push(child); }
  return node;
}
const everything = node => [node, ...node.children.flatMap(everything)];
const screenOf = root => ({
  // Every element is a candidate here, so the filter itself, not the browser's selector, has to refuse the wrong ones.
  candidates: () => everything(root), byId: id => everything(root).find(node => node.id === id) ?? null,
  modals: () => everything(root).filter(node => node.attrs["aria-modal"] === "true"), visible: node => !("data-covered" in node.attrs),
});

test("the screen offers only app controls that show something, each named once, never content or a control that changes data", async () => {
  const { screenControlItems } = await import("../src/control/screen-controls.mjs");
  const button = (attrs, text = "") => element("button", attrs, [], text);
  const week = button({ "aria-pressed": "false" }, "Week");
  const root = element("main", {}, [
    element("div", { role: "tablist", "aria-label": "Jarvis views" }, [element("button", { role: "tab", "aria-selected": "true" }, [], "Chat"), element("button", { role: "tab", "aria-selected": "false", "aria-label": "Notes" })]),
    element("div", { role: "group", "aria-label": "Calendar view", "data-control": "choice" }, [button({ "aria-pressed": "true" }, "Month"), week, button({ "aria-pressed": "false", disabled: "" }, "Day")]),
    button({ "aria-expanded": "false", "aria-haspopup": "menu", "aria-label": "More options" }),
    element("section", { "aria-label": "Tasks" }, [button({ "aria-expanded": "false" }, "Show all 12"), button({ "aria-expanded": "false", "aria-haspopup": "dialog" }, "Activity")]),
    // Toggles that save, tick or share are never found: not registered, a switch or a checkbox.
    element("div", { role: "group", "aria-label": "Sort tasks" }, [button({ "aria-pressed": "false" }, "Priority")]),
    button({ "aria-pressed": "false", "aria-label": "Share this tab with Jarvis" }), button({ role: "switch", "aria-checked": "false" }, "Quiet hours"),
    button({ role: "checkbox", "aria-checked": "false", "aria-label": "Complete task: Pay rent" }),
    // Nothing inside content, a row a page offers itself, a covered control or an overlong name.
    element("div", { role: "log" }, [button({ "aria-expanded": "false" }, "Tool activity")]),
    element("aside", { id: "chat-side-panel" }, [element("button", { role: "tab", "aria-selected": "false" }, [], "Web page title")]),
    element("div", { "data-control": "skip" }, [button({ "aria-expanded": "false" }, "Release v1")]),
    element("div", { "data-control-key": "task:a" }, [button({ "aria-expanded": "false" }, "Details")]),
    button({ "aria-expanded": "false", "data-covered": "" }, "Behind"), button({ "aria-expanded": "false" }, "x".repeat(61)),
    // Two controls under one name cannot be told apart: neither is offered.
    button({ "aria-expanded": "false" }, "Show more"), button({ "aria-expanded": "false" }, "Show more"),
    button({ "aria-expanded": "false", "aria-haspopup": "menu" }, "Details"), button({ "aria-expanded": "false" }, "details"),
  ]);
  const found = screenControlItems(screenOf(root));
  assert.equal(found.modal, false);
  assert.deepEqual(found.items.map(item => item.label), ["Jarvis views · Notes", "Calendar view · Week", "More options", "Tasks · Show all 12"]);

  // Through the registry: after the page's own items, before the rail. Done only when the control draws its new state.
  const control = createWorkspaceControl({ id: counter() });
  control.setAccount("owner@example.test"); control.setSurface("calendar");
  const publish = () => control.publish("screen", screenControlItems(screenOf(root)).items, { modal: false });
  control.publish("calendar", [{ key: "event:1", label: "Event · Standup", action: "open", run() {}, check: () => true }]);
  control.publish("rail", railItems("calendar", () => {})); publish();
  const context = control.context(), ref = label => context.targets.find(entry => entry.label === label).ref;
  assert.deepEqual(context.targets.map(entry => entry.label), [
    "Event · Standup", "Jarvis views · Notes", "Calendar view · Week", "More options", "Tasks · Show all 12",
    "Go to Search page in Jarvis", "Go to full Chat page in Jarvis", "Go to Tasks page in Jarvis", "Go to Proactive page in Jarvis",
  ]);
  // "Open the second one" with one record on the page has no second: the controls found are offered only to select.
  assert.deepEqual(context.targets.filter(entry => entry.actions.includes("open")).map(entry => entry.label), ["Event · Standup"]);
  let waits = 0;
  // A click whose handler draws nothing is not reported as done, and is not repeated.
  assert.match(await control.execute({ revision: context.revision, ref: ref("Calendar view · Week"), action: "select" }, { valid: () => waits < 3, wait: async () => { waits++; } }), /not seen/);
  // Drawn again as a new element under the same name: the old ref reaches neither, before and after the next look.
  const tabs = root.children[0], notes = tabs.children[1], redrawn = element("button", { role: "tab", "aria-selected": "false", "aria-label": "Notes" });
  notes.isConnected = false; notes.parentElement = null; redrawn.parentElement = tabs; tabs.children[1] = redrawn;
  assert.match(await control.execute({ revision: context.revision, ref: ref("Jarvis views · Notes"), action: "select" }, { valid: () => true, wait: async () => {} }), /no longer on screen/);
  publish();
  assert.match(await control.execute({ revision: context.revision, ref: ref("Jarvis views · Notes"), action: "select" }, { valid: () => true, wait: async () => {} }), /screen changed/);
  assert.equal(notes.clicks + redrawn.clicks, 0);
  const current = control.context(), refNow = label => current.targets.find(entry => entry.label === label).ref;
  assert.equal(week.clicks, 1);
  week.onClick = () => { week.attrs["aria-pressed"] = "true"; };
  assert.equal(await control.execute({ revision: current.revision, ref: refNow("Calendar view · Week"), action: "select" }, { valid: () => true, wait: async () => {} }), "");
  assert.equal(week.clicks, 2);
  // Gone, already shown or covered since it was offered: refused without a click.
  assert.match(await control.execute({ revision: current.revision, ref: refNow("Calendar view · Week"), action: "select" }, { valid: () => true, wait: async () => {} }), /no longer on screen/);
  const more = everything(root).find(node => node.attrs["aria-label"] === "More options");
  more.attrs["data-covered"] = "";
  assert.match(await control.execute({ revision: current.revision, ref: refNow("More options"), action: "select" }, { valid: () => true, wait: async () => {} }), /no longer on screen/);
  assert.equal(week.clicks + more.clicks, 2);

  // A modal overlay opens: before the next look no row, rail or control behind it runs; after it, only its controls.
  delete more.attrs["data-covered"];
  const { overlayOpen } = await import("../src/control/screen-controls.mjs");
  control.setOverlayProbe(() => overlayOpen(screenOf(root)));
  let rowRuns = 0;
  control.publish("recent", [{ key: "note:a", label: "Last edited · A", action: "resume", run() { rowRuns++; }, check: () => true }]);
  control.publish("calendar", [{ key: "event:1", label: "Event · Standup", action: "open", run() { rowRuns++; }, check: () => true }]);
  const dialog = element("form", { role: "dialog", "aria-modal": "true", "aria-label": "Event" }, [element("div", { role: "group", "aria-label": "Repeat", "data-control": "choice" }, [button({ "aria-pressed": "false" }, "Weekly")])]);
  dialog.parentElement = root; root.children.push(dialog);
  const before = control.context();
  for (const entry of [before.targets[0], before.recent[0]])
    assert.match(await control.execute({ revision: before.revision, ref: entry.ref, action: entry.actions[0] }, { valid: () => true, wait: async () => {} }), /screen changed/);
  assert.equal(rowRuns, 0);
  const overlay = screenControlItems(screenOf(root));
  control.publish("screen", overlay.items, { modal: overlay.modal });
  assert.deepEqual([control.context().targets.map(entry => entry.label), control.context().recent], [["Repeat · Weekly"], []]);
});

test("controls that do not fit are offered a window at a time, after the page's own items and before the rail", async () => {
  const control = createWorkspaceControl({ id: counter() });
  control.setAccount("owner@example.test"); control.setSurface("health");
  const item = (key, label) => ({ key, label, action: "open", run() {}, check: () => false });
  control.publish("health", Array.from({ length: 30 }, (_, i) => item("row:" + i, "Row " + i)));
  control.publish("rail", railItems("health", () => {}));
  control.publish("screen", Array.from({ length: 13 }, (_, i) => item("ui:" + i, "Control " + i)), { modal: false });
  const labels = () => control.context().targets.map(entry => entry.label);
  const railLabels = ["Go to Search page in Jarvis", "Go to full Chat page in Jarvis", "Go to Tasks page in Jarvis", "Go to Proactive page in Jarvis"];
  // 40 places: 30 rows, 4 kept for the rail, 6 left: 4 controls and two kept for Earlier and More.
  assert.equal(labels().length, 39);
  assert.deepEqual(labels().slice(0, 30), Array.from({ length: 30 }, (_, i) => "Row " + i), "the page's own items keep their ordinals");
  assert.deepEqual(labels().slice(30), ["Control 0", "Control 1", "Control 2", "Control 3", "More controls on this screen · 2 of 4", ...railLabels]);
  const turn = async label => {
    const now = control.context();
    return control.execute({ revision: now.revision, ref: now.targets.find(entry => entry.label === label).ref, action: "select" }, { valid: () => true, wait: async () => {} });
  };
  assert.equal(await turn("More controls on this screen · 2 of 4"), "");
  assert.equal(labels().length, 40);
  assert.deepEqual(labels().slice(30), ["Control 4", "Control 5", "Control 6", "Control 7", "Earlier controls on this screen · 1 of 4", "More controls on this screen · 3 of 4", ...railLabels]);
  assert.equal(await turn("More controls on this screen · 3 of 4"), "");
  assert.equal(await turn("More controls on this screen · 4 of 4"), "");
  assert.ok(isWorkspaceSnapshot({ device: { kind: "desktop", label: "Jarvis Windows" }, windows: [], contextPanelOpen: false, view: { page: "health" }, controlContext: control.context() }));
  assert.deepEqual(labels().slice(30), ["Control 12", "Earlier controls on this screen · 3 of 4", ...railLabels]);
  // A new surface starts from the first window, and drops the old surface's controls until the scan offers its own.
  control.setSurface("usage");
  assert.ok(!labels().some(label => label.startsWith("Control")));
  control.publish("screen", Array.from({ length: 50 }, (_, i) => item("ui:" + i, "Control " + i)), { modal: false });
  assert.equal(labels()[0], "Control 0");
});

test("the side-pane Chat toggle is clearly distinguished from full Chat page while preserving explicit beside requests", async () => {
  const { screenControlItems } = await import("../src/control/screen-controls.mjs");
  const sideButton = element("button", { "aria-label": "Open Chat beside page", "aria-expanded": "false", "aria-keyshortcuts": "Control+Shift+J" });
  const root = element("section", { "aria-label": "Jarvis desktop" }, [
    element("header", {}, [element("div", { class: "desktop-commands" }, [sideButton])]),
  ]);
  const control = createWorkspaceControl({ id: counter() });
  control.setAccount("owner@example.test"); control.setSurface("home");
  const opened = [];
  control.publish("rail", railItems("home", id => opened.push(id)));
  const scan = () => control.publish("screen", screenControlItems(screenOf(root)).items, { modal: false });
  scan();
  assert.deepEqual(control.context().targets.map(entry => entry.label), [
    sideChatControlLabel,
    "Go to Search page in Jarvis",
    "Go to full Chat page in Jarvis",
    "Go to Tasks page in Jarvis",
    "Go to Proactive page in Jarvis",
  ]);
  // An explicit beside request still clicks the native toggle, stays on Home and confirms via aria-expanded.
  sideButton.onClick = () => { sideButton.attrs["aria-expanded"] = "true"; };
  assert.equal(await control.execute({ revision: control.context().revision, ref: refOf(control, sideChatControlLabel), action: "select" },
    { valid: () => true, wait: async () => {} }), "");
  assert.equal(sideButton.clicks, 1); assert.deepEqual(opened, []); assert.equal(control.context().surface, "home");
  // Once beside is open, the side-pane toggle drops out while full Chat remains offered by the rail.
  scan();
  assert.deepEqual(control.context().targets.map(entry => entry.label), [
    "Go to Search page in Jarvis",
    "Go to full Chat page in Jarvis",
    "Go to Tasks page in Jarvis",
    "Go to Proactive page in Jarvis",
  ]);
  // A page's own row with the same title is never renamed by the screen-control alias.
  control.setSurface("notes");
  control.publish("notes", [{ key: "note:1", label: "Open Chat beside page", action: "open", run() {}, check: () => true }]);
  assert.equal(control.context().targets[0].label, "Open Chat beside page");
});
