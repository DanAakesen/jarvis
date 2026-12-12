import { parse, postprocess, preprocess } from 'micromark';
import { decodeString } from 'micromark-util-decode-string';
import { normalizeIdentifier } from 'micromark-util-normalize-identifier';
import { VAULT_BRANCH, VAULT_REPOSITORY } from './github-client.js';

export interface NoteLink {
  start: number;
  end: number;
  target: string;
  kind: 'wiki' | 'markdown' | 'github';
  unsafe?: string;
}

const githubPrefix = '/' + VAULT_REPOSITORY + '/blob/' + VAULT_BRANCH + '/';
export const vaultUrl = 'https://github.com' + githubPrefix;

// A frontmatter delimiter inside an indented YAML scalar is data. Never start Markdown there.
// Offsets in micromark events and JS slices both count UTF-16 code units, including both halves of CRLF.
function bodyOffset(text: string): number {
  const bom = text.startsWith('\uFEFF') ? 1 : 0;
  const lines = text.slice(bom).matchAll(/[^\r\n]*(?:\r\n?|\n|$)/gu);
  const first = lines.next().value?.[0] ?? '';
  if (!/^---(?:[ \t]+#.*)?[ \t]*(?:\r\n?|\n|$)$/u.test(first)) return bom;
  for (const line of lines) {
    if (/^(?:---|\.\.\.)(?:[ \t]+#.*)?[ \t]*(?:\r\n?|\n|$)$/u.test(line[0])) return bom + line.index + line[0].length;
  }
  return -1;
}

/** Only parser destinations and wiki syntax in parsed prose are links. No Markdown reserialization. */
export function noteLinks(text: string): NoteLink[] {
  if (!text.includes('[') && !text.includes('<') && !/https?:\/\//iu.test(text)) return [];
  const links: NoteLink[] = [];
  const header = bodyOffset(text);
  const offset = Math.max(0, header);
  const body = text.slice(offset);
  const events = postprocess(parse().document().write(preprocess()(body, undefined, true)));
  const prose = new Uint8Array(body.length);
  const label = new Uint8Array(body.length);
  const html = new Uint8Array(body.length);
  const destinations: Array<{ start: number; end: number; auto: boolean; id?: string }> = [];
  const labels: Array<{ id: string; inline: boolean }> = [];
  const used = new Set<string>();
  const seen = new Set<string>();
  let definition = '';
  let paragraph = { start: 0, end: 0 };
  let opaque = 0;
  for (const [action, token, context] of events) {
    const { type, start, end } = token;
    if (type === 'link' || type === 'image') {
      if (action === 'enter') labels.push({ id: '', inline: false });
      else {
        const label = labels.pop()!;
        if (!label.inline) used.add(label.id);
      }
    }
    // Even the info string of a fenced code block contains "data" tokens.
    if (type === 'label' || type === 'resource' || type === 'definition' || type === 'reference' ||
        type === 'codeFenced' || type === 'codeIndented' || type === 'codeText' || type === 'htmlFlow' || type === 'htmlText') {
      opaque += action === 'enter' ? 1 : -1;
    }
    if (action !== 'enter') continue;
    if (type === 'label') label.fill(1, start.offset, end.offset);
    if (type === 'codeText' || type === 'characterEscape') label.fill(0, start.offset, end.offset);
    if (type === 'definitionLabelString') definition = normalizeIdentifier(context.sliceSerialize(token));
    if (type === 'labelText' || type === 'referenceString') labels.at(-1)!.id = normalizeIdentifier(context.sliceSerialize(token));
    if (type === 'resource') labels.at(-1)!.inline = true;
    if (type === 'paragraph' || type === 'atxHeading' || type === 'setextHeading') {
      paragraph = { start: start.offset, end: end.offset };
    }
    if (type === 'resourceDestinationString' || type === 'definitionDestinationString' || type === 'autolinkProtocol') {
      destinations.push({ start: start.offset, end: end.offset, auto: type === 'autolinkProtocol',
        ...(type === 'definitionDestinationString' ? { id: definition } : {}) });
    } else if (type === 'htmlText' && /^<\/?[a-z]/iu.test(context.sliceSerialize(token))) {
      html.fill(1, paragraph.start, paragraph.end);
    } else if (!opaque && type === 'data') {
      prose.fill(1, start.offset, end.offset);
    }
  }

  function add(raw: string, start: number, wiki: boolean, unsafe?: string, auto = false) {
    // Decode the complete path with CommonMark's own escape/entity rules. A suffix belongs to
    // the link, but never to the edit. Refuse an encoded separator if its source boundary is unclear.
    if (header < 0) unsafe = 'an unterminated header';
    const decoded = auto ? raw : decodeString(raw);
    let path = decoded;
    let kind: NoteLink['kind'] = wiki ? 'wiki' : 'markdown';
    if (/^[a-z][a-z\d+.-]*:/iu.test(decoded) || decoded.startsWith('//')) {
      let url: URL;
      try { url = new URL(decoded, 'https://github.com'); } catch { return; }
      if (url.hostname !== 'github.com' || !url.pathname.toLowerCase().startsWith(githubPrefix.toLowerCase())) return;
      if (!raw.startsWith(vaultUrl)) unsafe = 'a noncanonical Vault URL';
      kind = 'github';
      path = url.pathname.slice(githubPrefix.length);
    }
    let target: string;
    try { target = decodeURIComponent(path.split(/[?#|]/u, 1)[0]!).split(/[?#|]/u, 1)[0]!.trim(); }
    catch {
      if (!path.includes('%')) return;
      target = path.split(/[?#|]/u, 1)[0]!.trim();
      unsafe = 'an invalid URL escape';
    }
    if (!target) return;
    const prefix = raw.split(/[?#|]/u, 1)[0]!.trimEnd();
    const written = kind === 'github' ? prefix.slice(vaultUrl.length) : prefix;
    // Obsidian may use the literal name where another reader decodes a URL or HTML entity.
    // Check both interpretations and never edit either one.
    if (wiki && kind === 'wiki' && written !== target) {
      unsafe ??= 'an encoded wiki link';
      if (written) links.push({ start, end: start + prefix.length, target: written, kind, unsafe });
    }
    try {
      if (decodeURIComponent(auto ? written : decodeString(written)).trim() !== target) unsafe = 'an encoded link separator';
    } catch { unsafe = 'an invalid URL escape'; }
    links.push({ start, end: start + prefix.length, target, kind, ...(unsafe ? { unsafe } : {}) });
  }
  for (const d of destinations) {
    // Only the first definition owns a reference. Unused and shadowed definitions stay byte-identical.
    if (d.id !== undefined) {
      if (!used.has(d.id) || seen.has(d.id)) continue;
      seen.add(d.id);
    }
    add(body.slice(d.start, d.end), offset + d.start, false, html[d.start] ? 'inline HTML' : undefined, d.auto);
  }

  // The vault's extra inline syntax, also used by ![[embeds]]. Require both opening brackets
  // to be literal prose tokens: an escaped bracket, code, HTML or a link label cannot open one.
  const wiki = /\[\[([^[\]\r\n]+)\]\]/gu;
  for (const match of body.matchAll(wiki)) {
    const i = match.index;
    if (!prose[i] && !label[i]) continue;
    const inner = match[1]!;
    const raw = inner.trimStart();
    const start = i + 2 + inner.length - raw.length;
    const unsafe = label[i] ? 'a Markdown label' : html[i] ? 'inline HTML' : !prose[i + 1] || !prose[i + match[0].length - 1] ||
      !prose[i + match[0].length - 2] || /[<>]|\\[|#?]/u.test(inner) ? 'mixed wiki markup' : undefined;
    add(raw.replace(/^<|>(?=[|#?]|$)/gu, ''), offset + start, true, unsafe);
  }
  // Bare URLs are not CommonMark destinations. A client might still make one clickable.
  for (const match of body.matchAll(/https?:\/\/github\.com\/[^\s<>"']+/giu)) {
    if (!prose[match.index] && !label[match.index]) continue;
    add(match[0].replace(/[.,;:!?)\]}]+$/u, ''), offset + match.index, false, 'a bare Vault URL', true);
  }
  // Brackets in an alias can introduce a second CommonMark link. Neither interpretation
  // is a safe edit to the alias or to its target.
  for (const match of body.matchAll(/\[\[([^[\]\r\n|]+)\|[^[\]\r\n]*\[/gu)) {
    if (prose[match.index]) add(match[1]!.trim(), offset + match.index + 2, true, 'a nested wiki alias');
  }
  // YAML properties can contain Obsidian links, including quoted strings. Never edit YAML.
  for (const match of text.slice(0, offset).matchAll(wiki)) {
    add(match[1]!.trim(), match.index + 2, true, 'a frontmatter property');
  }
  return links.sort((a, b) => a.start - b.start);
}
