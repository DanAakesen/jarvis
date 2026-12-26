import assert from "node:assert/strict";
import { test } from "node:test";
import { EditorState, TextSelection } from "prosemirror-state";
import { Fragment, Slice } from "prosemirror-model";
import { history, undo } from "prosemirror-history";
import { tableEditing } from "prosemirror-tables";
import { parseNote, serializeNote, schema } from "../src/library/note-doc/index.mjs";
import * as edit from "../src/library/note-doc/commands.mjs";
import { transformCellPaste } from "../src/library/note-doc/paste.mjs";
import { blockRules, edgeParagraphs, withEdges } from "../src/library/note-doc/plugins.mjs";
import { openMarkdown, editedMarkdown } from "../shared/vault-note.mjs";

const travel = `| Place | City | Country | Idea |
| --- | --- | --- | --- |
| Elbphilharmonie | Hamburg | Germany | Concert night |
| Louvre | Paris | France | Art |`;
const note = `Trips to plan\n\n${travel}\n\nNotes below.\n`;

const stateOf = source => withEdges(EditorState.create({ doc: parseNote(source), plugins: [history(), tableEditing(), edgeParagraphs()] }));
const run = (state, command) => { let next = state; assert.ok(command(state, tr => { next = next.apply(tr); }), "command applies"); return next; };
const find = (state, text) => { let found = -1; state.doc.descendants((node, pos) => { if (found < 0 && node.isText && node.text.includes(text)) found = pos + node.text.indexOf(text); }); assert.ok(found >= 0, `${text} is in the document`); return found; };
const place = (state, text, offset = 0) => state.apply(state.tr.setSelection(TextSelection.create(state.doc, find(state, text) + offset)));
const select = (state, text) => state.apply(state.tr.setSelection(TextSelection.create(state.doc, find(state, text), find(state, text) + text.length)));
const tablePos = state => { let at = -1; state.doc.forEach((node, pos) => { if (node.type === schema.nodes.table) at = pos; }); return at; };
const table = markdown => markdown.split("\n").filter(line => line.startsWith("|"));
const widths = lines => lines.map(line => line.split(/(?<!\\)\|/).length);

test("a trailing backslash cannot escape a compact table separator on save or reopen", () => {
  for (const row of ["Oslo|Norway", "|Oslo|Norway|", "Norway|Oslo|"]) {
    const source = "City|Country\n---|---\n" + row + "\nParis|France\n";
    const start = place(stateOf(source), "Oslo", 4);
    const saved = serializeNote(start.apply(start.tr.insertText("\\")).doc);
    const reopened = parseNote(saved);
    assert.deepEqual(reopened.firstChild.child(1).content.content.map(cell => cell.textContent),
      row.startsWith("Norway") ? ["Norway", "Oslo\\"] : ["Oslo\\", "Norway"]);
    assert.equal(saved, source.replace("Oslo|", "Oslo\\ |"), "pad only the separator after the backslash");
    assert.equal(serializeNote(reopened), saved);
  }
});

test("clearing an outer cell leaves an explicit empty column for both table readers", () => {
  for (const [row, expected] of [["Oslo|Norway", "||Norway"], ["Norway|Oslo", "Norway||"]]) {
    const source = "City|Country\n---|---\n" + row + "\nParis|France\n";
    const start = select(stateOf(source), "Oslo");
    const saved = serializeNote(start.apply(start.tr.deleteSelection()).doc);
    assert.equal(saved, source.replace(row, expected));
    const reopened = parseNote(saved);
    assert.deepEqual(reopened.firstChild.child(1).content.content.map(cell => cell.textContent), row.replace("Oslo", "").split("|"));
    assert.equal(serializeNote(reopened), saved);
  }
});

test("a table rewritten with LF on iPhone keeps its own line endings inside a CRLF note", () => {
  const source = "Trips\r\n\r\n| City | Country |\n| --- | --- |\n| Oslo | Norway |\r\n\r\nAfter\r\n";
  const start = place(stateOf(source), "Oslo", 4);
  const saved = serializeNote(start.apply(start.tr.insertText(" station")).doc);
  assert.equal(saved, source.replace("Oslo", "Oslo station"));
  assert.equal(serializeNote(parseNote(saved)), saved);
});

test("editing a table cell preserves its leading, repeated and trailing line breaks", () => {
  const source = "A|B\n---|---\n<br><br/>Oslo<br />|Norway\n";
  const start = place(stateOf(source), "Oslo", 4);
  const saved = serializeNote(start.apply(start.tr.insertText(" station")).doc);
  assert.equal(saved, source.replace("Oslo", "Oslo station"));
  const reopened = parseNote(saved);
  assert.deepEqual(reopened.firstChild.child(1).firstChild.content.content.map(n => n.type.name),
    ["hard_break", "hard_break", "text", "hard_break"]);
  assert.equal(serializeNote(reopened), saved);
});

test("nested lists have signatures bounded by their content and still detect deep edits", () => {
  for (const depth of [8, 32]) {
    const source = Array.from({ length: depth }, (_, i) => "  ".repeat(i) + "- item " + i).join("\n");
    const start = stateOf(source);
    const list = start.doc.content.content.find(node => node.type === schema.nodes.bullet_list);
    assert.ok(list.attrs.sig.length < 50 * source.length, "each descendant contributes only once to the signature");
    const last = "item " + (depth - 1);
    const selected = select(start, last);
    const edited = selected.apply(selected.tr.insertText("changed"));
    assert.equal(serializeNote(edited.doc), source.replace(last, "changed"));
    assert.equal(serializeNote(run(edited, undo).doc), source);
  }
});

test("a row inserted between the header and the first row keeps the table valid, and undo restores every byte", () => {
  const start = stateOf(note);
  const after = run(start, edit.insertRowAt(tablePos(start), 1));
  const lines = table(serializeNote(after.doc));
  assert.equal(lines.length, 5);
  assert.equal(lines[2], "|  |  |  |  |");
  assert.match(lines[3], /Elbphilharmonie/);
  assert.equal(new Set(widths(lines)).size, 1);
  assert.equal(serializeNote(after.doc).split("\n\n")[0], "Trips to plan", "text above is untouched");
  assert.equal(after.selection.$from.parent.type, schema.nodes.table_cell, "the cursor is in the new row");
  assert.equal(serializeNote(run(after, undo).doc), note);
});

test("a column can be inserted before the first, between and after the last, and the header row stays the header", () => {
  const start = stateOf(note);
  for (const index of [0, 2, 4]) {
    const after = run(start, edit.insertColumnAt(tablePos(start), index));
    const lines = table(serializeNote(after.doc));
    assert.equal(new Set(widths(lines)).size, 1, `column ${index}`);
    assert.equal(lines[1], "| --- | --- | --- | --- | --- |");
    assert.equal(lines[0].split("|").filter(cell => cell.trim()).length, 4, "the new header cell is empty");
    const cursor = after.selection.$from;
    assert.equal(cursor.parent.type, schema.nodes.table_header);
  }
});

test("a new row keeps the column alignment of the header", () => {
  const start = stateOf("| a | b |\n| :--- | ---: |\n| 1 | 2 |\n");
  const placed = run(place(start, "1"), edit.rowBelow);
  assert.deepEqual(table(serializeNote(placed.doc))[1], "| :--- | ---: |");
  const row = placed.doc.child(1).child(2);
  assert.deepEqual([row.child(0).attrs.align, row.child(1).attrs.align], ["left", "right"]);
});

test("the header row is never moved: no row above it, and it cannot be deleted", () => {
  const header = place(stateOf(note), "Place");
  assert.equal(edit.rowAbove(header), false);
  assert.equal(edit.removeRow(header), false);
  assert.equal(edit.rowBelow(header), true);
  const body = place(stateOf(note), "Louvre");
  const gone = run(body, edit.removeRow);
  assert.equal(table(serializeNote(gone.doc)).length, 3);
});

test("deleting a row or a column keeps the cursor in the table, where the removed one was", () => {
  const afterRow = run(place(stateOf(note), "Louvre"), edit.removeRow);
  assert.equal(afterRow.selection.$from.parent.textContent, "Elbphilharmonie", "the last row's neighbour above");
  const middle = run(place(stateOf(note), "Hamburg"), edit.removeColumn);
  assert.equal(middle.selection.$from.parent.textContent, "Germany", "the column that took its place");
  const last = run(place(stateOf(note), "Idea"), edit.removeColumn);
  assert.equal(last.selection.$from.parent.textContent, "Country");
  assert.equal(new Set(widths(table(serializeNote(last.doc)))).size, 1);
});

test("a row whose [[Note|alias]] pipe is not escaped keeps every cell when its columns change", () => {
  const source = row => `Intro\n\n| Place | City | Country |\n| --- | --- | --- |\n${row}\n| Louvre | Paris | France |\n\nOutro\n`;
  const row = "| Hotel | [[Hotel|Møller]] | DK | idea |";
  const start = stateOf(source(row));
  assert.equal(serializeNote(start.doc), source(row), "opening changes nothing");
  for (const [name, command, expected] of [
    ["column inserted at the end", edit.insertColumnAt(tablePos(start), 3), "| Hotel | [[Hotel | Møller]] |  | DK | idea |"],
    ["column inserted in front", edit.insertColumnAt(tablePos(start), 0), "|  | Hotel | [[Hotel | Møller]] | DK | idea |"],
  ]) {
    const after = run(start, command);
    const lines = table(serializeNote(after.doc));
    assert.equal(lines[2], expected, name);
    assert.equal(lines[3].split("|").map(cell => cell.trim()).filter(Boolean).length, 3, "the neighbouring row is rewritten as usual");
  }
  const removed = run(place(start, "City"), edit.removeColumn);
  assert.equal(table(serializeNote(removed.doc))[2], "| Hotel | Møller]] | DK | idea |", "a removed column drops its own cell and nothing else");
  const edited = start.apply(start.tr.insertText("Orly", find(start, "Paris"), find(start, "Paris") + 5));
  assert.equal(serializeNote(edited.doc), source(row).replace("Paris", "Orly"), "an untouched ragged row stays as written when another row is edited");
  const escaped = stateOf(source("| Hotel | [[Hotel\\|Møller]] | DK |"));
  const widened = run(escaped, edit.insertColumnAt(tablePos(escaped), 3));
  assert.equal(table(serializeNote(widened.doc))[2], "| Hotel | [[Hotel\\|Møller]] | DK |  |", "an escaped alias is one cell and stays escaped");
});

test("a vault file with front matter and a title round-trips through the editor, changing only the edited cell", () => {
  for (const eol of ["\n", "\r\n"]) {
    const file = ["---", "type: trip", "---", "# Trips", "", ...travel.split("\n"), "", "Notes below.", ""].join(eol);
    const parts = openMarkdown(file, "Personal/trips.md");
    assert.equal(editedMarkdown(parts, parts.title, parts.body), file, "opening changes nothing");
    let state = stateOf(parts.body);
    assert.equal(serializeNote(state.doc), parts.body, "the editor does not convert on open");
    state = state.apply(state.tr.insertText("Hamburg (harbour)", find(state, "Hamburg"), find(state, "Hamburg") + 7));
    assert.equal(editedMarkdown(parts, parts.title, serializeNote(state.doc)), file.replace("Hamburg", "Hamburg (harbour)"));
  }
});

test("a travel note with a photo, a wikilink, a task and an escaped pipe is saved and reopened with only the edits changed", () => {
  const table = ["| Place | City | Country | Idea |", "| --- | --- | --- | --- |", "| Elbphilharmonie | Hamburg | Germany | Concert night |", "| Bar \\| Grill | Paris | France | a \\| b |"];
  const file = ["---", "type: trip", "tags: [travel]", "---", "# Trips", "", "![[trip/hamburg.jpg]]", "", "![Harbour](attachments/Hamburg%20harbour.png)", "",
    "Packing: see [[Packing list|bags]] and [web](https://example.com/a_b).", "", "- [ ] Book flights 📅 2026-02-01", "- [x] Passport ✅ 2026-01-02", "", ...table, "", "Notes below.", ""].join("\n");
  const parts = openMarkdown(file, "Personal/trips.md");
  assert.equal(editedMarkdown(parts, parts.title, parts.body), file, "opening changes nothing");

  let state = stateOf(parts.body);
  assert.equal(serializeNote(state.doc), parts.body, "the editor does not convert on open");
  state = state.apply(state.tr.insertText("Hamburg (harbour)", find(state, "Hamburg"), find(state, "Hamburg") + 7));
  state = run(place(state, "Paris"), edit.rowBelow);
  state = run(place(state, "Concert"), edit.columnRight);
  let at = -1;
  state.doc.descendants((node, pos) => { if (at < 0 && node.type === schema.nodes.list_item && node.textContent.startsWith("Book flights")) at = pos; });
  state = state.apply(edit.toggleTaskAt(state, at));

  const saved = editedMarkdown(parts, parts.title, serializeNote(state.doc));
  const reopened = openMarkdown(saved, "Personal/trips.md");
  assert.equal(reopened.head, parts.head, "front matter is untouched");
  assert.equal(reopened.title, parts.title);
  const lines = reopened.body.split("\n");
  const kept = lines.filter(line => !line.startsWith("|"));
  assert.deepEqual(kept, parts.body.split("\n").filter(line => !line.startsWith("|")).map(line => line === "- [ ] Book flights 📅 2026-02-01" ? "- [x] Book flights 📅 2026-02-01" : line),
    "photo, wikilink, link and the other tasks stay as written; only the ticked box changed");
  const rows = lines.filter(line => line.startsWith("|"));
  assert.equal(rows.length, 5);
  assert.equal(new Set(widths(rows)).size, 1, "every row has the same number of cells");
  assert.equal(widths(rows)[0], 7, "five cells and the two outer pipes");
  assert.match(rows[1], /^\| --- \| --- \| --- \| --- \| --- \|$/);
  assert.match(rows[2], /Hamburg \(harbour\)/);
  assert.match(rows[3], /Bar \\\| Grill/, "an escaped pipe stays one cell");
  assert.match(rows[3], /a \\\| b/);
  assert.equal(rows[4], "|  |  |  |  |  |", "the new row sits below the row the cursor was in");
  assert.equal(serializeNote(stateOf(reopened.body).doc), reopened.body, "saving again changes nothing");

  while (undo(state, tr => { state = state.apply(tr); }));
  assert.equal(editedMarkdown(parts, parts.title, serializeNote(state.doc)), file, "undo returns every byte");
});

test("typing [ ] on a plain line starts a task list, and after - it ticks the item", () => {
  const rule = blockRules().at(-1);
  const state = stateOf("[ ] Passport\n\nplain\n");
  const typed = state.apply(rule.handler(state, "[ ] ".match(rule.match), 1, 5));
  assert.equal(serializeNote(typed.doc), "- [ ] Passport\n\nplain\n");
  const listed = stateOf("- [ ] Passport\n");
  assert.equal(rule.handler(listed, "[x] ".match(rule.match), 3, 7), null, "an item that is a task already is left alone");
  const heading = stateOf("# [ ] Title\n");
  assert.equal(rule.handler(heading, "[ ] ".match(rule.match), 1, 5), null, "a heading is not turned into a list");
});

test("Tab adds a row after the last cell, Shift+Tab leaves the first cell to the browser, Enter walks down and out", () => {
  let state = place(stateOf(note), "Art");
  state = run(state, edit.tab(1));
  assert.equal(table(serializeNote(state.doc)).length, 5, "a row was added");
  assert.equal(edit.tab(-1)(place(stateOf(note), "Place")), false);

  let walk = place(stateOf(note), "Hamburg");
  walk = run(walk, edit.enterInCell);
  assert.equal(walk.selection.$from.parent.textContent, "Paris", "Enter moves to the cell below");
  walk = run(walk, edit.enterInCell);
  assert.equal(walk.selection.$from.parent.type, schema.nodes.paragraph, "after the last row the cursor leaves the table");
  assert.equal(walk.selection.$from.parent.textContent, "Notes below.");
});

test("a table inserted from the toolbar is a two column table the iPhone can read, with the cursor in its header", () => {
  let state = stateOf("Intro\n\nOutro\n");
  state = run(place(state, "Intro", 5), edit.insertTable);
  assert.equal(state.selection.$from.parent.type, schema.nodes.table_header);
  assert.equal(serializeNote(state.doc), "Intro\n\n|  |  |\n| --- | --- |\n|  |  |\n\nOutro\n");
  assert.equal(edit.insertTable(state), false, "not inside a table");
  assert.equal(serializeNote(parseNote(serializeNote(state.doc))), serializeNote(state.doc));
});

test("several pasted lines stay inside the table cell they are pasted into", () => {
  const lines = new Slice(Fragment.from(["first", "second"].map(text => schema.node("paragraph", null, [schema.text(text)]))), 1, 1);
  const state = place(stateOf(note), "Paris", 5);
  const after = state.apply(state.tr.replaceSelection(transformCellPaste(lines, state)));
  assert.equal(serializeNote(after.doc), note.replace("| Paris |", "| Parisfirst<br>second |"));
  assert.equal(transformCellPaste(lines, place(stateOf(note), "Notes below.")), lines, "outside a table the paste is left alone");
});

test("a note that starts or ends with a table keeps a line to type on, and the line is not written", () => {
  const source = `${travel}\n`;
  const state = stateOf(source);
  assert.equal(state.doc.firstChild.type, schema.nodes.paragraph);
  assert.equal(state.doc.lastChild.type, schema.nodes.paragraph);
  assert.equal(serializeNote(state.doc), source);
  const typed = state.apply(state.tr.insertText("Above", 1));
  assert.equal(serializeNote(typed.doc), `Above\n\n${travel}\n`);
});

test("Enter in a task item starts a task, in a star list it stays a star list", () => {
  let state = stateOf("* [ ] first\n* [x] second\n");
  state = run(place(state, "second", 6), edit.enterInList);
  state = state.apply(state.tr.insertText("third"));
  assert.equal(serializeNote(state.doc), "* [ ] first\n* [x] second\n* [ ] third\n");
});

test("Tab nests a list item and Shift+Tab brings it back", () => {
  const source = "- one\n- two\n- three\n";
  let state = run(place(stateOf(source), "two"), edit.tab(1));
  assert.equal(serializeNote(state.doc), "- one\n  - two\n- three\n");
  state = run(state, edit.tab(-1));
  assert.equal(serializeNote(state.doc), source);
});

test("Shift+Tab on a top-level item is left to move focus and changes nothing", () => {
  for (const source of ["- one\n- two\n- three\n", "1. one\n2. two\n3. three\n", "- [ ] one\n- [ ] two\n- [ ] three\n", "> - one\n> - two\n", "- one\n\t- under one\n- two\n"]) {
    const state = place(stateOf(source), "two");
    assert.equal(edit.tab(-1)(state, () => assert.fail(`${source} was changed`)), false, source);
    assert.equal(edit.tab(-1)(state), false, source);
  }
});

test("outdenting a nested item keeps its children and the items after it where they belong", () => {
  const cases = [
    ["- a\n\t- b\n\t\t- c\n", "b", "- a\n- b\n\t- c\n"],
    ["- a\n    - b\n        - c\n", "b", "- a\n- b\n    - c\n"],
    ["- a\n\t- b\n\t- c\n\t\t- d\n- e\n", "c", "- a\n\t- b\n- c\n\t- d\n- e\n"],
    ["- [ ] a\n    - [ ] b\n        - [ ] c\n    - [ ] f\n", "f", "- [ ] a\n    - [ ] b\n        - [ ] c\n- [ ] f\n"],
    ["  - a\n\t- b\n\t\t- c\n  - e\n", "b", "  - a\n  - b\n\t- c\n  - e\n"],
  ];
  for (const [source, text, expected] of cases) {
    const state = run(place(stateOf(source), text), edit.tab(-1));
    const written = serializeNote(state.doc);
    assert.equal(written, expected, source);
    assert.equal(parseNote(written).toString(), state.doc.toString(), `${source} reads back as shown`);
  }
});

test("an edit in a tab-indented list changes only its own line, and reads the same when reopened", () => {
  const list = "- [ ] Parent\n\t- [ ] Child\n\t\t- Grandchild\n\t```\n\t\tx = 1\n\t```\n\t| h |\n\t| - |\n\t| cell |\n- [ ] Sibling\n";
  for (const source of [list, list.replace(/\n/g, "\r\n")]) {
    for (const text of ["Parent", "Child", "Grandchild", "x = 1", "cell", "Sibling"]) {
      const before = place(stateOf(source), text);
      const state = before.apply(before.tr.insertText("New "));
      const written = serializeNote(state.doc);
      assert.equal(written, source.replace(text, "New " + text), text);
      assert.equal(parseNote(written).toString(), state.doc.toString(), text);
    }
  }
  let state = run(place(stateOf("1. Alpha\n2. Delta\n\t- Echo\n3. Foxtrot\n"), "Alpha", 5), edit.enterInList);
  state = state.apply(state.tr.insertText("Zulu"));
  assert.equal(serializeNote(state.doc), "1. Alpha\n2. Zulu\n3. Delta\n\t- Echo\n4. Foxtrot\n", "renumbered items keep their tabs");
});

test("code indentation survives an edit under an indented fence", () => {
  for (const source of ["- a\n\t```py\n\tif x:\n\t    y()\n\t```\n- b\n", "- a\n\n     ```py\n     if x:\n         y()\n     ```\n- b\n", "  ```py\n  if x:\n      y()\n  ```\n"]) {
    const before = place(stateOf(source), "y()");
    const state = before.apply(before.tr.insertText("z = "));
    const written = serializeNote(state.doc);
    assert.equal(written, source.replace("y()", "z = y()"), source);
    assert.equal(stateOf(written).doc.toString(), state.doc.toString(), source);
  }
});

test("the toolbar can turn a line into a list, a task list, a heading and back", () => {
  let state = stateOf("Buy milk\n\nBuy bread\n");
  state = run(place(state, "Buy milk"), edit.toggleList(schema.nodes.bullet_list));
  assert.equal(serializeNote(state.doc), "- Buy milk\n\nBuy bread\n");
  state = run(state, edit.toggleTaskList);
  assert.equal(serializeNote(state.doc), "- [ ] Buy milk\n\nBuy bread\n");
  state = run(state, edit.toggleTaskDone);
  assert.equal(serializeNote(state.doc), "- [x] Buy milk\n\nBuy bread\n");
  state = run(state, edit.toggleList(schema.nodes.ordered_list));
  assert.equal(serializeNote(state.doc), "1. [x] Buy milk\n\nBuy bread\n");
  state = run(state, edit.toggleList(schema.nodes.ordered_list));
  assert.equal(serializeNote(state.doc), "Buy milk\n\nBuy bread\n", "out of the list the text is plain again");
  state = run(place(state, "Buy bread"), edit.heading(2));
  assert.equal(serializeNote(state.doc).split("\n\n")[1], "## Buy bread\n");
  state = run(state, edit.heading(2));
  assert.equal(serializeNote(state.doc).split("\n\n")[1], "Buy bread\n");
});

test("a link is set on the selection, changed, opened as text and removed again", () => {
  let state = stateOf("Read the guide today.\n");
  state = run(select(state, "guide"), edit.setLink("https://example.com/guide"));
  assert.equal(serializeNote(state.doc), "Read the [guide](https://example.com/guide) today.\n");
  state = run(place(state, "guide", 2), edit.setLink("notes/guide.md"));
  assert.equal(serializeNote(state.doc), "Read the [guide](notes/guide.md) today.\n");
  assert.equal(edit.currentLink(place(state, "guide", 2)).mark.attrs.href, "notes/guide.md");
  state = run(place(state, "guide", 2), edit.removeLink);
  assert.equal(serializeNote(state.doc), "Read the guide today.\n");
});

test("a link to a note wraps the selection in [[ ]]", () => {
  let state = run(select(stateOf("Plan Hamburg soon.\n"), "Hamburg"), edit.noteLink);
  assert.equal(serializeNote(state.doc), "Plan [[Hamburg]] soon.\n");
  state = run(place(stateOf("Plan soon\n"), "Plan", 5), edit.noteLink);
  assert.equal(serializeNote(state.doc), "Plan [[]]soon\n");
  assert.equal(state.selection.from, find(state, "Plan") + 7);
});
