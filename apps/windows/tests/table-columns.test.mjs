import assert from "node:assert/strict";
import test from "node:test";
import { arrange, moveColumn, validChoice } from "../src/design/table-columns.mjs";

test("a table's columns follow the owner's order and hidden list, and a new column keeps its place", () => {
  const keys = ["Date", "Kind", "Start", "km"], none = { order: [], hidden: [], widths: {} };
  assert.deepEqual(arrange(keys, none), keys);
  const moved = moveColumn(keys, none, "km", "Kind");
  assert.deepEqual(arrange(keys, moved), ["Date", "km", "Kind", "Start"]);
  // A column added to the table later lands after the column it follows in the table, and a column that is gone is dropped.
  assert.deepEqual(arrange(["Date", "Kind", "Pace", "km"], moved), ["Date", "km", "Kind", "Pace"]);
  assert.deepEqual(arrange(keys, { ...moved, hidden: ["Date", "Start"] }), ["km", "Kind"]);
  // Hiding everything still leaves one column, and a damaged stored value is made safe.
  assert.deepEqual(arrange(keys, { ...none, hidden: keys }), ["Date"]);
  assert.deepEqual(validChoice({ order: "x", hidden: [1, "km"], widths: { km: 5000, Date: 120 } }), { order: [], hidden: ["km"], widths: { Date: 120 } });
});
