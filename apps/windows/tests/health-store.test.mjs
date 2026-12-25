import test from "node:test";
import assert from "node:assert/strict";
import { HealthStore, reportKey } from "../src/health/health-store.ts";

const settle = () => new Promise(resolve => setImmediate(resolve));
const today = "2026-03-29";
const key = (metric, day = today, owner = "a") => reportKey(owner, "healthHistory", { metric }, day);
const copy = { slot: "healthHistory.steps", valid: value => Number.isFinite(value?.total) };

function local(t) {
  const disk = new Map();
  globalThis.window = { jarvisWindow: { workspace: async (operation, { owner, key, value }) => {
    assert.match(key, /^health:[\w.-]{1,96}$/);
    if (operation === "loadLocal") return disk.get(owner + key) ?? null;
    assert.equal(operation, "saveLocal");
    disk.set(owner + key, value);
  } } };
  t.after(() => { delete globalThis.window; });
  return disk;
}

test("canonical identity includes parameter names, values, limits, dates and account", () => {
  const query = params => reportKey("a", "healthQuery", params, today);
  const a = query({ metric: "steps", limit: 500, startDate: "2026-03-01" });
  assert.equal(a, query({ startDate: "2026-03-01", limit: 500, metric: "steps" }));
  assert.notEqual(a, query({ metric: "steps", limit: 100, startDate: "2026-03-01" }));
  assert.notEqual(a, query({ source: "steps", limit: 500, startDate: "2026-03-01" }));
  assert.notEqual(a, query({ metric: "steps", limit: 500, startDate: "2026-03-02" }));
});

test("even a misplaced disk copy cannot put Steps in Sleep, yesterday in today or one account in another", async t => {
  const disk = local(t), slot = "ahealth:healthHistory.steps";
  new HealthStore("a").watch(key("steps"), async () => ({ total: 321 }), copy);
  await settle();
  const saved = disk.get(slot);
  const offline = async () => { throw Error("offline"); };
  for (const [id, value] of [
    [key("sleep"), saved], [key("steps", "2026-03-30"), saved], [key("steps", today, "b"), saved],
    [key("steps"), saved.data], [key("steps"), { ...saved, schema: 0 }],
    [key("steps"), { ...saved, data: { total: "malformed" } }],
  ]) {
    disk.set(slot, value);
    const store = new HealthStore("a");
    store.watch(id, offline, copy);
    await settle();
    assert.equal(store.get(id).data, undefined);
    assert.equal(store.get(id).error, "offline");
  }
  disk.set(slot, saved);
  const store = new HealthStore("a");
  store.watch(key("steps"), offline, copy);
  await settle();
  assert.deepEqual(store.get(key("steps")), { data: { total: 321 }, loading: false, error: "offline" });
  store.invalidate();
  const restart = new HealthStore("a");
  restart.watch(key("steps"), offline, copy);
  await settle();
  assert.equal(restart.get(key("steps")).data, undefined);
});

test("overlapping mounts share one read, immediate returns cost zero, refresh skips the hidden period", async () => {
  let now = 0, calls = 0;
  const store = new HealthStore(null, () => now), load = async () => ++calls;
  const mount = period => ["steps", "sleep", "targets", period].map(id => store.watch(id, load));
  const leave = mount("month");
  store.watch("steps", load)();
  store.refresh();
  await settle();
  assert.equal(calls, 4);
  leave.forEach(stop => stop());
  const back = mount("month");
  assert.equal(calls, 4);
  back[3]();
  store.watch("week", load);
  await settle();
  assert.equal(calls, 5);
  store.refresh();
  await settle();
  assert.equal(calls, 9);
  store.watch("month", load);
  await settle();
  assert.equal(calls, 10);
  now += 60_001;
  store.checkVisible();
  assert.equal(calls, 15);
});

test("late disk, pre-upload, prior day and prior session results cannot overwrite the newest success", async t => {
  const disk = local(t), slot = "ahealth:healthHistory.steps", id = key("steps");
  const old = Promise.withResolvers(), delayed = Promise.withResolvers();
  disk.set(slot, delayed.promise);
  const store = new HealthStore("a");
  let calls = 0;
  const leave = store.watch(id, () => ++calls === 1 ? old.promise : Promise.resolve({ total: 2 }), copy);
  store.invalidate();
  store.checkVisible();
  await settle();
  old.resolve({ total: 1 });
  delayed.resolve({ ...disk.get(slot), data: { total: 0 } });
  await settle();
  assert.equal(store.get(id).data.total, 2);
  assert.equal(disk.get(slot).data.total, 2);
  leave();
  const previous = Promise.withResolvers();
  store.watch(id, () => previous.promise, copy);
  store.refresh();
  store.watch(key("steps", "2026-03-30"), async () => ({ total: 3 }), copy);
  await settle();
  previous.resolve({ total: 1 });
  await settle();
  assert.equal(disk.get(slot).data.total, 3);
  assert.equal(disk.size, 2);
  const late = Promise.withResolvers();
  store.watch("other", () => late.promise, copy);
  store.discard();
  late.resolve({ total: 4 });
  await settle();
  assert.equal(disk.get(slot).data.total, 3);
  assert.equal(store.get(id).data, undefined);
});
