import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  createWindowChrome,
  installTitlebarDoubleClick,
} from "../electron/window-chrome.mjs";

const normal = { x: 230, y: 80, width: 1120, height: 820 };
const workArea = { x: 0, y: 0, width: 1920, height: 1040 };
function fixture() {
  const state = {
    fullApp: true,
    destroyed: false,
    nativeMaximized: false,
    bounds: { ...normal },
    resizable: true,
    notifications: [],
  };
  let handler;
  const window = {
    isMaximized: () => state.nativeMaximized,
    isDestroyed: () => state.destroyed,
    getBounds: () => ({ ...state.bounds }),
    setBounds(bounds) {
      state.bounds = { ...bounds };
    },
    setResizable(value) {
      state.resizable = value;
    },
    unmaximize() {
      state.nativeMaximized = false;
    },
    hookWindowMessage(message, callback) {
      assert.equal(message, 0xa3);
      handler = callback;
    },
  };
  const chrome = createWindowChrome(
    window,
    () => workArea,
    (value) => state.notifications.push(value),
  );
  installTitlebarDoubleClick(window, () => state.fullApp, chrome);
  return {
    state,
    chrome,
    doubleClick(hitTest = 2) {
      const buffer = Buffer.alloc(8);
      buffer.writeUInt32LE(hitTest);
      handler(buffer);
    },
  };
}

test("fractional-DPI frame rounding does not grow the restored window", () => {
  let bounds = { ...normal };
  const chrome = createWindowChrome(
    {
      isDestroyed: () => false,
      isMaximized: () => false,
      getBounds: () => ({ ...bounds }),
      setResizable() {},
      setBounds(value) {
        bounds = { ...value, width: value.width + 2, height: value.height + 2 };
      },
    },
    () => workArea,
    () => {},
  );
  for (let turn = 0; turn < 3; turn++) {
    chrome.toggle();
    assert.deepEqual(bounds, workArea);
    chrome.toggle();
    assert.deepEqual(bounds, normal);
  }
});

test("transparent window caption double-click maximizes and restores while native state stays false", async () => {
  const f = fixture();
  f.doubleClick();
  await nextTurn();
  assert.equal(f.chrome.isMaximized(), true);
  assert.equal(f.state.nativeMaximized, false);
  assert.deepEqual(f.state.bounds, workArea);
  assert.equal(f.state.resizable, false);
  f.doubleClick();
  await nextTurn();
  assert.deepEqual(f.state.bounds, normal);
  assert.equal(f.chrome.isMaximized(), false);
  assert.equal(f.state.resizable, true);
  assert.deepEqual(f.state.notifications, [true, false]);
});

test("caption snapshot survives default Windows bounds changes and shares the button toggle", async () => {
  const f = fixture();
  f.doubleClick();
  f.state.bounds = { ...workArea };
  await nextTurn();
  assert.equal(f.chrome.toggle(), false);
  assert.deepEqual(f.state.bounds, normal);
  assert.equal(f.chrome.toggle(), true);
  f.chrome.restore();
  assert.deepEqual(f.state.bounds, normal);
});

test("widget captions and non-caption double clicks do not maximize", async () => {
  const f = fixture();
  f.doubleClick(1);
  f.state.fullApp = false;
  f.doubleClick();
  await nextTurn();
  assert.deepEqual(f.state.notifications, []);
  assert.deepEqual(f.state.bounds, normal);
});

test("queued caption actions stop when closing or returning to the widget", async () => {
  for (const field of ["destroyed", "fullApp"]) {
    const f = fixture();
    f.doubleClick();
    f.state[field] = field === "destroyed";
    await nextTurn();
    assert.deepEqual(f.state.notifications, []);
  }
});
