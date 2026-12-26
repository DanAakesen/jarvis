// Pasted content has to fit a Markdown table: a cell is one line of text, and there are no merged cells.
import { Fragment, Slice } from "prosemirror-model";
import { Plugin } from "prosemirror-state";
import { __pastedCells as pastedCells, isInTable } from "prosemirror-tables";
import { schema } from "./schema.mjs";

const { nodes: T } = schema;

/** The blocks of a slice as lines of one cell. */
function cellLines(slice) {
  const lines = [[]];
  const walk = fragment => fragment.forEach(node => {
    if (node.isInline) {
      if (!node.isText || !node.text.includes("\n")) { lines.at(-1).push(node); return; }
      node.text.split("\n").forEach((text, i) => {
        if (i) lines.push([]);
        if (text) lines.at(-1).push(schema.text(text, node.marks));
      });
      return;
    }
    lines.push([]);
    walk(node.content);
    lines.push([]);
  });
  walk(slice.content);
  const inline = lines.filter(line => line.length).flatMap((line, i) => i ? [T.hard_break.create(), ...line] : line);
  return new Slice(Fragment.from(inline), 0, 0);
}

/** Several pasted paragraphs or list items stay in the cell they are pasted into, instead of splitting the table. */
export const transformCellPaste = (slice, state) =>
  isInTable(state) && !pastedCells(slice) && slice.content.content.some(node => !node.isInline) ? cellLines(slice) : slice;

export const cellPaste = () => new Plugin({ props: { transformPasted: (slice, view) => transformCellPaste(slice, view.state) } });

const blocks = "p,div,li,ul,ol,dl,dt,dd,h1,h2,h3,h4,h5,h6,blockquote,pre,hr,table,caption,thead,tbody,tfoot,tr,td,th,section,article,header,footer,figure";

function flattenCell(cell) {
  const lines = [[]];
  const walk = parent => {
    for (const child of parent.childNodes) {
      if (child.nodeName === "BR") lines.push([]);
      else if (child.nodeType === 1 && (child.matches(blocks) || child.querySelector(blocks))) { lines.push([]); walk(child); lines.push([]); }
      else lines.at(-1).push(child);
    }
  };
  walk(cell);
  const kept = lines.filter(line => line.some(node => node.nodeType === 1 || node.textContent.trim()));
  cell.replaceChildren(...kept.flatMap((line, i) => i ? [cell.ownerDocument.createElement("br"), ...line] : line));
}

// Merged cells become the first cell followed by empty ones, so every row keeps every column.
function unmerge(table) {
  const rows = [...table.rows], grid = rows.map(() => []);
  rows.forEach((row, r) => {
    let c = 0;
    for (const cell of row.cells) {
      while (grid[r][c] !== undefined) c++;
      const across = Math.min(cell.colSpan, 100), down = Math.min(cell.rowSpan || rows.length, rows.length - r);
      for (let y = r; y < r + down; y++) for (let x = c; x < c + across; x++) grid[y][x] = null;
      grid[r][c] = cell;
      c += across;
    }
  });
  const width = Math.max(0, ...grid.map(row => row.length));
  rows.forEach((row, r) => {
    const cells = Array.from({ length: width }, (_, c) => grid[r][c] || table.ownerDocument.createElement(r ? "td" : "th"));
    for (const cell of cells) { cell.removeAttribute("colspan"); cell.removeAttribute("rowspan"); }
    row.replaceChildren(...cells);
  });
}

// ProseMirror follows the first element at each wrapper level and discards its siblings. Only a
// copied row (table > tbody) or cells (table > tbody > tr) need wrappers in the Notes schema.
function validSlice(node, root) {
  const slice = /^\d+ \d+(?: -([23]))? \[\]$/.exec(node.getAttribute("data-pm-slice"));
  if (!slice) return false;
  const depth = slice[1];
  if (!depth) return true;
  if (node !== root.firstElementChild) return false;
  const chain = depth === "2" ? ["TABLE", "TBODY"] : ["TABLE", "TBODY", "TR"];
  let parent = root;
  for (const tag of chain) {
    if (parent.childElementCount !== 1 || parent.firstElementChild.nodeName !== tag ||
        [...parent.childNodes].some(child => child.nodeType === 3 && child.data.trim())) return false;
    parent = parent.firstElementChild;
  }
  return parent.childElementCount > 0 && [...parent.children].every(child => child.matches(depth === "2" ? "tr" : "td,th"));
}

/** Keep visible clipboard content and fit pasted tables to Markdown. Needs a browser. */
export function preparePastedHtml(html) {
  if (!/<table[\s>]|data-pm-slice/i.test(html)) return html;
  // An inert template keeps bare row and cell fragments, which a document body would discard.
  const template = document.createElement("template");
  template.innerHTML = html;
  const parsed = template.content;
  let changed = false;
  // ProseMirror can restore omitted ancestors from JSON after DOM parsing. They can supply a task without
  // a checkbox or even a different Markdown source. Keep slice depths only for fully represented content.
  for (const node of parsed.querySelectorAll("[data-pm-slice]")) {
    if (validSlice(node, parsed)) continue;
    node.removeAttribute("data-pm-slice");
    changed = true;
  }
  for (const table of [...parsed.querySelectorAll("table")].reverse()) {
    const cells = [...table.rows].flatMap(row => [...row.cells]);
    for (const cell of cells) if (cell.querySelector(blocks)) { flattenCell(cell); changed = true; }
    if (cells.some(cell => cell.colSpan !== 1 || cell.rowSpan !== 1)) { unmerge(table); changed = true; }
  }
  return changed ? template.innerHTML : html;
}
