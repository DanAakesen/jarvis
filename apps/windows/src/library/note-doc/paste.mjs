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

// A leading paragraph makes the HTML parser discard bare tr/td tags. Conversely, parsing the
// entire paste inside a table moves text between rows outside it. Give table tags temporary
// neutral names in an inert template so we can wrap only adjacent fragments in source order.
function wrapTableFragments(template, html) {
  if (!/<(?:thead|tbody|tfoot|tr|th|td)[\s/>]/i.test(html)) return false;
  // A per-paste prefix also lets us undo substitutions in quoted attributes and comments verbatim.
  const prefix = "jv-" + crypto.randomUUID() + "-";
  template.innerHTML = html.replace(/(<\/?)(?=(?:table|thead|tbody|tfoot|tr|th|td)[\s/>])/gi, "$1" + prefix);
  const root = template.content;
  const tag = node => node.localName?.startsWith(prefix) ? node.localName.slice(prefix.length) : "";
  // A clipboard selection can end outside the last cell but omit the row's closing tag.
  // Move that suffix out before HTML table parsing would move it ahead of the whole table.
  for (const row of root.querySelectorAll(prefix + "tr")) {
    if (tag(row.parentNode)) continue;
    const lastCell = [...row.children].findLast(child => tag(child) === "td" || tag(child) === "th");
    if (lastCell) while (row.lastChild !== lastCell) row.after(row.lastChild);
  }
  let changed = false;
  for (const parent of [root, ...root.querySelectorAll("*")]) {
    if (tag(parent)) continue;
    let table, row;
    for (const node of [...parent.childNodes]) {
      if (node.nodeType === 8 || (node.nodeType === 3 && !node.data.trim())) continue;
      const name = tag(node);
      if (!name || name === "table") { table = row = null; continue; }
      if (!table) {
        table = root.ownerDocument.createElement("table");
        node.before(table);
        changed = true;
      }
      if (name === "td" || name === "th") {
        if (!row) row = table.appendChild(root.ownerDocument.createElement("tr"));
        row.append(node);
      } else {
        row = null;
        table.append(node);
      }
    }
  }
  // Restore real table parsing, including implicit tbody. The new wrappers are not a copied selection.
  if (changed) template.innerHTML = template.innerHTML.replaceAll(prefix, "");
  return changed;
}

/** Keep visible clipboard content and fit pasted tables to Markdown. Needs a browser. */
export function preparePastedHtml(html) {
  if (!/<(?:table|thead|tbody|tfoot|tr|th|td)[\s/>]|data-pm-slice/i.test(html)) return html;
  const template = document.createElement("template");
  const wrapped = wrapTableFragments(template, html);
  if (!wrapped) template.innerHTML = html;
  const parsed = template.content;
  let changed = wrapped;
  // ProseMirror can restore omitted ancestors from JSON after DOM parsing. They can supply a task without
  // a checkbox or even a different Markdown source. Keep slice depths only for fully represented content.
  for (const node of parsed.querySelectorAll("[data-pm-slice]")) {
    if (!wrapped && validSlice(node, parsed)) continue;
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
