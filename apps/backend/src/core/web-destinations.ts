import { explicitNavigationAddress } from './browser-agent.js';

/**
 * Websites Dan can name without writing their address (#2553). Each row is a canonical destination someone verified by
 * hand: the fast path opens exactly `url` and never a model-, page- or guess-supplied one. To support another site, add
 * one row after checking its public landing page; nothing else changes. `names` are the words Dan says or types for it
 * (lower case, letters and digits, single spaces), `hosts` the bare addresses that mean the same landing page.
 */
interface TrustedWebDestination {
  readonly name: string;
  readonly url: string;
  readonly names: readonly string[];
  readonly hosts: readonly string[];
}

const trustedWebDestinations: readonly TrustedWebDestination[] = [
  { name: 'YouTube', url: 'https://www.youtube.com/', names: ['youtube', 'you tube'], hosts: ['youtube.com', 'www.youtube.com'] },
  // Orca, the agent development environment, as Dan named it.
  { name: 'Orca', url: 'https://orca.dev/', names: ['orca'], hosts: ['orca.dev', 'www.orca.dev'] },
];

export interface WebDestination {
  /** What Dan calls it, for the reply: the site name, or the host of an address he wrote. */
  readonly name: string;
  readonly url: string;
}

/** Longer than any plain request to open one site; a longer message is left to PI. */
const maxMessageLength = 200;

const addressLikePattern = /^[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+(?::\d+)?(?:[/?#].*)?$/iu;

/** A bare host with nothing after it but an optional `/`. */
function bareHost(token: string): string | undefined {
  const match = /^([\p{L}\p{N}.-]+)\/?$/iu.exec(token);
  return match?.[1]?.toLowerCase();
}

function words(text: string): string {
  return ` ${text.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
}

/**
 * The one web destination a short message names, or nothing. An address Dan wrote with `https://`, `http://` or `www.`
 * counts only in a navigation-only message, and is kept as written (`explicitNavigationAddress`). Otherwise the message
 * must name exactly one trusted destination, by name or by its bare address, and no other address of any kind: two
 * sites, an unknown domain, a file name, an address with a path or a site Jarvis does not know leave the whole message
 * to PI. This finds candidates only; whether the message asks to open it, and nothing more, is Decision's to judge.
 */
export function webDestinationFor(text: string): WebDestination | undefined {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > maxMessageLength || /[\r\n]/u.test(trimmed)) return undefined;
  const explicit = explicitNavigationAddress(trimmed);
  if (explicit) {
    const host = new URL(explicit).hostname;
    const known = trustedWebDestinations.find(({ hosts }) => hosts.includes(host));
    return { name: known?.name ?? host.replace(/^www\./u, ''), url: explicit };
  }

  const found = new Set<TrustedWebDestination>();
  for (const raw of trimmed.split(/\s+/u)) {
    const token = raw.replace(/^[("'“‘<[]+/u, '').replace(/[)"'”’>\].,!?;:]+$/u, '');
    if (!token.includes('.') && !token.includes('://') && !token.includes('@')) continue;
    // A written address (scheme or www.) counts only in a plain request to open it, which the strict test above takes.
    if (token.includes('@') || token.includes('://') || /^www\./iu.test(token)) return undefined;
    if (!addressLikePattern.test(token)) continue;
    const host = bareHost(token);
    const destination = host === undefined ? undefined : trustedWebDestinations.find(({ hosts }) => hosts.includes(host));
    // An address that is not exactly a trusted landing page cannot be resolved without guessing.
    if (!destination) return undefined;
    found.add(destination);
  }
  const spoken = words(trimmed);
  for (const destination of trustedWebDestinations) {
    if (destination.names.some((name) => spoken.includes(` ${name} `))) found.add(destination);
  }
  if (found.size !== 1) return undefined;
  const [destination] = found;
  return { name: destination!.name, url: destination!.url };
}
