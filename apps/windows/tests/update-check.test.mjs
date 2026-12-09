import test from "node:test";
import assert from "node:assert/strict";
import { newerRelease } from "../electron/update-check.mjs";

test("a newer installed build is offered, the running one and a broken feed are not", () => {
  const a = "A".repeat(64), b = "B".repeat(64), dir = "C:/Programs/Jarvis/release-" + "A".repeat(24);
  assert.equal(newerRelease(dir, () => b + "\nreceipt", () => true), "release-" + "B".repeat(24));
  assert.equal(newerRelease(dir, () => a + "\nreceipt", () => true), "");
  assert.equal(newerRelease(dir, () => b, () => false), "");
  assert.equal(newerRelease(dir, () => { throw Error("missing"); }), "");
  assert.equal(newerRelease("C:/repo/node_modules/electron/dist", () => b, () => true), "");
});
