// Plugins for the Notes document that need no browser: typing shortcuts, a line to type on after a table, [[note]]
// links, the placeholder and the band that shows where a change landed.
import { InputRule, textblockTypeInputRule, wrappingInputRule } from "prosemirror-inputrules";
import { Plugin, PluginKey } from "prosemirror-state";
import { findWrapping } from "prosemirror-transform";
import { Decoration, DecorationSet } from "prosemirror-view";
import { itemDepth } from "./commands.mjs";
import { schema } from "./schema.mjs";

const { nodes: T, marks: M } = schema;

const needsLine = new Set([T.table, T.code_block, T.raw_block, T.horizontal_rule]);

/**
 * A block that is not text (a table, a code block, a rule) at the start or end of a note would leave no place to type next to
 * it, so an empty line is kept there. Empty lines between blocks are never written to the note.
 */
export function edgeParagraphs() {
  return new Plugin({
    appendTransaction(_trs, _old, state) {
      const { doc } = state;
      const tr = state.tr;
      if (needsLine.has(doc.lastChild.type)) tr.insert(doc.content.size, T.paragraph.create());
      if (needsLine.has(doc.firstChild.type)) tr.insert(0, T.paragraph.create());
      return tr.docChanged ? tr.setMeta("addToHistory", false) : null;
    },
  });
}

/** appendTransaction only runs on a transaction, so a freshly opened note gets its edge lines from an empty one. */
export const withEdges = state => state.apply(state.tr);

/** Typing "# ", "- ", "1. ", "> ", "[ ] " or three backticks at the start of a line starts that block. */
export function blockRules() {
  return [
    textblockTypeInputRule(/^(#{1,6})\s$/, T.heading, match => ({ level: match[1].length })),
    wrappingInputRule(/^\s*([-+*])\s$/, T.bullet_list),
    wrappingInputRule(/^(\d+)[.)]\s$/, T.ordered_list, match => ({ start: +match[1] }), (match, node) => node.childCount + node.attrs.start === +match[1]),
    wrappingInputRule(/^\s*>\s$/, T.blockquote),
    textblockTypeInputRule(/^```$/, T.code_block),
    new InputRule(/^\[([ xX])\]\s$/, (state, match, start, end) => {
      const $start = state.doc.resolve(start);
      const depth = itemDepth($start);
      if (!depth) {
        // On a plain line the task becomes the first item of a new list.
        if ($start.parent.type !== T.paragraph) return null;
        const tr = state.tr.delete(start, end);
        const range = tr.doc.resolve(tr.mapping.map(start)).blockRange();
        const wrapping = range && findWrapping(range, T.bullet_list);
        if (!wrapping) return null;
        tr.wrap(range, wrapping);
        const at = range.start + wrapping.length - 1;
        const item = tr.doc.nodeAt(at);
        return item?.type === T.list_item ? tr.setNodeMarkup(at, null, { ...item.attrs, task: match[1] }) : null;
      }
      if ($start.index(depth) !== 0 || $start.node(depth).attrs.task != null) return null;
      return state.tr.delete(start, end).setNodeMarkup($start.before(depth), null, { ...$start.node(depth).attrs, task: match[1] });
    }),
  ];
}

export const wikilinkPattern = /\[\[([^[\]\n|]+)(?:\|[^[\]\n]+)?\]\]/g;

function findWikilinks(doc) {
  const found = [];
  doc.descendants((node, pos) => {
    if (!node.isText || node.marks.some(mark => mark.type === M.code || mark.type === M.link)) return;
    for (const match of node.text.matchAll(wikilinkPattern)) {
      found.push(Decoration.inline(pos + match.index, pos + match.index + match[0].length,
        { class: "jv-wikilink", "data-target": match[1].trim(), title: "Ctrl+click to open this note" }));
    }
  });
  return DecorationSet.create(doc, found);
}

export function wikilinks() {
  return new Plugin({
    state: {
      init: (_config, state) => findWikilinks(state.doc),
      apply: (tr, old) => tr.docChanged ? findWikilinks(tr.doc) : old,
    },
    props: { decorations(state) { return this.getState(state); } },
  });
}

export function placeholder(text) {
  return new Plugin({
    props: {
      decorations({ doc }) {
        const first = doc.firstChild;
        if (doc.childCount !== 1 || first.type !== T.paragraph || first.content.size) return null;
        return DecorationSet.create(doc, [Decoration.node(0, first.nodeSize, { class: "jv-note-empty", "data-placeholder": text })]);
      },
    },
  });
}

export const bandKey = new PluginKey("jarvis-note-band");

/** Marks the blocks a change landed in. Send a transaction with meta { set: [{ from, to }] } and later { clear: true }. */
export function band() {
  return new Plugin({
    key: bandKey,
    state: {
      init: () => DecorationSet.empty,
      apply(tr, old) {
        const meta = tr.getMeta(bandKey);
        if (meta?.clear) return DecorationSet.empty;
        if (meta?.set) return DecorationSet.create(tr.doc, meta.set.map(({ from, to }) => Decoration.node(from, to, { class: "jv-note-change" })));
        return tr.docChanged ? DecorationSet.empty : old;
      },
    },
    props: { decorations(state) { return this.getState(state); } },
  });
}
