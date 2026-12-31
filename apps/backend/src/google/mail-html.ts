import { defaultTreeAdapter as tree, Parser, Tokenizer, TokenizerMode, type DefaultTreeAdapterMap, type TreeAdapter } from 'parse5';

/**
 * Reads a sender's HTML with bounded work. parse5 takes quadratic time on deep nesting, long attribute lists and
 * fragments with many siblings, and one message would hold every other request. Real mail stays far inside these limits;
 * past them a message is read as text in a single pass instead.
 */
export const htmlLimits = { markup: 60_000, elements: 30_000, depth: 256, attributes: 256 };

type Map = DefaultTreeAdapterMap;
const tooComplex = Symbol('too complex');

function boundAttributes(tokenizer: Tokenizer) {
  // parse5 compares each new attribute with every earlier one on the tag.
  const inner = tokenizer as unknown as { currentToken: { attrs: unknown[] }; _leaveAttrName(): void };
  const leave = inner._leaveAttrName;
  inner._leaveAttrName = () => { if (inner.currentToken.attrs.length < htmlLimits.attributes) leave.call(inner); };
}

function withinMarkup(html: string) {
  const markup = /<[a-z!/?]/giu;
  for (let count = 0; markup.test(html);) if (++count > htmlLimits.markup) return false;
  return true;
}

function insert(parent: Map['parentNode'], node: Map['childNode'], at: number) {
  parent.childNodes.splice(at, 0, node);
  node.parentNode = parent;
}

/** The parser after reading `html`, or undefined when the structure is too complex. */
function bounded(html: string, open: (treeAdapter: TreeAdapter<Map>) => Parser<Map>) {
  if (!withinMarkup(html)) return;
  let elements = 0;
  let parser: Parser<Map> | undefined;
  const treeAdapter: TreeAdapter<Map> = {
    ...tree,
    createElement(name, namespace, attributes) {
      if (++elements > htmlLimits.elements) throw tooComplex;
      return tree.createElement(name, namespace, attributes);
    },
    onItemPush() { if ((parser?.openElements.stackTop ?? 0) >= htmlLimits.depth) throw tooComplex; },
    // parse5's own versions search a parent's children from the start for every move.
    insertBefore(parent, node, reference) { insert(parent, node, parent.childNodes.lastIndexOf(reference)); },
    insertTextBefore(parent, value, reference) {
      const at = parent.childNodes.lastIndexOf(reference);
      const before = parent.childNodes[at - 1];
      if (before && tree.isTextNode(before)) before.value += value;
      else insert(parent, tree.createTextNode(value), at);
    },
    detachNode(node) {
      const parent = node.parentNode;
      if (!parent) return;
      parent.childNodes.splice(parent.childNodes[0] === node ? 0 : parent.childNodes.lastIndexOf(node), 1);
      node.parentNode = null;
    },
    adoptAttributes(recipient, attributes) {
      if (recipient.attrs.length + attributes.length <= htmlLimits.attributes) tree.adoptAttributes(recipient, attributes);
    },
  };
  try {
    parser = open(treeAdapter);
    boundAttributes(parser.tokenizer);
    // parse5 moves a misnested block's children one at a time from the front.
    (parser as unknown as { _adoptNodes(donor: Map['parentNode'], recipient: Map['parentNode']): void })._adoptNodes =
      (donor, recipient) => { for (const node of donor.childNodes.splice(0)) insert(recipient, node, recipient.childNodes.length); };
    parser.tokenizer.write(html, true);
    return parser;
  } catch (error) {
    if (error !== tooComplex) throw error;
    return;
  }
}

export const parseMailDocument = (html: string): Map['document'] | undefined =>
  bounded(html, treeAdapter => new Parser({ treeAdapter }))?.document;

/** The element holding the nodes `parseFragment` would return. Moving them out of it, as parse5 does, is quadratic. */
export function parseMailFragment(html: string): Map['element'] | undefined {
  const parser = bounded(html, treeAdapter => Parser.getFragmentParser(null, { treeAdapter }));
  return parser && tree.getFirstChild(parser.document) as Map['element'];
}

const breaks = new Set(`address article blockquote br caption center dd div dl dt footer h1 h2 h3 h4 h5 h6 header hr li main nav
  ol p pre section table tr ul`.split(/\s+/u));
const unread = new globalThis.Map<string, Tokenizer['state']>([['script', TokenizerMode.SCRIPT_DATA], ['style', TokenizerMode.RAWTEXT],
  ['title', TokenizerMode.RCDATA], ['textarea', TokenizerMode.RCDATA], ['noscript', TokenizerMode.RAWTEXT],
  ['iframe', TokenizerMode.RAWTEXT], ['noframes', TokenizerMode.RAWTEXT], ['noembed', TokenizerMode.RAWTEXT], ['xmp', TokenizerMode.RAWTEXT]]);
const empty = new Set('area base basefont bgsound br col embed hr image img input keygen link meta param source track wbr'.split(' '));
const endsParagraph = new Set(`address article aside blockquote center dd details dialog dir div dl dt fieldset figcaption figure
  footer h1 h2 h3 h4 h5 h6 header hgroup hr li main menu nav ol p pre section summary table ul`.split(/\s+/u));
/** A start tag that ends an earlier element, unless one of the second list was opened inside that element. */
const implied: [starts: string[], ends: string[], unlessInside: string[]][] = [
  [['li'], ['li'], ['ul', 'ol', 'table', 'template']], [['dd', 'dt'], ['dd', 'dt'], ['dl', 'table', 'template']],
  [['tr'], ['tr'], ['table', 'template']], [['td', 'th'], ['td', 'th'], ['table', 'template']],
  [['tbody', 'thead', 'tfoot'], ['tbody', 'thead', 'tfoot'], ['table', 'template']],
];
/** Every element that starts and ends its own line or cell when shown. */
export const blockElements: ReadonlySet<string> = new Set([...breaks, ...endsParagraph, 'form', 'tbody', 'td', 'tfoot', 'th', 'thead']);

/** Which elements are open, only as far as needed to know where an excluded one ends. Each step takes constant time. */
function openElements() {
  const names: string[] = [];
  const at = new globalThis.Map<string, number[]>();
  let excludedAt = Infinity;
  const innermost = (tags: string[]) => Math.max(-1, ...tags.map(tag => at.get(tag)?.at(-1) ?? -1));
  return {
    excluding: () => excludedAt < Infinity,
    has: (...tags: string[]) => innermost(tags) >= 0,
    push(tag: string, excluded: boolean) {
      if (excluded) excludedAt = Math.min(excludedAt, names.length);
      let positions = at.get(tag);
      if (!positions) at.set(tag, positions = []);
      positions.push(names.push(tag) - 1);
    },
    end(tags: string[], unlessInside: string[]) {
      const target = innermost(tags);
      if (target < 0 || innermost(unlessInside) > target) return;
      while (names.length > target) at.get(names.pop()!)!.pop();
      if (names.length <= excludedAt) excludedAt = Infinity;
    },
  };
}

interface Tag { tagName: string; attrs: { name: string; value: string }[] }

/** The words of markup of any shape, one line per block, without building a tree. `excluded` elements are not read. */
export function linearText(html: string, excluded: (element: Tag) => boolean) {
  const out: string[] = [];
  const open = openElements();
  let skipped = '';
  const characters = (token: { chars: string }) => { if (!skipped && !open.excluding()) out.push(token.chars); };
  const boundary = (tag: string) => {
    if (open.excluding()) return;
    if (breaks.has(tag)) out.push('\n');
    else if (tag === 'td' || tag === 'th') out.push(' ');
  };
  const tokenizer = new Tokenizer({ sourceCodeLocationInfo: false }, {
    onCharacter: characters, onWhitespaceCharacter: characters, onNullCharacter: () => {}, onComment: () => {},
    onDoctype: () => {}, onEof: () => {},
    onStartTag: token => {
      const tag = token.tagName;
      if (endsParagraph.has(tag)) open.end(['p'], ['table', 'td', 'th', 'caption', 'button', 'template']);
      for (const [starts, ends, unlessInside] of implied) if (starts.includes(tag)) open.end(ends, unlessInside);
      const state = unread.get(tag);
      const hidden = state === undefined && excluded(token);
      if (!hidden || !empty.has(tag)) boundary(tag);
      if (state !== undefined) {
        skipped = tag;
        tokenizer.state = state;
        tokenizer.lastStartTagName = tag;
        return;
      }
      // Nothing excluded lives in a head that is not excluded by its own name, and a repeated body opens nothing.
      if (empty.has(tag) || tag === 'head' || ((tag === 'html' || tag === 'body') && open.has(tag))) return;
      if (token.selfClosing && (tag === 'svg' || tag === 'math' || open.has('svg', 'math'))) return;
      open.push(tag, hidden);
    },
    onEndTag: token => {
      const tag = token.tagName;
      if (tag === skipped) skipped = '';
      // Text after </body> still belongs to the body, and an end tag never reaches out of a table or template.
      else if (tag !== 'body' && tag !== 'html') {
        open.end([tag], tag === 'template' ? [] : tag === 'table' ? ['template'] : ['table', 'template']);
      }
      boundary(tag);
    },
  });
  boundAttributes(tokenizer);
  tokenizer.write(html, true);
  return out.join('').replace(/(?:\u00ad|\u034f|\u200b|\u2060|\ufeff)/gu, '').replace(/[^\S\n]+/gu, ' ')
    .replace(/ ?\n[ \n]*/gu, '\n').trim();
}
