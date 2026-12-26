// The document model behind the Notes editor. Every block read from a note carries the exact Markdown it came from
// (src) and a structural signature (sig) taken when it was read. A block whose signature still matches is written back
// as its original source, so only what someone edited is ever rewritten.
import { Schema } from "prosemirror-model";
import { tableNodes } from "prosemirror-tables";
import { imageLabel } from "./markdown.mjs";

const keep = { src: { default: null }, sig: { default: null }, gap: { default: null } };
const bookkeeping = new Set(["src", "sig", "gap"]);

const cells = tableNodes({
  tableGroup: "block",
  cellContent: "inline*",
  cellAttributes: {
    align: { default: null, getFromDOM: dom => dom.getAttribute("data-align"), setDOMAttr: (value, attrs) => { if (value) attrs["data-align"] = value; } },
    src: { default: null }, sig: { default: null },
    ci: { default: -1 }, from: { default: 0 }, to: { default: 0 },
  },
});

// The clipboard stays detached. Check properties that can hide a checkbox on it or its
// ancestors. Ordinary spacing, typography and list markers can coexist with visible tasks.
const boxEffect = /^(transform|translate|scale|rotate|filter|clip-path|mask-image|offset-path|animation-name)$/;
const boxSize = /^(max-)?(width|height|inline-size|block-size)$/;
const boxOffset = /^(top|right|bottom|left|inset-(inline|block)-(start|end))$/;

function visibleBox(box) {
  for (let node = box; node; node = node.parentElement) {
    const { style } = node;
    if (node.hasAttribute("hidden") || style.display === "none" ||
        (node === box && (style.display === "contents" || style.appearance === "none")) ||
        (style.visibility && style.visibility !== "visible") ||
        (style.contentVisibility && style.contentVisibility !== "visible") ||
        (style.clip && style.clip !== "auto")) return false;
    for (const name of style) {
      const value = style.getPropertyValue(name);
      if (boxEffect.test(name) && value !== "none") return false;
      if (/^overflow-(x|y|inline|block)$/.test(name) && !/^(visible|auto|scroll)$/.test(value)) return false;
      if (boxOffset.test(name) && style.position && style.position !== "static" && value !== "auto") return false;
      if (name === "display" && !node.attributeStyleMap?.get(name)?.value) return false;
      if (name === "font-size" && node.attributeStyleMap?.get(name)?.value <= 0) return false;
      // Typed OM folds calc() and keeps unresolved expressions distinct from positive numbers.
      if (name === "opacity" || name === "zoom" || (boxSize.test(name) && value !== "auto" && value !== "none")) {
        if (!(node.attributeStyleMap?.get(name)?.value > 0)) return false;
      }
    }
  }
  return true;
}

// Copy, cut and paste go through the editor's own HTML, so what the Markdown depends on is written there and read back.
function taskOfItem(li) {
  const box = li.querySelector(":scope > input[type=checkbox], :scope > p:first-child > input[type=checkbox]:first-child");
  if (!box || !visibleBox(box)) return null;
  // The checkbox determines completion. The editor's attribute only preserves a capital X.
  if (!box.checked) return " ";
  return li.getAttribute("data-task") === "X" ? "X" : "x";
}

function startOfList(ol) {
  const start = Number(ol.getAttribute("start") ?? 1);
  return Number.isInteger(start) && start >= 0 && start < 1e9 ? start : 1;
}

function languageOfCode(pre) {
  const own = pre.getAttribute("data-lang") ?? /(?:^|\s)language-([\w+#.-]+)/.exec(pre.querySelector("code")?.getAttribute("class") ?? "")?.[1] ?? "";
  return /[`\n]/.test(own) ? "" : own;
}

function inlineLabel(raw, kind) {
  if (kind === "embed") return raw.slice(3, -2).split("|")[0];
  if (kind === "image") return imageLabel(raw);
  return raw;
}

// An unrelated page can use data-raw too. Only restore an atom when its label agrees with what was copied.
function copiedInline(dom) {
  const raw = dom.getAttribute("data-raw"), kind = dom.getAttribute("data-kind");
  if (!raw || dom.childElementCount || dom.title !== raw || dom.textContent !== inlineLabel(raw, kind)) return false;
  if (kind === "embed" && !/^!\[\[[^[\]\n]+\]\]$/.test(raw)) return false;
  return { raw, kind };
}

function cellSpec(spec, tag) {
  return {
    ...spec,
    toDOM(node) {
      const attrs = { class: "jv-cell" };
      if (node.attrs.align) attrs["data-align"] = node.attrs.align;
      return [tag, attrs, 0];
    },
  };
}

export const schema = new Schema({
  nodes: {
    doc: { content: "block+", attrs: { lead: { default: "" }, tail: { default: "" }, eol: { default: "\n" } } },
    paragraph: { group: "block", content: "inline*", attrs: keep, parseDOM: [{ tag: "p" }], toDOM: () => ["p", 0] },
    heading: {
      group: "block", content: "inline*", defining: true,
      attrs: { ...keep, level: { default: 1 }, style: { default: "atx" }, under: { default: "" } },
      parseDOM: [1, 2, 3, 4, 5, 6].map(level => ({ tag: "h" + level, attrs: { level } })),
      toDOM: node => ["h" + node.attrs.level, 0],
    },
    blockquote: { group: "block", content: "block+", defining: true, attrs: keep, parseDOM: [{ tag: "blockquote" }], toDOM: () => ["blockquote", 0] },
    bullet_list: { group: "block", content: "list_item+", attrs: { ...keep, loose: { default: false } }, parseDOM: [{ tag: "ul" }], toDOM: () => ["ul", 0] },
    ordered_list: {
      group: "block", content: "list_item+",
      attrs: { ...keep, loose: { default: false }, start: { default: 1 }, same: { default: false } },
      parseDOM: [{ tag: "ol", getAttrs: dom => ({ start: startOfList(dom) }) }],
      toDOM: node => ["ol", { start: node.attrs.start === 1 ? undefined : node.attrs.start }, 0],
    },
    list_item: {
      content: "block+", defining: true,
      attrs: { ...keep, marker: { default: null }, k: { default: 0 }, task: { default: null }, n: { default: null } },
      parseDOM: [{ tag: "li", getAttrs: dom => ({ task: taskOfItem(dom) }) }],
      toDOM(node) {
        const { task } = node.attrs;
        if (task == null) return ["li", 0];
        return ["li", { class: "jv-note-task", "data-task": task, "data-checked": task === " " ? "false" : "true" },
          ["input", { type: "checkbox", class: "jv-note-task__box", contenteditable: "false", tabindex: "-1", checked: task === " " ? undefined : "", "aria-label": "Task done" }], ["div", { class: "jv-note-task__body" }, 0]];
      },
    },
    code_block: {
      group: "block", content: "text*", marks: "", code: true, defining: true,
      attrs: { ...keep, fence: { default: "```" }, info: { default: "" }, indented: { default: false } },
      parseDOM: [{ tag: "pre", preserveWhitespace: "full", getAttrs: dom => ({ info: languageOfCode(dom) }) }],
      toDOM: node => ["pre", { class: "jv-code", "data-lang": node.attrs.info || undefined }, ["code", 0]],
    },
    horizontal_rule: { group: "block", attrs: { ...keep, raw: { default: "---" } }, parseDOM: [{ tag: "hr" }], toDOM: () => ["hr"] },
    // Markdown the editor does not draw (HTML, link definitions, footnotes, anything unknown) stays editable as source.
    raw_block: {
      group: "block", content: "text*", marks: "", code: true, defining: true,
      attrs: { ...keep, kind: { default: "unknown" } },
      // Ahead of the plain "pre" rule, or a copied HTML block would come back as a code block.
      parseDOM: [{ tag: "pre.jv-raw", preserveWhitespace: "full", priority: 60, getAttrs: dom => ({ kind: dom.getAttribute("data-kind") || "unknown" }) }],
      toDOM: node => ["pre", { class: "jv-raw", "data-kind": node.attrs.kind, title: "Markdown shown as written" }, 0],
    },
    table: { ...cells.table, attrs: { ...keep, div: { default: null } }, toDOM: () => ["table", { class: "jv-grid" }, ["tbody", 0]] },
    table_row: { ...cells.table_row, attrs: { src: { default: null }, sig: { default: null }, n: { default: -1 }, extra: { default: [] } }, toDOM: () => ["tr", 0] },
    table_cell: cellSpec(cells.table_cell, "td"),
    table_header: cellSpec(cells.table_header, "th"),
    text: { group: "inline" },
    hard_break: {
      group: "inline", inline: true, selectable: false, attrs: { raw: { default: null } },
      parseDOM: [{ tag: "br" }], toDOM: () => ["br"],
    },
    soft_break: { group: "inline", inline: true, selectable: false, parseDOM: [{ tag: "br.jv-soft", priority: 60 }], toDOM: () => ["br", { class: "jv-soft" }] },
    // Embeds, images, inline HTML and footnote marks: drawn as one piece, written back exactly as read.
    raw_inline: {
      group: "inline", inline: true, atom: true, selectable: true,
      attrs: { raw: { default: "" }, kind: { default: "html" } },
      parseDOM: [{ tag: "span.jv-inline-raw[data-raw][data-kind]", getAttrs: copiedInline }],
      toDOM(node) {
        const { raw, kind } = node.attrs;
        return ["span", { class: "jv-inline-raw", "data-kind": kind, "data-raw": raw, title: raw }, inlineLabel(raw, kind) ?? raw];
      },
    },
  },
  marks: {
    link: {
      attrs: { kind: { default: "inline" }, href: { default: "" }, title: { default: null }, tail: { default: null } },
      inclusive: false,
      parseDOM: [{ tag: "a[href]", getAttrs: dom => ({
        href: dom.getAttribute("href"), title: dom.getAttribute("title"),
        kind: /^(?:bare|auto)$/.test(dom.getAttribute("data-link") ?? "") ? dom.getAttribute("data-link") : "inline",
      }) }],
      toDOM: mark => ["a", { href: mark.attrs.href, title: mark.attrs.title || undefined, class: "jv-link-mark", "data-link": mark.attrs.kind === "inline" ? undefined : mark.attrs.kind }, 0],
    },
    em: { attrs: { d: { default: "*" } }, parseDOM: [{ tag: "em" }, { tag: "i" }], toDOM: () => ["em", 0] },
    strong: { attrs: { d: { default: "**" } }, parseDOM: [{ tag: "strong" }, { tag: "b" }], toDOM: () => ["strong", 0] },
    strike: { attrs: { d: { default: "~~" } }, parseDOM: [{ tag: "s" }, { tag: "del" }], toDOM: () => ["s", 0] },
    code: { parseDOM: [{ tag: "code" }], toDOM: () => ["code", 0] },
    // A character written with a backslash or as an entity (\| , &amp;) keeps its original spelling.
    lit: { attrs: { raw: { default: "" } }, inclusive: false, toDOM: () => ["span", { class: "jv-lit" }, 0] },
  },
});

const sigs = new WeakMap();
/** A string that changes whenever the content or look of a node changes; the stored source and gaps are not part of it. */
export function sigOf(node) {
  const known = sigs.get(node);
  if (known !== undefined) return known;
  const attrs = {};
  for (const key in node.attrs) if (!bookkeeping.has(key)) attrs[key] = node.attrs[key];
  // Children are already JSON. Quoting them again doubles the escaping at every level of a list or quote.
  const marks = node.marks.map(mark => [mark.type.name, mark.attrs]);
  const local = JSON.stringify([node.type.name, attrs, node.text, marks]);
  const sig = node.isLeaf ? local : "[" + local + ",[" + node.content.content.map(sigOf).join(",") + "]]";
  sigs.set(node, sig);
  return sig;
}
