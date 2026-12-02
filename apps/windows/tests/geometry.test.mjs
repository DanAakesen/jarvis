import test from "node:test";
import assert from "node:assert/strict";
import {
  EDGES,
  anchorFor,
  nativeEnvelope,
  widgetLayout,
  nearestDock,
  DOCK_REACH,
  REST_RETRACTION,
  ORB_SIZE,
  dockTranslation,
  headerOffsets,
  CHAT_PANEL_HEIGHT,
  CHAT_ROW_WIDTH,
  fullAppBounds,
  replyLayout,
} from "../shared/geometry.mjs";
const displays = [
  { x: 0, y: 0, width: 1920, height: 1040 },
  { x: -2560, y: -300, width: 2560, height: 1400 },
  { x: 1920, y: 120, width: 1366, height: 728 },
  { x: 0, y: 0, width: 360, height: 560 },
];
test("Chat, collapsed replies and full app remain within every monitor work area", () => {
  for (const area of displays) {
    const full = fullAppBounds(area);
    assert(full.x >= area.x && full.y >= area.y);
    assert(full.x + full.width <= area.x + area.width);
    assert(full.y + full.height <= area.y + area.height);
    for (const edge of EDGES)
      for (const ratio of [0, 0.5, 1]) {
        const { bounds, anchor, side } = nativeEnvelope(area, edge, ratio);
        const open = widgetLayout(
          bounds,
          anchor,
          side,
          "open",
          edge,
          CHAT_PANEL_HEIGHT,
          CHAT_ROW_WIDTH,
        );
        assert(open.y >= 0 && open.y + open.height <= bounds.height);
        assert(
          (open.width - 16 - 12 - 72 - 64) / 4 >= 44,
          "Chat keeps four usable navigation targets beside its two caption controls",
        );
        for (const mini of [false, true]) {
          const header = widgetLayout(
            bounds,
            anchor,
            side,
            mini ? "hover" : "rest",
            edge,
          );
          const bubble = replyLayout(bounds, anchor, edge, header, mini);
          assert(bubble.x >= 0 && bubble.y >= 0);
          assert(bubble.x + bubble.width <= bounds.width);
          assert(bubble.y + bubble.height <= bounds.height);
          if (edge === "bottom") assert(bubble.above);
        }
      }
  }
});
for (const area of displays)
  for (const edge of EDGES)
    for (const ratio of [0, 0.5, 1]) {
      test("In bounds: " + JSON.stringify({ area, edge, ratio }), () => {
        const { bounds, anchor, side } = nativeEnvelope(area, edge, ratio);
        const vertical = edge === "left" || edge === "right";
        const collarCentre = vertical ? anchor.y : anchor.x;
        const collarSpace = vertical ? bounds.height : bounds.width;
        assert(
          collarCentre - DOCK_REACH >= 0,
          "Native window must not clip the first tapered shoulder",
        );
        assert(
          collarCentre + DOCK_REACH <= collarSpace,
          "Native window must not clip the second tapered shoulder",
        );
        assert(bounds.x >= area.x && bounds.y >= area.y);
        assert(
          bounds.x + bounds.width <= area.x + area.width &&
            bounds.y + bounds.height <= area.y + area.height,
        );
        for (const mode of ["rest", "hover", "open"]) {
          const r = widgetLayout(bounds, anchor, side, mode, edge);
          assert(r.x >= 0 && r.y >= 0);
          assert(
            r.x + r.width <= bounds.width && r.y + r.height <= bounds.height,
          );
        }
        const hover = widgetLayout(bounds, anchor, side, "hover", edge);
        const open = widgetLayout(bounds, anchor, side, "open", edge);
        assert.equal(hover.width, open.width);
        assert.equal(hover.x, open.x);
        assert(
          open.y <= hover.y,
          "Opening only lifts, never moves below the anchor",
        );
      });
    }
test("Snapping works on negative-coordinate monitors", () => {
  const area = displays[1];
  for (const edge of EDGES) {
    const point = anchorFor(area, edge, 0.5);
    assert.equal(nearestDock(point, area).edge, edge);
  }
});
test("Side rows keep their edge while the centered orb moves inward", () => {
  for (const area of displays)
    for (const edge of EDGES)
      for (const ratio of [0.1, 0.5, 0.9]) {
        const { bounds, anchor, side } = nativeEnvelope(area, edge, ratio);
        const rest = widgetLayout(bounds, anchor, side, "rest", edge);
        const hover = widgetLayout(bounds, anchor, side, "hover", edge);
        const vertical = edge === "top" || edge === "bottom";
        const orbX = (r) => r.x + r.width / 2;
        if (vertical) assert.equal(orbX(rest), orbX(hover));
        else if (edge === "left") {
          assert.equal(rest.x, hover.x);
          assert(orbX(hover) > orbX(rest));
        } else {
          assert.equal(rest.x + rest.width, hover.x + hover.width);
          assert(orbX(hover) < orbX(rest));
        }
        const orbY = (r) => r.y + headerOffsets(r.height, edge).orbTop;
        assert.equal(orbY(rest), orbY(hover));
      }
});

test("Top and bottom rows remain centered at corners with usable action targets", () => {
  for (const area of displays)
    for (const edge of ["top", "bottom"])
      for (const ratio of [0, 0.5, 1]) {
        const { bounds, anchor, side } = nativeEnvelope(area, edge, ratio);
        for (const mode of ["hover", "open"]) {
          const r = widgetLayout(bounds, anchor, side, mode, edge);
          assert.equal(r.x + r.width / 2, anchor.x);
          assert(
            r.width - 16 - 8 - 64 >= 4 * 44,
            "All four options need usable hit targets",
          );
          const offsets = headerOffsets(r.height, edge);
          assert.equal(offsets.orbTop, offsets.rowTop);
          assert.equal(r.y + offsets.orbTop + 32, anchor.y);
          if (mode === "open") {
            assert.equal(
              edge === "top"
                ? offsets.bodyTop - offsets.rowTop
                : offsets.rowTop - offsets.bodyHeight,
              edge === "top" ? 64 : 0,
            );
          }
        }
      }
});

test("Rest exposes about two thirds of the orb and hover restores its full hit area", () => {
  for (const area of displays)
    for (const edge of EDGES)
      for (const ratio of [0.1, 0.5, 0.9]) {
        const { bounds, anchor } = nativeEnvelope(area, edge, ratio);
        const delta = dockTranslation(edge, REST_RETRACTION);
        const centre = { x: anchor.x + delta.x, y: anchor.y + delta.y };
        const distance =
          edge === "left"
            ? centre.x
            : edge === "right"
              ? bounds.width - centre.x
              : edge === "top"
                ? centre.y
                : bounds.height - centre.y;
        const visibleFraction = (distance + ORB_SIZE / 2) / ORB_SIZE;
        assert(visibleFraction > 0.6 && visibleFraction < 0.7);
        const expanded = dockTranslation(edge, 0);
        assert.equal(expanded.x || 0, 0);
        assert.equal(expanded.y || 0, 0);
        assert(
          anchor.x - ORB_SIZE / 2 >= 0 &&
            anchor.x + ORB_SIZE / 2 <= bounds.width,
        );
        assert(
          anchor.y - ORB_SIZE / 2 >= 0 &&
            anchor.y + ORB_SIZE / 2 <= bounds.height,
        );
      }
});
