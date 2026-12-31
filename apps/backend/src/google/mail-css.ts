/**
 * Rebuilds email CSS from an allowlist. Only selectors, media queries and declarations that match a strict grammar are
 * written out, so nothing that loads a resource (url(), @import, fonts) or escapes a <style> element can survive.
 */

const properties = new Set(`align-content align-items align-self background background-color border border-bottom
  border-bottom-color border-bottom-left-radius border-bottom-right-radius border-bottom-style border-bottom-width border-collapse
  border-color border-left border-left-color border-left-style border-left-width border-radius border-right border-right-color
  border-right-style border-right-width border-spacing border-style border-top border-top-color border-top-left-radius
  border-top-right-radius border-top-style border-top-width border-width box-shadow box-sizing caption-side clear color
  column-gap direction display empty-cells flex flex-basis flex-direction flex-grow flex-shrink flex-wrap float font
  font-family font-size font-style font-variant font-weight gap height hyphens justify-content letter-spacing line-height
  list-style list-style-position list-style-type margin margin-bottom margin-left margin-right margin-top max-height max-width
  min-height min-width opacity outline overflow overflow-wrap overflow-x overflow-y padding padding-bottom padding-left
  padding-right padding-top row-gap table-layout text-align text-decoration text-decoration-color text-decoration-line
  text-indent text-overflow text-shadow text-transform vertical-align visibility white-space width word-break word-spacing
  word-wrap -ms-interpolation-mode -ms-text-size-adjust -webkit-text-size-adjust`.split(/\s+/u));
const functions = new Set(['rgb', 'rgba', 'hsl', 'hsla', 'calc', 'min', 'max', 'clamp']);
/** A width from here on can push a phone screen sideways. */
export const widePixels = 360;
// Room for the padding around a wide element: its cap starts this many pixels before the view is narrower than it.
const gutter = 100;
// Pictures shrink by max-width, and cells and rows shrink by themselves. A min() width would collapse them.
const sized = ':not(img,td,th,col,colgroup,tr,thead,tbody,tfoot)';

const valueToken = /\s+|,|\/|[-+]?(?:\d*\.)?\d+(?:[a-z]+|%)?|#[\da-f]{3,8}(?![\w-])|-{0,2}[a-z_][\w-]*\(?|\)|"[^"\\<>{};\n]*"|'[^'\\<>{};\n]*'|[+*-](?=\s)/iy;
const colorToken = /#[\da-f]{3,8}(?![\w-])|(?:rgb|hsl)a?\([\d\s.,%/]*\)|\b(?:white|black|transparent)\b/iu;
const simpleSelector = /\*|[a-z][\w-]*|[.#]-?[a-z_][\w-]*|\[[a-z][\w-]*(?:[~|^$*]?=(?:"[\w .,:;#/%-]*"|'[\w .,:;#/%-]*'|[\w-]+))?\]|::?(?:hover|link|visited|active|focus|first-child|last-child|first-of-type|last-of-type|before|after)(?![\w(-])|:nth-(?:child|of-type)\((?:odd|even|\d{0,4}n(?:\+\d{1,4})?|\d{1,4})\)/iy;
const pseudoElement = /::|:(?:before|after)(?![\w-])/iu;
const combinator = /\s*[>+~]\s*|\s+/y;
const mediaQuery = /^(?:(?:only|not)\s+)?(?:(?:all|screen)(?:\s+and\s+)?)?(?:\(\s*(?:(?:min|max)-(?:device-)?(?:width|height)|orientation|-webkit-(?:min|max)-device-pixel-ratio)\s*:\s*(?:\d{1,5}(?:\.\d{1,3})?(?:px|em|rem)?|portrait|landscape)\s*\)(?:\s+and\s+(?=\())?)*$/iu;

const uncomment = (css: string) => css.replace(/\/\*[\s\S]*?(?:\*\/|$)/gu, ' ').replace(/<!--|-->/gu, ' ');

/** Splits at `separator` outside quotes and brackets. */
function split(text: string, separator: string) {
  const pieces: string[] = [];
  let depth = 0, quote = '', start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) { if (c === '\\') i++; else if (c === quote || c === '\n') quote = ''; continue; }
    if (c === '"' || c === "'") quote = c;
    else if (c === '(' || c === '[') depth++;
    else if ((c === ')' || c === ']') && depth) depth--;
    else if (c === separator && !depth) { pieces.push(text.slice(start, i)); start = i + 1; }
  }
  pieces.push(text.slice(start));
  return pieces;
}

/** Every top-level `prelude { body }`. Statements such as @import are dropped. */
function blocks(css: string) {
  const found: [string, string][] = [];
  let depth = 0, quote = '', start = 0, open = 0;
  for (let i = 0; i < css.length; i++) {
    const c = css[i]!;
    if (quote) { if (c === '\\') i++; else if (c === quote || c === '\n') quote = ''; continue; }
    if (c === '"' || c === "'") quote = c;
    else if (c === '{') { if (!depth++) open = i; }
    else if (c === '}') {
      if (depth && --depth) continue;
      if (css[open] === '{' && open >= start) found.push([css.slice(start, open).trim(), css.slice(open + 1, i)]);
      start = i + 1;
    } else if (c === ';' && !depth) start = i + 1;
  }
  return found;
}

function safeValue(value: string) {
  if (value.length > 1000) return false;
  let depth = 0;
  valueToken.lastIndex = 0;
  while (valueToken.lastIndex < value.length) {
    const token = valueToken.exec(value)?.[0];
    if (token === undefined) return false;
    if (token.endsWith('(')) { if (!functions.has(token.slice(0, -1).toLowerCase())) return false; depth++; }
    else if (token === ')' && !depth--) return false;
  }
  return !depth;
}

export const pixels = (value: string) => Number(/^(\d{1,5}(?:\.\d+)?)(?:px)?$/iu.exec(value.trim())?.[1] ?? 0);
const last = (declarations: string, property: string) => declarations.split(';').filter(d => d.startsWith(property + ':')).at(-1);
/** The value rebuilt declarations give a property, without !important. */
export const declared = (declarations: string, property: string) =>
  last(declarations, property)?.slice(property.length + 1).replace(/!important$/u, '');
/** The fixed width rebuilt declarations set that a phone cannot show, or undefined. */
export function wideWidth(declarations: string) {
  const width = pixels(declared(declarations, 'width') ?? '');
  return width >= widePixels ? { width, important: last(declarations, 'width')!.endsWith('!important') } : undefined;
}
/** Sets a property rebuilt declarations already have, keeping its !important. */
export const redeclare = (declarations: string, property: string, value: string) => declarations.split(';')
  .map(d => d.startsWith(property + ':') ? property + ':' + value + (d.endsWith('!important') ? '!important' : '') : d).join(';');

/**
 * Caps `targets` at `width` pixels on a view near or below that width; wider views keep the sender's layout exactly. A
 * table without a width around one of them (`inside`) is capped too, or it would shrink them to their text.
 */
export const narrowCap = (width: number, targets: string, inside: string, important: boolean) =>
  '@media (max-width:' + (width + gutter) + 'px){:where(table:not([width]):has(' + inside + ')){width:min(' + width + 'px,100%)}' +
  targets + '{width:min(' + width + 'px,100%)' + (important ? '!important' : '') + '}}';

// Both readers below make one forward pass: a sender's long whitespace or broken url( must not stall the server.
function importance(raw: string): [value: string, important: boolean] {
  if (raw.slice(-9).toLowerCase() !== 'important') return [raw, false];
  const head = raw.slice(0, -9).trimEnd();
  return head.endsWith('!') ? [head.slice(0, -1).trimEnd(), true] : [raw, false];
}
/** The text outside every url(…). An unclosed one takes the rest with it. */
function outsideUrls(value: string) {
  const opening = /url\(/giu;
  let out = '', from = 0;
  while (opening.exec(value)) {
    out += value.slice(from, opening.lastIndex - 4) + ' ';
    const close = value.indexOf(')', opening.lastIndex);
    if (close < 0) return out;
    from = opening.lastIndex = close + 1;
  }
  return out + value.slice(from);
}

/** The allowed declarations of one rule or style attribute. A fixed minimum width that would force sideways scrolling is dropped. */
export function sanitizeDeclarations(text: string) {
  const out: string[] = [];
  for (const declaration of split(uncomment(text), ';')) {
    const colon = declaration.indexOf(':');
    if (colon < 0) continue;
    let property = declaration.slice(0, colon).trim().toLowerCase();
    const [stated, important] = importance(declaration.slice(colon + 1).trim());
    let value = stated;
    if (!properties.has(property) || !value) continue;
    if (!safeValue(value)) {
      // A background shorthand that names an image keeps its colour.
      const color = property === 'background' ? colorToken.exec(outsideUrls(value))?.[0] : undefined;
      if (!color || !safeValue(color)) continue;
      property = 'background-color';
      value = color;
    }
    if (property === 'min-width' && pixels(value) >= widePixels) continue;
    // A wide limit never exceeds the space there is.
    if (property === 'max-width' && pixels(value) >= widePixels) value = 'min(' + pixels(value) + 'px,100%)';
    out.push(property + ':' + value + (important ? '!important' : ''));
  }
  return out.join(';');
}

/** Where the last compound of an allowed selector starts, or -1 when the selector is not allowed. */
function lastCompound(selector: string) {
  if (!selector || selector.length > 300) return -1;
  let at = 0, start = 0;
  for (;;) {
    let simple = 0;
    for (simpleSelector.lastIndex = at; simpleSelector.exec(selector); simple++) at = simpleSelector.lastIndex;
    if (!simple) return -1;
    if (at === selector.length) return start;
    combinator.lastIndex = at;
    if (!combinator.exec(selector)) return -1;
    at = start = combinator.lastIndex;
  }
}

export const safeMedia = (query: string) => query.length <= 500 && !!query.trim() &&
  split(query, ',').every(q => !!q.trim() && mediaQuery.test(q.trim()));

/**
 * Style rules and width, height or orientation media queries, rebuilt. Every other at-rule is dropped. A rule that fixes
 * a wide width is followed by its narrow-view cap, at the same weight, so a later rule of the sender's still wins.
 */
export function sanitizeStylesheet(css: string, nested = false, budget = { caps: 64 }): string {
  const out: string[] = [];
  for (const [prelude, body] of blocks(uncomment(css))) {
    if (prelude.startsWith('@')) {
      const query = /^@media\s+([\s\S]+)$/iu.exec(prelude)?.[1]?.trim().replace(/\s+/gu, ' ');
      if (nested || !query || !safeMedia(query)) continue;
      const rules = sanitizeStylesheet(body, true, budget);
      if (rules) out.push('@media ' + query + '{' + rules + '}');
      continue;
    }
    const selectors = split(prelude, ',').map(s => s.trim().replace(/\s+/gu, ' ')).filter(s => lastCompound(s) >= 0);
    const declarations = selectors.length ? sanitizeDeclarations(body) : '';
    if (!declarations) continue;
    out.push(selectors.join(',') + '{' + declarations + '}');
    const wide = wideWidth(declarations);
    const targets = wide ? selectors.filter(s => !pseudoElement.test(s)) : [];
    if (wide && targets.length && budget.caps-- > 0) {
      out.push(narrowCap(wide.width, targets.map(s => s + ':where(' + sized + ')').join(','),
        targets.map(s => s.slice(lastCompound(s))).join(','), wide.important));
    }
  }
  return out.join('\n');
}
