import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const read = path => readFile(new URL(path, import.meta.url), "utf8");
const [worker, executor] = await Promise.all([read("../chrome-extension/service-worker.js"), read("../pc-host/Core/BrowserExecutor.cs")]);

// Runs the real service worker against a fake Chrome with two windows showing same-titled tabs.
// A null lastFocused or windows makes that Chrome call fail.
async function ask(request, { lastFocused = { id: 7, focused: true }, windows = [], created = [],
  update = async id => ({ id, focused: true }), failCreate = false } = {}) {
  const event = { addListener() {} }, tab = (id, windowId, active) => ({ id, windowId, active, title: "Budget", url: "https://example.com/" + id });
  const known = value => async () => { if (!value) throw new Error("No window"); return value; };
  let receive, answer;
  const answered = new Promise(resolve => { answer = resolve; });
  vm.runInNewContext(worker, {
    TextEncoder, URL, setTimeout: () => 0, clearTimeout() {},
    chrome: {
      runtime: { onStartup: event, onInstalled: event, connectNative: () => ({
        onMessage: { addListener: listener => { receive = listener; } }, onDisconnect: event, postMessage: answer }) },
      tabs: { onRemoved: event, query: async () => [tab(1, 7, false), tab(2, 7, true), tab(3, 8, true)],
        create: async ({ url }) => {
          if (failCreate) throw new Error("creation failed");
          created.push(url);
          return { id: 40, windowId: 8, url };
        } },
      windows: { WINDOW_ID_NONE: -1, getLastFocused: known(lastFocused), getAll: known(windows), update },
      debugger: { onDetach: event, attach: async () => {}, detach: async () => {}, sendCommand: async () => ({}) },
      scripting: { executeScript: async () => {} },
      alarms: { onAlarm: event, create() {} },
    },
  });
  receive({ id: "11111111-1111-4111-8111-111111111111", ...request });
  return JSON.parse(JSON.stringify(await answered));
}

const focused = async (options, offset = 0, limit = 20) => (await ask({ type: "list_tabs", offset, limit }, options))
  .result.tabs.filter(tab => tab.focused).map(tab => tab.id);

test("only the selected tab of the window that is in front is reported focused", async () => {
  assert.deepEqual(await focused(), ["tab_2"]);
  assert.deepEqual(await focused({ lastFocused: { id: 8, focused: true } }), ["tab_3"]);
  // Another app or Chrome profile is in front, even if it happens to show the same title.
  assert.deepEqual(await focused({ lastFocused: { id: 7, focused: false } }), []);
});

test("an unreadable last-focused window never leaves several tabs focused", async () => {
  const windows = (...ids) => ({ lastFocused: null, windows: [7, 8].map(id => ({ id, focused: ids.includes(id) })) });
  assert.deepEqual(await focused(windows(8)), ["tab_3"]);
  assert.deepEqual([...await focused(windows(8), 0, 2), ...await focused(windows(8), 2, 2)], ["tab_3"]);
  assert.deepEqual(await focused(windows()), []);
  assert.deepEqual(await focused(windows(7, 8)), []);
  assert.deepEqual(await focused({ lastFocused: null, windows: null }), []);
});

test("an open names the tab it created only when the desktop asks", async () => {
  const created = [], open = { type: "open_url", url: "https://example.com/" };
  const named = await ask({ ...open, identify: true }, { created });
  assert.deepEqual(named.result, { opened: true, focused: true, tabId: "tab_40" });
  // A desktop app from before this asks without the field and accepts only these two.
  assert.deepEqual((await ask(open, { created })).result, { opened: true, focused: true });
  assert.equal(created.length, 2);
  assert.equal((await ask({ ...open, identify: "yes" }, { created })).error, "not_allowed");
  assert.equal(created.length, 2);
});

test("a failed focus never erases a created tab or triggers a second open", async () => {
  const open = { type: "open_url", url: "https://example.com/", identify: true };
  for (const update of [async () => { throw new Error("not_allowed"); }, async () => ({ id: 8, focused: false })]) {
    const created = [];
    assert.deepEqual((await ask(open, { created, update })).result, { opened: true, focused: false, tabId: "tab_40" });
    assert.deepEqual(created, [open.url]);
  }
  const created = [];
  assert.equal((await ask(open, { created, failCreate: true })).error, "not_created");
  assert.deepEqual(created, []);
});

test("the desktop's focused-field check is one the extension runs", async () => {
  const expression = executor.match(/FocusedSensitiveExpression = """\r?\n([\s\S]*?)"""/)[1].trim();
  const answer = await ask({ type: "cdp", tabId: "tab_2", method: "Runtime.evaluate",
    parameters: { expression, objectGroup: "jarvis-22222222-2222-4222-8222-222222222222", returnByValue: false, awaitPromise: false } });
  assert.equal(answer.type, "result");
});
