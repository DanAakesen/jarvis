// Writes the editor document back to Markdown. A block that still matches what was read is written as its original
// source; a block that was edited is written again from its content, and checked by reading it back.
import { schema, sigOf } from "./schema.mjs";
import { readInline } from "./parse.mjs";
import { keepTabIndent } from "./indent.mjs";

const T = schema.nodes;
const reusable = node => node.attrs.src != null && node.attrs.sig != null && node.attrs.sig === sigOf(node);
const punct = /[!-/:-@[-`{-~]/;
const isWs = ch => ch !== "" && /\s/.test(ch);
const isWord = ch => ch !== "" && /[\p{L}\p{N}]/u.test(ch);
const mixable = mark => mark.type.name === "em" || mark.type.name === "strong" || mark.type.name === "strike";
const children = node => { const out = []; node.forEach(child => out.push(child)); return out; };
const isBreak = node => node.type === T.hard_break || node.type === T.soft_break;

// Whether a character needs a backslash to stay literal. Tier 1 is the cautious fallback that escapes all punctuation.
function needsEscape(c, prev, next, text, i, lineStart) {
  switch (c) {
    case "\\": return next === "" || punct.test(next);
    case "`": return true;
    case "*": return !(isWs(prev) && isWs(next)) || lineStart && i === 0;
    case "~": return !(isWs(prev) && isWs(next));
    case "_": return !(isWord(prev) && isWord(next) || isWs(prev) && isWs(next));
    case "<": return next === "" || /[A-Za-z/!?]/.test(next);
    case "&": return /^&(?:#[0-9]+|#[xX][0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]*);/.test(text.slice(i));
    case "]": return next === "(" || next === "[" || next === ":";
    case "#": return lineStart && i === 0 && /^#{1,6}(?:\s|$)/.test(text);
    case ">": return lineStart && i === 0;
    case "-": case "+": return lineStart && i === 0 && (isWs(next) || /^-+[ \t]*$/.test(text));
    case "=": return lineStart && i === 0 && /^=+[ \t]*$/.test(text);
    case ".": case ")": return lineStart && /^\d{1,9}$/.test(text.slice(0, i)) && isWs(next);
    default: return false;
  }
}

// A [[link to a note]] is kept as it is written: a backslash inside it would become part of the note's name.
const wikilink = /\[\[[^[\]\n]+\]\]/g;
function escapeText(text, tier, before, lineStart, end) {
  const inside = new Uint8Array(text.length);
  for (const match of text.matchAll(wikilink)) inside.fill(1, match.index, match.index + match[0].length);
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const prev = i ? text[i - 1] : before;
    const next = i < text.length - 1 ? text[i + 1] : end ? "\n" : "";
    let escape;
    if (inside[i]) escape = tier === 1 && /[*_~`\\<&]/.test(c);
    else escape = tier === 1 ? punct.test(c) : needsEscape(c, prev, next, text, i, lineStart);
    out += escape ? "\\" + c : c;
  }
  return out;
}

const codeSpan = text => {
  const runs = text.match(/`+/g) ?? [];
  let size = 1;
  while (runs.some(run => run.length === size)) size++;
  const fence = "`".repeat(size);
  const pad = /^`|`$/.test(text) || /^ .* $/.test(text) && /\S/.test(text) ? " " : "";
  return fence + pad + text + pad + fence;
};
const destination = href => !href || /[\s<>()]/.test(href) ? "<" + href.replace(/[<>\\]/g, "\\$&") + ">" : href;
const linkTail = mark => mark.attrs.tail != null ? mark.attrs.tail
  : destination(mark.attrs.href) + (mark.attrs.title ? ` "${mark.attrs.title.replace(/["\\]/g, "\\$&")}"` : "");

// A bare or <auto> link only survives if its text is its address; once the text is edited it becomes a normal link.
function linkKinds(kids) {
  const kinds = new Map();
  kids.forEach((kid, i) => {
    const link = kid.marks.find(mark => mark.type.name === "link");
    if (!link || i && link.isInSet(kids[i - 1].marks)) return;
    let text = "";
    for (let j = i; j < kids.length && link.isInSet(kids[j].marks); j++) text += kids[j].textContent;
    const { kind, href } = link.attrs;
    const same = text === href || href === "http://" + text || href === "mailto:" + text;
    kinds.set(i, kind !== "inline" && !same ? "inline" : kind);
  });
  return kinds;
}

function inlineText(kids, tier, kind, eol) {
  const cell = kind === "cell", heading = kind === "heading";
  const kinds = linkKinds(kids);
  const active = [];
  let out = "", trailing = "";
  const lineStart = () => out === "" || out.endsWith("\n");
  const put = text => { if (text && !(lineStart() && /^[ \t]*$/.test(text))) out += text; };
  const activeMarks = () => active.map(entry => entry.mark);
  const linkOf = (node, index) => {
    const link = node.marks.find(mark => mark.type.name === "link");
    if (!link) return null;
    let start = index;
    while (start && link.isInSet(kids[start - 1].marks)) start--;
    return { link, kind: kinds.get(start) ?? link.attrs.kind };
  };

  function pair(mark, index) {
    const name = mark.type.name;
    if (name === "link") {
      const kindOfLink = kinds.get(index) ?? mark.attrs.kind;
      return kindOfLink === "auto" ? ["<", ">"] : kindOfLink === "bare" ? ["", ""] : ["[", "](" + linkTail(mark) + ")"];
    }
    let d = mark.attrs.d;
    if (d.includes("_") && (tier === 1 || isWord(out.slice(-1)))) d = d.replace(/_/g, "*");
    return [d, d];
  }

  function emitText(node, index) {
    const before = lineStart() ? "\n" : out.slice(-1);
    let text = node.text.replace(/\r?\n/g, " ");
    if (lineStart()) text = text.replace(/^[ \t]+/, "");
    if (!text) return;
    const via = linkOf(node, index);
    const lit = tier === 0 ? node.marks.find(mark => mark.type.name === "lit") : null;
    if (via && via.kind !== "inline") out += text;
    else if (lit) out += lit.attrs.raw.repeat([...text].length);
    else out += escapeText(text, tier, before, lineStart(), index === kids.length - 1);
  }

  function render(node, index) {
    if (node.isText) return emitText(node, index);
    if (isBreak(node)) out = out.replace(/[ \t]+$/, "");
    switch (node.type.name) {
      case "hard_break": {
        if (heading) { out += " "; return; }
        const raw = node.attrs.raw;
        if (cell) out += /^<br\s*\/?>$/i.test(raw) ? raw : "<br>";
        else out += raw && !/^<br/i.test(raw) ? raw : "\\" + eol;
        return;
      }
      case "soft_break": out += cell || heading ? " " : eol; return;
      case "raw_inline": out += node.attrs.raw; return;
    }
  }

  function progress(node, index) {
    let marks = node ? node.marks.filter(mark => mark.type.name !== "lit") : [];
    if (node && !node.isText && node.type.name !== "raw_inline") marks = [];
    const next = kids[index + 1];
    const leading0 = trailing;
    trailing = "";
    let leading = leading0;
    if (node?.isText && marks.some(mark => mixable(mark) && !mark.isInSet(activeMarks()))) {
      const [, lead, rest] = /^(\s*)([\s\S]*)$/.exec(node.text);
      if (lead) { leading += lead; node = rest ? node.withText(rest) : null; if (!node) marks = activeMarks(); }
    }
    if (node?.isText && marks.some(mark => mixable(mark) && (!next || !mark.isInSet(next.marks)))) {
      const [, rest, trail] = /^([\s\S]*?)(\s*)$/.exec(node.text);
      if (trail) { trailing = trail; node = rest ? node.withText(rest) : null; if (!node) marks = activeMarks(); }
    }
    const inner = marks.length && marks[marks.length - 1];
    const asCode = !!inner && inner.type.name === "code";
    const len = marks.length - (asCode ? 1 : 0);
    outer: for (let i = 0; i < len; i++) {
      const mark = marks[i];
      if (!mixable(mark)) break;
      for (let j = 0; j < active.length; j++) {
        const other = active[j].mark;
        if (!mixable(other)) break;
        if (mark.eq(other)) {
          if (i > j) marks = marks.slice(0, j).concat(mark).concat(marks.slice(j, i)).concat(marks.slice(i + 1, len));
          else if (j > i) marks = marks.slice(0, i).concat(marks.slice(i + 1, j)).concat(mark).concat(marks.slice(j, len));
          continue outer;
        }
      }
    }
    let keep = 0;
    while (keep < Math.min(active.length, len) && marks[keep].eq(active[keep].mark)) keep++;
    while (keep < active.length) put(active.pop().close);
    if (leading) put(leading);
    if (!node) return;
    while (active.length < len) {
      const mark = marks[active.length];
      const [open, close] = pair(mark, index);
      active.push({ mark, close });
      put(open);
    }
    if (asCode && node.isText) out += codeSpan(node.text);
    else render(node, index);
  }

  kids.forEach((node, index) => progress(node, index));
  progress(null, kids.length);
  return out.replace(/[ \t]+$/, "");
}

// What a text block means, ignoring spacing and the exact spelling of delimiters and escapes. A reference only links when
// its definition is in the same note, so it is compared as the text it is written as.
function inlineSig(nodes, kind) {
  const tokens = [];
  const add = (text, node) => {
    text = text.replace(/\s+/g, "");
    if (!text) return;
    const marks = JSON.stringify(node.marks.filter(mark => mark.type.name !== "lit").map(mark => mark.type.name === "link" ? ["link", mark.attrs.href, mark.attrs.title] : [mark.type.name]));
    const last = tokens[tokens.length - 1];
    if (last && last.text != null && last.marks === marks) last.text += text; else tokens.push({ text, marks });
  };
  for (const node of nodes) {
    if (node.isText) add(node.text, node);
    else if (node.type === T.soft_break) { if (kind === "paragraph") tokens.push({ b: "s" }); }
    else if (node.type === T.hard_break) { if (kind !== "heading") tokens.push({ b: "h" }); }
    else if (node.attrs.kind === "ref") add(node.attrs.raw, node);
    else tokens.push({ raw: node.attrs.raw });
  }
  return JSON.stringify(tokens);
}

const textCache = new WeakMap();
// The text of a paragraph, heading or table cell. Escapes only what needs it; if reading the result back does not give the
// same content, the cautious pass escapes everything that could be Markdown.
function textblock(node, kind, ctx, level = 0) {
  if (!node.content.size) return "";
  const key = kind + level + "|" + ctx.eol;
  let per = textCache.get(node);
  if (!per) textCache.set(node, per = new Map());
  let text = per.get(key);
  if (text !== undefined) return text;
  const want = children(node);
  // Unlike paragraph boundaries, explicit <br> elements at either end of a cell carry content.
  if (kind !== "cell") {
    while (want.length && isBreak(want[0])) want.shift();
    while (want.length && isBreak(want[want.length - 1])) want.pop();
  }
  for (const tier of [0, 1]) {
    text = inlineText(want, tier, kind, ctx.eol);
    if (kind === "cell") text = text.replace(/(\\*)\|/g, (match, slashes) => slashes.length % 2 ? match : slashes + "\\|");
    const read = readInline(text, kind, level);
    if (read && inlineSig(read, kind) === inlineSig(want, kind)) break;
  }
  per.set(key, text);
  return text;
}

const splitCells = line => {
  let text = line.trim();
  if (text.startsWith("|")) text = text.slice(1);
  if (text.endsWith("|") && !text.endsWith("\\|")) text = text.slice(0, -1);
  return text.split(/(?<!\\)\|/).map(cell => cell.trim());
};
const alignOf = cell => cell.startsWith(":") && cell.endsWith(":") ? "center" : cell.startsWith(":") ? "left" : cell.endsWith(":") ? "right" : null;

function cellText(cell, ctx) {
  return !ctx.force && reusable(cell) ? cell.attrs.src : textblock(cell, "cell", ctx);
}

function rowText(row, ctx) {
  const cells = children(row);
  const a = row.attrs;
  if (!ctx.force && a.src != null && reusable(row)) return a.src;
  // Same columns as when read: only the edited cells change, so the row keeps its own spacing.
  if (!ctx.force && a.src != null && a.n === cells.length && cells.every((cell, i) => cell.attrs.ci === i && cell.attrs.src != null)) {
    let text = a.src;
    for (let i = cells.length - 1; i >= 0; i--) {
      if (reusable(cells[i])) continue;
      const { from, to } = cells[i].attrs;
      let value = textblock(cells[i], "cell", ctx);
      // An empty outer cell needs an outer pipe, or the separator becomes the edge of the row.
      if (!value && (i === 0 && !text.slice(0, from).trim() || i === cells.length - 1 && !text.slice(to).trim())) value = "|";
      // Separate a literal backslash from a compact row's delimiter, just as in a padded row.
      const pad = value.endsWith("\\") && text[to] === "|" ? " " : "";
      text = text.slice(0, from) + value + pad + text.slice(to);
    }
    return text;
  }
  return "| " + [...cells.map(cell => cellText(cell, ctx)), ...a.extra].join(" | ") + " |";
}

function tableText(table, ctx) {
  const rows = children(table);
  const aligns = children(rows[0]).map(cell => cell.attrs.align);
  let divider = table.attrs.div;
  const kept = divider != null && (() => { const cells = splitCells(divider); return cells.length === aligns.length && cells.every((cell, i) => alignOf(cell) === aligns[i]); })();
  if (ctx.force || !kept) divider = "| " + aligns.map(a => a === "left" ? ":---" : a === "center" ? ":---:" : a === "right" ? "---:" : "---").join(" | ") + " |";
  // An iPhone edit writes LF inside the table even when the surrounding note uses CRLF.
  const eol = table.attrs.src?.match(/\r?\n/)?.[0] ?? ctx.eol;
  return [rowText(rows[0], ctx), divider, ...rows.slice(1).map(row => rowText(row, ctx))].join(eol);
}

// The spaces a block starts after on its own line. A list item is padded from where it is written, not where it was read,
// and its source is only reused at the indent it was read at, so an item moved to another level keeps its children.
const indentOf = before => / *$/.exec(before)[0].length;

function joinBlocks(parent, ctx, fallbackGap) {
  let out = "";
  parent.forEach((child, _, i) => {
    const gap = i ? child.attrs.gap ?? fallbackGap : "";
    out += gap + block(child, ctx, indentOf(gap));
  });
  return out;
}

function itemText(item, expected, between, ctx, lead) {
  const a = item.attrs;
  const ordered = expected != null;
  const fits = a.marker != null && /^\d/.test(a.marker) === ordered;
  if (!ctx.force && fits && a.k === lead && reusable(item)) {
    if (!ordered || a.n === expected) return a.src;
    const digits = String(a.n).length;
    if (String(expected).length === digits) return String(expected) + a.src.slice(digits);
  }
  let marker = fits ? (ordered ? expected + a.marker.replace(/^\d+/, "") : a.marker) : ordered ? expected + ". " : "- ";
  const task = a.task == null ? "" : "[" + a.task + "] ";
  const body = joinBlocks(item, ctx, between);
  if (!body && !task) return marker.trimEnd();
  if (!/[ \t]$/.test(marker)) marker += " ";
  const pad = " ".repeat(lead + marker.length);
  return (marker + task + body).split(/\r?\n/).map((line, i) => i && line ? pad + line : line).join(ctx.eol);
}

function listText(list, ctx, lead) {
  const ordered = list.type === T.ordered_list;
  const { loose, start, same } = list.attrs;
  const between = loose ? ctx.eol + ctx.eol : ctx.eol;
  let out = "", content = 0;
  list.forEach((item, _, i) => {
    let gap = i ? item.attrs.gap ?? between : "";
    let at = i ? indentOf(gap) : lead;
    // An item moved from another level still has that level's indent in its gap, which would move it back.
    if (i && (at < lead || at >= content)) {
      gap = gap.slice(0, gap.length - at) + " ".repeat(lead);
      at = lead;
    }
    const text = itemText(item, ordered ? same ? start : start + i : null, between, ctx, at);
    if (!i) content = lead + (/^\S*[ \t]*/.exec(text)[0].length || 1);
    out += gap + text;
  });
  return out;
}

function block(node, ctx, lead = 0) {
  if (!ctx.force && reusable(node)) return node.attrs.src;
  const { eol } = ctx;
  switch (node.type.name) {
    case "paragraph": return textblock(node, "paragraph", ctx);
    case "heading": {
      const { level, style, under } = node.attrs;
      const text = textblock(node, "heading", ctx, level);
      if (style === "setext" && level <= 2 && text) return text + eol + (under || (level === 1 ? "===" : "---"));
      return "#".repeat(level) + (text ? " " + text : "");
    }
    case "blockquote": return joinBlocks(node, ctx, eol + eol).split(/\r?\n/).map(line => line ? "> " + line : ">").join(eol);
    case "bullet_list": case "ordered_list": return listText(node, ctx, lead);
    case "code_block": {
      const text = node.textContent;
      if (node.attrs.indented) return text.split("\n").map(line => line ? "    " + line : line).join(eol);
      let fence = node.attrs.fence || "```";
      const char = fence[0];
      for (const match of text.matchAll(char === "`" ? /^ {0,3}(`{3,})/gm : /^ {0,3}(~{3,})/gm)) if (match[1].length >= fence.length) fence = char.repeat(match[1].length + 1);
      // Readers strip the opening fence's indent from every line, so the code and the closing fence carry it too.
      const pad = " ".repeat(lead);
      return fence + node.attrs.info + eol + (text ? text.split("\n").map(line => line ? pad + line : line).join(eol) + eol : "") + pad + fence;
    }
    case "horizontal_rule": return node.attrs.raw || "---";
    case "raw_block": return node.textContent.replace(/\n/g, eol);
    case "table": return tableText(node, ctx);
    default: return "";
  }
}

const emptyParagraph = node => node.type === T.paragraph && !node.content.size;

const tabKept = new WeakMap();
function topBlock(node, ctx, lead) {
  if (ctx.force || reusable(node) || node.attrs.src == null || ![T.bullet_list, T.ordered_list, T.blockquote].includes(node.type)) return block(node, ctx, lead);
  let text = tabKept.get(node);
  if (text === undefined) tabKept.set(node, text = keepTabIndent(node.attrs.src, block(node, ctx, lead), ctx.eol, lead));
  return text;
}

/** The Markdown of the document and where each top-level block sits in it (document positions and text offsets). */
export function layoutNote(doc, force = false) {
  const ctx = { eol: doc.attrs.eol, force };
  let text = doc.attrs.lead, first = true;
  const spans = [];
  doc.forEach((child, from) => {
    if (emptyParagraph(child)) return;
    const gap = first ? doc.attrs.lead : child.attrs.gap ?? ctx.eol + ctx.eol;
    const body = topBlock(child, ctx, indentOf(gap));
    if (!first) text += gap;
    spans.push({ from, to: from + child.nodeSize, start: text.length, end: text.length + body.length });
    text += body;
    first = false;
  });
  return { text: text + doc.attrs.tail, spans };
}

/** The Markdown of the document. With force, nothing is taken from the original source (used to test the writer itself). */
export const serializeNote = (doc, force = false) => layoutNote(doc, force).text;
