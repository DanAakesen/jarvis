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

/**
 * Pure structural URL token scanner (explicit scheme or leading `www.`): zero language or verb matching.
 * Supports clear leading/trailing non-space-delimited script boundaries (e.g. `開いてhttps://example.org`,
 * `https://example.orgを開いて`, `https://dr.dkを開いて`) while preserving legitimate Unicode hosts (including
 * IDN labels/TLDs) and Unicode `/path`, `?query`, and `#fragment` components, and still claiming malformed
 * explicit URL spans (`user:pass@host`, `host..`, `host.123`) so bare-domain extraction cannot leak fragments.
 */
const explicitUrlTokenPattern =
  /(?:^|[\s([{"'“‘«<「『【（《〈\u3000]|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}])((?:https?:\/\/(?:[^\s<>"'”’»`」』】）》〉。、！？\u3000/?#:@]+\.)+(?:[a-z]{2,24}|xn--[a-z0-9]{2,59})(?::\d{1,5})?(?:(?:\/[^\s<>"'”’»`」』】）》〉。、！？\u3000]*|\?[^\s<>"'”’»`」』】）》〉。、！？\u3000]+|#[^\s<>"'”’»`」』】）》〉。、！？\u3000]+)|(?=$|[\s,;!?)\]}"'”’»>」』】）》〉。、！？：；\u3000]|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]|[.:](?=$|[\s)\]}"'”’»>」』】）》〉。、！？：；\u3000])))|https?:\/\/[^\s<>"'”’»`」』】）》〉。、！？\u3000]+|www\.[^\s<>"'”’»`」』】）》〉。、！？\u3000\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}/?#]+(?:\/[^\s<>"'”’»`」』】）》〉。、！？\u3000]*|\?[^\s<>"'”’»`」』】）》〉。、！？\u3000]+|#[^\s<>"'”’»`」』】）》〉。、！？\u3000]+)?))/giu;
/**
 * Pure structural bare domain token scanner (`label.tld` + optional `:port` + optional `/path`, `?query`, or
 * `#fragment`). Stops cleanly at non-space-delimited script boundaries and CJK punctuation (e.g. `dr.dkを開いて`,
 * `「example.org」`), and requires a real token boundary so malformed continuations like `example.com.123`,
 * `example.com.a`, `example.com..`, or `example.com:abc` are rejected rather than silently clipped.
 */
const bareDomainTokenPattern =
  /(?:^|[\s([{"'“‘«<「『【（《〈\u3000]|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}])((?:(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}])[\p{L}\p{N}])(?:(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}])[\p{L}\p{N}-]){0,61}(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}])[\p{L}\p{N}]))?\.)+(?:[a-z]{2,24}|xn--[a-z0-9]{2,59})(?::\d{1,5})?(?:\/[^\s<>"'”’»`」』】）》〉。、！？\u3000]*|\?[^\s<>"'”’»`」』】）》〉。、！？\u3000]+|#[^\s<>"'”’»`」』】）》〉。、！？\u3000]+)?)(?=$|[\s,;!?)\]}"'”’»>」』】）》〉。、！？：；\u3000]|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]|(?:[.:](?=$|[\s)\]}"'”’»>」』】）》〉。、！？：；\u3000])))/giu;
/** Splits non-space-delimited scripts (CJK/Kana/Hangul/Thai) from adjacent DNS runs without splitting accented words. */
const nonSpaceDelimitedScriptPattern =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;
const startsWithNonSpaceScriptPattern =
  /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;
const endsWithNonSpaceScriptPattern =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]$/u;
const pureNonSpaceScriptPattern =
  /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]+$/u;
const scriptBoundarySplitPattern =
  /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]+)/gu;
const leadingWrapperPattern = /^[([{"'“‘«<「『【（《〈]+/u;
const trailingWrapperPattern = /[,;:!?)\]}"'”’»>」』】）》〉。、！？：；]+$/u;
const validBareAttachedSuffixPattern =
  /^(?:[)\]}"'”’»>」』】）》〉]*(?:[,;:!?。、！？：；]+|\.(?!\.))?[)\]}"'”’»>」』】）》〉]*)(?:$|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}])/u;
const ipv4HostPattern = /^\d{1,3}(?:\.\d{1,3}){3}$/u;
const validDnsLabelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const validUnicodeDnsLabelPattern = /^[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?$/u;
const validTldPattern = /^(?:[a-z]{2,24}|xn--[a-z0-9]{2,59})$/u;
const reservedNonPublicTlds = new Set([
  'arpa', 'example', 'home', 'internal', 'invalid', 'lan', 'local', 'localdomain', 'localhost', 'test',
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
  let cleaned = rawToken.replace(trailingWrapperPattern, '');
  if (cleaned.endsWith('.') && !cleaned.endsWith('..')) {
    cleaned = cleaned.slice(0, -1).replace(trailingWrapperPattern, '');
  }
  return cleaned;
}

function parseValidatedWebUrl(rawToken: string, explicit: boolean): string | undefined {
  const cleaned = stripTrailingSentencePunctuation(rawToken);
  if (!cleaned || cleaned.length > maxExplicitUrlLength || hasControlCharacter(cleaned)) return undefined;
  if (!explicit && (cleaned.includes('@') || cleaned.includes('://'))) return undefined;
  const hasScheme = /^https?:\/\//iu.test(cleaned);
  const candidate = hasScheme ? cleaned : `https://${cleaned}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (parsed.username || parsed.password) return undefined;
    // Reject incomplete 2-label `www.<label>` fragments such as `www.dr`, `https://www.dr`, or `www.bbc`.
    const labels = parsed.hostname.toLowerCase().split('.');
    if (labels[0] === 'www' && labels.length < 3) return undefined;
    if (!isValidPublicWebHostname(parsed.hostname, explicit)) return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

function stripTokenWrapper(token: string, allowSingleTrailingPeriod: boolean): string {
  let cleaned = token.replace(leadingWrapperPattern, '').replace(trailingWrapperPattern, '');
  if (allowSingleTrailingPeriod && cleaned.endsWith('.') && !cleaned.endsWith('..')) {
    cleaned = cleaned.slice(0, -1).replace(trailingWrapperPattern, '');
  }
  return cleaned;
}

function normalizeSeparatorToken(token: string): string {
  const cleaned = stripTokenWrapper(token, false);
  if (!cleaned) return '';
  if (cleaned === '.') return '.';
  // Reject malformed dot-suffixed or multi-dot tokens such as `dot..`, `dot.`, or `..`.
  if (cleaned.includes('.')) return '';
  return cleaned.toLowerCase();
}

function singleSpelledChar(
  token: string,
): { readonly char: string; readonly caseKind: 'upper' | 'lower' | 'digit'; readonly hadTrailingDot: boolean } | undefined {
  const outerCleaned = token.replace(leadingWrapperPattern, '').replace(trailingWrapperPattern, '');
  if (!outerCleaned || outerCleaned.includes('..')) return undefined;
  let cleaned = outerCleaned;
  let hadTrailingDot = false;
  if (cleaned.endsWith('.')) {
    hadTrailingDot = true;
    cleaned = cleaned.slice(0, -1).replace(trailingWrapperPattern, '');
  }
  if (cleaned.includes('.')) return undefined;
  const match = /^([\p{L}0-9])$/u.exec(cleaned);
  if (!match) return undefined;
  const rawChar = match[1]!;
  if (nonSpaceDelimitedScriptPattern.test(rawChar)) return undefined;
  const lower = rawChar.toLowerCase();
  const upper = rawChar.toUpperCase();
  const caseKind = rawChar !== lower && rawChar === upper
    ? 'upper'
    : rawChar !== upper && rawChar === lower
      ? 'lower'
      : 'digit';
  return { char: lower, caseKind, hadTrailingDot };
}

function hasDisallowedSegmentContinuation(
  raw: string,
  isFinalToken: boolean,
  nextToken: string | undefined,
): boolean {
  if (raw.includes('@') || raw.includes('/') || raw.includes('#') || raw.includes('..')) {
    return true;
  }
  // Interior segments and interior spelled-label tokens cannot carry `?` or `:`. Only the final token of the
  // final segment may end with ordinary sentence/clause punctuation (`com?`, `D K?`, `org: now`) while attached
  // or split port/query continuations (`com?lang=da`, `com:8080`, `D K: 8080`, `D K? lang=da`) remain rejected.
  if (!isFinalToken && (raw.includes('?') || raw.includes(':'))) {
    return true;
  }
  if (isFinalToken && nextToken !== undefined) {
    const nextRaw = nextToken.replace(leadingWrapperPattern, '');
    const withoutQuotes = raw.replace(/[)\]}"'”’»>」』】）》〉]+$/u, '');
    if (withoutQuotes.endsWith(':') && /^\d{1,5}(?:[/?#,.;!?)}\]"'”’»>」』】）》〉。、！？：；]|$)/u.test(nextRaw)) {
      return true;
    }
    if (withoutQuotes.endsWith('?') && nextRaw.includes('=')) {
      return true;
    }
  }
  return false;
}

function trailingChunkRemainder(after: string): string {
  const raw = after.match(/^[^\s\u3000<>"'”’»`」』】）》〉。、！？：；)\]}]+/u)?.[0] ?? '';
  const nextScheme = raw.search(/https?:\/\//iu);
  return nextScheme >= 0 ? raw.slice(0, nextScheme) : raw;
}

function isMixedScriptTrailingContinuation(restOfChunk: string): boolean {
  if (!restOfChunk || !startsWithNonSpaceScriptPattern.test(restOfChunk)) return false;
  const core = stripTrailingSentencePunctuation(restOfChunk);
  return !core || !pureNonSpaceScriptPattern.test(core);
}

function isMixedScriptLeadingPrefix(before: string): boolean {
  const lead = before.match(/[^\s\u3000<>"'“‘«「『【（《〈([{]+$/u)?.[0] ?? '';
  if (!lead || !endsWithNonSpaceScriptPattern.test(lead)) return false;
  const core = lead.replace(leadingWrapperPattern, '');
  return !core || !pureNonSpaceScriptPattern.test(core);
}

function isPlainDnsLabelRun(token: string, allowTrailingSentencePunct: boolean): boolean {
  const stripped = allowTrailingSentencePunct
    ? stripTokenWrapper(token, true)
    : token.replace(leadingWrapperPattern, '');
  if (!stripped || stripped.startsWith('.') || stripped.endsWith('.') || stripped.includes('..')) return false;
  return stripped.split('.').every((part) => part.length > 0 && validUnicodeDnsLabelPattern.test(part));
}

/**
 * Detects malformed dot-suffixed spoken separators adjacent to a bare domain (`news dot. bbc.co.uk`,
 * `news punkt. bbc.co.uk`, `news ドット. bbc.co.uk`, `dr.dk dot. com`) without hardcoded words or languages.
 * Structurally indistinguishable boundary: a multi-word sentence ending in an all-lowercase word + `.` directly
 * before a bare domain (`Open it. dr.dk`, `hey jarvis. dr.dk`) shares this exact token shape and fails closed;
 * capitalized sentences (`Hey Jarvis. dr.dk`), single-word sentences (`Done. dr.dk`), attached trailing sentence
 * punctuation (`Open dr.dk.`, `Open "dr.dk".`, `Open dr.dk. Please.`), and explicit `https://`/`www.` URLs stay usable.
 */
function isLikelyMalformedDotSeparatorToken(
  tokenCore: string,
  adjacentLabelToken: string,
  allowTrailingSentencePunctOnAdjacent: boolean,
): boolean {
  if (!tokenCore.endsWith('.') || tokenCore.endsWith('..')) return false;
  const word = tokenCore.slice(0, -1).replace(leadingWrapperPattern, '');
  if (!word || word.includes('.')) return false;
  const isLowercaseOrScriptSep =
    (word === word.toLowerCase() && validUnicodeDnsLabelPattern.test(word)) ||
    pureNonSpaceScriptPattern.test(word);
  return isLowercaseOrScriptSep && isPlainDnsLabelRun(adjacentLabelToken, allowTrailingSentencePunctOnAdjacent);
}

function tokenizeSpokenDomainText(text: string): readonly string[] {
  const tokens: string[] = [];
  for (const chunk of text.trim().split(/\s+/u)) {
    if (!chunk) continue;
    // Keep explicit scheme URLs, `www.` URLs carrying a path/query/fragment, and space-delimited scripts
    // intact while separating non-space-delimited scripts (CJK/Kana/Hangul/Thai) from adjacent DNS runs
    // (including mixed `www.` hosts like `www.drドットdkを開いて`).
    if (/^https?:\/\//iu.test(chunk) || (/^www\./iu.test(chunk) && /[/?#]/u.test(chunk)) ||
        !nonSpaceDelimitedScriptPattern.test(chunk)) {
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

  // Reject clipped prefixes/suffixes, dangling/mixed separators (including spaced literal `.` or `..`),
  // or spaced URL path/query/fragment/port continuations (`/docs`, `?lang=da`, `#sec`, `:8080`) outside the span.
  if (startIndex > 0) {
    const prevRaw = stripTokenWrapper(plan.tokens[startIndex - 1]!, false);
    const prevSep = normalizeSeparatorToken(plan.tokens[startIndex - 1]!);
    const prevDottedInitial = singleSpelledChar(plan.tokens[startIndex - 1]!)?.hadTrailingDot === true;
    if (prevSep === normalizedSep || prevSep === '.' || prevRaw === '.' || prevRaw.includes('..') || prevDottedInitial) {
      return null;
    }
  }
  if (endIndex + 1 < plan.tokens.length) {
    const nextToken = plan.tokens[endIndex + 1]!;
    const nextRaw = nextToken.replace(leadingWrapperPattern, '');
    const nextStripped = stripTokenWrapper(nextToken, false);
    const nextSep = normalizeSeparatorToken(nextToken);
    const nextDottedInitial = singleSpelledChar(nextToken)?.hadTrailingDot === true;
    const hasTokenAfterNext = endIndex + 2 < plan.tokens.length;
    // Reject attached or split URL continuations (`/docs`, `/ docs`, `#sec`, `# sec`, `:8080`, `: 8080`,
    // `?lang=da`, `? lang=da`) while keeping standalone final question punctuation (`open example dot com ?`).
    const splitContinuation =
      nextRaw.startsWith('/') ||
      nextRaw.startsWith('#') ||
      (nextRaw.startsWith(':') && (nextRaw.length > 1 || hasTokenAfterNext)) ||
      (nextRaw.startsWith('?') && (nextRaw.length > 1 || hasTokenAfterNext));
    if (nextSep === normalizedSep || nextSep === '.' || nextStripped === '.' || nextStripped.includes('..') ||
        nextRaw.startsWith('.') || nextDottedInitial || splitContinuation) {
      return null;
    }
  }

  const atSentenceEnd = endIndex === plan.tokens.length - 1;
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

  const spelledRunExceedsLimit = (
    segIndex: number,
    segmentLength: number,
    initialCase: 'upper' | 'lower' | undefined,
    segmentAllDotted: boolean,
  ): boolean => {
    if (segIndex === 0 && startIndex > 0) {
      let runCase = initialCase;
      let count = segmentLength;
      for (let cursor = startIndex - 1; cursor >= 0; cursor -= 1) {
        const adj = singleSpelledChar(plan.tokens[cursor]!);
        if (!adj || adj.hadTrailingDot !== segmentAllDotted) break;
        if (adj.caseKind !== 'digit') {
          if (runCase && adj.caseKind !== runCase) break;
          runCase = adj.caseKind;
        }
        count += 1;
        if (count > maxSpelledLabelLength) return true;
      }
    }
    if (segIndex === segments.length - 1 && endIndex + 1 < plan.tokens.length) {
      let runCase = initialCase;
      let count = segmentLength;
      for (let cursor = endIndex + 1; cursor < plan.tokens.length; cursor += 1) {
        const adj = singleSpelledChar(plan.tokens[cursor]!);
        const dotMatches = adj !== undefined && (
          adj.hadTrailingDot === segmentAllDotted ||
          (!segmentAllDotted && cursor === plan.tokens.length - 1 && adj.hadTrailingDot)
        );
        if (!adj || !dotMatches) break;
        if (adj.caseKind !== 'digit') {
          if (runCase && adj.caseKind !== runCase) break;
          runCase = adj.caseKind;
        }
        count += 1;
        if (count > maxSpelledLabelLength) return true;
      }
    }
    return false;
  };

  const nextOutsideToken = endIndex + 1 < plan.tokens.length ? plan.tokens[endIndex + 1] : undefined;
  const labels: string[] = [];
  for (let segIndex = 0; segIndex < segments.length; segIndex += 1) {
    const segment = segments[segIndex]!;
    if (segment.length === 0) return null;
    const isLastSegment = segIndex === segments.length - 1;

    if (segment.length === 1) {
      const raw = segment[0]!;
      if (hasDisallowedSegmentContinuation(raw, isLastSegment, nextOutsideToken)) {
        return null;
      }
      const single = singleSpelledChar(raw);
      if (single && (!single.hadTrailingDot || (isLastSegment && atSentenceEnd)) &&
          spelledRunExceedsLimit(segIndex, 1, single.caseKind === 'digit' ? undefined : single.caseKind, false)) {
        return null;
      }
      const cleaned = stripTokenWrapper(raw, isLastSegment && atSentenceEnd);
      if (!cleaned || cleaned.includes('?') || cleaned.includes(':') ||
          cleaned.startsWith('.') || cleaned.endsWith('.')) {
        return null;
      }
      const literalParts = cleaned.split('.');
      for (const part of literalParts) {
        if (!part || !validUnicodeDnsLabelPattern.test(part)) return null;
        labels.push(part.toLowerCase());
      }
      continue;
    }

    // Multi-token segment is valid ONLY as a contiguous spelled-character run within `maxSpelledLabelLength`,
    // with uniform letter case (rejects sweeping an adjacent lowercase word like `a`/`i` into uppercase `D R`/`D K`)
    // and consistent period punctuation: either no dots (`D R`), consistent dotted initials (`D. R.`), or plain
    // spelled letters ending with ordinary final sentence punctuation (`open D R dot D K.`).
    if (segment.length > maxSpelledLabelLength) return null;
    const chars: string[] = [];
    let hasUpper = false;
    let hasLower = false;
    let dottedCount = 0;
    let lastHadTrailingDot = false;
    for (let tokenIndex = 0; tokenIndex < segment.length; tokenIndex += 1) {
      const raw = segment[tokenIndex]!;
      const isFinalToken = isLastSegment && tokenIndex === segment.length - 1;
      if (hasDisallowedSegmentContinuation(raw, isFinalToken, nextOutsideToken)) return null;
      const spelled = singleSpelledChar(raw);
      if (!spelled) return null;
      if (spelled.caseKind === 'upper') hasUpper = true;
      else if (spelled.caseKind === 'lower') hasLower = true;
      if (spelled.hadTrailingDot) dottedCount += 1;
      if (tokenIndex === segment.length - 1) lastHadTrailingDot = spelled.hadTrailingDot;
      chars.push(spelled.char);
    }
    if (hasUpper && hasLower) return null;
    const allDotted = dottedCount === segment.length;
    const finalSentenceDotOnly = isLastSegment && atSentenceEnd && dottedCount === 1 && lastHadTrailingDot;
    if (dottedCount !== 0 && !allDotted && !finalSentenceDotOnly) return null;
    const runCase = hasUpper ? 'upper' : hasLower ? 'lower' : undefined;
    // Reject any clipped sub-span (even 1..11 letters) taken out of an over-limit (> 12) contiguous spelled run.
    if (spelledRunExceedsLimit(segIndex, chars.length, runCase, allDotted)) return null;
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
 * rules (explicit `http(s)://` or `www.` URLs and bare domains with full path/query/fragment).
 * Deduplicates overlapping raw character spans so `www.example.org?lang=da` never also offers a stripped root,
 * rejects incomplete scheme-less `www.<label>`, reserved TLDs (including `.example`), credentials, control
 * characters, private/IP hosts, emails, non-web file extensions, and malformed continuations.
 */
export function extractExplicitWebUrls(text: string | undefined): readonly WebDestination[] {
  if (!text || text.length > 20_000) return [];
  const canonicalHosts = new Set<string>(trustedWebDestinations.flatMap(({ hosts }) => hosts));
  const seen = new Set<string>(trustedWebDestinations.map(({ url }) => url));
  const seenRootHosts = new Set<string>(canonicalHosts);
  const claimedSpans: Array<readonly [number, number]> = [];
  const results: WebDestination[] = [];
  const overlapsClaimed = (start: number, end: number) =>
    claimedSpans.some(([claimedStart, claimedEnd]) => start < claimedEnd && end > claimedStart);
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
    const raw = match[1]!;
    const start = match.index + match[0].length - raw.length;
    const end = start + raw.length;
    if (overlapsClaimed(start, end)) continue;
    const after = text.slice(end);
    const restOfChunk = trailingChunkRemainder(after);
    const hasScheme = /^https?:\/\//iu.test(raw);
    if (isMixedScriptTrailingContinuation(restOfChunk) || (!hasScheme && isMixedScriptLeadingPrefix(text.slice(0, start)))) {
      // Claim the entire unbroken mixed-script chunk (`https://www.drドットdkを開いて`, `https://bbc.coドットukを開いて`,
      // `www.bbc.coドットuk/news`) so neither explicit nor bare-domain extraction can offer a truncated different host.
      claimedSpans.push([start, end + restOfChunk.length]);
      continue;
    }
    claimedSpans.push([start, end]);
    if (results.length < maxExplicitUrls) {
      pushHref(parseValidatedWebUrl(raw, true));
    }
  }
  // When the utterance exceeds `maxSpokenDomainTokens`, Decision has no `spokenPlan` to cross-check a bare
  // domain against surrounding spoken labels (`news dot bbc.co.uk`, `one.two.three dot example dot com`).
  // Keep unambiguous explicit `http(s)://` / `www.` URLs usable while deterministically suppressing unguarded
  // bare-domain extraction in over-limit utterances and next to spaced `.` / malformed dot-separator tokens.
  if (tokenizeSpokenDomainText(text).length <= maxSpokenDomainTokens) {
    for (const match of text.matchAll(bareDomainTokenPattern)) {
      if (results.length >= maxExplicitUrls) break;
      const raw = match[1]!;
      const start = match.index + match[0].length - raw.length;
      const end = start + raw.length;
      if (overlapsClaimed(start, end)) continue;
      const before = text.slice(0, start);
      const after = text.slice(end);
      const restOfChunk = trailingChunkRemainder(after);
      const restAfterClosingWrappers = restOfChunk.replace(/^[)\]}"'”’»>」』】）》〉]+/u, '');
      if (isMixedScriptTrailingContinuation(restAfterClosingWrappers) || isMixedScriptLeadingPrefix(before)) {
        claimedSpans.push([start, end + restOfChunk.length]);
        continue;
      }
      claimedSpans.push([start, end]);
      const attachedSuffix = after.match(/^[^\s\u3000]+/u)?.[0] ?? '';
      if (attachedSuffix && !validBareAttachedSuffixPattern.test(attachedSuffix)) {
        continue;
      }
      const beforeTokensText = before
        .replace(/(?:[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]|[([{"'“‘«<「『【（《〈])+$/u, '')
        .trimEnd();
      const beforeTokens = beforeTokensText ? beforeTokensText.split(/\s+/u) : [];
      const prevChunk = beforeTokens.at(-1) ?? '';
      const prevPrevChunk = beforeTokens.at(-2) ?? '';
      const prevCore = prevChunk.replace(/[)\]}"'”’»>」』】）》〉]+$/u, '');
      const afterTokensText = after.slice(attachedSuffix.length).trimStart();
      const afterTokens = afterTokensText ? afterTokensText.split(/\s+/u) : [];
      const nextChunk = afterTokens[0] ?? '';
      const nextNextChunk = afterTokens[1] ?? '';
      const nextCore = nextChunk.replace(leadingWrapperPattern, '');
      if (
        prevCore === '.' || prevCore.startsWith('.') || prevCore.includes('..') ||
        singleSpelledChar(prevChunk)?.hadTrailingDot === true ||
        isLikelyMalformedDotSeparatorToken(prevCore, prevPrevChunk, false) ||
        nextCore.startsWith('.') || nextCore.includes('..') ||
        isLikelyMalformedDotSeparatorToken(nextCore, nextNextChunk, true)
      ) {
        continue;
      }
      pushHref(parseValidatedWebUrl(raw, false));
    }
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
