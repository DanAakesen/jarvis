import assert from "node:assert/strict";
import test from "node:test";
import { applyDensity, densities, validDensity } from "../src/design/density.mjs";
import { layoutLimit, validLayouts, withLayout, withoutLayout } from "../src/design/saved-layouts.mjs";
import { adoptAuto, defaultLayout, normalize } from "../src/home/home-layout.mjs";

test("saved layouts: one per name, a name saved again is replaced, and the list has a limit", () => {
  let list = withLayout([], "  Training   view ", { a: 1 });
  assert.deepEqual(list, [{ name: "Training view", layout: { a: 1 } }]);
  list = withLayout(list, "training view", { a: 2 });
  assert.deepEqual(list.map(entry => entry.layout), [{ a: 2 }]);
  assert.equal(withLayout(list, "   ", { a: 3 }), list);
  for (let i = 0; i < layoutLimit + 3; i++) list = withLayout(list, "Layout " + i, { i });
  assert.equal(list.length, layoutLimit);
  assert.equal(list.at(-1).name, "Layout " + (layoutLimit + 2));
  assert.deepEqual(withoutLayout(list, list[0].name).length, layoutLimit - 1);
  assert.deepEqual(validLayouts([{ name: "A", layout: {} }, { name: "a", layout: {} }, { name: "", layout: {} }, { name: "B" }, null]), [{ name: "A", layout: {} }]);
  assert.deepEqual(validLayouts("nonsense"), []);
});

test("density: an unknown choice is cosy, and the choice is put on the root", () => {
  assert.equal(validDensity("huge"), "cosy");
  assert.deepEqual(densities.map(([id]) => id), ["compact", "cosy", "standard", "spacious"]);
  const root = { dataset: {} };
  applyDensity("compact", root);
  assert.equal(root.dataset.density, "compact");
  applyDensity(undefined, root);
  assert.equal(root.dataset.density, "cosy");
});

test("Home: Activity draws each tile its own way by default, and a task or note row can lose every part", () => {
  const fresh = defaultLayout(), activity = layout => layout.items.find(item => item.id === "activity");
  assert.equal(activity(fresh).chart, "auto");
  const old = normalize({ grid: "free", items: [{ id: "activity", chart: "bars", parts: { sleep: "line" } }] });
  assert.equal(activity(old).chart, "bars");
  assert.equal(activity(adoptAuto(old)).chart, "auto");
  assert.deepEqual(activity(adoptAuto(old)).parts, { sleep: "line" });
  assert.equal(activity(adoptAuto(normalize({ items: [{ id: "activity", chart: "line" }] }))).chart, "line");
  const bare = normalize({ items: [{ id: "tasks", off: ["priority", "list", "due"] }, { id: "activity", off: ["gym", "run", "steps", "sleep", "active", "budget", "deficit", "resting"] }] });
  assert.deepEqual(bare.items.find(item => item.id === "tasks").off, ["priority", "list", "due"]);
  assert.equal(activity(bare).off.length, 7);
});

test("density follows the account's step, and an old comfortable keeps this PC's finer step", async () => {
  const { followShared, readDensity, sharedDensity } = await import("../src/design/density.mjs");
  const store = new Map(), local = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
  followShared("spacious", local);
  assert.equal(readDensity(local), "spacious");
  local.setItem("jarvis.windows.density.v1", "standard");
  followShared("spacious", local);
  assert.equal(readDensity(local), "standard", "an unchanged account value leaves a step picked since");
  followShared("comfortable", local);
  assert.equal(readDensity(local), "standard");
  assert.equal(sharedDensity("standard", ["compact", "cosy", "standard", "spacious"]), "standard");
  assert.equal(sharedDensity("standard"), "comfortable");
});
