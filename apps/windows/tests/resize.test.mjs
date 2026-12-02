import test from "node:test";
import assert from "node:assert/strict";
import { nativeEnvelope, widgetLayout } from "../shared/geometry.mjs";
import {
  resizeLimits,
  resizedWidget,
  validWidgetSize,
} from "../shared/resize.mjs";

const area = { x: -1920, y: -120, width: 1920, height: 1040 };
const limits = {
  minWidth: 360,
  minHeight: 320,
  maxWidth: 1000,
  maxHeight: 900,
};
const start = { width: 484, height: 478 };

test("free edges follow pointer direction; top/bottom widths keep the orb centered", () => {
  for (const [edge, handle, delta, expected] of [
    ["left", "se", { x: 80, y: 60 }, { width: 564, height: 538 }],
    ["right", "sw", { x: -80, y: 60 }, { width: 564, height: 538 }],
    ["top", "se", { x: 80, y: 60 }, { width: 644, height: 538 }],
    ["bottom", "nw", { x: -80, y: -60 }, { width: 644, height: 538 }],
  ])
    assert.deepEqual(
      resizedWidget(start, handle, delta, edge, limits),
      expected,
    );
});

test("size limits protect controls and work-area boundaries on offset monitors", () => {
  const frame = { x: -1912, y: 100, ...start };
  const bounds = resizeLimits(frame, area, "left");
  assert.deepEqual(bounds, {
    minWidth: 360,
    minHeight: 320,
    maxWidth: 1904,
    maxHeight: 812,
  });
  assert.deepEqual(
    resizedWidget(start, "se", { x: 10000, y: 10000 }, "left", bounds),
    { width: 1904, height: 812 },
  );
  assert.deepEqual(
    resizedWidget(start, "se", { x: -10000, y: -10000 }, "left", bounds),
    { width: 360, height: 320 },
  );
  const narrow = resizeLimits(
    { x: 8, y: 8, width: 344, height: 304 },
    { x: 0, y: 0, width: 360, height: 320 },
    "top",
  );
  assert.equal(narrow.minWidth, narrow.maxWidth);
  assert.equal(narrow.minHeight, narrow.maxHeight);
});

test("custom native envelopes and content remain inside all docked work areas", () => {
  for (const display of [
    area,
    { x: 1920, y: 140, width: 1366, height: 728 },
    { x: 0, y: 0, width: 390, height: 640 },
  ])
    for (const edge of ["left", "right", "top", "bottom"])
      for (const ratio of [0, 0.5, 1])
        for (const size of [
          { width: 360, height: 320 },
          { width: 800, height: 650 },
          { width: 1800, height: 1000 },
        ]) {
          const { bounds, anchor, side } = nativeEnvelope(
            display,
            edge,
            ratio,
            size,
          );
          assert(bounds.x >= display.x && bounds.y >= display.y);
          assert(bounds.x + bounds.width <= display.x + display.width);
          assert(bounds.y + bounds.height <= display.y + display.height);
          const frame = widgetLayout(
            bounds,
            anchor,
            side,
            "open",
            edge,
            size.height - 64,
            size.width,
          );
          assert(frame.x >= 0 && frame.y >= 0);
          assert(
            frame.x + frame.width <= bounds.width &&
              frame.y + frame.height <= bounds.height,
          );
          if (["top", "bottom"].includes(edge))
            assert.equal(frame.x + frame.width / 2, anchor.x);
        }
});

test("resize preferences reject invalid or unbounded dimensions", () => {
  assert(validWidgetSize(start));
  for (const size of [
    null,
    {},
    { width: "484", height: 478 },
    { width: Infinity, height: 478 },
    { width: 484, height: 0 },
    { width: 40000, height: 478 },
  ])
    assert(!validWidgetSize(size));
});

test("shrinking a tall side widget preserves its visible header across native envelope moves", () => {
  for (const edge of ["left", "right"])
    for (const ratio of [0.1, 0.9]) {
      const large = { width: 680, height: 900 };
      const before = nativeEnvelope(area, edge, ratio, large);
      const frame = widgetLayout(
        before.bounds,
        before.anchor,
        before.side,
        "open",
        edge,
        large.height - 64,
        large.width,
      );
      const top = before.bounds.y + frame.y;
      const resizedRatio = (top + 32 - area.y) / area.height;
      const smaller = { width: 620, height: 520 };
      const after = nativeEnvelope(area, edge, resizedRatio, smaller);
      const next = widgetLayout(
        after.bounds,
        after.anchor,
        after.side,
        "open",
        edge,
        smaller.height - 64,
        smaller.width,
      );
      assert(Math.abs(after.bounds.y + next.y - top) < 0.01);
    }
});
