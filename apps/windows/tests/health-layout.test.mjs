import test from "node:test";
import assert from "node:assert/strict";
import { fromFlow, normalize, place, put, resize, rowsFor, snap, untouched } from "../src/design/panel-layout.mjs";

test("panel placement, half steps and corner resizing use the same grid at every density", () => {
  for (const gap of [8, 10.8, 12, 15]) {
    const column = (1200 + gap) / 24 - gap;
    const step = (72 + gap) / 2;
    assert.deepEqual(snap({ x: column + gap, y: -step, column, gap }), { dx: 1, dy: -1 });
    assert.equal(rowsFor(4 * 72 + 3 * gap, gap), 8);
  }
  const places = fromFlow([{ title: "Year", w: 24, height: 300 }, { title: "Day", w: 6, height: 400 }, { title: "Session", w: 18, height: 400 }], 12);
  assert.deepEqual(places, { Year: { x: 1, y: 1, w: 24, h: 8 }, Day: { x: 1, y: 9, w: 6, h: 10 }, Session: { x: 7, y: 9, w: 18, h: 10 } });
  const moved = put(places, "Day", { x: 1, y: 1 });
  assert.deepEqual([moved.Day.y, moved.Year.y, moved.Session.y], [1, 11, 19]);
  assert.deepEqual(resize(places, "Session", "nw", { w: 13, h: 7 }).Session, { x: 12, y: 12, w: 13, h: 7 });
  const shown = place({ items: { Year: places.Year }, hidden: ["Day"] }, [{ title: "Year", w: 24 }, { title: "Day", w: 6 }, { title: "New", w: 12 }]);
  assert.deepEqual(shown, { Year: places.Year, New: { x: 1, y: 9, w: 12, h: 8 } });
  // An arrangement saved before the Health Briefing existed gets it at the top; a saved place for it is kept.
  const panels = [{ title: "Year", w: 24 }, { title: "Health Briefing", w: 24 }];
  assert.deepEqual(place({ items: { Year: places.Year }, hidden: [] }, panels), { "Health Briefing": { x: 1, y: 1, w: 24, h: 2 }, Year: { ...places.Year, y: 3 } });
  const below = { x: 1, y: 9, w: 24, h: 2 };
  assert.deepEqual(place({ items: { Year: places.Year, "Health Briefing": below }, hidden: [] }, panels), { Year: places.Year, "Health Briefing": below });
});

test("a saved Health layout drops the removed energy panel and the reserved Briefing height, keeping the rest", () => {
  const box = (y, h, x = 1, w = 24) => ({ x, y, w, h });
  const saved = { overview: { columns: 24, items: { "Health Briefing": box(1, 8), "Burned so far": box(9, 8), Day: box(17, 12, 1, 6), Session: box(17, 12, 7, 18), Year: box(31, 8) }, hidden: ["Burned so far", "Sleep"] } };
  const kept = normalize(saved);
  // The Briefing keeps two rows and the removed panel gives its eight back; the two empty rows left on purpose stay.
  assert.deepEqual(kept.overview, { columns: 24, items: { "Health Briefing": box(1, 2), Day: box(3, 12, 1, 6), Session: box(3, 12, 7, 18), Year: box(17, 8) }, hidden: ["Sleep"] });
  assert.deepEqual(normalize(kept), kept);
  // A panel beside a retired one keeps its height, so only rows nothing covers close.
  const beside = normalize({ overview: { columns: 24, items: { "Burned so far": box(1, 8, 1, 12), Day: box(1, 4, 13, 12), Year: box(9, 8) }, hidden: [] } });
  assert.deepEqual(beside.overview.items, { Day: box(1, 4, 13, 12), Year: box(5, 8) });
});

test("rows held only by panels that are not drawn close while viewing, and stay while editing", () => {
  const tab = { items: { "Workout types": { x: 1, y: 1, w: 24, h: 6 }, Year: { x: 1, y: 7, w: 24, h: 8 }, Day: { x: 1, y: 17, w: 6, h: 4 } }, hidden: ["Day"] };
  const panels = [{ title: "Year", w: 24 }, { title: "Day", w: 6 }];
  assert.deepEqual(place(tab, panels, true), { Year: { x: 1, y: 1, w: 24, h: 8 } });
  assert.deepEqual(place(tab, panels), { Year: tab.items.Year });
  // Entering edit mode reads the drawn Briefing as content-sized, and resizing cannot reserve height for it.
  const drawn = fromFlow([{ title: "Health Briefing", w: 24, height: 420 }, { title: "Year", w: 24, height: 300 }], 12);
  assert.deepEqual([drawn["Health Briefing"].h, drawn.Year.y], [2, 3]);
  assert.deepEqual(resize(drawn, "Health Briefing", "se", { w: 12, h: 9 })["Health Briefing"], { x: 1, y: 1, w: 12, h: 2 });
});

test("old Health tabs and named presets scale once, retaining hidden panels and fine positions", () => {
  const kept = normalize({ overview: { items: { Day: { x: 1, y: 2, w: 3, h: 4 }, Bad: { x: 0, y: 1, w: 40, h: 1 } }, hidden: ["Notes"] }, bad: 3 });
  assert.deepEqual(kept, { overview: { columns: 24, items: { Day: { x: 1, y: 3, w: 6, h: 8 } }, hidden: ["Notes"] } });
  kept.overview.items.Day = { x: 2, y: 4, w: 7, h: 9 };
  assert.deepEqual(normalize(kept), kept);
  assert.equal(untouched(undefined), true);
  assert.equal(untouched(kept.overview), false);
});
