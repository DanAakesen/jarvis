import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { EditorState, TextSelection } from "prosemirror-state";
import { history, undo } from "prosemirror-history";
import { tableEditing } from "prosemirror-tables";
import { parseNote, serializeNote, schema } from "../src/library/note-doc/index.mjs";
import * as edit from "../src/library/note-doc/commands.mjs";
import { edgeParagraphs, withEdges } from "../src/library/note-doc/plugins.mjs";
import { syncTransaction } from "../src/library/note-doc/sync.mjs";
import { fileLineOf, fileLineOffset, inTaskFolder, isRepeating, lineMap, lineVersion, planTick, rebaseTick, sameTaskLine } from "../src/library/note-tasks.mjs";
import { openMarkdown, editedMarkdown } from "../shared/vault-note.mjs";

const rent = "- [ ] Pay rent 🔁 every month 📅 2026-03-01";
const flights = "- [ ] Book flights 📅 2026-02-01";
const content = ["---", "tags: [travel]", "---", "# Trips", "", "Plan the trip.", "",
  "| Place | City | Country | Idea |", "| --- | --- | --- | --- |",
  "| Elbphilharmonie | Hamburg | Germany | Concert night |", "| Louvre | Paris | France | Art |",
  "", rent, flights, ""].join("\n");

const noteOf = (text, path = "Trips/Japan.md") => {
  const parts = openMarkdown(text, path);
  return { id: path, title: parts.title, body: parts.body, folder: "Trips", pinned: false, parts, sha: createHash("sha1").update(text).digest("hex") };
};
const fileOf = note => editedMarkdown(note.parts, note.title, note.body);

// The vault's own tick, for the shapes used here: a plain line flips, a monthly line adds the next occurrence above the done one
// (and reopening removes only the done date), and a line that is not the one the writer saw is refused.
function vaultTick(text, line, title, done, today = "2026-03-15") {
  const parts = text.split(/(\r?\n)/);
  const current = parts[(line - 1) * 2];
  if (current === undefined || !current.includes(title)) throw Error("HTTP 409");
  const box = (value, to) => value.replace(/^(\s*[-*]\s+\[)[ xX](\])/, `$1${to}$2`);
  if (!current.includes("🔁")) parts[(line - 1) * 2] = box(current, done ? "x" : " ");
  else if (done) {
    const next = box(current, " ").replace(/📅 (\d{4})-(\d\d)-(\d\d)/, (_, y, m, d) => `📅 ${m === "12" ? +y + 1 : y}-${String(m === "12" ? 1 : +m + 1).padStart(2, "0")}-${d}`);
    parts[(line - 1) * 2] = next + "\n" + box(current, "x") + ` ✅ ${today}`;
  } else parts[(line - 1) * 2] = box(current, " ").replace(/ ✅ \d{4}-\d{2}-\d{2}/, "");
  return parts.join("");
}

const stateOf = source => withEdges(EditorState.create({ doc: parseNote(source), plugins: [history(), tableEditing(), edgeParagraphs()] }));
const find = (state, text) => { let found = -1; state.doc.descendants((node, pos) => { if (found < 0 && node.isText && node.text.includes(text)) found = pos + node.text.indexOf(text); }); assert.ok(found >= 0, `${text} is in the document`); return found; };
const itemOf = (state, text, task) => {
  let at = -1;
  state.doc.descendants((node, pos) => {
    if (at < 0 && node.type === schema.nodes.list_item && node.firstChild.textContent.includes(text) && (task === undefined || (node.attrs.task === " ") === (task === " "))) at = pos;
    return at < 0;
  });
  assert.ok(at >= 0, `${text} is a list item`);
  return at;
};
const tablePos = state => { let at = -1; state.doc.forEach((node, pos) => { if (node.type === schema.nodes.table) at = pos; }); return at; };
const run = (state, command) => { let next = state; assert.ok(command(state, tr => { next = next.apply(tr); }), "command applies"); return next; };
const rows = text => text.split("\n").filter(line => line.startsWith("|"));

/** The writer adds a row to the travel table and renames Hamburg, and the draft follows the editor as the host does. */
function editedDraft(saved) {
  let state = stateOf(saved.body);
  state = run(state, edit.insertRowAt(tablePos(state), 3));
  const at = find(state, "Hamburg");
  state = state.apply(state.tr.insertText("Hamburg-Altona", at, at + "Hamburg".length));
  return { state, draft: { ...saved, body: serializeNote(state.doc) } };
}

/** One tick as the host makes it: find the line, let the vault change the file, read it again and carry the result over. */
function tickInOpenNote({ saved, draft, state, text, open = true, today }) {
  const target = edit.tickTarget(state, itemOf(state, text, open ? " " : "x"));
  assert.ok(target, "the tick lands on one line");
  const fileLine = fileLineOf(saved, draft, target.line);
  assert.ok(fileLine > 0, "the task line is the same line on both sides");
  const plan = planTick(saved, draft, fileLine);
  assert.equal(plan.refused, undefined);
  const title = text.replace(/^.*\] /, "").split(" 🔁")[0].split(" 📅")[0];
  const fresh = noteOf(vaultTick(fileOf(saved), fileLine, title, target.done, today));
  const rebased = rebaseTick({ saved, edited: draft, fresh, ...plan });
  return { target, fileLine, fresh, rebased };
}

test("the file line of a task is found independently of where the edited text moved it", () => {
  const saved = noteOf(content);
  const { state, draft } = editedDraft(saved);
  const target = edit.tickTarget(state, itemOf(state, "Pay rent"));
  const real = content.split("\n").indexOf(rent) + 1;
  assert.equal(fileLineOffset(saved.parts, saved.title), 4);
  assert.equal(fileLineOf(saved, draft, target.line), real, "the added table row moved the task one line down in the draft only");
  assert.equal(draft.body.split("\n").indexOf(rent), saved.body.split("\n").indexOf(rent) + 1);
  assert.equal(planTick(saved, draft, real).editedLine, target.line);
  assert.deepEqual([target.done, target.text], [true, rent]);
});

test("ticking a monthly task in a note with unsaved table edits continues the repeat and keeps every edit", () => {
  const saved = noteOf(content);
  const { state, draft } = editedDraft(saved);
  const { fresh, rebased } = tickInOpenNote({ saved, draft, state, text: "Pay rent" });
  assert.ok(rebased, "the result carries into the draft");
  const lines = fresh.body.split("\n");
  assert.ok(lines.includes("- [ ] Pay rent 🔁 every month 📅 2026-04-01"), "the next occurrence is added");
  assert.ok(lines.includes("- [x] Pay rent 🔁 every month 📅 2026-03-01 ✅ 2026-03-15"), "the done one carries its date");
  assert.equal(rebased.anchor.sha, fresh.sha, "the next Save is made against the version the vault now has");
  assert.equal(rebased.draft.sha, fresh.sha);
  assert.equal(rebased.draft.parts, rebased.anchor.parts, "the draft still reads as the opened note plus the writer's edits");
  const merged = rebased.draft.body;
  assert.match(merged, /Hamburg-Altona/);
  assert.equal(rows(merged).length, 5, "the added row is still there");
  assert.ok(merged.includes("- [x] Pay rent 🔁 every month 📅 2026-03-01 ✅ 2026-03-15"));
  assert.ok(merged.includes(flights), "other tasks are untouched");
  // Only the task changed on top of the writer's own edit.
  assert.equal(merged.replace(/\|[^\n]*\n/g, "").replace(/\n- \[[ x]\] Pay rent[^\n]*/g, ""), draft.body.replace(/\|[^\n]*\n/g, "").replace(/\n- \[[ x]\] Pay rent[^\n]*/g, ""));
});

test("a repeat updates the task revision without rolling back draft properties or accepting a competing edit", () => {
  const saved = noteOf(content);
  const draft = { ...saved, parts: { ...saved.parts, head: saved.parts.head.replace("travel", "rail") } };
  const { fresh, rebased, fileLine } = tickInOpenNote({ saved, draft, state: stateOf(draft.body), text: "Pay rent" });
  assert.equal(fileOf(rebased.anchor), fileOf(fresh));
  assert.equal(fileOf(rebased.draft), fileOf(fresh).replace("tags: [travel]", "tags: [rail]"));
  assert.equal(rebased.draft.sha, fresh.sha);
  const other = noteOf(fileOf(fresh).replace("tags: [travel]", "tags: [air]"));
  assert.equal(rebaseTick({ saved, edited: draft, fresh: other, ...planTick(saved, draft, fileLine) }), null);
});

test("the editor takes the vault's change in place: the edits, the cursor and the undo steps stay", () => {
  const saved = noteOf(content);
  const { state, draft } = editedDraft(saved);
  const { rebased } = tickInOpenNote({ saved, draft, state, text: "Pay rent" });
  const cursor = find(state, "Louvre") + 2;
  const before = state.apply(state.tr.setSelection(TextSelection.create(state.doc, cursor)));
  const tr = syncTransaction(before, rebased.draft.body);
  assert.ok(tr, "an exact in-place update exists");
  const after = before.apply(tr);
  assert.equal(serializeNote(after.doc), rebased.draft.body);
  assert.equal(after.selection.from, cursor, "a cursor in the table is not moved by a tick elsewhere");
  let reverted = after;
  assert.ok(undo(after, step => { reverted = after.apply(step); }), "the writer's earlier edits can still be undone");
  const text = serializeNote(reverted.doc);
  assert.doesNotMatch(text, /Hamburg-Altona/, "undo steps back through the writer's last edit");
  assert.match(text, /✅ 2026-03-15/, "and never undoes the vault's change");
  assert.ok(text.includes("📅 2026-04-01"));
});

test("a saved note after the tick is the vault's file with only the writer's table edits added, and the table stays iPhone-readable", () => {
  const saved = noteOf(content);
  const { state, draft } = editedDraft(saved);
  const { fresh, rebased } = tickInOpenNote({ saved, draft, state, text: "Pay rent" });
  const file = editedMarkdown(rebased.anchor.parts, rebased.draft.title, rebased.draft.body);
  const vaultFile = fileOf(fresh);
  const table = rows(file);
  assert.equal(file.replace(table.join("\n"), "<table>"), vaultFile.replace(rows(vaultFile).join("\n"), "<table>"), "everything but the table is the vault's own text");
  assert.equal(table.length, 5);
  assert.ok(table.every(line => /^\| .* \|$/.test(line) && line.split(/(?<!\\)\|/).length === 6), "one width on every row");
  assert.match(table[1], /^\| (?::?-+:?) \| (?::?-+:?) \| (?::?-+:?) \| (?::?-+:?) \|$/);
  assert.ok(file.startsWith("---\ntags: [travel]\n---\n# Trips\n"), "frontmatter and title are as they were");
  assert.ok(file.includes("| Elbphilharmonie | Hamburg-Altona | Germany | Concert night |"));
  // The same text opens again as the same note.
  assert.equal(serializeNote(parseNote(openMarkdown(file, "Trips/Japan.md").body)), openMarkdown(file, "Trips/Japan.md").body);
});

test("reopening a completed monthly task removes only its done date, keeps the next occurrence and the edits", () => {
  const done = noteOf(vaultTick(content, content.split("\n").indexOf(rent) + 1, "Pay rent", true));
  const { state, draft } = editedDraft(done);
  const { target, fresh, rebased } = tickInOpenNote({ saved: done, draft, state, text: "Pay rent", open: false });
  assert.equal(target.done, false, "the writer reopens it");
  assert.ok(fresh.body.includes("- [ ] Pay rent 🔁 every month 📅 2026-03-01\n"), "no stale done date is left on a reopened line");
  assert.ok(!fresh.body.includes("✅"));
  assert.ok(fresh.body.includes("📅 2026-04-01"), "the next occurrence stays");
  assert.ok(rebased.draft.body.includes("Hamburg-Altona") && !rebased.draft.body.includes("✅"));
  assert.equal(rebased.draft.body.split("\n").length, draft.body.split("\n").length, "reopening adds no line");
});

test("a plain task completes through the same path and an unedited note simply takes the vault's version", () => {
  const saved = noteOf(content);
  const { fileLine } = { fileLine: fileLineOf(saved, saved, saved.body.split("\n").indexOf(flights)) };
  assert.equal(fileLine, content.split("\n").indexOf(flights) + 1);
  const state = stateOf(saved.body);
  const { rebased, fresh } = tickInOpenNote({ saved, draft: saved, state, text: "Book flights" });
  assert.ok(fresh.body.includes("- [x] Book flights 📅 2026-02-01") && !fresh.body.includes("✅"), "a plain task gets no done date");
  assert.equal(rebased.draft.body, fresh.body);
});

test("a tick is never pointed at a line the writer edited, a line with a twin, or a note changed in another way", () => {
  const saved = noteOf(content);
  const { state, draft } = editedDraft(saved);
  const renamed = { ...draft, body: draft.body.replace("Pay rent", "Pay the rent") };
  assert.equal(fileLineOf(saved, renamed, renamed.body.split("\n").indexOf("- [ ] Pay the rent 🔁 every month 📅 2026-03-01")), -1);
  assert.ok(planTick(saved, renamed, content.split("\n").indexOf(rent) + 1).refused);
  const twin = noteOf(content.replace(flights, flights + "\n" + flights));
  const twinDraft = { ...twin, body: twin.body.replace("Plan the trip.", "Plan the trips.") };
  assert.ok(planTick(twin, twinDraft, content.split("\n").indexOf(flights) + 1 + 4 - 4).refused, "identical lines are not told apart");
  assert.ok(planTick(saved, saved, 1).refused, "a line of the front matter is not a task of the body");
  // Another device edited the note in the meantime: the vault's version carries a change that is not the tick.
  const other = vaultTick(content.replace("Plan the trip.", "Plan the long trip."), content.split("\n").indexOf(rent) + 1, "Pay rent", true);
  const plan = planTick(saved, draft, content.split("\n").indexOf(rent) + 1);
  assert.equal(rebaseTick({ saved, edited: draft, fresh: noteOf(other), ...plan }), null, "nothing is merged by guesswork");
  const retitled = vaultTick(content.replace("# Trips", "# Journeys"), content.split("\n").indexOf(rent) + 1, "Pay rent", true);
  assert.equal(rebaseTick({ saved, edited: draft, fresh: noteOf(retitled), ...plan }), null);
  void state;
});

test("lines are paired only when they are written once on each side", () => {
  const map = lineMap("a\nb\nb\nc", "x\na\nb\nb\nc");
  assert.equal(map.toEdited(0), 1);
  assert.equal(map.toEdited(3), 4);
  assert.equal(map.toEdited(1), -1);
  assert.equal(map.toSaved(2), -1);
  assert.equal(lineMap("a", "").toEdited(0), -1);
});

test("a repeat mark inside the hidden task data does not make a line repeating", () => {
  assert.ok(isRepeating(rent));
  assert.ok(isRepeating("- [ ] x <!-- jarvis-task:abc_- --> 🔁 every day"));
  assert.ok(!isRepeating("- [ ] x 📅 2026-01-01 <!-- jarvis-task:abc_- -->"));
});

test("only notes the vault lists tasks from are task notes, as the backend reads them", () => {
  for (const path of ["Personal/Home.md", "Work/Plans/Q3.md", "Personal/Personal tasks.md", "tasks.md", "Task.md"]) assert.ok(inTaskFolder(path), path);
  for (const path of ["Trips/Japan.md", "Projects/Garden.md", "personal/Home.md", "Personal/Archive/Old.md", "Work/archive/Old.md", "Personal/.trash/x.md", "Notes/tasks.md", "Journal.md"]) assert.ok(!inTaskFolder(path), path);
});

test("the line of a tick is read from the text for plain, nested, starred, numbered and Windows-ending tasks", () => {
  const source = "Intro\n\n- [ ] one\n  - [x] nested\n- [ ] two\n\n* [ ] star\n\n1. [ ] first\n";
  const state = stateOf(source);
  const read = text => { const target = edit.tickTarget(state, itemOf(state, text)); return target && [target.line, target.text, target.done]; };
  assert.deepEqual(read("one"), [2, "- [ ] one", true]);
  assert.deepEqual(read("nested"), [3, "  - [x] nested", false]);
  assert.deepEqual(read("two"), [4, "- [ ] two", true]);
  assert.deepEqual(read("star"), [6, "* [ ] star", true]);
  assert.deepEqual(read("first"), [8, "1. [ ] first", true]);
  const windows = stateOf("Intro\r\n\r\n- [ ] one\r\n- [ ] two\r\n");
  const target = edit.tickTarget(windows, itemOf(windows, "two"));
  assert.equal(target.line, 3);
  assert.equal(target.text, "- [ ] two\r");
  assert.equal(edit.tickTarget(state, 0), null, "a position that is not a task gives no tick");
});

test("parents with tab-indented children and sibling tasks under a bullet tick on their own line, and pins still match", async () => {
  const saved = noteOf(["# Trips", "", "- [ ] Book trip", "\t- [ ] Book flights", "\t\t- Window seat", "\t- [ ] Book hotel", "- [ ] Call bank", "",
    "Home", "", "- House", "\t- [ ] Water plants", "\t- [ ] Pay rent", ""].join("\n"));
  const file = fileOf(saved).split("\n");
  for (const text of ["Book trip", "Book flights", "Book hotel", "Call bank", "Water plants", "Pay rent"]) {
    const open = stateOf(saved.body);
    const at = find(open, "Window seat");
    const state = open.apply(open.tr.insertText("Aisle", at, at + "Window".length));
    const draft = { ...saved, body: serializeNote(state.doc) };
    const { target, fileLine, fresh, rebased } = tickInOpenNote({ saved, draft, state, text });
    assert.ok(await sameTaskLine(saved, fileLine, await lineVersion(file[fileLine - 1])), `${text} keeps its pin`);
    assert.equal(target.text, file[fileLine - 1], text);
    const ticked = file.map((line, i) => i === fileLine - 1 ? line.replace("[ ]", "[x]") : line).join("\n");
    assert.equal(fileOf(fresh), ticked, `${text}: only its box changes`);
    assert.equal(rebased.draft.body, fresh.body.replace("Window seat", "Aisle seat"), `${text}: the unsaved edit stays`);
    assert.equal(serializeNote(state.apply(syncTransaction(state, rebased.draft.body)).doc), rebased.draft.body, `${text}: the editor follows`);
    assert.equal(serializeNote(parseNote(noteOf(ticked).body)), noteOf(ticked).body, `${text}: reopening rewrites nothing`);
  }
});

test("the in-place update falls back to nothing rather than a wrong document", () => {
  const state = stateOf("A\n\n- [ ] one\n");
  assert.equal(serializeNote(state.apply(syncTransaction(state, "A\n\n- [x] one\n")).doc), "A\n\n- [x] one\n");
  assert.equal(serializeNote(state.apply(syncTransaction(state, "A\n\n- [ ] one\n- [ ] two\n")).doc), "A\n\n- [ ] one\n- [ ] two\n", "a new line is added");
  assert.equal(serializeNote(state.apply(syncTransaction(state, "B\n")).doc), "B\n", "a note that reads differently is replaced block by block");
  assert.equal(syncTransaction(state, "A\r\n\r\n- [ ] one\r\n"), null, "a different line ending is left to the caller");
});

test("a task record is trusted only when its line is, byte for byte, the line the writer sees", async () => {
  const saved = noteOf(content);
  const real = content.split("\n").indexOf(rent) + 1;
  const sha = line => createHash("sha256").update(line).digest("hex");
  assert.equal(await lineVersion(rent), sha(rent), "the version is the vault's: the SHA-256 of the line text");
  assert.equal(await lineVersion(rent + "\r"), sha(rent), "a Windows line ending is not part of the line");
  assert.ok(await sameTaskLine(saved, real, sha(rent)));
  assert.ok(!await sameTaskLine(saved, real + 1, sha(rent)), "a record that points one line off is refused");
  assert.ok(!await sameTaskLine(saved, real, sha(rent + " ")), "a record read from a different line text is refused");
  assert.ok(!await sameTaskLine(saved, 999, sha(rent)), "a line that is not in the note is refused");
});

test("the task list and the open-task count stay available while the note has unsaved edits, and both hosts hand ticks to the library", () => {
  const read = name => readFileSync(new URL("../src/library/" + name, import.meta.url), "utf8");
  const page = read("NotesDesktop.tsx"), widget = read("WidgetLibrary.tsx"), editor = read("NoteEditor.tsx");
  assert.doesNotMatch(page, /unsaved \? \[\]/, "the list is not hidden while the note has edits");
  assert.doesNotMatch(page, /ticked/, "a tick does not reopen the note afterwards");
  for (const source of [page, widget]) {
    assert.match(source, /onTask=\{tick => library\.tickInNote\(note\.id, tick\)\}/);
    assert.match(source, /carry=\{library\.noteCarry\}/);
  }
  assert.match(page, /onClick=\{\(\) => library\.toggleTask\(task\.id\)\}/, "the list ticks through the same library path");
  assert.match(editor, /tickTarget/, "the editor reads the task's line instead of flipping text");
  assert.doesNotMatch(editor, /toggleTaskAt|toggleTaskDone/, "the editor has no second way to tick");
});
