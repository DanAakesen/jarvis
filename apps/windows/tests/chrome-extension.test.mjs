import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const read = path => readFile(new URL(path, import.meta.url), "utf8");
const [worker, executor] = await Promise.all([read("../chrome-extension/service-worker.js"), read("../pc-host/Core/BrowserExecutor.cs")]);

// Runs the real service worker against a fake Chrome and returns its answer to one native request.
async function ask(request, { windowFocused = true } = {}) {
  const event = { addListener() {} }, tab = (id, active) => ({ id, windowId: 7, active, title: "Budget", url: "https://example.com/" + id });
  let receive, answer;
  const answered = new Promise(resolve => { answer = resolve; });
  vm.runInNewContext(worker, {
    TextEncoder, URL, setTimeout: () => 0, clearTimeout() {},
    chrome: {
      runtime: { onStartup: event, onInstalled: event, connectNative: () => ({
        onMessage: { addListener: listener => { receive = listener; } }, onDisconnect: event, postMessage: answer }) },
      tabs: { onRemoved: event, query: async () => [tab(1, false), tab(2, true)] },
      windows: { WINDOW_ID_NONE: -1, getLastFocused: async () => ({ id: 7, focused: windowFocused }) },
      debugger: { onDetach: event, attach: async () => {}, detach: async () => {}, sendCommand: async () => ({}) },
      scripting: { executeScript: async () => {} },
      alarms: { onAlarm: event, create() {} },
    },
  });
  receive({ id: "11111111-1111-4111-8111-111111111111", ...request });
  return JSON.parse(JSON.stringify(await answered));
}

test("only the selected tab of the window that is in front is reported focused", async () => {
  const focused = async options => (await ask({ type: "list_tabs", offset: 0, limit: 20 }, options))
    .result.tabs.filter(tab => tab.focused).map(tab => tab.id);
  assert.deepEqual(await focused(), ["tab_2"]);
  // Another app or Chrome profile is in front, even if it happens to show the same title.
  assert.deepEqual(await focused({ windowFocused: false }), []);
});

test("the desktop's focused-field check is one the extension runs", async () => {
  const expression = executor.match(/FocusedSensitiveExpression = """\r?\n([\s\S]*?)"""/)[1].trim();
  const answer = await ask({ type: "cdp", tabId: "tab_2", method: "Runtime.evaluate",
    parameters: { expression, objectGroup: "jarvis-22222222-2222-4222-8222-222222222222", returnByValue: false, awaitPromise: false } });
  assert.equal(answer.type, "result");
});
