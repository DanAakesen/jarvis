import assert from "node:assert/strict";
import { test } from "node:test";
import { EditorState, TextSelection } from "prosemirror-state";
import { history, undo, redo } from "prosemirror-history";
import { addColumnAfter, addRowAfter, goToNextCell, tableEditing } from "prosemirror-tables";
import { parseNote, serializeNote, schema } from "../src/library/note-doc/index.mjs";
import { readBlocks } from "../src/library/note-doc/parse.mjs";
import { photoOf } from "../src/library/note-doc/images.mjs";

const travel = `| Place | City | Country | Idea |
| --- | --- | --- | --- |
| Elbphilharmonie | Hamburg | Germany | Concert night |
| Louvre | Paris | France | Art |`;

const fixtures = {
  paragraphs: "First line\nsecond line\n\nNext paragraph\n",
  crlf: "# Title\r\n\r\nSome **bold** text\r\n\r\n- one\r\n- two\r\n",
  emphasis: "A *star* and _under_ and __strong__ and ~~gone~~ and `code` and ``co`de``.\n",
  hardBreaks: "Two spaces  \nnext\\\nthird\n",
  wikilinks: "See [[Note A]] and [[Folder/Note B|label]] and ![[picture.png]] and ![[Other note#Part]].\n",
  links: "[a](https://x.y \"t\") <https://auto.example> https://bare.example/path and [b](<a b.md>)\n",
  escapes: "Math \\{a\\} &amp; &#35; \\*not italic\\* 1\\. not a list\n",
  setext: "Title\n=====\n\nSub\n---\n\ntext\n",
  atx: "# One\n\n## Two ##\n\n###### Six\n",
  lists: "- a\n- b\n  - c\n    - d\n- e\n\n1. one\n2. two\n3. three\n\n1) same\n1) same\n1) same\n\n* star\n* items\n\n+ plus\n",
  loose: "- a\n\n- b\n\n  para in b\n\n- c\n",
  tasks: "- [ ] open\n- [x] done\n- [X] shouted\n  - [ ] nested open\n\n1. [ ] numbered task\n",
  quote: "> quote line\n> second line\n>\n> - item\n> - item two\n>\n> > nested\n",
  code: "```js\nconst a = 1;\n\n  indented\n```\n\n~~~\ntilde\n~~~\n\n    indented code\n    more\n",
  rule: "above\n\n---\n\n***\n\nbelow\n",
  raw: "<div class=\"x\">html block</div>\n\n[ref]: https://example.com \"Title\"\n\nText with a footnote[^1] and [r][ref].\n\n[^1]: The footnote.\n",
  tables: `${travel}\n\n| a | b |\n|:--|--:|\n| 1 | 2 |\n| only one |\n\nno | leading | pipe\n--|--|--\n1 | 2 | 3\n\n| Esc | Pipe |\n| --- | --- |\n| a \\| b | \`c\\|d\` |\n`,
  spacing: "\n\n  \nleading blank lines\n\n\n\nthree blank lines above\n\n\n",
  frontmatterLike: "---\ntitle: not frontmatter here\n---\n\ntext\n",
  empty: "",
  onlyBlank: "\n\n",
  mixed: "Para with trailing spaces   \n\n#Not a heading\n\n1) paren list\n2) second\n",
};

const names = doc => { const out = []; doc.forEach(node => out.push(node.type.name)); return out; };

// What the writer produces when it has to write a block from scratch: spacing and optional markup are normalised.
const normalised = {
  atx: "# One\n\n## Two\n\n###### Six\n",
  tables: `${travel}\n\n| a | b |\n| :--- | ---: |\n| 1 | 2 |\n| only one |  |\n\n| no | leading | pipe |\n| --- | --- | --- |\n| 1 | 2 | 3 |\n\n| Esc | Pipe |\n| --- | --- |\n| a \\| b | \`c\\|d\` |\n`,
  mixed: "Para with trailing spaces\n\n#Not a heading\n\n1) paren list\n2) second\n",
};

for (const [name, source] of Object.entries(fixtures)) {
  test(`opening and saving leaves ${name} byte for byte`, () => {
    const doc = parseNote(source);
    assert.equal(serializeNote(doc), source);
    if (source.trim()) assert.notDeepEqual(names(doc), ["raw_block"], "must not fall back to a single source block");
  });
  test(`the writer alone reproduces ${name}`, () => {
    const written = serializeNote(readBlocks(source), true);
    assert.equal(written, normalised[name] ?? source);
    assert.equal(serializeNote(parseNote(written)), written, "and what it wrote reads back stably");
  });
}

const stateOf = source => EditorState.create({ doc: parseNote(source), plugins: [history(), tableEditing()] });
const run = (state, command) => { let next = state; assert.ok(command(state, tr => { next = next.apply(tr); }), "command applies"); return next; };
const find = (state, text) => { let found = -1; state.doc.descendants((node, pos) => { if (found < 0 && node.isText && node.text.includes(text)) found = pos + node.text.indexOf(text); }); assert.ok(found >= 0, `${text} is in the document`); return found; };
const place = (state, text, offset = 0) => state.apply(state.tr.setSelection(TextSelection.create(state.doc, find(state, text) + offset)));
const type = (state, text) => state.apply(state.tr.insertText(text));

// The same parsing rules the iPhone app uses for a note's tables (JarvisMarkdownTable.swift).
function iphoneCells(line) {
  let text = line.trim();
  if (text.startsWith("|")) text = text.slice(1);
  if (text.endsWith("|") && !text.endsWith("\\|")) text = text.slice(0, -1);
  return text.split(/(?<!\\)\|/).map(cell => cell.trim());
}
function assertIphoneTable(markdown) {
  const lines = markdown.split("\n");
  const head = iphoneCells(lines[0]);
  const divider = iphoneCells(lines[1]);
  assert.equal(divider.length, head.length);
  assert.ok(divider.every(cell => /^:?-+:?$/.test(cell)), `divider ${lines[1]}`);
  for (const line of lines.slice(2)) assert.equal(iphoneCells(line).length, head.length, line);
}

test("a new row and column keep the travel table valid for the iPhone, and only the table changes", () => {
  const source = `Intro\n\n${travel}\n\nOutro with [[Link]]\n`;
  let state = stateOf(source);
  state = place(state, "Hamburg", 3);
  state = run(state, addRowAfter);
  state = run(state, addColumnAfter);
  const written = serializeNote(state.doc);
  assert.ok(written.startsWith("Intro\n\n") && written.endsWith("\n\nOutro with [[Link]]\n"));
  const table = written.slice("Intro\n\n".length, written.length - "\n\nOutro with [[Link]]\n".length);
  assertIphoneTable(table);
  const lines = table.split("\n");
  assert.equal(lines.length, 5);
  assert.equal(iphoneCells(lines[0]).length, 5);
  assert.equal(iphoneCells(lines[3]).length, 5);
});

test("editing Hamburg changes one cell, undo restores the exact original, and the result reopens", () => {
  const source = `${travel}\n`;
  let state = stateOf(source);
  state = place(state, "Hamburg", 3);
  state = type(state, "burg");
  const edited = serializeNote(state.doc);
  assert.equal(edited, source.replace("Hamburg", "Hamburgburg"));
  assertIphoneTable(edited.trim());
  assert.equal(serializeNote(parseNote(edited)), edited, "save and reopen is stable");
  state = run(state, undo);
  assert.equal(serializeNote(state.doc), source);
  state = run(state, redo);
  assert.equal(serializeNote(state.doc), edited);
});

test("Tab and Shift+Tab move between cells", () => {
  let state = place(stateOf(`${travel}\n`), "Elbphilharmonie", 2);
  state = run(state, goToNextCell(1));
  assert.equal(state.doc.textBetween(state.selection.from, state.selection.from + 7), "Hamburg");
  state = run(state, goToNextCell(-1));
  assert.equal(state.selection.$from.parent.textContent, "Elbphilharmonie");
});

test("the travel table from the brief: add row and column, edit Hamburg, undo, save and reopen", () => {
  let state = stateOf(`${travel}\n`);
  state = place(state, "Hamburg", 3);
  state = run(state, addRowAfter);
  state = place(state, "Hamburg", 3);
  state = run(state, addColumnAfter);
  state = type(state, "x");
  const written = serializeNote(state.doc);
  assertIphoneTable(written.trim());
  const reopened = parseNote(written);
  assert.equal(serializeNote(reopened), written);
  const rows = written.trim().split("\n");
  assert.equal(rows.length, 5);
  assert.ok(rows.every(row => iphoneCells(row).length === 5));
  state = run(state, undo);
  state = run(state, undo);
  state = run(state, undo);
  assert.equal(serializeNote(state.doc), `${travel}\n`);
});

test("a cell with a pipe, a break or markdown characters is written so that it reads back the same", () => {
  let state = stateOf(`${travel}\n`);
  state = place(state, "Paris", 5);
  state = type(state, " a|b *c* _d_ [e]");
  const written = serializeNote(state.doc);
  assertIphoneTable(written.trim());
  const reopened = parseNote(written);
  assert.equal(serializeNote(reopened), written);
  assert.equal(reopened.firstChild.child(2).child(1).textContent, "Paris a|b *c* _d_ [e]");
});

test("editing one paragraph leaves every other block untouched", () => {
  const source = "# Heading  \n\nFirst *para* with [[Link]]\n\n- [ ] task\n- plain\n\n| a | b |\n|:--|--:|\n| 1 | 2 |\n\n```\ncode\n```\n";
  let state = stateOf(source);
  state = place(state, "First", 5);
  state = type(state, "!");
  assert.equal(serializeNote(state.doc), source.replace("First *para*", "First! *para*"));
});

test("dirty text that would turn into Markdown is escaped", () => {
  let state = stateOf("plain\n");
  state = place(state, "plain", 5);
  state = type(state, " *star* # [[wiki]] 1. _u_ <b> a_b");
  const written = serializeNote(state.doc);
  const reopened = parseNote(written);
  assert.equal(reopened.firstChild.textContent, "plain *star* # [[wiki]] 1. _u_ <b> a_b");
  reopened.firstChild.forEach(node => assert.deepEqual(node.marks.map(mark => mark.type.name).filter(name => name !== "lit"), [], "no formatting appears"));
  assert.match(written, /\[\[wiki\]\]/);
});

test("a link to a note stays a plain [[link]] whatever surrounds it", () => {
  for (const [text, expected] of [["[[Berlin trip]]", "[[Berlin trip]]\n"], ["See [[Alias_ name|label]] now", "See [[Alias_ name|label]] now\n"]]) {
    let state = stateOf("x\n");
    state = state.apply(state.tr.insertText(text, 1, 2));
    assert.equal(serializeNote(state.doc), expected);
  }
  let cell = place(stateOf(`${travel}\n`), "Paris", 5);
  cell = type(cell, " [[Seine|river]]");
  assert.match(serializeNote(cell.doc), /\| Paris \[\[Seine\\\|river\]\] \|/);
});

test("a task checkbox keeps the rest of the list", () => {
  const source = "- [ ] one\n- [x] two\n  - nested\n- three\n";
  let state = stateOf(source);
  let pos = -1;
  state.doc.descendants((node, at) => { if (pos < 0 && node.type === schema.nodes.list_item) pos = at; });
  state = state.apply(state.tr.setNodeMarkup(pos, null, { ...state.doc.nodeAt(pos).attrs, task: "x" }));
  assert.equal(serializeNote(state.doc), "- [x] one\n- [x] two\n  - nested\n- three\n");
});

test("an unknown construct falls back to the original text without loss", () => {
  const source = "Text\n\n<details>\n<summary>x</summary>\n\nhidden\n\n</details>\n\n:::callout\nbody\n:::\n";
  assert.equal(serializeNote(parseNote(source)), source);
});

test("only pictures of this vault are drawn as pictures", () => {
  assert.deepEqual(photoOf("![[trip/hamburg.jpg|Harbour]]", "embed"), { target: "trip/hamburg.jpg", alt: "Harbour" });
  assert.deepEqual(photoOf("![[a.png]]", "embed"), { target: "a.png", alt: "a.png" });
  assert.deepEqual(photoOf("![Harbour](attachments/Hamburg%20harbour.png \"Title\")", "image"), { target: "attachments/Hamburg harbour.png", alt: "Harbour" });
  assert.equal(photoOf("![[Other note]]", "embed"), null);
  assert.equal(photoOf("![[../secret.png]]", "embed"), null);
  assert.equal(photoOf("![x](https://example.com/a.png)", "image"), null);
  assert.equal(photoOf("![x](//example.com/a.png)", "image"), null);
  assert.equal(photoOf("<b>x</b>", "html"), null);
});
