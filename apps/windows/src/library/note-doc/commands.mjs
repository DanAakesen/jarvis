// Editing commands for the Notes document: the toolbar, the keyboard and the table controls all call these.
// Every command has the ProseMirror shape (state, dispatch) => boolean, and answers without dispatching when asked only
// whether it applies, so a toolbar button can be disabled by the same rule that runs it.
import { lift, setBlockType, toggleMark, wrapIn } from "prosemirror-commands";
import { liftListItem, sinkListItem, splitListItem, wrapInList } from "prosemirror-schema-list";
import { Selection, TextSelection } from "prosemirror-state";
import { TableMap, addColumn, addRow, deleteColumn, deleteRow, deleteTable, goToNextCell, isInTable, selectedRect } from "prosemirror-tables";
import { schema } from "./schema.mjs";
import { serializeNote } from "./serialize.mjs";

const { nodes: T, marks: M } = schema;

export const markToggles = {
  strong: toggleMark(M.strong, { d: "**" }),
  em: toggleMark(M.em, { d: "*" }),
  strike: toggleMark(M.strike, { d: "~~" }),
  code: toggleMark(M.code),
};

export function markActive(state, type) {
  const { from, to, empty, $from } = state.selection;
  if (empty) return !!type.isInSet(state.storedMarks || $from.marks());
  return state.doc.rangeHasMark(from, to, type);
}

export function itemDepth($pos) {
  for (let depth = $pos.depth; depth > 0; depth--) if ($pos.node(depth).type === T.list_item) return depth;
  return 0;
}

export function blockInfo(state) {
  const { $from } = state.selection;
  const parent = $from.parent;
  const depth = itemDepth($from);
  const list = depth ? $from.node(depth - 1) : null;
  return {
    heading: parent.type === T.heading ? parent.attrs.level : 0,
    code: parent.type === T.code_block,
    quote: (() => { for (let d = $from.depth; d > 0; d--) if ($from.node(d).type === T.blockquote) return true; return false; })(),
    list: list ? list.type.name : "",
    task: depth ? $from.node(depth).attrs.task != null : false,
    table: isInTable(state),
  };
}

export const heading = level => (state, dispatch) =>
  state.selection.$from.parent.type === T.heading && state.selection.$from.parent.attrs.level === level
    ? setBlockType(T.paragraph)(state, dispatch)
    : setBlockType(T.heading, { level })(state, dispatch);

export const codeBlock = (state, dispatch) => state.selection.$from.parent.type === T.code_block
  ? setBlockType(T.paragraph)(state, dispatch)
  : setBlockType(T.code_block)(state, dispatch);

export const blockquote = (state, dispatch) => blockInfo(state).quote ? lift(state, dispatch) : wrapIn(T.blockquote)(state, dispatch);

function listRange(state) {
  const { $from, $to } = state.selection;
  return $from.blockRange($to, node => node.childCount > 0 && node.firstChild.type === T.list_item);
}

export const toggleList = listType => (state, dispatch) => {
  if (isInTable(state)) return false;
  const range = listRange(state);
  if (range && range.parent.type === listType) return liftListItem(T.list_item)(state, dispatch);
  if (range) {
    if (dispatch) {
      const at = state.selection.$from.before(range.depth);
      dispatch(state.tr.setNodeMarkup(at, listType, { loose: range.parent.attrs.loose }).scrollIntoView());
    }
    return true;
  }
  return wrapInList(listType)(state, dispatch);
};

/** Turns the selected list items into tasks, or back into plain items when they all are tasks already. */
export const toggleTaskList = (state, dispatch) => {
  if (isInTable(state)) return false;
  let tr = null;
  if (!listRange(state)) {
    if (!wrapInList(T.bullet_list)(state, next => { tr = next; })) return false;
  }
  if (!dispatch) return true;
  tr = tr || state.tr;
  const { $from, $to } = tr.selection;
  const range = $from.blockRange($to, node => node.childCount > 0 && node.firstChild.type === T.list_item);
  if (!range) return false;
  const items = [];
  for (let index = range.startIndex; index < range.endIndex; index++) {
    let pos = range.start;
    for (let i = 0; i < index; i++) pos += range.parent.child(i).nodeSize;
    items.push({ pos, node: range.parent.child(index) });
  }
  const done = items.every(item => item.node.attrs.task != null);
  for (const { pos, node } of items) tr.setNodeMarkup(pos, null, { ...node.attrs, task: done ? null : node.attrs.task ?? " " });
  dispatch(tr.scrollIntoView());
  return true;
};

export const indent = (state, dispatch) => sinkListItem(T.list_item)(state, dispatch);
export const outdent = (state, dispatch) => liftListItem(T.list_item)(state, dispatch);

/** Ticks or unticks the task the cursor is in. */
export const toggleTaskDone = (state, dispatch) => {
  const { $from } = state.selection;
  const depth = itemDepth($from);
  if (!depth) return false;
  const item = $from.node(depth);
  if (item.attrs.task == null) return false;
  if (dispatch) dispatch(state.tr.setNodeMarkup($from.before(depth), null, { ...item.attrs, task: item.attrs.task === " " ? "x" : " " }));
  return true;
};

export function toggleTaskAt(state, pos) {
  const item = state.doc.nodeAt(pos);
  if (!item || item.type !== T.list_item || item.attrs.task == null) return null;
  return state.tr.setNodeMarkup(pos, null, { ...item.attrs, task: item.attrs.task === " " ? "x" : " " });
}

/**
 * What a tick would do to the note text: the 0-based line of the body it lands on, that line before the tick and the state the
 * tick gives it. The vault, which knows about repeats, is asked to make the change, so the tick is only worked out here, not applied.
 * Answers null when the tick would not change exactly one line.
 */
export function tickTarget(state, pos) {
  const tr = toggleTaskAt(state, pos);
  if (!tr) return null;
  const before = serializeNote(state.doc), after = serializeNote(tr.doc);
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  if (before.slice(head, before.length - tail).includes("\n") || after.slice(head, after.length - tail).includes("\n")) return null;
  const line = before.slice(0, head).split("\n").length - 1;
  return { tr, line, text: before.split("\n")[line], done: state.doc.nodeAt(pos).attrs.task === " " };
}

export const rule = (state, dispatch) => {
  if (isInTable(state)) return false;
  const { $from } = state.selection;
  const empty = $from.parent.type === T.paragraph && !$from.parent.content.size && $from.depth === 1;
  if (dispatch) {
    const tr = state.tr;
    if (empty) tr.replaceWith($from.before(1), $from.after(1), T.horizontal_rule.create());
    else tr.insert($from.after(1), T.horizontal_rule.create());
    dispatch(tr.scrollIntoView());
  }
  return true;
};

export const hardBreak = (state, dispatch) => {
  const { $from } = state.selection;
  if (isInTable(state) || !$from.parent.inlineContent || $from.parent.type.spec.code) return false;
  if (dispatch) dispatch(state.tr.replaceSelectionWith(T.hard_break.create()).scrollIntoView());
  return true;
};

/** Wraps the selection in [[ ]], or writes an empty pair with the cursor between the brackets. */
export const noteLink = (state, dispatch) => {
  const { from, to, empty, $from } = state.selection;
  if (!$from.parent.inlineContent || $from.parent.type.spec.code) return false;
  if (dispatch) {
    const tr = state.tr;
    if (empty) tr.insertText("[[]]", from).setSelection(TextSelection.create(tr.doc, from + 2));
    else tr.insertText("]]", to).insertText("[[", from).setSelection(TextSelection.create(tr.doc, from + 2, to + 2));
    dispatch(tr.scrollIntoView());
  }
  return true;
};

// Links

function linkRun($pos, mark) {
  const parent = $pos.parent, base = $pos.start(), at = $pos.parentOffset;
  const runs = [];
  parent.forEach((child, offset) => {
    if (!mark.isInSet(child.marks)) return;
    const last = runs[runs.length - 1];
    if (last && last.to === offset) last.to = offset + child.nodeSize;
    else runs.push({ from: offset, to: offset + child.nodeSize });
  });
  const run = runs.find(item => at >= item.from && at <= item.to);
  return run ? { from: base + run.from, to: base + run.to } : null;
}

/** The link the cursor or selection is in, with the whole range it covers. */
export function currentLink(state) {
  const { from, to, empty, $from } = state.selection;
  let mark = null;
  if (empty) mark = $from.marks().find(item => item.type === M.link) ?? null;
  else state.doc.nodesBetween(from, to, node => { if (!mark && node.isText) mark = node.marks.find(item => item.type === M.link) ?? null; });
  if (!mark) return null;
  const range = linkRun($from, mark);
  return range ? { mark, ...range } : null;
}

export const setLink = href => (state, dispatch) => {
  const { from, to, empty, $from } = state.selection;
  const target = href.trim();
  if (!target || !$from.parent.inlineContent || $from.parent.type.spec.code) return false;
  if (!dispatch) return true;
  const current = currentLink(state);
  const keep = current && current.mark.attrs.href === target;
  const mark = M.link.create({ kind: keep ? current.mark.attrs.kind : "inline", href: target, title: current?.mark.attrs.title ?? null, tail: keep ? current.mark.attrs.tail : null });
  const tr = state.tr;
  if (current && empty) tr.removeMark(current.from, current.to, M.link).addMark(current.from, current.to, mark);
  else if (empty) { tr.insertText(target, from); tr.addMark(from, from + target.length, mark); }
  else tr.removeMark(from, to, M.link).addMark(from, to, mark);
  dispatch(tr.scrollIntoView());
  return true;
};

export const removeLink = (state, dispatch) => {
  const current = currentLink(state);
  if (!current) return false;
  if (dispatch) {
    const { from, to, empty } = state.selection;
    dispatch(state.tr.removeMark(empty ? current.from : Math.min(from, current.from), empty ? current.to : Math.max(to, current.to), M.link));
  }
  return true;
};

// Lists

export const enterInList = (state, dispatch) => {
  const { $from } = state.selection;
  const depth = itemDepth($from);
  if (!depth) return false;
  const { marker, k, task } = $from.node(depth).attrs;
  return splitListItem(T.list_item, { marker, k, task: task == null ? null : " " })(state, dispatch);
};

// Tables

const cellAt = (doc, tablePos, row, col) => {
  const table = doc.nodeAt(tablePos), map = TableMap.get(table);
  return { map, pos: tablePos + 1 + map.map[row * map.width + col] };
};

function caretInCell(tr, tablePos, row, col, end = false) {
  const { pos } = cellAt(tr.doc, tablePos, row, col);
  const cell = tr.doc.nodeAt(pos);
  tr.setSelection(TextSelection.create(tr.doc, pos + 1 + (end ? cell.content.size : 0)));
}

/** Adds a row so that it becomes row `index` (1 puts it under the header). The header stays the first row. */
export const insertRowAt = (tablePos, index) => (state, dispatch) => {
  const table = state.doc.nodeAt(tablePos);
  if (!table || table.type !== T.table) return false;
  const map = TableMap.get(table);
  if (index < 1 || index > map.height) return false;
  if (dispatch) {
    const tr = state.tr;
    addRow(tr, { map, tableStart: tablePos + 1, table }, index);
    const next = tr.doc.nodeAt(tablePos), nextMap = TableMap.get(next);
    for (let col = 0; col < nextMap.width; col++) {
      const align = next.nodeAt(nextMap.map[col]).attrs.align;
      const at = tablePos + 1 + nextMap.map[index * nextMap.width + col];
      const cell = tr.doc.nodeAt(at);
      if (cell.attrs.align !== align) tr.setNodeMarkup(at, null, { ...cell.attrs, align });
    }
    caretInCell(tr, tablePos, index, 0);
    dispatch(tr.scrollIntoView());
  }
  return true;
};

/** Adds a column so that it becomes column `index`. */
export const insertColumnAt = (tablePos, index) => (state, dispatch) => {
  const table = state.doc.nodeAt(tablePos);
  if (!table || table.type !== T.table) return false;
  const map = TableMap.get(table);
  if (index < 0 || index > map.width) return false;
  if (dispatch) {
    const tr = state.tr;
    addColumn(tr, { map, tableStart: tablePos + 1, table }, index);
    caretInCell(tr, tablePos, 0, index);
    dispatch(tr.scrollIntoView());
  }
  return true;
};

const here = state => { const rect = selectedRect(state); return { rect, tablePos: rect.tableStart - 1 }; };

export const rowBelow = (state, dispatch) => {
  if (!isInTable(state)) return false;
  const { rect, tablePos } = here(state);
  return insertRowAt(tablePos, rect.bottom)(state, dispatch);
};
export const rowAbove = (state, dispatch) => {
  if (!isInTable(state)) return false;
  const { rect, tablePos } = here(state);
  return rect.top >= 1 && insertRowAt(tablePos, rect.top)(state, dispatch);
};
export const columnRight = (state, dispatch) => {
  if (!isInTable(state)) return false;
  const { rect, tablePos } = here(state);
  return insertColumnAt(tablePos, rect.right)(state, dispatch);
};
export const columnLeft = (state, dispatch) => {
  if (!isInTable(state)) return false;
  const { rect, tablePos } = here(state);
  return insertColumnAt(tablePos, rect.left)(state, dispatch);
};

/** Removes rows or columns and leaves the caret in the table, on the row or column that took the place of the removed one. */
const removeKeepingCaret = (remove, header) => (state, dispatch) => {
  if (!isInTable(state)) return false;
  const { rect, tablePos } = here(state);
  if (header && rect.top < 1) return false;
  return remove(state, dispatch && (tr => {
    const table = tr.doc.nodeAt(tablePos);
    if (table?.type === T.table) {
      const map = TableMap.get(table);
      caretInCell(tr, tablePos, Math.min(rect.top, map.height - 1), Math.min(rect.left, map.width - 1));
    }
    dispatch(tr.scrollIntoView());
  }));
};
export const removeRow = removeKeepingCaret(deleteRow, true);
export const removeColumn = removeKeepingCaret(deleteColumn, false);
export const removeTable = (state, dispatch) => isInTable(state) && deleteTable(state, dispatch);

/** A table of two columns with a header row and one empty row, with the cursor in the first header cell. */
export const insertTable = (state, dispatch) => {
  if (isInTable(state)) return false;
  const { $from } = state.selection;
  if (!$from.depth) return false;
  const cells = type => [type.createAndFill(), type.createAndFill()];
  const table = T.table.create(null, [T.table_row.create(null, cells(T.table_header)), T.table_row.create(null, cells(T.table_cell))]);
  if (dispatch) {
    const tr = state.tr;
    const emptyParagraph = $from.parent.type === T.paragraph && !$from.parent.content.size && $from.depth === 1;
    const at = emptyParagraph ? $from.before(1) : $from.after(1);
    if (emptyParagraph) tr.replaceWith(at, $from.after(1), table); else tr.insert(at, table);
    caretInCell(tr, at, 0, 0);
    dispatch(tr.scrollIntoView());
  }
  return true;
};

const tablePosOf = state => selectedRect(state).tableStart - 1;

/**
 * Tab and Shift+Tab: the next or previous cell (a new row after the last one), or a deeper or shallower list item. Shift+Tab on
 * an item of an outermost list is left to the browser, which moves the focus; lifting it would take it out of the list.
 */
export const tab = direction => (state, dispatch) => {
  if (isInTable(state)) {
    if (goToNextCell(direction)(state, dispatch)) return true;
    return direction > 0 && insertRowAt(tablePosOf(state), selectedRect(state).map.height)(state, dispatch);
  }
  if (!itemDepth(state.selection.$from)) return false;
  if (direction > 0) return indent(state, dispatch);
  const range = listRange(state);
  return !!range && state.selection.$from.node(range.depth - 1).type === T.list_item && outdent(state, dispatch);
};

/** Enter in a cell moves to the cell below, and out of the table after the last row. Shift+Enter in a cell does nothing. */
export const enterInCell = (state, dispatch) => {
  if (!isInTable(state)) return false;
  if (!dispatch) return true;
  const { rect, tablePos } = here(state);
  const tr = state.tr;
  if (rect.bottom < rect.map.height) caretInCell(tr, tablePos, rect.bottom, rect.left, true);
  else {
    const after = tablePos + state.doc.nodeAt(tablePos).nodeSize;
    if (after >= state.doc.content.size) tr.insert(after, T.paragraph.create());
    tr.setSelection(Selection.near(tr.doc.resolve(after), 1));
  }
  dispatch(tr.scrollIntoView());
  return true;
};
export const holdInCell = state => isInTable(state);
