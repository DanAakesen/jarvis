import test from "node:test";
import assert from "node:assert/strict";
import { figures, frame } from "../src/design/counting.mjs";

test("a figure counts up in the form it is written in and ends as written", () => {
  assert.equal(frame("7,602", 0), "0");
  assert.equal(frame("7,602", 1), "7,602");
  assert.match(frame("7,602", .5), /^\d,\d{3}$/);
  assert.equal(frame("121.70", 0), "0.00");
  assert.equal(frame("121,70", 0), "0,00");
  assert.equal(frame("7 h 13", 0), "0 h 0");
  assert.equal(frame("06:05", 0), "00:00");
  assert.equal(frame("–", .3), "–");
  assert.deepEqual(figures("1.590 kcal, 7 h 05"), [1590, 7, 5]);
  assert.deepEqual(figures("0.125"), [.125]);
});

test("a changed figure moves from the old value, not from zero", () => {
  assert.equal(frame("12", 0, [8]), "8");
  assert.equal(frame("12", 0, [8, 3]), "0");
});
