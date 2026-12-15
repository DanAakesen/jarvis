/**
 * Websites Dan can name without writing their address (#2553). Each row is a canonical destination verified by hand:
 * the fast path opens only a listed canonical `url`, an explicit `http(s)://` / `www.` address, a bare domain, or a
 * dot-separated spoken domain literally composed from the owner's turn text and validated structurally — never a
 * model-, page- or guess-supplied URL. To support another site, add one row after checking its public landing
 * page; Decision handles all languages and phrasings without hardcoded utterance patterns.
 */
export interface TrustedWebDestination {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly hosts: readonly string[];
}

export const trustedWebDestinations: readonly TrustedWebDestination[] = [
  { id: 'youtube', name: 'YouTube', url: 'https://www.youtube.com/', hosts: ['youtube.com', 'www.youtube.com'] },
  // Orca, the agent development environment, as Dan named it.
  { id: 'orca', name: 'Orca', url: 'https://orca.dev/', hosts: ['orca.dev', 'www.orca.dev'] },
];

export interface WebDestination {
  /** Stable identifier for the Decision choice (e.g. 'youtube', 'orca', 'url', 'url_2'). */
  readonly id: string;
  /** What Dan calls it, for the reply: the site name, or the host of an address he wrote or spoke. */
  readonly name: string;
  readonly url: string;
  /** Opens in a fresh internal browser tab rather than the current/shared tab. */
  readonly newTab?: true;
}

const maxExplicitUrlLength = 2_000;
const maxExplicitUrls = 4;
const maxSpelledLabelLength = 12;
const maxSpokenDomainLabels = 4;
/** Pure structural URL token scanner (explicit scheme or leading `www.`): zero language or verb matching. */
const explicitUrlTokenPattern = /(?:^|[\s([{"'“‘<])((?:https?:\/\/|www\.)[^\s<>"'”’`]+)/giu;
/** Pure structural bare domain token scanner (`label.tld` + optional `/path`): rejects emails, paths, and numbers. */
const bareDomainTokenPattern =
  /(?:^|[\s([{"'“‘<])((?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+(?:[\p{L}]{2,24}|xn--[a-z0-9]{2,59})(?::\d{1,5})?(?:\/[^\s<>"'”’`]*)?)(?=$|[\s.,;:!?)\]}"'”’>])/giu;
const ipv4HostPattern = /^\d{1,3}(?:\.\d{1,3}){3}$/u;
const validDnsLabelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const validTldPattern = /^(?:[a-z]{2,24}|xn--[a-z0-9]{2,59})$/u;
const reservedNonPublicTlds = new Set([
  'arpa', 'home', 'internal', 'invalid', 'lan', 'local', 'localdomain', 'localhost', 'test',
]);
/** Non-TLD file-format suffixes excluded from bare/spoken domain extraction (explicit `http(s)://` / `www.` unaffected). */
const nonWebFileExtensions = new Set([
  '7z', 'avi', 'bak', 'bat', 'c', 'cjs', 'cpp', 'cs', 'css', 'csv', 'deb', 'dll', 'dmg', 'doc', 'docx',
  'env', 'exe', 'gif', 'go', 'gz', 'h', 'htm', 'html', 'ico', 'ini', 'java', 'jpeg', 'jpg', 'js', 'json',
  'jsx', 'kt', 'lock', 'log', 'md', 'mjs', 'mp3', 'mp4', 'msi', 'pdf', 'pkg', 'png', 'ppt', 'pptx', 'ps1',
  'py', 'rar', 'rb', 'rpm', 'rs', 'scss', 'sh', 'sql', 'svelte', 'svg', 'swift', 'tar', 'tmp', 'toml',
  'ts', 'tsx', 'txt', 'vue', 'wav', 'webp', 'xls', 'xlsx', 'xml', 'yaml', 'yml',
]);

function hasControlCharacter(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127;
  });
}

function isValidPublicWebHostname(hostname: string, allowFileExtensions: boolean): boolean {
  const host = hostname.toLowerCase();
  if (!host || host.length > 253 || !host.includes('.') || host.startsWith('.') || host.endsWith('.')) return false;
  if (host.includes(':') || host.includes('[') || host.includes(']') || ipv4HostPattern.test(host)) return false;
  const labels = host.split('.');
  if (labels.length < 2 || !labels.every((label) => validDnsLabelPattern.test(label))) return false;
  const tld = labels.at(-1)!;
  if (!validTldPattern.test(tld) || reservedNonPublicTlds.has(tld)) return false;
  if (!allowFileExtensions && nonWebFileExtensions.has(tld)) return false;
  return true;
}

function parseValidatedWebUrl(rawToken: string, explicit: boolean): string | undefined {
  const cleaned = rawToken.replace(/[.,;:!?)\]}"'”’>]+$/u, '');
  if (!cleaned || cleaned.length > maxExplicitUrlLength || hasControlCharacter(cleaned)) return undefined;
  if (!explicit && (cleaned.includes('@') || cleaned.includes('://'))) return undefined;
  const candidate = /^https?:\/\//iu.test(cleaned) ? cleaned : `https://${cleaned}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (parsed.username || parsed.password) return undefined;
    if (!isValidPublicWebHostname(parsed.hostname, explicit)) return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

function stripTokenWrapper(token: string): string {
  return token.replace(/^[([{"'“‘<]+/u, '').replace(/[,;:!?)\]}"'”’>]+$/u, '');
}

function isDotSeparatorToken(token: string): boolean {
  const cleaned = stripTokenWrapper(token).replace(/\.+$/u, '').toLowerCase();
  return cleaned === 'dot' || cleaned === 'punktum';
}

function singleSpelledChar(token: string, alphaOnly: boolean): string | undefined {
  const cleaned = stripTokenWrapper(token);
  const match = alphaOnly ? /^([a-z])\.?$/iu.exec(cleaned) : /^([a-z0-9])\.?$/iu.exec(cleaned);
  return match?.[1]?.toLowerCase();
}

function dnsWordLabel(token: string): string | undefined {
  const cleaned = stripTokenWrapper(token).replace(/\.+$/u, '').toLowerCase();
  if (!cleaned || cleaned.includes('.') || cleaned.includes('@') || cleaned.includes('/')) return undefined;
  return validDnsLabelPattern.test(cleaned) ? cleaned : undefined;
}

/**
 * Pure structural extraction of dot-separated spoken domains (for example "D R dot D K" -> `dr.dk`,
 * "example dot org" -> `example.org`, "B B C dot co dot U K" -> `bbc.co.uk`) composed strictly from adjacent
 * tokens in the owner's actual text. Performs zero verb/phrase matching and validates the resulting hostname.
 */
function extractSpokenWebDomains(text: string): readonly string[] {
  const tokens = text.split(/\s+/u).filter(Boolean);
  if (tokens.length < 3) return [];
  const results: string[] = [];
  let index = 1;
  while (index < tokens.length - 1 && results.length < maxExplicitUrls) {
    if (!isDotSeparatorToken(tokens[index]!)) {
      index += 1;
      continue;
    }
    // Read left label immediately before the first dot separator: either a contiguous run of single spelled
    // ASCII characters (e.g. "D R") or a single DNS-label token (e.g. "example").
    let leftLabel: string | undefined;
    const prevSingle = singleSpelledChar(tokens[index - 1]!, false);
    if (prevSingle !== undefined) {
      const chars: string[] = [];
      let cursor = index - 1;
      while (cursor >= 0 && chars.length < maxSpelledLabelLength) {
        const ch = singleSpelledChar(tokens[cursor]!, false);
        if (ch === undefined) break;
        chars.unshift(ch);
        cursor -= 1;
      }
      leftLabel = chars.join('');
    } else {
      leftLabel = dnsWordLabel(tokens[index - 1]!);
    }
    if (!leftLabel || !validDnsLabelPattern.test(leftLabel)) {
      index += 1;
      continue;
    }
    const labels: string[] = [leftLabel];
    let cursor = index;
    while (cursor < tokens.length - 1 && isDotSeparatorToken(tokens[cursor]!) && labels.length < maxSpokenDomainLabels) {
      const nextIndex = cursor + 1;
      const nextToken = tokens[nextIndex]!;
      const nextSingle = singleSpelledChar(nextToken, false);
      let label: string | undefined;
      if (nextSingle !== undefined) {
        const chars: string[] = [];
        let end = nextIndex;
        while (end < tokens.length && chars.length < maxSpelledLabelLength && !isDotSeparatorToken(tokens[end]!)) {
          const ch = singleSpelledChar(tokens[end]!, false);
          if (ch === undefined) break;
          chars.push(ch);
          end += 1;
        }
        label = chars.join('');
        cursor = end;
      } else {
        label = dnsWordLabel(nextToken);
        cursor = nextIndex + 1;
      }
      if (!label || !validDnsLabelPattern.test(label)) break;
      labels.push(label);
    }
    if (labels.length >= 2) {
      const candidate = labels.join('.');
      const href = parseValidatedWebUrl(candidate, false);
      if (href) results.push(href);
    }
    index = Math.max(index + 1, cursor);
  }
  return results;
}

/**
 * Extracts verified web URLs and domains literally present in `text` using pure structural URL/domain rules
 * (explicit `http(s)://` or `www.` URLs, bare domains such as `dr.dk`, and dot-separated spoken domains such as
 * `D R dot D K`). Performs zero language or verb matching and rejects credentials, control characters, private/IP
 * hosts, emails, non-web file extensions, and malformed hosts.
 */
export function extractExplicitWebUrls(text: string | undefined): readonly WebDestination[] {
  if (!text || text.length > 20_000) return [];
  const canonicalHosts = new Set<string>(trustedWebDestinations.flatMap(({ hosts }) => hosts));
  const seen = new Set<string>(trustedWebDestinations.map(({ url }) => url));
  const seenRootHosts = new Set<string>(canonicalHosts);
  const results: WebDestination[] = [];
  const pushHref = (href: string | undefined) => {
    if (!href || results.length >= maxExplicitUrls || seen.has(href)) return;
    const parsed = new URL(href);
    const host = parsed.hostname.toLowerCase();
    const isRoot = (parsed.pathname === '/' || parsed.pathname === '') && !parsed.search && !parsed.hash;
    if (isRoot && seenRootHosts.has(host)) return;
    seen.add(href);
    if (isRoot) {
      seenRootHosts.add(host);
      seenRootHosts.add(host.startsWith('www.') ? host.slice(4) : `www.${host}`);
    }
    const known = trustedWebDestinations.find(({ hosts }) => hosts.includes(host));
    results.push({
      id: results.length === 0 ? 'url' : `url_${results.length + 1}`,
      name: known?.name ?? host.replace(/^www\./u, ''),
      url: href,
    });
  };
  for (const match of text.matchAll(explicitUrlTokenPattern)) {
    if (results.length >= maxExplicitUrls) break;
    pushHref(parseValidatedWebUrl(match[1]!, true));
  }
  for (const match of text.matchAll(bareDomainTokenPattern)) {
    if (results.length >= maxExplicitUrls) break;
    pushHref(parseValidatedWebUrl(match[1]!, false));
  }
  for (const href of extractSpokenWebDomains(text)) {
    if (results.length >= maxExplicitUrls) break;
    pushHref(href);
  }
  return results;
}

/**
 * All verified web destinations offered to Decision on an eligible Windows turn: every canonical trusted site plus
 * any structurally valid URL, bare domain, or spoken dot-separated domain composed from `text`. No language matching
 * is performed here; Decision chooses whether the turn asks to open one (current tab or new tab), refuse an
 * ambiguous/unsupported request, or leave non-commands to PI.
 */
export function listWindowsWebDestinations(text: string | undefined): readonly WebDestination[] {
  const canonical: WebDestination[] = trustedWebDestinations.map(({ id, name, url }) => ({ id, name, url }));
  return [...canonical, ...extractExplicitWebUrls(text)];
}
