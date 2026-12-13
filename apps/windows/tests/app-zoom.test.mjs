import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readZoom, registerAppZoom, zoomAction } from "../electron/app-zoom.mjs";

const key = (key, code, more = {}) => ({ type: "keyDown", control: true, key, code, ...more });

test("Ctrl with plus, minus or zero zooms on Danish and US keyboards, and AltGr never does", () => {
  assert.equal(zoomAction(key("+", "Minus")), "in"); // Danish plus key
  assert.equal(zoomAction(key("+", "Equal", { shift: true })), "in"); // US Shift+=
  assert.equal(zoomAction(key("=", "Equal")), "in"); // US Ctrl+= without Shift
  assert.equal(zoomAction(key("+", "NumpadAdd")), "in");
  assert.equal(zoomAction(key("-", "Slash")), "out");
  assert.equal(zoomAction(key("0", "Digit0")), "reset");
  assert.equal(zoomAction(key("=", "Digit0", { shift: true })), null); // Danish Shift+0
  assert.equal(zoomAction(key("+", "Minus", { alt: true })), null);
  assert.equal(zoomAction({ ...key("+", "Minus"), control: false }), null);
  assert.equal(zoomAction({ ...key("+", "Minus"), type: "keyUp" }), null);
});

test("the desktop window zooms in steps within limits and remembers it; the widget stays at 100%", () => {
  const folder = mkdtempSync(join(tmpdir(), "jarvis-zoom-"));
  try {
    const file = join(folder, "window-zoom.json");
    const handlers = {}, applied = [];
    let desktop = true, clock = 0;
    const contents = { isDestroyed: () => false, on: (name, handler) => { handlers[name] = handler; }, setZoomFactor: (value) => applied.push(value) };
    const zoom = registerAppZoom({ contents, file, desktop: () => desktop, now: () => clock });
    let prevented = 0;
    const wheel = (direction) => { clock += 100; handlers["zoom-changed"]({}, direction); clock += 2; handlers["zoom-changed"]({}, direction); };
    const press = (input) => handlers["before-input-event"]({ preventDefault: () => prevented++ }, input);

    press(key("+", "Minus"));
    wheel("in");
    assert.deepEqual(applied, [1.1, 1.25]);
    assert.equal(readZoom(file), 1.25);
    for (let turn = 0; turn < 20; turn++) wheel("out");
    assert.equal(applied.at(-1), 0.5);
    press(key("0", "Digit0"));
    assert.equal(readZoom(file), 1);

    press(key("+", "Minus"));
    desktop = false;
    zoom.apply();
    const before = applied.length;
    press(key("+", "Minus"));
    wheel("in");
    assert.equal(applied.at(-1), 1);
    assert.equal(applied.length, before);
    assert.equal(prevented, 4);
    press(key("a", "KeyA"));
    assert.equal(prevented, 4);

    desktop = true;
    zoom.apply();
    assert.equal(applied.at(-1), 1.1);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
