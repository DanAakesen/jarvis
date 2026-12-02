import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readDockPreference,
  restoreDock,
  saveDockPreference,
} from "../electron/dock-preference.mjs";
import { nativeEnvelope } from "../shared/geometry.mjs";

const monitors = [{ id: 11 }, { id: 22 }];
test("widget size round-trips with the dock; invalid sizes preserve the saved preference", () => {
  const directory = mkdtempSync(join(tmpdir(), "jarvis-resize-"));
  const file = join(directory, "window-placement.json");
  const location = {
    displayId: 22,
    edge: "bottom",
    ratio: 0.6,
    size: { width: 620, height: 550 },
  };
  try {
    saveDockPreference(file, location);
    assert.deepEqual(
      restoreDock(readDockPreference(file), monitors, 11),
      location,
    );
    assert.throws(() =>
      saveDockPreference(file, {
        ...location,
        size: { width: Infinity, height: 550 },
      }),
    );
    assert.deepEqual(
      restoreDock(readDockPreference(file), monitors, 11),
      location,
    );
    const { size, ...dock } = location;
    assert.deepEqual(
      restoreDock(
        { version: 1, ...location, size: { width: 0, height: 550 } },
        monitors,
        11,
      ),
      dock,
    );
  } finally {
    unlinkSync(file);
    rmdirSync(directory);
  }
});
test("last dock survives writing, rereading and replacement on every edge", () => {
  const directory = mkdtempSync(join(tmpdir(), "jarvis-dock-"));
  const file = join(directory, "window-placement.json");
  try {
    assert.equal(readDockPreference(file), null);
    for (const [index, edge] of ["left", "top", "right", "bottom"].entries()) {
      const location = { displayId: 22, edge, ratio: index / 4 };
      saveDockPreference(file, location);
      assert.deepEqual(
        restoreDock(readDockPreference(file), monitors, 11),
        location,
      );
    }
  } finally {
    rmSync(directory, { recursive: true });
  }
});
test("an unplugged monitor keeps the chosen edge and relative position on the primary display", () => {
  const restored = restoreDock(
    { version: 1, displayId: 22, edge: "left", ratio: 0.73 },
    [{ id: 11 }],
    11,
  );
  assert.deepEqual(restored, { displayId: 11, edge: "left", ratio: 0.73 });
  const area = { x: -1920, y: -120, width: 1920, height: 1040 };
  const { bounds } = nativeEnvelope(area, restored.edge, restored.ratio);
  assert(bounds.x >= area.x && bounds.y >= area.y);
  assert(bounds.x + bounds.width <= area.x + area.width);
  assert(bounds.y + bounds.height <= area.y + area.height);
});
test("invalid or obsolete position settings fall back without losing access to the widget", () => {
  for (const saved of [
    null,
    {},
    { version: 2 },
    ...[NaN, Infinity, -0.1, 1.1, "0.5"].map((ratio) => ({
      version: 1,
      displayId: 22,
      edge: "top",
      ratio,
    })),
    { version: 1, displayId: 22, edge: "elsewhere", ratio: 0.5 },
  ]) {
    assert.deepEqual(restoreDock(saved, monitors, 11), {
      displayId: 11,
      edge: "right",
      ratio: 0.42,
    });
  }
});
test("corrupt and oversized position files are ignored; invalid writes do not replace good state", () => {
  const directory = mkdtempSync(join(tmpdir(), "jarvis-dock-"));
  const file = join(directory, "window-placement.json");
  try {
    for (const contents of ["{", "null", " ".repeat(5000)]) {
      writeFileSync(file, contents);
      assert.equal(readDockPreference(file), null);
    }
    const saved = { displayId: 22, edge: "bottom", ratio: 0.25 };
    saveDockPreference(file, saved);
    assert.throws(() => saveDockPreference(file, { ...saved, ratio: NaN }));
    assert.deepEqual(
      restoreDock(readDockPreference(file), monitors, 11),
      saved,
    );
  } finally {
    rmSync(directory, { recursive: true });
  }
});
