import test from "node:test";
import assert from "node:assert/strict";
import { edge, measure, near, rest, step, still } from "../src/chat/composer-lights.mjs";

const geo = measure(600, 52, 12);
const run = (e, mode, caret, seconds, tempo = 0) => { let drawn; for (let i = 0; i < seconds * 60; i++) drawn = step(e, mode, caret, tempo, 1 / 60); return drawn; };

test("the composer lights lap the whole edge when idle and while Jarvis works, and never jump between states", () => {
  const e = rest(), seen = new Set();
  let last = e.pa;
  for (let i = 0; i < 22 * 60; i++) {
    const d = step(e, "idle", edge(geo, 48), 0, 1 / 60);
    assert.ok(Math.abs(near(d.pa - last)) < 1, "idle moves smoothly");
    last = d.pa;
    seen.add(Math.floor(d.pa / 10));
    assert.ok(Math.abs(Math.abs(near(d.pb - d.pa)) - 50) < 1e-6, "the two lights stay opposite each other");
  }
  assert.equal(seen.size, 10, "one idle lap covers every part of the edge");

  // Working: both lights cover the whole edge; they join into one band with a short core, then split to opposite sides.
  const a = new Set(), b = new Set();
  let core = 0, apart = 0;
  for (let i = 0; i < 12 * 60; i++) {
    const d = step(e, "working", edge(geo, 48), 0, 1 / 60);
    if (i > 60) { a.add(Math.floor(d.pa / 10)); b.add(Math.floor(d.pb / 10)); core = Math.max(core, d.lm); apart = Math.max(apart, Math.abs(near(d.pa - d.pb))); }
  }
  assert.equal(a.size, 10); assert.equal(b.size, 10);
  assert.ok(core > 2 && core < 10, "the pale core is short: " + core);
  assert.ok(apart > 40, "the band splits to opposite sides: " + apart);
});

test("the composer lights sit at the caret, return to the left with a new line, and rest when motion is off", () => {
  const e = rest(), right = edge(geo, 500), left = edge(geo, 60);
  let d = run(e, "caret", right, 2);
  // The accent is under the caret on the bottom edge, the second accent over it on the top edge.
  assert.ok(Math.abs(near(d.pa - right.bottom)) < .1 && Math.abs(near(d.pb - right.top)) < .1);
  assert.ok(run(e, "caret", right, .2, 1).la > d.la, "a fast typing rhythm widens the lights");
  // A new line puts the caret at the left: both lights travel back along their own edge, not around the corners.
  const first = step(e, "caret", left, 0, 1 / 60);
  assert.ok(near(first.pb - right.top) < 0 && near(first.pa - right.bottom) > 0, "top light runs left, bottom light runs left");
  d = run(e, "caret", left, 2);
  assert.ok(Math.abs(near(d.pa - left.bottom)) < .1 && Math.abs(near(d.pb - left.top)) < .1);

  const fixed = still(rest(), "working", geo, 600, 48), again = still(rest(), "working", geo, 600, 48);
  assert.deepEqual(fixed, again);
  assert.ok(fixed.lm > 0 && fixed.o === 1, "motion off: one still band names the working state");
});
