/**
 * Websites Dan can name without writing their address (#2553). Each row is a canonical destination verified by hand:
 * the fast path opens only a listed canonical `url` or an explicit `http(s)://` / `www.` address written in the turn,
 * never a model-, page- or guess-supplied URL. To support another site, add one row after checking its public landing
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
  /** What Dan calls it, for the reply: the site name, or the host of an address he wrote. */
  readonly name: string;
  readonly url: string;
  /** Opens in a fresh internal browser tab rather than the current/shared tab. */
  readonly newTab?: true;
}

const maxExplicitUrlLength = 2_000;
const maxExplicitUrls = 3;
/** Pure structural URL token scanner (explicit scheme or leading `www.`): zero language or verb matching. */
const explicitUrlTokenPattern = /(?:^|[\s([{"'“‘<])((?:https?:\/\/|www\.)[^\s<>"'”’`]+)/giu;

function parseExplicitWebUrl(rawToken: string): string | undefined {
  const cleaned = rawToken.replace(/[.,;:!?)\]}"'”’>]+$/u, '');
  if (!cleaned || cleaned.length > maxExplicitUrlLength) return undefined;
  if (Array.from(cleaned).some((character) => { const code = character.charCodeAt(0); return code < 32 || code === 127; })) return undefined;
  const candidate = /^https?:\/\//iu.test(cleaned) ? cleaned : `https://${cleaned}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (parsed.username || parsed.password) return undefined;
    if (!parsed.hostname || !parsed.hostname.includes('.') || parsed.hostname.endsWith('.')) return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

/**
 * Extracts explicit `http://`, `https://`, or `www.<host>` URLs literally present in `text` using pure URL syntax
 * (zero language or verb matching). Rejects credentials, control characters, and malformed hosts.
 */
export function extractExplicitWebUrls(text: string | undefined): readonly WebDestination[] {
  if (!text || text.length > 20_000) return [];
  const seen = new Set<string>(trustedWebDestinations.map(({ url }) => url));
  const results: WebDestination[] = [];
  for (const match of text.matchAll(explicitUrlTokenPattern)) {
    if (results.length >= maxExplicitUrls) break;
    const href = parseExplicitWebUrl(match[1]!);
    if (!href || seen.has(href)) continue;
    seen.add(href);
    const host = new URL(href).hostname.toLowerCase();
    const known = trustedWebDestinations.find(({ hosts }) => hosts.includes(host));
    results.push({
      id: results.length === 0 ? 'url' : `url_${results.length + 1}`,
      name: known?.name ?? host.replace(/^www\./u, ''),
      url: href,
    });
  }
  return results;
}

/**
 * All verified web destinations offered to Decision on an eligible Windows turn: every canonical trusted site plus
 * any explicit `http(s)://` / `www.` address literally present in `text`. No language matching is performed here;
 * Decision chooses whether the turn asks to open one (current tab or new tab) and whether it is the whole request.
 */
export function listWindowsWebDestinations(text: string | undefined): readonly WebDestination[] {
  const canonical: WebDestination[] = trustedWebDestinations.map(({ id, name, url }) => ({ id, name, url }));
  return [...canonical, ...extractExplicitWebUrls(text)];
}
