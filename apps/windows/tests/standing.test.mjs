import assert from "node:assert/strict";
import test from "node:test";
import { changeWay, shareStanding, standing, weekStanding } from "../src/design/standing.mjs";
import { withoutOutliers } from "../src/health/health-math.mjs";

test("a figure against its target is good, close or behind, and unknown without both sides", () => {
  assert.equal(standing(8000, 8000), "positive");
  assert.equal(standing(7000, 8000), "caution");
  assert.equal(standing(3000, 8000), "critical");
  // A day half over owes half the target.
  assert.equal(standing(4000, 8000, { pace: .5 }), "positive");
  assert.equal(standing(100, 8000, { pace: 0 }), "positive");
  // A limit: under is good, a little over is close, well over is behind.
  assert.equal(standing(1900, 2000, { lower: true, near: .9 }), "positive");
  assert.equal(standing(2100, 2000, { lower: true, near: .9 }), "caution");
  assert.equal(standing(2600, 2000, { lower: true, near: .9 }), "critical");
  assert.equal(standing(null, 8000), null);
  assert.equal(standing(5000, null), null);
});

test("a running week is behind only when its target is out of reach", () => {
  assert.equal(weekStanding(0, 3, 0), "positive");
  assert.equal(weekStanding(0, 3, 3), "caution");
  assert.equal(weekStanding(0, 3, 5), "critical");
  assert.equal(weekStanding(3, 3, 6), "positive");
  assert.equal(shareStanding(8, 10), "positive");
  assert.equal(shareStanding(2, 10), "critical");
  assert.equal(changeWay(-.05, "down"), "good");
  assert.equal(changeWay(.05, "down"), "bad");
  assert.equal(changeWay(.005, "up"), null);
});

test("a reading far from the ones around it is left out, and only that one", () => {
  const days = Array(40).fill(null);
  [[0, 70], [5, 70.4], [9, 69.8], [14, 52], [20, 69.5], [26, 69.9], [33, 69.2]].forEach(([day, value]) => { days[day] = value; });
  const result = withoutOutliers(days);
  assert.deepEqual(result.out, [14]);
  assert.equal(result.values[14], null);
  assert.equal(result.values[9], 69.8);
  assert.equal(days[14], 52, "the readings themselves are not changed");
  // A steady slide is real, and two readings alone say nothing about each other.
  assert.deepEqual(withoutOutliers([80, null, 79, null, 78, null, 77, null, 76]).out, []);
  assert.deepEqual(withoutOutliers([70, null, 52]).out, []);
});
