import { defaultTreeAdapter as tree, type DefaultTreeAdapterMap } from 'parse5';
import { declared, narrowCap, redeclare, safeMedia, sanitizeDeclarations, sanitizeStylesheet, pixels, wideWidth, widePixels } from './mail-css.js';
import { parseMailDocument } from './mail-html.js';
import { bytes, damage, decodeBodies, header, kindOf, parts, type Part, type RawMessage } from './mail-mime.js';
import { boundedMap, check, fault, MiB, type Mailbox } from './mail-session.js';

/**
 * A received message rebuilt for display only, never for replies, drafts or a model. Everything written out comes from an
 * allowlist. A remote picture is only named in `data-jarvis-src`: the server never fetches it and the page loads nothing
 * until the client that shows the message puts it in `src`.
 */

const kept = new Set(`a abbr address article aside b bdi bdo big blockquote br caption center cite code col colgroup dd del
  dfn div dl dt em figcaption figure font footer h1 h2 h3 h4 h5 h6 header hr i img ins kbd li main mark nav ol p pre q s samp
  section small span strike strong sub summary sup table tbody td tfoot th thead time tr tt u ul var wbr`.split(/\s+/u));
const voids = new Set(['br', 'col', 'hr', 'img', 'wbr']);
/** Removed with their content. Any other unknown element, forms and buttons included, is removed but its content stays. */
const dropped = new Set(`applet audio base canvas datalist embed frame frameset head iframe input link math meta noembed
  noframes noscript object optgroup option plaintext script select style svg template textarea title video xmp`.split(/\s+/u));

const number = /^\s*[+-]?\d{1,5}(?:\.\d{1,3})?(?:%|px)?\s*$/u;
const color = /^\s*(?:#?[\da-f]{3,8}|[a-z]{1,30})\s*$/iu;
const attributeRules: Record<string, RegExp> = {
  align: /^(?:left|right|center|justify|middle|top|bottom)$/iu, valign: /^(?:top|middle|bottom|baseline)$/iu,
  bgcolor: color, color, width: number, height: number, border: number, cellpadding: number, cellspacing: number,
  hspace: number, vspace: number, colspan: number, rowspan: number, span: number, size: number, start: number, value: number,
  face: /^[\p{L}\d ,'"_-]{1,200}$/u, dir: /^(?:ltr|rtl|auto)$/iu, lang: /^[a-z]{1,8}(?:-[a-z\d]{1,8})*$/iu,
  role: /^[a-z]{1,30}$/u, type: /^[1aAiI]$/u, 'aria-hidden': /^(?:true|false)$/u,
};
const globalAttributes = ['align', 'aria-hidden', 'dir', 'lang', 'role'];
const cellAttributes = ['bgcolor', 'colspan', 'height', 'nowrap', 'rowspan', 'valign', 'width'];
const elementAttributes: Record<string, string[]> = {
  table: ['bgcolor', 'border', 'cellpadding', 'cellspacing', 'height', 'valign', 'width'],
  tbody: ['bgcolor', 'valign'], thead: ['bgcolor', 'valign'], tfoot: ['bgcolor', 'valign'], tr: ['bgcolor', 'height', 'valign'],
  td: cellAttributes, th: cellAttributes, col: ['span', 'width'], colgroup: ['span', 'width'],
  img: ['border', 'height', 'hspace', 'vspace', 'width'], font: ['color', 'face', 'size'], hr: ['color', 'size', 'width'],
  ol: ['start', 'type'], li: ['value'], body: ['bgcolor'],
};
const booleans = new Set(['hidden', 'nowrap']);
const texts = new Set(['alt', 'aria-label', 'title']);

const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

type Element = DefaultTreeAdapterMap['element'];
const attribute = (element: Element, name: string) => element.attrs.find(a => a.name === name && !a.prefix)?.value;

// Pictures shrink by max-width and cells shrink by themselves; a min() width would collapse them.
const unsized = new Set(['img', 'td', 'th', 'col', 'colgroup', 'tr', 'thead', 'tbody', 'tfoot']);
/** A picture no taller than this is a spacer or a rule: it may narrow but keeps the height the sender gave it. */
const spacerPixels = 8;
const maxWidths = 32;
/** The wide widths a message fixes on its elements, inline or by attribute. */
interface Widths { inline: Set<number>; attribute: Set<string> }

function attributes(element: Element, widths: Widths) {
  const tag = element.tagName;
  const own = elementAttributes[tag] ?? [];
  const safeValues = new Map<string, string>();
  for (const { name, value, prefix } of element.attrs) {
    if (prefix) continue;
    let safe: string | undefined;
    if (name === 'style') safe = sanitizeDeclarations(value) || undefined;
    else if (name === 'class') safe = value.split(/\s+/u).filter(c => /^-?[a-z_][\w-]*$/iu.test(c)).join(' ') || undefined;
    else if (name === 'id') safe = /^[a-z][\w-]{0,127}$/iu.test(value) ? value : undefined;
    else if (texts.has(name)) safe = value.slice(0, 1000);
    else if (booleans.has(name) && (name === 'hidden' || own.includes(name))) safe = '';
    else if ((globalAttributes.includes(name) || own.includes(name)) && attributeRules[name]?.test(value)) safe = value.trim();
    if (safe !== undefined) safeValues.set(name, safe);
  }
  let style = safeValues.get('style') ?? '';
  const attributeWidth = safeValues.get('width') ?? '';
  let marks = '';
  const inline = unsized.has(tag) ? undefined : wideWidth(style);
  if (inline?.important) style = redeclare(style, 'width', 'min(' + inline.width + 'px,100%)');
  else if (inline && widths.inline.size < maxWidths) {
    widths.inline.add(inline.width);
    marks += ' data-jarvis-width="' + inline.width + '"';
  } else if (!declared(style, 'width') && (tag === 'table' || tag === 'hr') && pixels(attributeWidth) >= widePixels &&
      widths.attribute.size < maxWidths) widths.attribute.add(attributeWidth);
  if (tag === 'img') {
    // A picture that has to shrink keeps its declared shape, whatever its file measures (often one pixel).
    const width = pixels(declared(style, 'width') ?? '') || pixels(attributeWidth);
    const height = pixels(declared(style, 'height') ?? safeValues.get('height') ?? '');
    if (width && height > spacerPixels) {
      style = (style && redeclare(style, 'height', 'auto') + ';') + 'aspect-ratio:' + width + '/' + height;
      marks += ' data-jarvis-scale';
    }
  }
  if (style) safeValues.set('style', style);
  return [...safeValues].map(([name, value]) => ' ' + name + '="' + escape(value) + '"').join('') + marks;
}

/** The narrow-view caps for widths only the elements themselves give. A sender rule still wins over an attribute. */
function caps(widths: Widths) {
  const inline = [...widths.inline].map(width => {
    const target = '[data-jarvis-width="' + width + '"]';
    return narrowCap(width, ':where(' + target + ')', target, true);
  });
  const attribute = [...widths.attribute].map(value => {
    const target = 'table[width="' + value + '"],hr[width="' + value + '"]';
    return narrowCap(pixels(value), ':where(' + target + ')', target, false);
  });
  return [...inline, ...attribute].join('');
}

/** Only an absolute web, mail or phone address without credentials becomes a link. */
function link(value: string) {
  if (value.length > 8192) return;
  try {
    const url = new URL(value.trim());
    if (['https:', 'http:', 'mailto:', 'tel:'].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch { /* relative or malformed */ }
}
function remotePicture(value: string) {
  const address = value.trim().startsWith('//') ? 'https:' + value.trim() : value;
  const href = link(address);
  return href?.startsWith('https:') ? href : undefined;
}

const maxPicture = 2 * MiB;
const maxPictures = 4 * MiB;
const maxEmbedded = 20;
const maxStyles = 256 * 1024;
const maxOutput = 8 * MiB;

/** The data URL of a PNG, JPEG, GIF or WebP, judged by its first bytes rather than by what the sender declared. */
function raster(data: Buffer) {
  const start = data.subarray(0, 12).toString('latin1');
  const type = start.startsWith('\x89PNG\r\n\x1a\n') ? 'png' : start.startsWith('\xff\xd8\xff') ? 'jpeg' :
    /^GIF8[79]a/u.test(start) ? 'gif' : start.startsWith('RIFF') && start.endsWith('WEBP') ? 'webp' : undefined;
  return type && 'data:image/' + type + ';base64,' + data.toString('base64');
}

function walk(node: DefaultTreeAdapterMap['node'], visit: (element: Element) => boolean, depth = 0) {
  check(depth < 256, 413, 'too_large');
  if (tree.isElementNode(node) && !visit(node)) return;
  if ('childNodes' in node) for (const child of node.childNodes) walk(child, visit, depth + 1);
}

/** The inline pictures the message shows, read from its own MIME parts. A picture that cannot be read is left out. */
async function embedded(box: Mailbox, raw: RawMessage, document: DefaultTreeAdapterMap['document'],
  files: ReturnType<typeof parts>['files']) {
  const byId = new Map<string, Part>();
  for (const { part } of files) {
    const id = header(part, 'content-id').replace(/^<|>$/gu, '');
    if (id) byId.set(id, part);
  }
  const wanted = new Map<string, Part>();
  let total = 0;
  walk(document, element => {
    const src = element.tagName === 'img' ? attribute(element, 'src')?.trim() : undefined;
    if (src && /^cid:/iu.test(src)) {
      const part = byId.get(contentId(src));
      const size = part?.body?.size ?? 0;
      if (part && !wanted.has(contentId(src)) && wanted.size < maxEmbedded && size <= maxPicture && total + size <= maxPictures) {
        total += size;
        wanted.set(contentId(src), part);
      }
    }
    return !dropped.has(element.tagName);
  });
  const pictures = new Map<string, string>();
  await boundedMap([...wanted], async ([id, part]) => {
    try {
      const url = raster(await bytes(box, raw, part, maxPicture));
      if (url) pictures.set(id, url);
    } catch (error) {
      // Damage or a part Gmail no longer has costs that picture only. A throttle or an outage fails the whole read.
      if (!damage(error) && fault(error).code !== 404) throw error;
    }
  });
  return pictures;
}
function contentId(src: string) {
  const id = src.slice(4);
  try { return decodeURIComponent(id); } catch { return id; }
}

/** Styles come from the head and body, in document order, inside the size budget. */
function stylesheet(document: DefaultTreeAdapterMap['document']) {
  const out: string[] = [];
  const budget = { caps: 64 };
  let remaining = maxStyles;
  walk(document, element => {
    if (element.tagName !== 'style') return !dropped.has(element.tagName) || element.tagName === 'head';
    const source = element.childNodes.map(n => tree.isTextNode(n) ? n.value : '').join('');
    const media = attribute(element, 'media')?.trim();
    // A block that is too large costs only itself.
    if (source.length > remaining || (media && !safeMedia(media))) return false;
    remaining -= source.length;
    const css = sanitizeStylesheet(source, false, budget);
    if (css) out.push(media ? '@media ' + media + '{' + css + '}' : css);
    return false;
  });
  return out.join('\n');
}

// Written first and with no specificity, so every rule and style of the sender's wins. A picture that has to shrink keeps
// its declared shape, and one with only a height is never stretched.
const base = ':where(html){color-scheme:light}:where(body){margin:0;overflow-wrap:break-word}' +
  ':where(img,table,div,td,th,center){max-width:100%}:where(img[height]:not([width])){object-fit:contain}' +
  ':where(img[data-jarvis-scale]){height:auto}@media (max-width:700px){:where(table,div,td,th){box-sizing:border-box}}';

function render(document: DefaultTreeAdapterMap['document'], pictures: Map<string, string>) {
  const root = document.childNodes.find((n): n is Element => tree.isElementNode(n) && n.tagName === 'html');
  const body = root?.childNodes.find((n): n is Element => tree.isElementNode(n) && n.tagName === 'body');
  if (!root || !body) return null;
  const out: string[] = [];
  const widths: Widths = { inline: new Set(), attribute: new Set() };
  let shown = false, inlined = 0, length = 0;
  const write = (value: string) => {
    check((length += value.length) <= maxOutput, 413, 'too_large');
    out.push(value);
  };
  function emit(node: DefaultTreeAdapterMap['node'], depth: number) {
    check(depth < 256, 413, 'too_large');
    if (tree.isTextNode(node)) {
      shown ||= !!node.value.trim();
      write(escape(node.value));
      return;
    }
    if (!tree.isElementNode(node) || dropped.has(node.tagName)) return;
    const tag = node.tagName;
    if (!kept.has(tag)) {
      for (const child of node.childNodes) emit(child, depth + 1);
      return;
    }
    let extra = '';
    if (tag === 'a') {
      const href = link(attribute(node, 'href') ?? '');
      if (href) extra = ' href="' + escape(href) + '" target="_blank" rel="noopener noreferrer"';
    } else if (tag === 'img') {
      const src = attribute(node, 'src')?.trim() ?? '';
      const remote = remotePicture(src);
      let local: string | undefined;
      if (/^cid:/iu.test(src)) local = pictures.get(contentId(src));
      else if (/^data:image\/(?:png|jpe?g|gif|webp);base64,/iu.test(src) && src.length <= maxPicture * 1.4) {
        local = raster(Buffer.from(src.slice(src.indexOf(',') + 1), 'base64')) || undefined;
      }
      if (local && inlined + local.length <= maxPictures * 1.4) {
        inlined += local.length;
        extra = ' src="' + local + '"';
      } else if (remote) extra = ' data-jarvis-src="' + escape(remote) + '" referrerpolicy="no-referrer"';
      if (attribute(node, 'alt') === undefined) extra += ' alt=""';
      shown ||= extra.includes('src="') || !!attribute(node, 'alt')?.trim();
    }
    write('<' + tag + attributes(node, widths) + extra + '>');
    if (voids.has(tag)) return;
    for (const child of node.childNodes) emit(child, depth + 1);
    write('</' + tag + '>');
  }
  for (const child of body.childNodes) emit(child, 2);
  if (!shown) return null;
  const css = stylesheet(document);
  const open = [attributes(root, widths), attributes(body, widths)];
  return '<!doctype html><html' + open[0] + '><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer">' +
    '<style>' + base + caps(widths) + '</style>' + (css ? '<style>' + css + '</style>' : '') + '</head><body' + open[1] + '>' +
    out.join('') + '</body></html>';
}

/**
 * The display HTML of one message, or null when it has none that can be shown whole: no HTML part, a damaged or oversized
 * one, or nothing visible after rebuilding. The plain view of the message detail stays the answer then.
 */
export async function presentationHtml(box: Mailbox, raw: RawMessage): Promise<string | null> {
  try {
    const { files, bodies } = parts(raw);
    check(bodies.length <= 64, 413, 'too_large');
    const html = bodies.filter(part => kindOf(part) === 'html');
    if (!html.length) return null;
    const { decoded, failed } = await decodeBodies(box, raw, html);
    if (failed.length) return null;
    const source = html.map(part => decoded.get(part)!).join('\n');
    check(source.length <= 2 * MiB, 413, 'too_large');
    const document = parseMailDocument(source);
    return document ? render(document, await embedded(box, raw, document, files)) : null;
  } catch (error) {
    if (!damage(error)) throw error;
    return null;
  }
}
