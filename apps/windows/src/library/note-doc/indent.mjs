// The writer indents a rewritten list with spaces. A block that was read with tabs gets each line's own indent back, so a line
// nobody edited stays byte for byte: a task's pin is a hash of its line. The result is used only if it reads back the same.
import { parseMarkdown, readBlocks } from "./parse.mjs";

const tabbed = text => /^[ >]*\t/m.test(text);

/** The lines of a block, each with its place in lists and quotes, and where its text starts after the indent. */
function rowsOf(text) {
  const rows = text.split(/\r?\n/).map(line => ({ line, quote: 0, depth: 0, start: false, code: false, at: /^[ \t>]*/.exec(line)[0].length }));
  const walk = (node, quote, depth) => {
    const first = node.position.start.line - 1;
    if (node.type === "blockquote") quote++;
    if (node.type === "listItem") depth++;
    if (node.type === "blockquote" || node.type === "listItem") {
      for (let i = first; i < node.position.end.line; i++) Object.assign(rows[i], { quote, depth, start: false });
      if (node.type === "listItem") rows[first].start = true;
    }
    if (node.type === "code") {
      // Inside code, the spaces after the list's indent are part of the text.
      const skip = /`{3}|~{3}/.test(rows[first].line) ? 1 : 0;
      node.value.split(/\r?\n/).forEach((value, i) => {
        const row = rows[first + skip + i];
        if (row?.line.endsWith(value)) Object.assign(row, { at: row.line.length - value.length, code: true });
      });
    }
    node.children?.forEach(child => walk(child, quote, depth));
  };
  walk(parseMarkdown(text), 0, 0);
  return rows;
}

const textOf = row => row.line.slice(row.at);
const kindOf = row => `${row.quote}:${row.depth}:${row.start}:${row.code}`;
const keyOf = row => `${kindOf(row)}:${/ {2}$/.test(row.line)}:${textOf(row).trimEnd()}`;

/** For each written line, the read line it still is (the longest run of lines both have, in order), or -1. */
function pairs(read, written) {
  const match = new Array(written.length).fill(-1);
  let head = 0, endRead = read.length, endWritten = written.length;
  for (; head < endRead && head < endWritten && read[head] === written[head]; head++) match[head] = head;
  while (endRead > head && endWritten > head && read[endRead - 1] === written[endWritten - 1]) match[--endWritten] = --endRead;
  const height = endRead - head, width = endWritten - head;
  const best = Array.from({ length: height + 1 }, () => new Uint32Array(width + 1));
  for (let i = height - 1; i >= 0; i--) {
    for (let j = width - 1; j >= 0; j--) best[i][j] = read[head + i] === written[head + j] ? best[i + 1][j + 1] + 1 : Math.max(best[i + 1][j], best[i][j + 1]);
  }
  for (let i = 0, j = 0; i < height && j < width;) {
    if (read[head + i] === written[head + j]) match[head + j++] = head + i++;
    else if (best[i + 1][j] >= best[i][j + 1]) i++;
    else j++;
  }
  return match;
}

function restore(source, written, nestsWithTabs) {
  const old = rowsOf(source), now = rowsOf(written);
  const match = pairs(old.map(keyOf), now.map(keyOf));
  const used = new Set(match);
  let at = 0;
  return now.map((row, j) => {
    if (match[j] >= 0) {
      at = match[j] + 1;
      return old[match[j]].line;
    }
    if (!textOf(row)) return row.line;
    // An edited or new line takes the indent of the line it replaces, or of the nearest one at the same level.
    let from = -1, distance = Infinity;
    old.forEach((other, i) => {
      if (kindOf(other) !== kindOf(row)) return;
      const far = Math.abs(i - at) + (used.has(i) ? old.length : 0);
      if (far < distance) { from = i; distance = far; }
    });
    if (from >= 0) {
      used.add(from);
      return old[from].line.slice(0, old[from].at) + textOf(row);
    }
    return nestsWithTabs && row.start && row.depth > 1 && !row.quote ? "\t".repeat(row.depth - 1) + textOf(row) : row.line;
  });
}

const positional = new Set(["src", "sig", "gap", "k", "from", "to"]);
// An HTML block counts indent beyond its list's as its own text, which the restored tab changes without changing the block.
const sameRaw = node => node.type !== "raw_block" ? node : { ...node, content: node.content?.map(part => ({ ...part, text: part.text.replace(/^[ \t]+/, "") })) };
const meaning = text => JSON.stringify(readBlocks(text).toJSON(), (name, value) => positional.has(name) ? undefined : value?.type ? sameRaw(value) : value);

const numbered = /^( *)(\d{1,9})(?=[.)])/;
/** A list's lines cut into its outermost items, which read the same on their own. Anything else stays in one piece. */
function itemsOf(text, lead) {
  const start = new RegExp(`^ {${lead}}(?:[-*+]|\\d{1,9}[.)])(?:[ \\t]|$)`);
  const items = [];
  for (const line of text.split(/\r?\n/)) {
    if (!items.length || start.test(line)) items.push([line]);
    else items[items.length - 1].push(line);
  }
  return items;
}
// Renumbering alone leaves an item as it was, as long as the number is as wide.
const itemKey = item => item.join("\n").replace(numbered, (_, pad, n) => pad + "#".repeat(n.length));

/** `lead` is the indent before the block's first line, which neither text holds but which decides how its lines nest. */
export function keepTabIndent(source, written, eol, lead) {
  if (!tabbed(source)) return written;
  const pad = " ".repeat(lead);
  const nestsWithTabs = /^[ >]*\t[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]/m.test(source);
  const old = itemsOf(pad + source, lead), now = itemsOf(pad + written, lead);
  const match = pairs(old.map(itemKey), now.map(itemKey));
  const out = [];
  let read = 0, pending = 0;
  // An item written as it was read is kept. Only the stretches between such items are compared, so typing stays quick.
  for (let j = 0; j <= now.length; j++) {
    const i = j < now.length ? match[j] : old.length;
    if (i < 0) continue;
    if (j > pending) {
      const changed = now.slice(pending, j).flat(), text = changed.join("\n");
      const restored = restore(old.slice(read, i).flat().join("\n"), text, nestsWithTabs);
      out.push(...meaning(restored.join("\n")) === meaning(text) ? restored : changed);
    }
    if (j < now.length) {
      const number = numbered.exec(now[j][0]);
      out.push(number ? old[i][0].replace(numbered, number[0]) : old[i][0], ...old[i].slice(1));
    }
    read = i + 1;
    pending = j + 1;
  }
  const result = out.join(eol);
  return result.startsWith(pad) ? result.slice(lead) : written;
}
