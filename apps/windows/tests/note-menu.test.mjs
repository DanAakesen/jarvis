import test from "node:test";
import assert from "node:assert/strict";
import { deleteQuestion, isMenuKey, menuPlace, menuPoint } from "../src/library/note-menu.mjs";

test("the context-menu key and Shift+F10 open the menu, other keys do not", () => {
  assert.equal(isMenuKey({ key: "ContextMenu" }), true);
  assert.equal(isMenuKey({ key: "F10", shiftKey: true }), true);
  assert.equal(isMenuKey({ key: "F10", shiftKey: false }), false);
  assert.equal(isMenuKey({ key: "F10", shiftKey: true, ctrlKey: true }), false);
  assert.equal(isMenuKey({ key: "Enter", shiftKey: true }), false);
});

test("a right click opens at the pointer and the keyboard at the lower left of the row", () => {
  const box = { left: 100, bottom: 160, width: 300 };
  assert.deepEqual(menuPoint({ button: 2, clientX: 220, clientY: 130 }, box), { x: 220, y: 130 });
  assert.deepEqual(menuPoint({ button: 0, clientX: 0, clientY: 0 }, box), { x: 124, y: 160 });
  assert.deepEqual(menuPoint({ button: 0 }, { left: 10, bottom: 50, width: 20 }), { x: 20, y: 50 });
});

test("the menu stays inside its frame and flips above the point near the bottom", () => {
  const frame = { left: 50, top: 20, bottom: 420, width: 800 };
  const size = { width: 150, height: 80 };
  assert.deepEqual(menuPlace({ x: 200, y: 100 }, size, frame), { left: 150, top: 80 });
  assert.equal(menuPlace({ x: 840, y: 100 }, size, frame).left, 800 - 150 - 8);
  assert.equal(menuPlace({ x: 52, y: 100 }, size, frame).left, 8);
  assert.equal(menuPlace({ x: 200, y: 400 }, size, frame).top, 400 - 80 - 20);
});

test("the delete question names the note and its unsaved changes", () => {
  assert.equal(deleteQuestion("Garden plan", false).title, "Delete “Garden plan”?");
  assert.equal(deleteQuestion("  ", false).title, "Delete “Untitled note”?");
  assert.match(deleteQuestion("Garden plan", true).detail, /unsaved changes/);
  assert.doesNotMatch(deleteQuestion("Garden plan", false).detail, /unsaved/);
});

test("folder rules: fixed folders, a new name, counts from a refusal and paths after a rename", async () => {
  const { folderCounts, folderFixed, folderQuestion, movedPath, renamedFolder } = await import("../src/library/note-menu.mjs");
  assert.equal(folderFixed("Work"), true);
  assert.equal(folderFixed("Work/Projects"), false);
  assert.equal(folderFixed("inbox/Later"), true);
  assert.deepEqual(renamedFolder("Work/Projects", " Plans "), { path: "Work/Plans" });
  assert.ok(renamedFolder("Work/Projects", "a/b").error);
  assert.ok(renamedFolder("Work/Projects", "Projects").error);
  assert.deepEqual(folderCounts("The folder changed since it was loaded: it now holds 3 notes. Refresh before retrying."), { noteCount: 3 });
  assert.deepEqual(folderCounts("The folder changed since it was loaded: it now holds 1 file, attachments included. Refresh before retrying."), { fileCount: 1 });
  assert.deepEqual(folderCounts("Another change to the vault is in progress."), {});
  assert.match(folderQuestion("Work/Plans", 2, 5).detail, /2 notes.*5 files/);
  assert.doesNotMatch(folderQuestion("Work/Plans", 2, 2).detail, /files/);
  assert.equal(movedPath("Work/Plans/a.md", "Work/Plans", "Work/Old"), "Work/Old/a.md");
  assert.equal(movedPath("Work/Plans2/a.md", "Work/Plans", "Work/Old"), "Work/Plans2/a.md");
});
