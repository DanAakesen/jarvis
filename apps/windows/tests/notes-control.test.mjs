import test from "node:test";
import assert from "node:assert/strict";
import { createWorkspaceControl, maxTargets, railItems } from "../src/control/workspace-control.mjs";
import { isRowVisibleInBox, isSelectedNoteRow, noteControlItems, noteControlState, noteListSignature, noteRowLabel } from "../src/library/notes-control.mjs";

const note = (id, title, extra = {}) => ({ id, title, body: "", folder: "", pinned: false, ...extra });
const clock = (steps = 5) => {
  let left = steps;
  return { valid: () => left > 0, wait: async () => { left -= 1; } };
};

/** @param {{width:number,height:number,top?:number,bottom?:number}} frame @param {Array<{key:string,top:number,bottom:number,width?:number,height?:number}>} rows */
function fakeBox(frame, rows) {
  const box = { top: 0, bottom: frame.height, ...frame };
  return {
    getBoundingClientRect: () => box,
    querySelectorAll: () => rows.map(row => ({
      dataset: { controlKey: row.key },
      getBoundingClientRect: () => ({ width: row.width ?? 280, height: row.height ?? (row.bottom - row.top), top: row.top, bottom: row.bottom }),
    })),
  };
}

test("marks the currently selected visible row in display order so the server can infer the note below it", async () => {
  let seq = 0;
  const control = createWorkspaceControl({ id: () => "t" + (++seq) });
  control.setAccount("dan@example.com");
  control.setSurface("notes");
  control.publish("rail", railItems("notes", () => {}));

  const rows = [
    note("Vault map.md", "Vault map"),
    note("Personal/Tasks.md", "Personal task inbox", { folder: "Personal" }),
    note("Personal/Daily.md", "Daily log", { folder: "Personal" }),
    note("Work/Hidden.md", "Offscreen note", { folder: "Work" }),
  ];
  const visibleKeys = new Set(["note:Vault map.md", "note:Personal/Tasks.md", "note:Personal/Daily.md"]);
  let anchorId = null, draftId = null, error = "", errorTick = 0;
  const opened = [];

  function publish() {
    const items = noteControlItems({
      shownRows: rows,
      visibleKeys,
      selection: { anchorId, draftId },
      isDraftOnly: () => false,
      open: target => {
        opened.push(target.id);
        queueMicrotask(() => {
          anchorId = target.id;
          draftId = target.id;
          publish();
        });
      },
      isAvailable: id => visibleKeys.has("note:" + id),
    });
    control.publish("notes", items, noteControlState({ anchorId, draftId, error, errorTick }));
  }

  publish();
  const initial = control.context();
  const initialOpenable = initial.targets.filter(entry => entry.actions.includes("open"));
  assert.deepEqual(initialOpenable.map(entry => entry.label), [
    "Note · Vault map",
    "Note · Personal task inbox",
    "Note · Daily log",
  ]);

  // Open "Vault map" and verify observed state + revision advance with "(selected)" label.
  const firstResult = await control.execute(
    { revision: initial.revision, ref: initialOpenable[0].ref, action: "open" },
    clock(),
  );
  assert.equal(firstResult, "");
  assert.deepEqual(opened, ["Vault map.md"]);

  const afterFirst = control.context();
  assert.notEqual(afterFirst.revision, initial.revision);
  const openableAfterFirst = afterFirst.targets.filter(entry => entry.actions.includes("open"));
  assert.deepEqual(openableAfterFirst.map(entry => entry.label), [
    "Note (selected) · Vault map",
    "Note · Personal task inbox",
    "Note · Daily log",
  ]);

  // Stale revision from before Vault map opened is refused.
  assert.equal(
    await control.execute({ revision: initial.revision, ref: initialOpenable[1].ref, action: "open" }, clock()),
    "The screen changed before this command arrived. Ask again.",
  );

  // Server infers the row directly below the selected row among open-capable rows in display order.
  const selectedIndex = openableAfterFirst.findIndex(entry => entry.label.startsWith("Note (selected) · "));
  assert.equal(selectedIndex, 0);
  const below = openableAfterFirst[selectedIndex + 1];
  assert.equal(below.label, "Note · Personal task inbox");

  const secondResult = await control.execute(
    { revision: afterFirst.revision, ref: below.ref, action: "open" },
    clock(),
  );
  assert.equal(secondResult, "");
  assert.deepEqual(opened, ["Vault map.md", "Personal/Tasks.md"]);
  assert.deepEqual(
    control.context().targets.filter(entry => entry.actions.includes("open")).map(entry => entry.label),
    ["Note · Vault map", "Note (selected) · Personal task inbox", "Note · Daily log"],
  );
});

test("distinguishes real selected notes from unsaved new drafts and never invents non-visible rows", async () => {
  assert.equal(noteRowLabel("", false), "Note · Untitled note");
  assert.equal(noteRowLabel("", true), "Note (selected) · Untitled note");
  assert.equal(isSelectedNoteRow("a.md", false, { anchorId: "a.md", draftId: "a.md" }), true);
  assert.equal(isSelectedNoteRow("a.md", false, { anchorId: null, draftId: "a.md" }), false);
  assert.equal(isSelectedNoteRow("draft-1", true, { anchorId: null, draftId: "draft-1" }), true);
  assert.equal(isSelectedNoteRow("draft-1", true, { anchorId: "a.md", draftId: "a.md" }), false);

  let seq = 0;
  const control = createWorkspaceControl({ id: () => "d" + (++seq) });
  control.setAccount("dan@example.com");
  control.setSurface("notes");

  const rows = [note("Vault map.md", "Vault map"), note("Personal/Tasks.md", "Personal task inbox")];
  const visibleKeys = new Set(["note:Vault map.md", "note:Personal/Tasks.md"]);

  // A brand-new unsaved draft is open: neither real row is marked selected and no draft row is invented.
  control.publish("notes", noteControlItems({
    shownRows: rows,
    visibleKeys,
    selection: { anchorId: null, draftId: "new-uuid" },
    isDraftOnly: () => false,
    open: () => {},
    isAvailable: () => true,
  }), noteControlState({ anchorId: null, draftId: "new-uuid", error: "", errorTick: 0 }));

  assert.deepEqual(control.context().targets.map(entry => entry.label), [
    "Note · Vault map",
    "Note · Personal task inbox",
  ]);
  // Compatible with useNoteRecents resume check for unsaved drafts.
  assert.equal(control.state().parts.notes.selected, "new-uuid");
  assert.equal(control.state().parts.notes.anchor, null);

  // Opening a real note is NOT confirmed if only draftId matches with anchorId === null.
  const realItem = noteControlItems({
    shownRows: [note("Vault map.md", "Vault map")],
    visibleKeys: new Set(["note:Vault map.md"]),
    selection: { anchorId: null, draftId: null },
    isDraftOnly: () => false,
    open: () => {
      control.publish("notes", [], noteControlState({ anchorId: null, draftId: "Vault map.md", error: "", errorTick: 0 }));
    },
    isAvailable: () => true,
  });
  control.publish("notes", realItem, noteControlState({ anchorId: null, draftId: null, error: "", errorTick: 0 }));
  const ctx = control.context();
  assert.equal(
    await control.execute({ revision: ctx.revision, ref: ctx.targets[0].ref, action: "open" }, clock(2)),
    "The result was not seen before the command expired.",
  );

  // Under Unsaved changes, a visible brand-new draft row IS marked selected and confirms on anchor: null + draft: id.
  let anchorId = null, draftId = null;
  const draftRows = [note("draft-1", "Quick thought"), note("Vault map.md", "Vault map")];
  const draftVisible = new Set(["note:draft-1", "note:Vault map.md"]);
  const publishUnsaved = () => control.publish("notes", noteControlItems({
    shownRows: draftRows,
    visibleKeys: draftVisible,
    selection: { anchorId, draftId },
    isDraftOnly: id => id === "draft-1",
    open: target => {
      anchorId = target.id === "draft-1" ? null : target.id;
      draftId = target.id;
      publishUnsaved();
    },
    isAvailable: () => true,
  }), noteControlState({ anchorId, draftId, error: "", errorTick: 0 }));
  publishUnsaved();
  const unsavedCtx = control.context();
  assert.equal(
    await control.execute({ revision: unsavedCtx.revision, ref: unsavedCtx.targets[0].ref, action: "open" }, clock()),
    "",
  );
  assert.deepEqual(control.context().targets.map(entry => entry.label), [
    "Note (selected) · Quick thought",
    "Note · Vault map",
  ]);
});

test("offers only visible rows, drops all rows when the list is hidden, and preserves the 40-target cap", () => {
  const control = createWorkspaceControl();
  control.setAccount("dan@example.com");
  control.setSurface("notes");
  const rail = railItems("notes", () => {});
  control.publish("rail", rail);

  // Selected note is not in visibleKeys: never invented.
  const hiddenSelected = noteControlItems({
    shownRows: [note("a.md", "Alpha"), note("b.md", "Beta")],
    visibleKeys: new Set(["note:b.md"]),
    selection: { anchorId: "a.md", draftId: "a.md" },
    isDraftOnly: () => false,
    open: () => {},
    isAvailable: () => true,
  });
  assert.deepEqual(hiddenSelected.map(item => item.label), ["Note · Beta"]);

  // Focus mode hides the list: zero note rows offered.
  assert.deepEqual(noteControlItems({
    shownRows: [note("a.md", "Alpha")],
    visibleKeys: new Set(["note:a.md"]),
    listHidden: true,
    selection: { anchorId: "a.md", draftId: "a.md" },
    isDraftOnly: () => false,
    open: () => {},
    isAvailable: () => true,
  }), []);

  // More than 40 visible notes: total targets stay capped at 40 with rail slots kept and display order preserved.
  const many = Array.from({ length: 50 }, (_, index) => note(`n${index}.md`, `Note ${index}`));
  const manyVisible = new Set(many.map(item => "note:" + item.id));
  control.publish("notes", noteControlItems({
    shownRows: many,
    visibleKeys: manyVisible,
    selection: { anchorId: "n5.md", draftId: "n5.md" },
    isDraftOnly: () => false,
    open: () => {},
    isAvailable: () => true,
  }), noteControlState({ anchorId: "n5.md", draftId: "n5.md", error: "", errorTick: 0 }));

  const targets = control.context().targets;
  assert.equal(targets.length, maxTargets);
  const openable = targets.filter(entry => entry.actions.includes("open"));
  const expectedNotes = maxTargets - rail.length;
  assert.equal(openable.length, expectedNotes);
  assert.equal(openable[0].label, "Note · Note 0");
  assert.equal(openable[5].label, "Note (selected) · Note 5");
  assert.equal(openable[expectedNotes - 1].label, `Note · Note ${expectedNotes - 1}`);
});

test("re-measures on body preview fill, narrow detail toggle, and focus mode, and refuses vanished or hidden targets", async () => {
  const baseRows = [note("Vault map.md", "Vault map"), note("Personal/Tasks.md", "Personal task inbox")];
  const sig = overrides => noteListSignature({
    rows: baseRows,
    hasDraft: false,
    focused: false,
    openingId: "",
    away: true,
    pinOrder: false,
    editedIds: new Set(),
    openTaskCount: () => 0,
    hasPreview: row => Boolean(row.body.trim()),
    ...overrides,
  });

  const beforeOpen = sig();
  // Remote openNote fills body on Vault map, adding a preview line that changes row height.
  const afterBodyFill = sig({ rows: [note("Vault map.md", "Vault map", { body: "First line" }), baseRows[1]] });
  assert.notEqual(afterBodyFill, beforeOpen);
  // Typing further in an already-non-empty body does not churn the layout signature.
  assert.equal(sig({ rows: [note("Vault map.md", "Vault map", { body: "First line edited" }), baseRows[1]] }), afterBodyFill);
  // Entering narrow detail (.has-detail) or focus mode (.is-focused) immediately changes the signature.
  assert.notEqual(sig({ hasDraft: true }), beforeOpen);
  assert.notEqual(sig({ hasDraft: true, focused: true }), sig({ hasDraft: true }));

  // Live DOM visibility rejects a collapsed (display: none) list box and rows more than half outside the box.
  const visibleBox = fakeBox({ width: 320, height: 200 }, [
    { key: "note:Vault map.md", top: 0, bottom: 60 },
    { key: "note:Personal/Tasks.md", top: 180, bottom: 240 }, // only 20px of 60px visible (< half)
  ]);
  assert.equal(isRowVisibleInBox(visibleBox, "note:Vault map.md"), true);
  assert.equal(isRowVisibleInBox(visibleBox, "note:Personal/Tasks.md"), false);
  const hiddenBox = fakeBox({ width: 0, height: 0 }, [{ key: "note:Vault map.md", top: 0, bottom: 0, width: 0, height: 0 }]);
  assert.equal(isRowVisibleInBox(hiddenBox, "note:Vault map.md"), false);

  // Refuses execution without invoking open() when the row vanished or the list became hidden before run().
  const control = createWorkspaceControl();
  control.setAccount("dan@example.com");
  control.setSurface("notes");
  let box = visibleBox;
  const opened = [];
  control.publish("notes", noteControlItems({
    shownRows: baseRows,
    visibleKeys: new Set(["note:Vault map.md"]),
    selection: { anchorId: null, draftId: null },
    isDraftOnly: () => false,
    open: target => opened.push(target.id),
    isAvailable: (_id, key) => isRowVisibleInBox(box, key),
  }), noteControlState({ anchorId: null, draftId: null, error: "", errorTick: 0 }));

  const ctx = control.context();
  box = hiddenBox;
  assert.equal(
    await control.execute({ revision: ctx.revision, ref: ctx.targets[0].ref, action: "open" }, clock()),
    "That note is no longer visible on screen.",
  );
  assert.deepEqual(opened, []);
});

test("fails immediately on repeated identical open errors (for example stale indexed search results)", async () => {
  const control = createWorkspaceControl();
  control.setAccount("dan@example.com");
  control.setSurface("notes");
  const rows = [note("Deleted.md", "Deleted note")];
  const visibleKeys = new Set(["note:Deleted.md"]);
  let error = "Could not open the note.", errorTick = 1;

  const publish = () => control.publish("notes", noteControlItems({
    shownRows: rows,
    visibleKeys,
    selection: { anchorId: null, draftId: null },
    isDraftOnly: () => false,
    open: () => {
      // Simulates openNote clearing error then failing again with the exact same error string.
      queueMicrotask(() => {
        error = "Could not open the note.";
        errorTick += 1;
        publish();
      });
    },
    isAvailable: () => true,
  }), noteControlState({ anchorId: null, draftId: null, error, errorTick }));

  publish();
  const ctx = control.context();
  assert.equal(
    await control.execute({ revision: ctx.revision, ref: ctx.targets[0].ref, action: "open" }, clock()),
    "The note could not be opened.",
  );
});
