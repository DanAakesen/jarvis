// Reads a note body into the editor document. Each block keeps its exact source (src), the text between blocks (gap) and a
// signature, so that anything the writer did not touch is written back byte for byte.
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { schema, sigOf } from "./schema.mjs";

const processor = unified().use(remarkParse).use(remarkGfm);
// A list or quote can report trailing blank lines (and the marks in front of them) as its own; cut them back to the end of
// the last child so that they are read as the gap to the next block.
const containers = new Set(["list", "listItem", "blockquote"]);
function tighten(n) {
  if (!n.children) return;
  n.children.forEach(tighten);
  if (containers.has(n.type) && n.children.length) n.position.end = n.children[n.children.length - 1].position.end;
}
export const parseMarkdown = text => { const tree = processor.parse(text); tighten(tree); return tree; };

const N = schema.nodes, M = schema.marks;
const blank = line => /^[ \t]*$/.test(line);
// Strips remove a container's own marks (> or an item's indent) from the lines after the first, so a nested block's
// source reads the same wherever the container writes it. Each takes the column its line starts at, because Markdown counts
// a tab as reaching the next multiple of four; tabs past the container's indent are left as they are.
const advance = (column, char) => column + (char === "\t" ? 4 - column % 4 : 1);
const quoteStrip = (line, from) => { const m = /^ {0,3}>[ ]?/.exec(line); return m ? [line.slice(m[0].length), from + m[0].length] : null; };
const spaceStrip = width => (line, from) => {
  let at = from, i = 0;
  while (at - from < width && (line[i] === " " || line[i] === "\t")) at = advance(at, line[i++]);
  if (at - from < width && !blank(line)) return null;
  return [" ".repeat(Math.max(0, at - from - width)) + line.slice(i), from + width];
};
const never = () => null;
/** A line without its containers' marks and the column the rest starts at, or null when it is not indented that far. */
const cutLine = (line, strips) => strips.reduce((cut, strip) => cut && strip(...cut), [line, 0]);

function applyStrips(text, strips) {
  if (!strips.length) return text;
  const parts = text.split(/(\r?\n)/);
  for (let i = 2; i < parts.length; i += 2) {
    const cut = cutLine(parts[i], strips);
    if (!cut) return null;
    parts[i] = cut[0];
  }
  return parts.join("");
}

function make(type, attrs, content) {
  const node = type.create(attrs, content);
  return node.attrs.src == null ? node : type.create({ ...attrs, sig: sigOf(node) }, content);
}
const emptyParagraph = () => N.paragraph.create();
const rawInline = (raw, kind, marks) => N.raw_inline.create({ raw, kind }, null, marks);

const entities = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", copy: "©", reg: "®", hellip: "…", mdash: "—", ndash: "–", laquo: "«", raquo: "»", euro: "€", pound: "£", yen: "¥", cent: "¢", deg: "°", times: "×", divide: "÷", plusmn: "±", middot: "·", bull: "•", trade: "™" };
function decodeEntity(entity) {
  const body = entity.slice(1, -1);
  if (body[0] === "#") {
    const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : null;
  }
  return entities[body] ?? null;
}

const escapeOrEntity = /\\([!-/:-@[-`{-~])|&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/g;
const cleanLines = text => text.replace(/[ \t]*\r?\n[ \t>]*/g, "\n");

/** Splits a text node's source into plain runs and single characters written as an escape or an entity. */
function litSegments(raw, value) {
  const segments = [];
  let r = 0, v = 0;
  const plain = text => {
    const clean = cleanLines(text);
    if (!value.startsWith(clean, v)) return false;
    if (clean) segments.push({ text: clean, raw: null });
    v += clean.length;
    return true;
  };
  for (const match of raw.matchAll(escapeOrEntity)) {
    if (!plain(raw.slice(r, match.index))) return null;
    const text = match[1] ?? decodeEntity(match[0]);
    if (text == null || !value.startsWith(text, v)) return null;
    segments.push({ text, raw: match[0] });
    v += text.length;
    r = match.index + match[0].length;
  }
  if (!plain(raw.slice(r)) || v !== value.length) return null;
  return segments.some(segment => segment.raw != null) ? segments : null;
}

function textNodes(n, S, marks) {
  const raw = S.source.slice(n.position.start.offset, n.position.end.offset);
  const value = n.value.replace(/\r\n/g, "\n");
  const out = [];
  const lines = (text, set) => text.split("\n").forEach((line, i) => {
    if (i) out.push(N.soft_break.create());
    if (line) out.push(schema.text(line, set));
  });
  const plain = (text, set) => {
    let last = 0;
    for (const match of text.matchAll(/!\[\[[^[\]\n]+\]\]/g)) {
      lines(text.slice(last, match.index), set);
      out.push(rawInline(match[0], "embed", set));
      last = match.index + match[0].length;
    }
    lines(text.slice(last), set);
  };
  const segments = litSegments(raw, value);
  if (!segments) { plain(value, marks); return out; }
  for (const segment of segments) {
    if (segment.raw == null) plain(segment.text, marks);
    else out.push(schema.text(segment.text, M.lit.create({ raw: segment.raw }).addToSet(marks)));
  }
  return out;
}

function inlines(nodes, S, marks = [], cell = false) {
  const out = [];
  for (const n of nodes) out.push(...inline(n, S, marks, cell));
  return out;
}

function inline(n, S, marks, cell) {
  const a = n.position.start.offset, b = n.position.end.offset;
  const raw = () => S.source.slice(a, b);
  switch (n.type) {
    case "text": return textNodes(n, S, marks);
    case "emphasis": return inlines(n.children, S, M.em.create({ d: S.source[a] }).addToSet(marks), cell);
    case "strong": return inlines(n.children, S, M.strong.create({ d: S.source.slice(a, a + 2) }).addToSet(marks), cell);
    case "delete": return inlines(n.children, S, M.strike.create({ d: S.source[a + 1] === "~" ? "~~" : "~" }).addToSet(marks), cell);
    case "inlineCode": return n.value ? [schema.text(n.value.replace(/\r?\n/g, " "), M.code.create().addToSet(marks))] : [];
    case "break": return [N.hard_break.create({ raw: raw() })];
    case "html": return cell && /^<br\s*\/?>$/i.test(n.value) ? [N.hard_break.create({ raw: n.value })] : [rawInline(n.value, "html", marks)];
    case "image": return [rawInline(raw(), "image", marks)];
    case "link": {
      const kids = n.children;
      if (!kids.length) return [rawInline(raw(), "html", marks)];
      let kind = "bare", tail = null;
      if (S.source[a] === "<") kind = "auto";
      else if (S.source[a] === "[") {
        kind = "inline";
        const close = S.source.indexOf("](", kids[kids.length - 1].position.end.offset);
        if (close < 0 || close >= b || S.source[b - 1] !== ")") return [rawInline(raw(), "html", marks)];
        tail = S.source.slice(close + 2, b - 1);
      }
      return inlines(kids, S, M.link.create({ kind, href: n.url, title: n.title ?? null, tail }).addToSet(marks), cell);
    }
    default: return [rawInline(raw(), n.type.endsWith("Reference") ? "ref" : "html", marks)];
  }
}

function blocks(nodes, strips, S) {
  const out = [];
  let prevEnd = null;
  for (const n of nodes) {
    let gap = prevEnd == null ? null : applyStrips(S.source.slice(prevEnd, n.position.start.offset), strips);
    if (gap != null && !/^[ \t\r\n]*$/.test(gap)) gap = null;
    out.push(block(n, strips, S, gap));
    prevEnd = n.position.end.offset;
  }
  return out;
}

const rawKinds = { html: "html", definition: "definition", footnoteDefinition: "footnote" };
function rawBlock(n, src, S, base) {
  const text = (src ?? S.source.slice(n.position.start.offset, n.position.end.offset)).replace(/\r\n/g, "\n");
  return make(N.raw_block, { ...base, kind: rawKinds[n.type] ?? "unknown" }, text ? [schema.text(text)] : []);
}

function block(n, strips, S, gap) {
  const a = n.position.start.offset, b = n.position.end.offset;
  const src = applyStrips(S.source.slice(a, b), strips);
  const base = { src, gap };
  switch (n.type) {
    case "paragraph": return make(N.paragraph, base, inlines(n.children, S));
    case "heading": {
      const setext = S.source[a] !== "#";
      const under = setext ? ((src ?? "").split(/\r?\n/).pop().trim() || (n.depth === 1 ? "===" : "---")) : "";
      return make(N.heading, { ...base, level: n.depth, style: setext ? "setext" : "atx", under }, inlines(n.children, S));
    }
    case "blockquote": {
      const kids = blocks(n.children, [...strips, quoteStrip], S);
      return make(N.blockquote, base, kids.length ? kids : [emptyParagraph()]);
    }
    case "list": return list(n, strips, S, base);
    case "code": {
      const fenced = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec((src ?? "").split(/\r?\n/)[0]);
      const value = n.value.replace(/\r\n/g, "\n");
      return make(N.code_block, { ...base, fence: fenced ? fenced[1] : "", info: fenced ? fenced[2].trim() : "", indented: !fenced }, value ? [schema.text(value)] : []);
    }
    case "thematicBreak": return make(N.horizontal_rule, { ...base, raw: src ?? "---" });
    case "table": return table(n, strips, S, base) ?? rawBlock(n, src, S, base);
    default: return rawBlock(n, src, S, base);
  }
}

function list(n, strips, S, base) {
  const ordered = !!n.ordered;
  const items = [];
  let prevEnd = null, separated = false;
  for (const item of n.children) {
    let gap = prevEnd == null ? null : applyStrips(S.source.slice(prevEnd, item.position.start.offset), strips);
    if (gap != null && !/^[ \t\r\n]*$/.test(gap)) gap = null;
    if (gap && /\r?\n[ \t]*\r?\n/.test(gap)) separated = true;
    items.push(listItem(item, strips, S, gap));
    prevEnd = item.position.end.offset;
  }
  const loose = separated || !!n.spread;
  if (!ordered) return make(N.bullet_list, { ...base, loose }, items);
  const numbers = items.map(item => item.attrs.n);
  return make(N.ordered_list, { ...base, loose, start: n.start ?? 1, same: items.length > 1 && numbers.every(x => x === numbers[0]) }, items);
}

function listItem(item, strips, S, gap) {
  const a = item.position.start.offset, b = item.position.end.offset;
  const src = applyStrips(S.source.slice(a, b), strips);
  const first = S.source.slice(a, b).split(/\r?\n/)[0];
  const found = /^([-+*]|\d{1,9}[.)])([ \t]{1,4}|$)/.exec(first);
  const marker = found ? found[0] : "- ";
  const task = item.checked == null ? null : /^\[([ xX])\][ \t]+/.exec(first.slice(marker.length))?.[1] ?? null;
  // How far the item's continuation lines are indented: the list's own indent plus the marker.
  const cut = cutLine(S.source.slice(S.source.lastIndexOf("\n", a - 1) + 1, a) + "X", strips);
  const lead = cut && /^[ \t]*(?=X$)/.exec(cut[0]);
  const indent = lead ? [...lead[0]].reduce(advance, cut[1]) - cut[1] : null;
  const width = indent == null ? null : indent + marker.length + (/[ \t]$/.test(marker) ? 0 : 1);
  const kids = blocks(item.children, [...strips, width == null ? never : spaceStrip(width)], S);
  return make(N.list_item, { src, gap, marker, k: indent ?? 0, task, n: /^\d/.test(marker) ? parseInt(marker, 10) : null }, kids.length ? kids : [emptyParagraph()]);
}

/** Where a table cell's text sits in the row's source, as offsets from the row start. */
function cellSpan(cell, rs, S) {
  const content = cell.children;
  if (content.length) return [content[0].position.start.offset - rs, content[content.length - 1].position.end.offset - rs];
  const cs = cell.position.start.offset;
  const lead = S.source[cs] === "|" ? cs + 1 : cs;
  const at = (S.source[lead] === " " ? lead + 1 : lead) - rs;
  return [at, at];
}

function table(n, strips, S, base) {
  const rows = n.children;
  const width = rows[0]?.children.length ?? 0;
  if (!width || n.align.length !== width) return null;
  const built = rows.map((row, ri) => {
    const rs = row.position.start.offset;
    const kids = row.children.slice(0, width);
    const cells = kids.map((cell, ci) => {
      const [from, to] = cellSpan(cell, rs, S);
      return make(ri === 0 ? N.table_header : N.table_cell, { src: S.source.slice(rs + from, rs + to), ci, from, to, align: n.align[ci] ?? null }, inlines(cell.children, S, [], true));
    });
    while (cells.length < width) cells.push((ri === 0 ? N.table_header : N.table_cell).create({ ci: -1, align: n.align[cells.length] ?? null }));
    // Cells past the header's width (an unescaped | inside [[Note|alias]] makes one) are not drawn, but their text is kept so a rewritten row never drops it.
    const extra = row.children.slice(width).map(cell => { const [from, to] = cellSpan(cell, rs, S); return S.source.slice(rs + from, rs + to); });
    return make(N.table_row, { src: S.source.slice(rs, row.position.end.offset), n: kids.length, extra }, cells);
  });
  const between = S.source.slice(rows[0].position.end.offset, rows[1] ? rows[1].position.start.offset : n.position.end.offset);
  const divider = applyStrips(between, strips)?.replace(/^[ \t]*\r?\n/, "").replace(/\r?\n[ \t]*$/, "");
  if (!divider) return null;
  return make(N.table, { ...base, div: divider }, built);
}

/** The note body as an editor document, without checking that it writes back unchanged (parseNote does). */
export function readBlocks(source) {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const kids = parseMarkdown(source).children;
  if (!kids.length) return N.doc.create({ lead: source, tail: "", eol }, [emptyParagraph()]);
  const lead = source.slice(0, kids[0].position.start.offset);
  const tail = source.slice(kids[kids.length - 1].position.end.offset);
  return N.doc.create({ lead, tail, eol }, blocks(kids, [], { source, eol }));
}

/** A document that holds the whole note as one source block, for text the reader cannot round-trip. */
export function readAsSource(source) {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const text = source.replace(/\r\n/g, "\n");
  return N.doc.create({ lead: "", tail: "", eol }, [make(N.raw_block, { src: source, gap: null, kind: "unknown" }, text ? [schema.text(text)] : [])]);
}

/** The inline content that a written text block reads back as, to check it still says what the editor shows. */
export function readInline(text, kind, level = 1) {
  const source = kind === "cell" ? "| h |\n| - |\n| " + text + " |" : kind === "heading" ? "#".repeat(level) + " " + text : text;
  const kids = parseMarkdown(source).children;
  if (kids.length !== 1) return null;
  const S = { source };
  if (kind === "cell") {
    const row = kids[0].type === "table" ? kids[0].children[1] : null;
    return row && row.children.length === 1 ? inlines(row.children[0].children, S, [], true) : null;
  }
  const only = kids[0];
  if (kind === "heading" ? only.type !== "heading" || only.depth !== level : only.type !== "paragraph") return null;
  return inlines(only.children, S);
}
