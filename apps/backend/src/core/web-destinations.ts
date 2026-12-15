/**
 * Websites Dan can name without writing their address (#2553). Each row is a canonical destination verified by hand:
 * the fast path opens only a listed canonical `url`, an explicit `http(s)://` / `www.` address, a bare domain, or a
 * spoken domain reconstructed from exact owner-text token span and separator choices selected inside the single
 * Decision pass and validated structurally — never a model-invented, page-supplied, or dictionary-guessed URL.
 * To support another site, add one row after checking its public landing page; Decision handles all languages and
 * phrasings without hardcoded utterance or separator words.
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
  /** Stable identifier for the Decision choice (e.g. 'youtube', 'orca', 'url', 'url_2', 'spoken'). */
  readonly id: string;
  /** What Dan calls it, for the reply: the site name, or the host of an address he wrote or spoke. */
  readonly name: string;
  readonly url: string;
  /** Opens in a fresh internal browser tab rather than the current/shared tab. */
  readonly newTab?: true;
}

export interface SpokenDomainSeparatorChoice {
  readonly id: string;
  readonly value: string;
  readonly display: string;
}

export interface SpokenDomainTokenPlan {
  /** Exact structural tokens sliced from the owner's turn text (`3 <= length <= maxSpokenDomainTokens`). */
  readonly tokens: readonly string[];
  /** Deduplicated candidate separator tokens appearing at interior positions `1 .. tokens.length - 2`. */
  readonly separators: readonly SpokenDomainSeparatorChoice[];
}

export interface SpokenDomainSelection {
  readonly startIndex: number;
  readonly endIndex: number;
  readonly separator: string;
}

const maxExplicitUrlLength = 2_000;
const maxExplicitUrls = 4;
export const maxSpokenDomainTokens = 32;
export const maxSpelledLabelLength = 12;
export const maxSpokenDomainLabels = 4;

/** Pure structural URL token scanner (explicit scheme or leading `www.`): zero language or verb matching. */
const explicitUrlTokenPattern = /(?:^|[\s([{"'“‘«<])((?:https?:\/\/|www\.)[^\s<>"'”’»`]+)/giu;
/**
 * Pure structural bare domain token scanner (`label.tld` + optional `:port` + optional `/path?query#fragment`).
 * Requires a real token boundary after the domain so malformed continuations like `example.com.123`,
 * `example.com.a`, `example.com..`, or `example.com:abc` are rejected rather than silently clipped.
 */
const bareDomainTokenPattern =
  /(?:^|[\s([{"'“‘«<])((?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+(?:[\p{L}]{2,24}|xn--[a-z0-9]{2,59})(?::\d{1,5})?(?:\/[^\s<>"'”’»`]*)?)(?=$|[\s,;!?)\]}"'”’»>]|(?:[.:](?=$|[\s)\]}"'”’»>])))/giu;
/** Splits non-space-delimited scripts (CJK/Kana/Hangul/Thai) from adjacent DNS runs without splitting accented words. */
const nonSpaceDelimitedScriptPattern =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;
const scriptBoundarySplitPattern =
  /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]+)/gu;
const ipv4HostPattern = /^\d{1,3}(?:\.\d{1,3}){3}$/u;
const validDnsLabelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const validUnicodeDnsLabelPattern = /^[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?$/u;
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

function stripTrailingSentencePunctuation(rawToken: string): string {
  // Strip outer closing/clause punctuation, and at most one trailing sentence period (never collapsing `..`).
  let cleaned = rawToken.replace(/[,;:!?)\]}"'”’»>]+$/u, '');
  if (cleaned.endsWith('.') && !cleaned.endsWith('..')) {
    cleaned = cleaned.slice(0, -1).replace(/[,;:!?)\]}"'”’»>]+$/u, '');
  }
  return cleaned;
}

function parseValidatedWebUrl(rawToken: string, explicit: boolean): string | undefined {
  const cleaned = stripTrailingSentencePunctuation(rawToken);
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

function stripTokenWrapper(token: string, allowSingleTrailingPeriod: boolean): string {
  let cleaned = token.replace(/^[([{"'“‘«<]+/u, '').replace(/[,;:!?)\]}"'”’»>]+$/u, '');
  if (allowSingleTrailingPeriod && cleaned.endsWith('.') && !cleaned.endsWith('..')) {
    cleaned = cleaned.slice(0, -1).replace(/[,;:!?)\]}"'”’»>]+$/u, '');
  }
  return cleaned;
}

function normalizeSeparatorToken(token: string): string {
  const cleaned = stripTokenWrapper(token, false);
  if (cleaned === '.') return '.';
  return cleaned.replace(/\.+$/u, '').toLowerCase();
}

function singleSpelledChar(token: string): { readonly char: string; readonly caseKind: 'upper' | 'lower' | 'digit'; readonly hadTrailingDot: boolean } | undefined {
  const outerCleaned = token.replace(/^[([{"'“‘«<]+/u, '').replace(/[,;:!?)\]}"'”’»>]+$/u, '');
  if (outerCleaned.endsWith('..')) return undefined;
  const hadTrailingDot = outerCleaned.endsWith('.');
  const cleaned = hadTrailingDot
    ? outerCleaned.slice(0, -1).replace(/[,;:!?)\]}"'”’»>]+$/u, '')
    : outerCleaned;
  const match = /^([a-z0-9])$/iu.exec(cleaned);
  if (!match) return undefined;
  const rawChar = match[1]!;
  const caseKind = rawChar >= 'A' && rawChar <= 'Z'
    ? 'upper'
    : rawChar >= 'a' && rawChar <= 'z'
      ? 'lower'
      : 'digit';
  return { char: rawChar.toLowerCase(), caseKind, hadTrailingDot };
}

function tokenizeSpokenDomainText(text: string): readonly string[] {
  const tokens: string[] = [];
  for (const chunk of text.trim().split(/\s+/u)) {
    if (!chunk) continue;
    // Keep explicit URLs and space-delimited scripts (including accented Latin/Cyrillic/etc.) intact while
    // separating non-space-delimited scripts (CJK/Kana/Hangul/Thai) from adjacent DNS runs.
    if (/^(?:https?:\/\/|www\.)/iu.test(chunk) || !nonSpaceDelimitedScriptPattern.test(chunk)) {
      tokens.push(chunk);
      continue;
    }
    const parts = chunk.split(scriptBoundarySplitPattern).filter(Boolean);
    if (parts.length <= 1) {
      tokens.push(chunk);
    } else {
      for (const part of parts) tokens.push(part);
    }
  }
  return tokens;
}

/**
 * Builds bounded, language-independent token and separator choices directly from the owner's text for the single
 * Decision pass. Performs zero spoken-word or language matching and never silently clips messages exceeding
 * `maxSpokenDomainTokens`.
 */
export function buildSpokenDomainTokenPlan(text: string | undefined): SpokenDomainTokenPlan | null {
  if (!text || text.length > 20_000) return null;
  const tokens = tokenizeSpokenDomainText(text);
  if (tokens.length < 3 || tokens.length > maxSpokenDomainTokens) return null;
  const seen = new Set<string>();
  const separators: SpokenDomainSeparatorChoice[] = [];
  for (let index = 1; index < tokens.length - 1; index += 1) {
    const raw = tokens[index]!;
    const value = normalizeSeparatorToken(raw);
    if (!value || hasControlCharacter(value) || seen.has(value)) continue;
    seen.add(value);
    const display = stripTokenWrapper(raw, false) || value;
    separators.push({ id: `sep_${separators.length}`, value, display });
  }
  if (separators.length === 0) return null;
  return { tokens, separators };
}

/**
 * Reconstructs and structurally validates a spoken domain strictly from the owner's exact token span and separator
 * chosen inside the single Decision pass. Rejects (never silently clips) when exceeding `maxSpokenDomainLabels`,
 * `maxSpelledLabelLength`, or on malformed continuations, adjacent clipped separator chains, or invalid/non-public DNS.
 */
export function resolveSpokenWebDestination(
  plan: SpokenDomainTokenPlan,
  selection: SpokenDomainSelection,
): WebDestination | null {
  const { startIndex, endIndex, separator } = selection;
  const normalizedSep = normalizeSeparatorToken(separator);
  if (!normalizedSep) return null;
  if (!Number.isInteger(startIndex) || !Number.isInteger(endIndex)) return null;
  if (startIndex < 0 || endIndex >= plan.tokens.length || endIndex - startIndex < 2) return null;

  // Reject clipped prefixes/suffixes or dangling separators (including spaced literal `.`) immediately outside the span.
  if (startIndex > 0) {
    const prevSep = normalizeSeparatorToken(plan.tokens[startIndex - 1]!);
    if (prevSep === normalizedSep || prevSep === '.') return null;
  }
  if (endIndex + 1 < plan.tokens.length) {
    const nextSep = normalizeSeparatorToken(plan.tokens[endIndex + 1]!);
    if (nextSep === normalizedSep || nextSep === '.') return null;
  }

  const slice = plan.tokens.slice(startIndex, endIndex + 1);
  const segments: string[][] = [[]];
  let separatorMatches = 0;
  for (const token of slice) {
    if (normalizeSeparatorToken(token) === normalizedSep) {
      separatorMatches += 1;
      segments.push([]);
    } else {
      segments.at(-1)!.push(token);
    }
  }
  if (separatorMatches === 0 || segments.length < 2) return null;

  const labels: string[] = [];
  for (let segIndex = 0; segIndex < segments.length; segIndex += 1) {
    const segment = segments[segIndex]!;
    if (segment.length === 0) return null;

    if (segment.length === 1) {
      const isLastSegment = segIndex === segments.length - 1;
      const raw = segment[0]!;
      if (raw.includes('@') || raw.includes('/') || raw.includes(':') || raw.includes('..')) return null;
      const cleaned = stripTokenWrapper(raw, isLastSegment);
      if (!cleaned || cleaned.startsWith('.') || cleaned.endsWith('.')) return null;
      const literalParts = cleaned.split('.');
      for (const part of literalParts) {
        if (!part || !validUnicodeDnsLabelPattern.test(part)) return null;
        labels.push(part.toLowerCase());
      }
      continue;
    }

    // Multi-token segment is valid ONLY as a contiguous spelled-character run within `maxSpelledLabelLength`,
    // with uniform letter case (rejects sweeping an adjacent lowercase word like `a`/`i` into uppercase `D R`/`D K`)
    // and consistent interior period punctuation (rejects fusing across a sentence period like `a. d r`).
    if (segment.length > maxSpelledLabelLength) return null;
    const chars: string[] = [];
    let hasUpper = false;
    let hasLower = false;
    let interiorDots = 0;
    const interiorCount = segment.length - 1;
    for (let tokenIndex = 0; tokenIndex < segment.length; tokenIndex += 1) {
      const spelled = singleSpelledChar(segment[tokenIndex]!);
      if (!spelled) return null;
      if (spelled.caseKind === 'upper') hasUpper = true;
      else if (spelled.caseKind === 'lower') hasLower = true;
      if (tokenIndex < interiorCount && spelled.hadTrailingDot) interiorDots += 1;
      chars.push(spelled.char);
    }
    if (hasUpper && hasLower) return null;
    if (interiorDots > 0 && interiorDots !== interiorCount) return null;
    // Reject if a max-length spelled run continues immediately outside the span (clipped letter run).
    if (chars.length === maxSpelledLabelLength) {
      if (segIndex === 0 && startIndex > 0 && singleSpelledChar(plan.tokens[startIndex - 1]!) !== undefined) {
        return null;
      }
      if (segIndex === segments.length - 1 && endIndex + 1 < plan.tokens.length &&
          singleSpelledChar(plan.tokens[endIndex + 1]!) !== undefined) {
        return null;
      }
    }
    labels.push(chars.join(''));
  }

  if (labels.length < 2 || labels.length > maxSpokenDomainLabels) return null;
  const href = parseValidatedWebUrl(labels.join('.'), false);
  if (!href) return null;

  const parsed = new URL(href);
  const host = parsed.hostname.toLowerCase();
  const known = trustedWebDestinations.find(({ hosts }) => hosts.includes(host));
  return {
    id: 'spoken',
    name: known?.name ?? host.replace(/^www\./u, ''),
    url: known?.url ?? href,
  };
}

/**
 * Extracts verified literal web URLs and bare domains literally present in `text` using pure structural URL/DNS
 * rules (explicit `http(s)://` or `www.` URLs with full path/query/fragment, and bare domains such as `dr.dk`).
 * Performs zero language, verb, or spoken-separator dictionary matching and rejects credentials, control characters,
 * private/IP hosts, emails, non-web file extensions, and malformed continuations.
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
  return results;
}

/**
 * All verified static/literal web destinations offered to Decision on an eligible Windows turn: every canonical
 * trusted site plus any structurally valid explicit URL or bare domain in `text`. Spoken domains are resolved
 * inside the single Decision pass via `buildSpokenDomainTokenPlan` and `resolveSpokenWebDestination` with zero
 * hardcoded separator words.
 */
export function listWindowsWebDestinations(text: string | undefined): readonly WebDestination[] {
  const canonical: WebDestination[] = trustedWebDestinations.map(({ id, name, url }) => ({ id, name, url }));
  return [...canonical, ...extractExplicitWebUrls(text)];
}
