import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { inspectOrFollow, readStoppedPassage, stopReadingScript, verifyStoppedPassage } from "../electron/panel-reading.mjs";
import { browserReason } from "../electron/browser-reasons.mjs";

/** A tab whose page script answers what the test says; it records what reached the page and any real input. */
function page(answer) {
  const scripts = [], sent = [];
  return {
    scripts, sent,
    url: () => "https://example.com/",
    closed: () => false,
    evaluate: async script => { scripts.push(JSON.parse(script.slice(script.lastIndexOf("(...") + 4, -1))); return answer(scripts.at(-1)); },
    load: async () => { throw Error("no navigation expected"); },
    input: async events => { sent.push(...events); },
  };
}
const snapshotId = "11111111-1111-4111-8111-111111111111", signal = new AbortController().signal;
const act = (tab, input, grant) => inspectOrFollow("web-a", tab, { kind: "act", grant, input: { tabId: "web-a", snapshotId, ...input }, expiresAt: Date.now() + 5000 }, signal);

test("a scroll moves the area under the chosen entry, and one that cannot move further is not reported as done", async () => {
  const moved = page(() => true);
  assert.deepEqual(await act(moved, { action: "scroll", direction: "down", elementIndex: 7 }), { acted: true, action: "scroll" });
  assert.deepEqual(moved.scripts[0].slice(0, 3), ["down", snapshotId, 7]);

  const whole = page(() => true);
  assert.deepEqual(await act(whole, { action: "scroll", direction: "down" }), { acted: true, action: "scroll" });
  assert.deepEqual(whole.scripts[0].slice(0, 3), ["down", snapshotId, -1]);

  const edge = page(() => ({ edge: true }));
  await assert.rejects(act(edge, { action: "scroll", direction: "up", elementIndex: 7 }), /unavailable/);
  await assert.rejects(act(page(() => null), { action: "scroll", direction: "up", elementIndex: 7 }), /The page changed/);

  for (const bad of [-1, 100, 1.5, "0", null]) {
    const tab = page(() => true);
    await assert.rejects(act(tab, { action: "scroll", direction: "down", elementIndex: bad }), /unavailable/);
    assert.deepEqual(tab.scripts, [], `invalid scroll index ${JSON.stringify(bad)} must not fall back to page scroll`);
  }
});

test("explicit index 0 root Page scroll preserves the snapshot shape, unshared access, and scroll receipts", async () => {
  const rootEntry = { index: 0, role: "scroll area", name: "Page", value: "more below" };
  const inspected = page(() => ({ snapshotId, title: "Long", url: "https://example.com/", elements: [rootEntry] }));
  const snap = await inspectOrFollow("web-a", inspected, { kind: "inspect", expiresAt: Date.now() + 5000 }, signal);
  assert.deepEqual(snap.elements, [rootEntry]);
  assert.deepEqual(Object.keys(snap.elements[0]).sort(), ["index", "name", "role", "value"]);

  for (const direction of ["down", "up"]) {
    const tab = page(() => true);
    assert.deepEqual(await act(tab, { action: "scroll", direction, elementIndex: 0 }), { acted: true, action: "scroll" });
    assert.deepEqual(tab.scripts[0].slice(0, 3), [direction, snapshotId, 0]);
    assert.equal(tab.scripts[0][3].shared, false);
  }

  await assert.rejects(act(page(() => ({ edge: true })), { action: "scroll", direction: "down", elementIndex: 0 }), /unavailable/);
  await assert.rejects(act(page(() => null), { action: "scroll", direction: "down", elementIndex: 0 }), /The page changed/);

  const clickRoot = page(() => ({ unavailable: true }));
  await assert.rejects(act(clickRoot, { action: "click", elementIndex: 0 }, "grant"), /unavailable/);
  assert.deepEqual(clickRoot.sent, []);
});

test("a click sends real input only to a point the page script found free, never to text, a covered control or one held back", async () => {
  for (const [answer, message] of [[{ unavailable: true }, /unavailable/], [{ covered: true }, /covers/], [{ confirm: true }, /owner's yes/], [{ x: Number.NaN, y: 4 }, /changed/]]) {
    const tab = page(() => answer);
    await assert.rejects(act(tab, { action: "click", elementIndex: 2 }, "grant"), message);
    assert.deepEqual(tab.sent, []);
  }
  const free = page(() => ({ x: 12.5, y: 40 }));
  await act(free, { action: "click", elementIndex: 2 }, "grant");
  assert.deepEqual(free.sent, [{ kind: "click", x: 12.5, y: 40 }]);
});

test("permission, grant-hash, expiry and secret boundaries hold at the Node boundary", async () => {
  // Unshared tab must refuse shared actions and must never send raw click coordinates.
  const unsharedClick = page(() => ({ x: 10, y: 20 }));
  await assert.rejects(act(unsharedClick, { action: "click", elementIndex: 0 }), /changed/);
  assert.deepEqual(unsharedClick.sent, []);

  for (const input of [
    { action: "type", elementIndex: 0, text: "hello" },
    { action: "select", elementIndex: 0, value: "a" },
    { action: "keys", keys: ["Tab"] },
    { action: "type_focused", text: "hello" },
  ]) {
    const tab = page(() => ({ ready: true }));
    await assert.rejects(act(tab, input), /unavailable/);
    assert.deepEqual(tab.scripts, []);
    assert.deepEqual(tab.sent, []);
  }

  // Raw grant tokens never enter the browser script; distinct grants produce distinct tags.
  const a = page(() => ({ snapshotId, title: "T", url: "https://example.com/", elements: [] }));
  const b = page(() => ({ snapshotId, title: "T", url: "https://example.com/", elements: [] }));
  await inspectOrFollow("web-a", a, { kind: "inspect", grant: "secret-grant-alpha", expiresAt: Date.now() + 5000 }, signal);
  await inspectOrFollow("web-a", b, { kind: "inspect", grant: "secret-grant-beta", expiresAt: Date.now() + 5000 }, signal);
  assert.notEqual(a.scripts[0][3].grant, "secret-grant-alpha");
  assert.ok(a.scripts[0][3].grant.length > 0);
  assert.notEqual(a.scripts[0][3].grant, b.scripts[0][3].grant);

  // Expired commands fail before evaluating anything in the page.
  const expired = page(() => ({ ready: true }));
  await assert.rejects(
    inspectOrFollow("web-a", expired, { kind: "act", grant: "g", input: { tabId: "web-a", snapshotId, action: "keys", keys: ["Tab"] }, expiresAt: Date.now() - 1 }, signal),
    /unavailable/,
  );
  assert.deepEqual(expired.scripts, []);

  // Multi-key sequences re-check focus with the bound URL on each follow-up key.
  const keysTab = page(() => ({ ready: true }));
  await act(keysTab, { action: "keys", keys: ["Tab", "Escape"] }, "grant");
  assert.equal(keysTab.scripts[0][0], "focused");
  assert.equal(keysTab.scripts[1][0], "refocus");
  assert.equal(keysTab.scripts[1][3].url, "https://example.com/");
  assert.equal(keysTab.sent.length, 2);
});

test("a stop credits only a motion it cancelled and reports the page's own anchor as a digest; one without an anchor claims no passage, and nothing moving is refused, not credited", async () => {
  const heard = async answer => {
    const seen = [], tab = page(() => answer);
    const receipt = await inspectOrFollow("web-a", tab, { kind: "act", grant: "grant", input: { tabId: "web-a", snapshotId, action: "scroll", mode: "stop" }, expiresAt: Date.now() + 5000 }, signal, place => seen.push(place));
    return { receipt, seen };
  };
  const found = await heard({ moved: true, started: snapshotId, began: true, url: "https://example.com/", load: "17", anchor: { id: "line-120" }, text: "Meeting notes" });
  assert.deepEqual(found.receipt, { acted: true, action: "scroll", scrollState: "stopped" });
  assert.equal(found.seen.length, 1);
  assert.deepEqual(Object.keys(found.seen[0]).sort(), ["began", "load", "passage", "started", "url"]);
  assert.equal(found.seen[0].started, snapshotId);
  assert.equal(found.seen[0].began, true);
  assert.equal(found.seen[0].passage.anchor.id, "line-120");
  assert.match(found.seen[0].passage.digest, /^[0-9a-f]{32}$/);
  assert.equal(JSON.stringify(found.seen[0]).includes("Meeting notes"), false);

  const bare = await heard({ moved: true, started: snapshotId, began: true, url: "https://example.com/", load: "17", anchor: null, text: "" });
  assert.equal(bare.receipt.scrollState, "stopped");
  assert.equal(bare.seen[0].passage, null);

  // A start that had not moved the page yet is cancelled all the same: credited, and the observer is told it never began.
  const waiting = await heard({ moved: true, started: snapshotId, began: false, url: "https://example.com/", load: "17", anchor: null, text: "" });
  assert.equal(waiting.receipt.scrollState, "stopped");
  assert.equal(waiting.seen[0].began, false);

  // Nothing was moving (idle, the motion ended before the stop arrived, or only a one-shot glide): no credit, no observer, and a
  // plain refusal that no fixed reason names, so the broker's state for a motion still going is not cleared by it.
  for (const answer of [{ moved: false }, true, { moved: "yes" }]) {
    const seen = [];
    await assert.rejects(inspectOrFollow("web-a", page(() => answer), { kind: "act", grant: "grant", input: { tabId: "web-a", snapshotId, action: "scroll", mode: "stop" }, expiresAt: Date.now() + 5000 }, signal, place => seen.push(place)), error => {
      assert.equal(error.message, "Nothing was moving.");
      assert.equal(browserReason(error, signal), "failed");
      return true;
    });
    assert.deepEqual(seen, []);
  }

  const record = { url: "https://example.com/", load: "17", passage: found.seen[0].passage };
  const at = seen => ({ url: () => "https://example.com/", closed: () => false, evaluate: async () => seen });
  assert.equal(await verifyStoppedPassage(at({ url: "https://example.com/", load: "17", text: "Meeting notes" }), record), "current");
  assert.equal(await verifyStoppedPassage(at({ url: "https://example.com/", load: "17", text: "Meeting notes. Organizer: Bea" }), record), "changed");
  assert.equal(await verifyStoppedPassage(at({ url: "https://example.com/", load: "18", text: "Meeting notes" }), record), "changed");
  assert.equal(await verifyStoppedPassage({ ...at(null), url: () => "https://example.com/other" }, record), "changed");
  assert.equal(await verifyStoppedPassage({ ...at(null), closed: () => true }, record), "unavailable");
  assert.equal(await verifyStoppedPassage(at({ url: "https://example.com/", load: "17", text: null }), { ...record, passage: null }), "no-passage");

  // The text comes only from the read that was verified, and only if the page is still the same page after it.
  const read = await readStoppedPassage(at({ url: "https://example.com/", load: "17", text: "Meeting notes" }), record);
  assert.deepEqual(read, { state: "current", text: "Meeting notes" });
  for (const [seen, state] of [[{ url: "https://example.com/", load: "17", text: "Other" }, "changed"], [{ url: "https://example.com/", load: "18", text: "Meeting notes" }, "changed"]]) {
    assert.deepEqual(await readStoppedPassage(at(seen), record), { state });
  }
  let address = "https://example.com/";
  const moving = { url: () => address, closed: () => false, evaluate: async () => { address = "https://example.com/other"; return { url: "https://example.com/", load: "17", text: "Meeting notes" }; } };
  assert.deepEqual(await readStoppedPassage(moving, record), { state: "changed" }, "an address that changed during the read returns no text");
  let gone = false;
  const closing = { url: () => "https://example.com/", closed: () => gone, evaluate: async () => { gone = true; return { url: "https://example.com/", load: "17", text: "Meeting notes" }; } };
  assert.deepEqual(await readStoppedPassage(closing, record), { state: "unavailable" }, "a page that went away during the read returns no text");
});

test("continuous and stop scroll enforce shared-grant, index, mode and abort boundaries at Node", async () => {
  // Inspect exposes supportsContinuousScroll:true on shared tabs only.
  const inspectResult = { url: "https://example.com/", snapshotId, elements: [] };
  const unsharedInspect = await inspectOrFollow("web-a", page(() => inspectResult), {
    kind: "inspect", tabId: "web-a", expiresAt: Date.now() + 5000,
  }, signal);
  assert.equal("supportsContinuousScroll" in unsharedInspect, false);
  const sharedInspect = await inspectOrFollow("web-a", page(() => inspectResult), {
    kind: "inspect", tabId: "web-a", grant: "grant", expiresAt: Date.now() + 5000,
  }, signal);
  assert.equal(sharedInspect.supportsContinuousScroll, true);

  // One-shot scroll adds no extra fields (no scrollState).
  const oneShot = await act(page(() => true), { action: "scroll", direction: "down", elementIndex: 0 }, "grant");
  assert.deepEqual(oneShot, { acted: true, action: "scroll" });
  assert.equal("scrollState" in oneShot, false);

  // Unshared continuous start and stop are rejected.
  for (const input of [
    { action: "scroll", mode: "continuous", direction: "down", elementIndex: 0 },
    { action: "scroll", mode: "stop" },
  ]) {
    const tab = page(() => true);
    await assert.rejects(act(tab, input), /unavailable/);
    assert.deepEqual(tab.scripts, [], `unshared ${JSON.stringify(input)} must not evaluate`);
  }

  // Malformed mode, continuous without valid direction/index, and stop with direction/index are rejected.
  for (const input of [
    { action: "scroll", mode: "continuous", direction: "down" },
    { action: "scroll", mode: "continuous", direction: "down", elementIndex: -1 },
    { action: "scroll", mode: "continuous", direction: "down", elementIndex: 100 },
    { action: "scroll", mode: "continuous", direction: "left", elementIndex: 0 },
    { action: "scroll", mode: "bogus", direction: "down", elementIndex: 0 },
    { action: "scroll", mode: "", direction: "down", elementIndex: 0 },
    { action: "scroll", mode: null, direction: "down", elementIndex: 0 },
    { action: "scroll", mode: "stop", direction: "down" },
    { action: "scroll", mode: "stop", elementIndex: 0 },
    { action: "scroll", mode: "stop", direction: "up", elementIndex: 0 },
  ]) {
    const tab = page(() => true);
    await assert.rejects(act(tab, input, "grant"), /Invalid page action/);
    assert.deepEqual(tab.scripts, [], `invalid input ${JSON.stringify(input)} must not evaluate`);
  }

  // Stop requires a syntactically valid UUID snapshotId (missing or non-UUID is rejected).
  for (const badSnap of [undefined, "", "stale-id", "not-a-uuid"]) {
    const tab = page(() => true);
    await assert.rejects(inspectOrFollow("web-a", tab, {
      kind: "act", grant: "grant",
      input: { tabId: "web-a", ...(badSnap !== undefined ? { snapshotId: badSnap } : {}), action: "scroll", mode: "stop" },
      expiresAt: Date.now() + 5000,
    }, signal), /Invalid page action/);
    assert.deepEqual(tab.scripts, []);
  }

  // Valid continuous scroll sends operation="continuous" and returns running scrollState.
  const running = page(() => true);
  assert.deepEqual(
    await act(running, { action: "scroll", mode: "continuous", direction: "down", elementIndex: 3 }, "grant"),
    { acted: true, action: "scroll", scrollState: "running" },
  );
  assert.deepEqual(running.scripts[0].slice(0, 3), ["continuous", snapshotId, 3]);
  assert.equal(running.scripts[0][3].direction, "down");
  assert.equal(running.scripts[0][3].shared, true);

  await assert.rejects(act(page(() => ({ edge: true })), { action: "scroll", mode: "continuous", direction: "down", elementIndex: 0 }, "grant"), /unavailable/);
  await assert.rejects(act(page(() => null), { action: "scroll", mode: "continuous", direction: "down", elementIndex: 0 }, "grant"), /The page changed/);

  // A stop on a shared tab needs only a syntactically valid (even stale) UUID snapshotId and no direction/index. It is credited when
  // a motion was cancelled and refused when nothing was moving.
  const stopInput = { tabId: "web-a", snapshotId: "22222222-2222-4222-8222-222222222222", action: "scroll", mode: "stop" };
  let nothing = false;
  const stopTab = page(() => nothing ? { moved: false } : { moved: true, started: snapshotId, began: true, url: "https://example.com/", load: "17", anchor: null, text: "" });
  const stopNow = () => inspectOrFollow("web-a", stopTab, { kind: "act", grant: "grant", input: stopInput, expiresAt: Date.now() + 5000 }, signal);
  assert.deepEqual(await stopNow(), { acted: true, action: "scroll", scrollState: "stopped" });
  nothing = true;
  await assert.rejects(stopNow(), /Nothing was moving/);
  assert.equal(stopTab.scripts.length, 2);
  assert.equal(stopTab.scripts[0][0], "stop");
  assert.equal(stopTab.scripts[0][2], -1);

  // Aborting signal while a scroll evaluation is in flight immediately evaluates stopReadingScript.
  const evaluated = [];
  let releaseScroll;
  const abortingTab = {
    url: () => "https://example.com/",
    closed: () => false,
    evaluate: script => {
      evaluated.push(script);
      if (script === stopReadingScript) return Promise.resolve(true);
      return new Promise(resolve => { releaseScroll = resolve; });
    },
    load: async () => { throw Error("no nav"); },
    input: async () => {},
  };
  const controller = new AbortController();
  const pending = inspectOrFollow("web-a", abortingTab, {
    kind: "act", grant: "grant",
    input: { tabId: "web-a", snapshotId, action: "scroll", mode: "continuous", direction: "down", elementIndex: 0 },
    expiresAt: Date.now() + 5000,
  }, controller.signal);
  await new Promise(r => setImmediate(r));
  controller.abort("cancelled");
  releaseScroll(true);
  await assert.rejects(pending, /unavailable/);
  assert.ok(evaluated.includes(stopReadingScript), "aborting an in-flight scroll must send stopReadingScript");
});

/** Deterministic fake isolated-world DOM + RAF harness that executes the real readPage and stopReadingScript code. */
function createReadingWorld({ reducedMotion = false, rootHeight = 3000, viewportHeight = 500 } = {}) {
  let now = 0, nextRaf = 1, timerCalls = 0, queryCount = 0;
  const rafs = new Map();
  const listeners = [];
  const observers = new Set();

  function makeEventTarget() {
    const map = new Map();
    return {
      addEventListener(type, fn, opts) {
        if (!map.has(type)) map.set(type, new Set());
        map.get(type).add(fn);
        listeners.push({ target: this, type, fn, opts });
      },
      removeEventListener(type, fn) {
        map.get(type)?.delete(fn);
        const idx = listeners.findIndex(l => l.target === this && l.type === type && l.fn === fn);
        if (idx >= 0) listeners.splice(idx, 1);
      },
      dispatch(type, event = {}) {
        for (const fn of [...(map.get(type) ?? [])]) fn(event);
      },
    };
  }

  function makeElement(tag, { id = "", attrs = {}, style = {}, clientHeight = 0, scrollHeight = 0, rect, text = "" } = {}) {
    let scrollTop = 0;
    const children = [];
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      id,
      parentElement: null,
      isConnected: true,
      style: { overflowY: "visible", overflowX: "visible", position: "static", transform: "none", filter: "none", perspective: "none", pointerEvents: "auto", ...style },
      attrs: { ...attrs },
      children,
      clientWidth: rect?.width ?? 360,
      clientHeight,
      scrollHeight,
      innerText: text,
      textContent: text,
      href: attrs.href || "",
      get scrollTop() { return scrollTop; },
      set scrollTop(v) {
        const max = Math.max(0, el.scrollHeight - el.clientHeight);
        // Simulate 100% DPI integer quantization of scrollTop.
        scrollTop = Math.max(0, Math.min(max, Math.round(v)));
      },
      scrollBy({ top = 0 } = {}) { el.scrollTop = scrollTop + top; },
      scrollIntoView() {},
      getAttribute(name) { return Object.hasOwn(el.attrs, name) ? el.attrs[name] : null; },
      hasAttribute(name) { return Object.hasOwn(el.attrs, name); },
      setAttribute(name, value) { el.attrs[name] = String(value); },
      removeAttribute(name) { delete el.attrs[name]; },
      getRootNode() { return document; },
      contains(other) {
        for (let n = other; n; n = n.parentElement) if (n === el) return true;
        return false;
      },
      matches(selector) {
        return selector.split(",").some(part => {
          const s = part.trim();
          if (s === "dialog[open]" || s === "dialog:modal") return el.tagName === "DIALOG" && el.hasAttribute("open");
          if (s === "dialog") return el.tagName === "DIALOG";
          if (s === "[aria-modal=true]" || s === '[aria-modal="true"]') return el.getAttribute("aria-modal") === "true";
          if (s === "[role=dialog]" || s === '[role="dialog"]') return el.getAttribute("role") === "dialog";
          if (s === "[role=alertdialog]" || s === '[role="alertdialog"]' || s === '[role="alertdialog"]:not([aria-modal="false"])') return el.getAttribute("role") === "alertdialog" && el.getAttribute("aria-modal") !== "false";
          if (s === "[inert]") return el.hasAttribute("inert");
          if (s === "[hidden]") return el.hasAttribute("hidden");
          if (s === '[aria-hidden="true"]') return el.getAttribute("aria-hidden") === "true";
          if (s === "a[href]") return el.tagName === "A" && !!el.href;
          if (s === "h1" || s === "h2" || s === "h3" || s === "h4") return el.tagName === s.toUpperCase();
          if (s === "p" || s === "li") return el.tagName === s.toUpperCase();
          if (s === "[role=heading]") return el.getAttribute("role") === "heading";
          if (s === "form") return el.tagName === "FORM";
          return false;
        });
      },
      closest(selector) {
        for (let n = el; n; n = n.parentElement) if (n.matches(selector)) return n;
        return null;
      },
      getBoundingClientRect() {
        const r = rect ?? { left: 0, top: 0, width: 400, height: el.clientHeight || 40 };
        return { left: r.left, top: r.top, right: r.left + r.width, bottom: r.top + r.height, width: r.width, height: r.height };
      },
      checkVisibility() { return el.isConnected && !el.hasAttribute("hidden") && el.style.display !== "none"; },
      querySelectorAll(selector) {
        queryCount++;
        const out = [];
        const walk = node => {
          for (const child of node.children) {
            if (child.matches(selector)) out.push(child);
            walk(child);
          }
        };
        walk(el);
        return out;
      },
      append(child) {
        child.parentElement = el;
        child.isConnected = el.isConnected;
        el.children.push(child);
        return child;
      },
      remove() {
        if (!el.parentElement) return;
        const idx = el.parentElement.children.indexOf(el);
        if (idx >= 0) el.parentElement.children.splice(idx, 1);
        el.parentElement = null;
        const disconnect = n => { n.isConnected = false; n.children.forEach(disconnect); };
        disconnect(el);
      },
    };
    return el;
  }

  const documentElement = makeElement("html", { clientHeight: viewportHeight, scrollHeight: rootHeight });
  const body = makeElement("body", { clientHeight: viewportHeight, scrollHeight: rootHeight });
  documentElement.append(body);

  const outer = makeElement("div", { id: "outer", attrs: { "aria-label": "Outer feed" }, style: { overflowY: "auto" }, clientHeight: 220, scrollHeight: 1400, rect: { left: 0, top: 20, width: 380, height: 220 } });
  const inner = makeElement("div", { id: "inner", attrs: { "aria-label": "Inner thread" }, style: { overflowY: "auto" }, clientHeight: 120, scrollHeight: 900, rect: { left: 10, top: 30, width: 340, height: 120 } });
  const innerItem = makeElement("p", { text: "Thread entry 1", rect: { left: 12, top: 34, width: 300, height: 24 } });
  inner.append(innerItem);
  outer.append(inner);
  body.append(outer);

  const side = makeElement("div", { id: "side", attrs: { "aria-label": "Unrelated pane" }, style: { overflowY: "auto" }, clientHeight: 120, scrollHeight: 800, rect: { left: 0, top: 260, width: 380, height: 120 } });
  body.append(side);

  const link = makeElement("a", { attrs: { href: "https://example.com/next" }, text: "Next article", rect: { left: 10, top: 400, width: 120, height: 24 } });
  body.append(link);

  const docEvents = makeEventTarget();
  const winEvents = makeEventTarget();

  const document = {
    title: "Article",
    hidden: false,
    visibilityState: "visible",
    documentElement,
    body,
    scrollingElement: documentElement,
    activeElement: body,
    addEventListener: docEvents.addEventListener.bind(docEvents),
    removeEventListener: docEvents.removeEventListener.bind(docEvents),
    dispatch: docEvents.dispatch.bind(docEvents),
    querySelectorAll: selector => documentElement.querySelectorAll(selector),
    elementsFromPoint: () => [innerItem, inner, outer, body, documentElement],
    elementFromPoint: () => innerItem,
    createTreeWalker(root, _what, filter) {
      const flat = [];
      const walk = node => {
        for (const child of node.children) {
          const res = filter ? filter.acceptNode(child) : 1;
          if (res === 1) flat.push(child);
          if (res !== 2) walk(child);
        }
      };
      walk(root === document ? documentElement : root);
      let i = 0;
      return { nextNode: () => flat[i++] ?? null };
    },
  };

  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; this.connected = false; }
    observe() { this.connected = true; observers.add(this); }
    disconnect() { this.connected = false; observers.delete(this); }
  }

  class FakeHTMLAnchorElement {}
  class FakeShadowRoot {}
  const location = { href: "https://example.com/article" };
  const sandbox = {
    location,
    document,
    HTMLAnchorElement: FakeHTMLAnchorElement,
    ShadowRoot: FakeShadowRoot,
    URL,
    innerWidth: 440,
    innerHeight: viewportHeight,
    get scrollY() { return documentElement.scrollTop; },
    scrollBy(opts) { documentElement.scrollBy(opts); },
    getComputedStyle: el => el.style,
    matchMedia: q => ({ matches: reducedMotion && q.includes("prefers-reduced-motion") }),
    performance: { now: () => now },
    NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 },
    MutationObserver: FakeMutationObserver,
    Event: class Event { constructor(type) { this.type = type; } },
    addEventListener: winEvents.addEventListener.bind(winEvents),
    removeEventListener: winEvents.removeEventListener.bind(winEvents),
    requestAnimationFrame(cb) { const id = nextRaf++; rafs.set(id, cb); return id; },
    cancelAnimationFrame(id) { rafs.delete(id); },
    setTimeout() { timerCalls++; throw Error("scroll must not use setTimeout"); },
    setInterval() { timerCalls++; throw Error("scroll must not use setInterval"); },
    Date, Math, Number, Array, Set, Map, RegExp, Object, String, Boolean, Promise,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);

  const pageObj = {
    url: () => location.href,
    closed: () => false,
    evaluate: async script => vm.runInContext(script, ctx),
    load: async next => { location.href = next; },
    input: async () => {},
  };

  const stepFrame = async (dtMs = 16.67) => {
    now += dtMs;
    const batch = [...rafs.entries()];
    rafs.clear();
    for (const [, cb] of batch) cb(now);
    await Promise.resolve();
  };
  const stepFor = async (totalMs, dtMs = 16.67) => {
    for (let elapsed = 0; elapsed < totalMs && rafs.size > 0; elapsed += dtMs) await stepFrame(dtMs);
  };
  const emitMutation = records => {
    for (const obs of [...observers]) obs.cb(records);
  };

  return {
    pageObj, sandbox, document, documentElement, body, outer, inner, innerItem, side, link, location,
    winEvents, docEvents, makeElement, stepFrame, stepFor, emitMutation,
    activeRafs: () => rafs.size,
    activeListeners: () => listeners.length,
    activeObservers: () => observers.size,
    timerCalls: () => timerCalls,
    resetQueryCount: () => { queryCount = 0; },
    queryCount: () => queryCount,
  };
}

test("one-shot smooth scroll animates ~0.8 viewport over 300-420ms, awaits movement, and honors reduced motion", async () => {
  const world = createReadingWorld({ reducedMotion: false, rootHeight: 3000, viewportHeight: 500 });
  const inspect = () => inspectOrFollow("web-a", world.pageObj, { kind: "inspect", expiresAt: Date.now() + 5000 }, signal);
  const snap = await inspect();
  assert.equal(snap.elements[0].name, "Page");

  let settled = false;
  const scrollDone = inspectOrFollow("web-a", world.pageObj, {
    kind: "act",
    input: { tabId: "web-a", snapshotId: snap.snapshotId, action: "scroll", direction: "down", elementIndex: 0 },
    expiresAt: Date.now() + 5000,
  }, signal).then(res => { settled = true; return res; });

  await Promise.resolve();
  assert.equal(settled, false, "one-shot scroll must await measured smooth movement before replying");
  assert.equal(world.activeRafs(), 1);
  // Mid-animation (~160ms): partway moved, still not settled.
  await world.stepFor(160, 16);
  assert.ok(world.documentElement.scrollTop > 50 && world.documentElement.scrollTop < 400, `expected partial glide, got ${world.documentElement.scrollTop}`);
  assert.equal(settled, false);

  // Finish animation (~360ms duration for 400px step).
  await world.stepFor(300, 16);
  assert.deepEqual(await scrollDone, { acted: true, action: "scroll" });
  assert.equal(world.documentElement.scrollTop, 400, "0.8 * 500px viewport");
  assert.equal(world.activeRafs(), 0);
  assert.equal(world.activeListeners(), 0);
  assert.equal(world.activeObservers(), 0);
  assert.equal(world.timerCalls(), 0);

  // Reduced motion performs an immediate step with zero RAF frames.
  const reduced = createReadingWorld({ reducedMotion: true, rootHeight: 3000, viewportHeight: 500 });
  const rSnap = await inspectOrFollow("web-a", reduced.pageObj, { kind: "inspect", expiresAt: Date.now() + 5000 }, signal);
  assert.deepEqual(
    await inspectOrFollow("web-a", reduced.pageObj, {
      kind: "act",
      input: { tabId: "web-a", snapshotId: rSnap.snapshotId, action: "scroll", direction: "down", elementIndex: 0 },
      expiresAt: Date.now() + 5000,
    }, signal),
    { acted: true, action: "scroll" },
  );
  assert.equal(reduced.documentElement.scrollTop, 400);
  assert.equal(reduced.activeRafs(), 0);
});

test("continuous reading scroll glides ~30px/s, runs one loop at a time, stops cleanly via mode='stop' or stopReadingScript, and never scans DOM per frame", async () => {
  const world = createReadingWorld({ rootHeight: 3000, viewportHeight: 500 });
  const grant = "share-grant-1";
  const inspect = (g = grant) => inspectOrFollow("web-a", world.pageObj, { kind: "inspect", grant: g, expiresAt: Date.now() + 5000 }, signal);

  // Re-share invalidates earlier snapshot for continuous scroll.
  const oldSnap = await inspect("old-grant");
  await assert.rejects(
    inspectOrFollow("web-a", world.pageObj, {
      kind: "act", grant,
      input: { tabId: "web-a", snapshotId: oldSnap.snapshotId, action: "scroll", mode: "continuous", direction: "down", elementIndex: 0 },
      expiresAt: Date.now() + 5000,
    }, signal),
    /The page changed/,
  );

  // Start continuous root reading scroll and verify ~30px/s progress with zero per-frame DOM queries.
  const snap = await inspect();
  let started = false;
  const startPromise = inspectOrFollow("web-a", world.pageObj, {
    kind: "act", grant,
    input: { tabId: "web-a", snapshotId: snap.snapshotId, action: "scroll", mode: "continuous", direction: "down", elementIndex: 0 },
    expiresAt: Date.now() + 5000,
  }, signal).then(r => { started = true; return r; });

  await Promise.resolve();
  assert.equal(started, false, "continuous scroll must wait for real measured movement before replying");
  await world.stepFor(100, 16);
  const startRes = await startPromise;
  assert.deepEqual(startRes, { acted: true, action: "scroll", scrollState: "running" });
  assert.ok(world.documentElement.scrollTop >= 1);
  assert.equal(world.activeRafs(), 1);

  world.resetQueryCount();
  const posBefore = world.documentElement.scrollTop;
  await world.stepFor(1000, 16);
  const movedInOneSec = world.documentElement.scrollTop - posBefore;
  assert.ok(movedInOneSec >= 26 && movedInOneSec <= 34, `expected ~30px/s, got ${movedInOneSec}px/s`);
  assert.equal(world.queryCount(), 0, "idle continuous scroll frames must not scan the DOM");
  assert.equal(world.side.scrollTop, 0, "unrelated pane must never move");

  // Inspect while scrolling keeps the loop alive; starting a second continuous scroll replaces the first (one loop at a time).
  const midSnap = await inspect();
  assert.equal(world.activeRafs(), 1);
  const innerEntry = midSnap.elements.find(e => e.role === "scroll area" && e.name === "Inner thread");
  assert.ok(innerEntry);
  const second = inspectOrFollow("web-a", world.pageObj, {
    kind: "act", grant,
    input: { tabId: "web-a", snapshotId: midSnap.snapshotId, action: "scroll", mode: "continuous", direction: "down", elementIndex: innerEntry.index },
    expiresAt: Date.now() + 5000,
  }, signal);
  await world.stepFor(100, 16);
  assert.deepEqual(await second, { acted: true, action: "scroll", scrollState: "running" });
  assert.equal(world.activeRafs(), 1, "only one reading scroll loop may run at a time");
  const rootPosFrozen = world.documentElement.scrollTop;
  await world.stepFor(400, 16);
  assert.equal(world.documentElement.scrollTop, rootPosFrozen, "replaced root loop must stay stopped");
  assert.ok(world.inner.scrollTop > 5, "new inner loop should advance");
  assert.equal(world.outer.scrollTop, 0, "outer scroll area must not move when inner is targeted");

  // mode="stop" with syntactically valid (already-consumed/stale) snapshotId and no index stops immediately; a second stop has nothing to stop.
  const heard = [];
  const stopRes = await inspectOrFollow("web-a", world.pageObj, {
    kind: "act", grant,
    input: { tabId: "web-a", snapshotId: midSnap.snapshotId, action: "scroll", mode: "stop" },
    expiresAt: Date.now() + 5000,
  }, signal, place => heard.push(place));
  assert.deepEqual(stopRes, { acted: true, action: "scroll", scrollState: "stopped" });
  assert.equal(heard.length, 1);
  assert.equal(heard[0].began, true, "the inner loop had moved the page");
  assert.equal(heard[0].started, midSnap.snapshotId, "the stop names the snapshot the cancelled motion began with");
  await assert.rejects(inspectOrFollow("web-a", world.pageObj, {
    kind: "act", grant,
    input: { tabId: "web-a", snapshotId: midSnap.snapshotId, action: "scroll", mode: "stop" },
    expiresAt: Date.now() + 5000,
  }, signal, place => heard.push(place)), /Nothing was moving/);
  assert.equal(heard.length, 1, "a stop with nothing moving observes nothing");
  assert.equal(world.activeRafs(), 0);
  assert.equal(world.activeListeners(), 0);
  assert.equal(world.activeObservers(), 0);
  assert.equal(world.timerCalls(), 0);

  // A start that has not moved the page yet is cancelled by a stop, credited as a cancellation and reported as never begun.
  const snap3 = await inspect();
  const waiting = inspectOrFollow("web-a", world.pageObj, {
    kind: "act", grant,
    input: { tabId: "web-a", snapshotId: snap3.snapshotId, action: "scroll", mode: "continuous", direction: "down", elementIndex: 0 },
    expiresAt: Date.now() + 5000,
  }, signal);
  const cancelled = waiting.then(() => "started", error => error.message);
  const snap3Stop = await inspectOrFollow("web-a", world.pageObj, {
    kind: "act", grant,
    input: { tabId: "web-a", snapshotId: snap3.snapshotId, action: "scroll", mode: "stop" },
    expiresAt: Date.now() + 5000,
  }, signal, place => heard.push(place));
  assert.deepEqual(snap3Stop, { acted: true, action: "scroll", scrollState: "stopped" });
  assert.equal(heard.length, 2);
  assert.equal(heard[1].began, false);
  assert.equal(heard[1].started, snap3.snapshotId);
  assert.equal(await cancelled, "This action is unavailable in the Jarvis reading pane.", "the start this stop cancelled is refused");
  assert.equal(world.activeRafs(), 0);

  // stopReadingScript returns false when idle, and true + immediate full cleanup when active.
  assert.equal(await world.pageObj.evaluate(stopReadingScript), false);
  const snap2 = await inspect();
  const run2 = inspectOrFollow("web-a", world.pageObj, {
    kind: "act", grant,
    input: { tabId: "web-a", snapshotId: snap2.snapshotId, action: "scroll", mode: "continuous", direction: "down", elementIndex: 0 },
    expiresAt: Date.now() + 5000,
  }, signal);
  await world.stepFor(100, 16);
  await run2;
  assert.equal(world.activeRafs(), 1);
  assert.equal(await world.pageObj.evaluate(stopReadingScript), true);
  assert.equal(world.activeRafs(), 0);
  assert.equal(world.activeListeners(), 0);
  assert.equal(world.activeObservers(), 0);
  assert.equal(await world.pageObj.evaluate(stopReadingScript), false);
});

test("continuous reading scroll cancels on manual input, visibility/pagehide, URL/target removal, lock/modal, edge, and later actions", async () => {
  const grant = "share-grant-2";

  async function startContinuous(world, targetPicker = s => s.elements[0].index) {
    const snap = await inspectOrFollow("web-a", world.pageObj, { kind: "inspect", grant, expiresAt: Date.now() + 5000 }, signal);
    const p = inspectOrFollow("web-a", world.pageObj, {
      kind: "act", grant,
      input: { tabId: "web-a", snapshotId: snap.snapshotId, action: "scroll", mode: "continuous", direction: "down", elementIndex: targetPicker(snap) },
      expiresAt: Date.now() + 5000,
    }, signal);
    await world.stepFor(100, 16);
    await p;
    assert.equal(world.activeRafs(), 1);
    return snap;
  }

  // 1. Manual wheel, touchstart, pointerdown, keydown, and external scrollbar drift each cancel immediately.
  for (const eventName of ["wheel", "touchstart", "pointerdown", "keydown"]) {
    const w = createReadingWorld();
    await startContinuous(w);
    w.winEvents.dispatch(eventName);
    assert.equal(w.activeRafs(), 0, `${eventName} must cancel immediately`);
    assert.equal(w.activeListeners(), 0);
    assert.equal(w.activeObservers(), 0);
  }
  {
    const w = createReadingWorld();
    await startContinuous(w);
    w.documentElement.scrollTop += 40;
    await w.stepFrame(16);
    assert.equal(w.activeRafs(), 0, "external scroll drift must cancel");
  }

  // 2. pagehide and visibilitychange cancel immediately.
  {
    const w = createReadingWorld();
    await startContinuous(w);
    w.winEvents.dispatch("pagehide");
    assert.equal(w.activeRafs(), 0, "pagehide must cancel");
  }
  {
    const w = createReadingWorld();
    await startContinuous(w);
    w.document.hidden = true;
    w.document.visibilityState = "hidden";
    w.docEvents.dispatch("visibilitychange");
    assert.equal(w.activeRafs(), 0, "visibilitychange to hidden must cancel");
  }

  // 3. URL change and inner target removal cancel cleanly.
  {
    const w = createReadingWorld();
    await startContinuous(w);
    w.location.href = "https://example.com/other";
    await w.stepFrame(16);
    assert.equal(w.activeRafs(), 0, "URL change must cancel");
  }
  {
    const w = createReadingWorld();
    await startContinuous(w, s => s.elements.find(e => e.name === "Inner thread").index);
    w.inner.remove();
    await w.stepFrame(16);
    assert.equal(w.activeRafs(), 0, "detached target must cancel");
  }

  // 4. Overflow lock and opening a blocking modal dialog cancel without scanning every idle frame.
  {
    const w = createReadingWorld();
    await startContinuous(w);
    w.body.style.overflowY = "hidden";
    await w.stepFrame(16);
    assert.equal(w.activeRafs(), 0, "body overflow lock must cancel");
  }
  {
    const w = createReadingWorld();
    await startContinuous(w);
    const modal = w.makeElement("dialog", { attrs: { open: "" }, rect: { left: 20, top: 20, width: 300, height: 200 } });
    w.body.append(modal);
    w.emitMutation([{ type: "childList", addedNodes: [modal] }]);
    assert.equal(w.activeRafs(), 0, "blocking modal dialog must cancel immediately");
  }

  // 5. Reaching an inner container's edge stops cleanly without transferring to outer or root.
  {
    const w = createReadingWorld();
    w.inner.scrollTop = w.inner.scrollHeight - w.inner.clientHeight - 4;
    await startContinuous(w, s => s.elements.find(e => e.name === "Inner thread").index);
    await w.stepFor(400, 16);
    assert.equal(w.activeRafs(), 0, "reaching edge must auto-stop");
    assert.equal(w.outer.scrollTop, 0, "edge auto-stop must not transfer to outer scroller");
    assert.equal(w.documentElement.scrollTop, 0, "edge auto-stop must not transfer to root scroller");
  }

  // 6. A later action (wait / click) cancels an active continuous loop.
  {
    const w = createReadingWorld();
    await startContinuous(w);
    const fresh = await inspectOrFollow("web-a", w.pageObj, { kind: "inspect", grant, expiresAt: Date.now() + 5000 }, signal);
    assert.equal(w.activeRafs(), 1, "inspect alone keeps reading scroll running");
    await inspectOrFollow("web-a", w.pageObj, {
      kind: "act", grant,
      input: { tabId: "web-a", snapshotId: fresh.snapshotId, action: "wait", waitMs: 0 },
      expiresAt: Date.now() + 5000,
    }, signal);
    assert.equal(w.activeRafs(), 0, "later action must cancel active reading scroll");
  }
});
