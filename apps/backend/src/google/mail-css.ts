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
/** A fixed width from here on can push a phone screen sideways. */
export const widePixels = 360;

const valueToken = /\s+|,|\/|[-+]?(?:\d*\.)?\d+(?:[a-z]+|%)?|#[\da-f]{3,8}(?![\w-])|-{0,2}[a-z_][\w-]*\(?|\)|"[^"\\<>{};\n]*"|'[^'\\<>{};\n]*'|[+*-](?=\s)/iy;
const colorToken = /#[\da-f]{3,8}(?![\w-])|(?:rgb|hsl)a?\([\d\s.,%/]*\)|\b(?:white|black|transparent)\b/iu;
const simpleSelector = /\*|[a-z][\w-]*|[.#]-?[a-z_][\w-]*|\[[a-z][\w-]*(?:[~|^$*]?=(?:"[\w .,:;#/%-]*"|'[\w .,:;#/%-]*'|[\w-]+))?\]|::?(?:hover|link|visited|active|focus|first-child|last-child|first-of-type|last-of-type|before|after)(?![\w(-])|:nth-(?:child|of-type)\((?:odd|even|\d{0,4}n(?:\+\d{1,4})?|\d{1,4})\)/iy;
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
/** The value rebuilt declarations give a property last, without !important. */
export const declared = (declarations: string, property: string) => declarations.split(';')
  .filter(d => d.startsWith(property + ':')).at(-1)?.slice(property.length + 1).replace(/!important$/u, '');
/** Whether rebuilt declarations fix a width a phone cannot show. */
export const fixesWideWidth = (declarations: string) => declarations.split(';')
  .some(d => d.startsWith('width:') && pixels(d.slice(6).replace(/!important$/u, '')) >= widePixels);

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
    out.push(property + ':' + value + (important ? '!important' : ''));
  }
  return out.join(';');
}

function safeSelector(selector: string) {
  if (!selector || selector.length > 300) return false;
  let at = 0;
  for (;;) {
    let simple = 0;
    for (simpleSelector.lastIndex = at; simpleSelector.exec(selector); simple++) at = simpleSelector.lastIndex;
    if (!simple) return false;
    if (at === selector.length) return true;
    combinator.lastIndex = at;
    if (!combinator.exec(selector)) return false;
    at = combinator.lastIndex;
  }
}

export const safeMedia = (query: string) => query.length <= 500 && !!query.trim() &&
  split(query, ',').every(q => !!q.trim() && mediaQuery.test(q.trim()));

/** Style rules and width, height or orientation media queries, rebuilt. Every other at-rule is dropped. */
export function sanitizeStylesheet(css: string, nested = false): string {
  const out: string[] = [];
  for (const [prelude, body] of blocks(uncomment(css))) {
    if (prelude.startsWith('@')) {
      const query = /^@media\s+([\s\S]+)$/iu.exec(prelude)?.[1]?.trim().replace(/\s+/gu, ' ');
      if (nested || !query || !safeMedia(query)) continue;
      const rules = sanitizeStylesheet(body, true);
      if (rules) out.push('@media ' + query + '{' + rules + '}');
      continue;
    }
    const selectors = split(prelude, ',').map(s => s.trim().replace(/\s+/gu, ' ')).filter(safeSelector);
    const declarations = selectors.length ? sanitizeDeclarations(body) : '';
    if (!declarations) continue;
    out.push(selectors.join(',') + '{' + declarations + '}');
    // Tables ignore max-width, so a wide width given by a class needs its own narrow-screen rule. Any sender's
    // !important rule still wins.
    if (!nested && fixesWideWidth(declarations)) {
      out.push('@media (max-width:700px){:where(' + selectors.join(',') + '){width:100%!important}}');
    }
  }
  return out.join('\n');
}
