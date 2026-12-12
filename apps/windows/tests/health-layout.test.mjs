import test from "node:test";
import assert from "node:assert/strict";
import { fromFlow, normalize, place, put, resize, rowsFor, snap, untouched } from "../src/health/health-layout.mjs";

test("the Health arrangement: places read from the page, a move, a resize and what is stored", () => {
  // Rows are 72 high with a 12 gap: a panel 300 high needs four of them.
  assert.equal(rowsFor(300, 12), 4);
  const places = fromFlow([{ title: "Year", w: 12, height: 300 }, { title: "Day", w: 3, height: 400 }, { title: "Session", w: 9, height: 400 }], 12);
  assert.deepEqual(places, { Year: { x: 1, y: 1, w: 12, h: 4 }, Day: { x: 1, y: 5, w: 3, h: 5 }, Session: { x: 4, y: 5, w: 9, h: 5 } });
  // Day dropped on the top row keeps its place; the panels in its way move down.
  const moved = put(places, "Day", { x: 1, y: 1 });
  assert.deepEqual([moved.Day.y, moved.Year.y, moved.Session.y], [1, 6, 10]);
  // From the top left corner the bottom right corner is the fixed point.
  assert.deepEqual(resize(places, "Session", "nw", { w: 6, h: 3 }).Session, { x: 7, y: 7, w: 6, h: 3 });
  assert.deepEqual(snap({ x: 500, y: 240, column: 89, gap: 12 }), { w: 5, h: 3 });
  // A panel the arrangement does not know takes the first gap; a removed one has no place.
  const shown = place({ items: { Year: places.Year }, hidden: ["Day"] }, [{ title: "Year", w: 12 }, { title: "Day", w: 3 }, { title: "New", w: 6 }]);
  assert.deepEqual(shown, { Year: places.Year, New: { x: 1, y: 5, w: 6, h: 4 } });
  const kept = normalize({ overview: { items: { Day: { x: 1, y: 2, w: 3, h: 4 }, Bad: { x: 0, y: 1, w: 40, h: 1 } }, hidden: "x" }, bad: 3 });
  assert.deepEqual(kept, { overview: { items: { Day: { x: 1, y: 2, w: 3, h: 4 } }, hidden: [] } });
  assert.equal(untouched(undefined), true);
  assert.equal(untouched(kept.overview), false);
});
