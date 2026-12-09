import test from "node:test";
import assert from "node:assert/strict";
import { markLine, wrapSelection } from "../src/library/note-marks.mjs";

test("A line mark goes on the caret's line and comes off again", () => {
  const text = "First\nSecond line";
  const marked = markLine(text, 9, "- [ ] ");
  assert.deepEqual(marked, { text: "First\n- [ ] Second line", start: 15, end: 15 });
  assert.deepEqual(markLine(marked.text, marked.start, "- [ ] "), { text, start: 9, end: 9 });
  assert.deepEqual(markLine("", 0, "## "), { text: "## ", start: 3, end: 3 });
});
test("Wrapping keeps the selection on the words inside", () => {
  assert.deepEqual(wrapSelection("Rollback plan", 9, 13, "**"), { text: "Rollback **plan**", start: 11, end: 15 });
  assert.deepEqual(wrapSelection("See ", 4, 4, "[[", "]]"), { text: "See [[]]", start: 6, end: 6 });
});

test("the toolbar marks every selected line and takes the marks off again", async () => {
  const { markLines, toggleWrap, insertBlock, table } = await import("../src/library/note-marks.mjs");
  const text = "Plan\n- one\n\ntwo";
  const numbered = markLines(text, 5, text.length, "number");
  assert.equal(numbered.text, "Plan\n1. one\n\n2. two");
  assert.equal(markLines(numbered.text, numbered.start, numbered.end, "number").text, "Plan\none\n\ntwo");
  assert.deepEqual(markLines("## Title", 8, 8, "h1"), { text: "# Title", start: 7, end: 7 });
  const bold = toggleWrap("a plan", 2, 6, "**");
  assert.deepEqual(toggleWrap(bold.text, bold.start, bold.end, "**"), { text: "a plan", start: 2, end: 6 });
  assert.equal(insertBlock("Intro", 5, 5, table, [2, 10]).text, "Intro\n\n" + table + "\n");
});
test("Enter carries a list on and an empty item ends it", async () => {
  const { continueList } = await import("../src/library/note-marks.mjs");
  assert.deepEqual(continueList("- [x] done", 10, 10), { text: "- [x] done\n- [ ] ", start: 17, end: 17 });
  assert.equal(continueList("9. nine", 7, 7).text, "9. nine\n10. ");
  assert.deepEqual(continueList("- one\n- ", 8, 8), { text: "- one\n", start: 6, end: 6 });
  assert.equal(continueList("plain", 5, 5), undefined);
});
