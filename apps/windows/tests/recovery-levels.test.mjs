import assert from "node:assert/strict";
import test from "node:test";
import { aim, fitnessScale, ownScale, place, restingScale, rolling, validGroup, verdict } from "../src/health/recovery-levels.mjs";

const group = { sex: "male", born: 1980 }, year = 2020;

test("resting heart rate: lower is a better level, and the level changes at the table's whole numbers", () => {
  const scale = restingScale(group, year);
  assert.equal(place(scale, 62).name, "Excellent");
  assert.equal(place(scale, 62.4).name, "Excellent");
  assert.equal(place(scale, 62.6).name, "Good");
  assert.equal(place(scale, 90).name, "Poor");
  assert.equal(place(scale, 48).name, "Athlete");
  assert.equal(place(scale, 90).tone, "critical");
  // Further right is better, and never off the bar.
  assert.ok(place(scale, 58).share > place(scale, 70).share);
  assert.ok(place(scale, 20).share <= 1 && place(scale, 140).share >= 0);
  assert.deepEqual(aim(scale, place(scale, 64).index), { top: false, name: "Excellent", value: 62 });
  assert.equal(aim(scale, place(scale, 50).index).top, true);
});

test("VO2 max: the level depends on age and sex, and the next level is what to aim for", () => {
  const scale = fitnessScale(group, year);
  assert.equal(place(scale, 38.4).name, "Poor");
  assert.equal(place(scale, 38.5).name, "Fair");
  assert.equal(place(scale, 60).name, "Superior");
  assert.deepEqual(aim(scale, place(scale, 40).index), { top: false, name: "Good", value: 42.4 });
  assert.equal(place(fitnessScale({ sex: "female", born: 1980 }, year), 38.4).name, "Good");
  assert.equal(place(fitnessScale({ sex: "male", born: 1930 }, year), 38.4).name, "Excellent");
});

test("own history: the middle of the figures is usual, and too little history gives no scale", () => {
  const history = Array.from({ length: 100 }, (_, i) => 30 + i * .4);
  assert.equal(ownScale(history.slice(0, 10), false), null);
  const higher = ownScale(history, false), lower = ownScale(history, true);
  assert.equal(place(higher, 50).name, "Usual for you");
  assert.equal(place(higher, 30.5).name, "Low for you");
  assert.equal(place(higher, 69).name, "Above your usual");
  assert.equal(place(lower, 69.5).name, "High for you");
  assert.equal(place(lower, 31).name, "Below your usual");
  assert.equal(place(lower, 31).tone, "positive");
});

test("a week's mean needs three readings, and a small change is no change", () => {
  assert.deepEqual(rolling([10, null, 20, 30, null]), [null, null, null, 20, 20]);
  assert.equal(verdict(58, 60, true).way, "good");
  assert.equal(verdict(58, 60, false).way, "bad");
  assert.equal(verdict(60.5, 60, true).way, "steady");
});

test("the group for the standard levels: a sex and a plausible year of birth, nothing else", () => {
  assert.deepEqual(validGroup({ sex: "female", born: 1990, name: "x" }, 2026), { sex: "female", born: 1990 });
  assert.equal(validGroup({ sex: "other", born: 1990 }, 2026), null);
  assert.equal(validGroup({ sex: "male", born: 2025 }, 2026), null);
  assert.equal(validGroup({ sex: "male", born: 19.5 }, 2026), null);
});
