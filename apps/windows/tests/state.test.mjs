import test from "node:test";
import assert from "node:assert/strict";
import {
  initialState,
  createInitialState,
  transition as step,
} from "../shared/state.mjs";
test("Hover, focus and stale reveal events leave the orb docked", () => {
  for (const type of ["peek", "focus", "reveal-chat", "leave", "outside"])
    assert.equal(step(initialState, { type }), initialState);
});
test("Clicked panel stays open after pointer leave and switches directly", () => {
  let s = step(initialState, { type: "select", section: "notes" });
  s = step(s, { type: "leave" });
  assert.equal(s.mode, "open");
  s = step(s, { type: "select", section: "tasks" });
  assert.equal(s.mode, "open");
  assert.equal(s.section, "tasks");
  s = step(s, { type: "select", section: "tasks" });
  assert.equal(s.mode, "hover");
});
test("Escape closes overflow, then panel, then row in that order", () => {
  let s = step(initialState, { type: "select", section: "chat" });
  s = step(s, { type: "more" });
  s = step(s, { type: "escape" });
  assert.equal(s.more, false);
  assert.equal(s.mode, "open");
  s = step(s, { type: "escape" });
  assert.equal(s.mode, "hover");
  s = step(s, { type: "escape" });
  assert.equal(s.mode, "rest");
  assert.equal(s.section, "chat");
});
test("Explicit collapse closes every surface and keeps selection", () => {
  let s = step(initialState, { type: "select", section: "tasks" });
  s = step(s, { type: "more" });
  s = step(s, { type: "collapse" });
  assert.deepEqual(s, {
    displayMode: "orb",
    mode: "rest",
    section: "tasks",
    more: false,
  });
});

test("An explicit orb activation opens Chat after closing any view", () => {
  for (const section of ["tasks", "notes", "chat"]) {
    const collapsed = step(step(initialState, { type: "select", section }), {
      type: "collapse",
    });
    const open = step(collapsed, { type: "orb-toggle" });
    assert.equal(open.mode, "open");
    assert.equal(open.section, "chat");
    assert.equal(step(open, { type: "orb-toggle" }).mode, "rest");
  }
});

test("Returning keyboard focus after closing never reopens a panel", () => {
  const open = step(initialState, { type: "orb-toggle" });
  const header = step(open, { type: "escape" });
  assert.equal(header.mode, "hover");
  for (const type of ["focus", "peek", "reveal-chat"])
    assert.equal(step(header, { type }), header);
});

test("Selecting Mini keeps the bar visible without opening a panel", () => {
  for (const previous of [
    step(initialState, { type: "peek" }),
    step(initialState, { type: "select", section: "notes" }),
  ]) {
    const s = step(
      { ...previous, more: true },
      { type: "set-display-mode", displayMode: "mini" },
    );
    assert.equal(s.displayMode, "mini");
    assert.equal(s.mode, "hover");
    assert.equal(s.more, false);
    for (const type of ["peek", "leave", "outside", "reveal-chat"])
      assert.deepEqual(step(s, { type }), s);
  }
});

test("Mini opens views explicitly and every dismissal returns to the bar", () => {
  const mini = createInitialState("mini");
  for (const section of ["notes", "tasks", "chat"]) {
    const open = step(mini, { type: "select", section });
    assert.equal(open.mode, "open");
    for (const event of [
      { type: "escape" },
      { type: "collapse" },
      { type: "orb-toggle", open: false },
      { type: "select", section },
    ]) {
      const dismissed = step(open, event);
      assert.equal(dismissed.mode, "hover");
      assert.equal(dismissed.displayMode, "mini");
      assert.equal(step(dismissed, { type: "escape" }).mode, "hover");
    }
  }
});

test("Switching back to Orb only requires explicit activation", () => {
  let s = step(createInitialState("mini"), {
    type: "set-display-mode",
    displayMode: "orb",
  });
  assert.equal(s.mode, "rest");
  s = step(s, { type: "peek" });
  assert.equal(s.mode, "rest");
  assert.equal(step(s, { type: "orb-toggle" }).mode, "open");
});

test("Restoring the display preference accepts only the two supported modes", () => {
  assert.equal(createInitialState("mini").mode, "hover");
  for (const saved of [null, undefined, "", "unknown", { displayMode: "mini" }])
    assert.deepEqual(createInitialState(saved), initialState);
  assert.equal(createInitialState("orb").mode, "rest");
});
