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
  /** Dan asked for a new tab ("in a new tab", "i en ny fane"): it opens in a fresh internal browser tab, never the current one. */
  readonly newTab?: true;
}

/**
 * The one place a plain open may say where it opens: "in a new (internal) (browser) tab" or Danish "i en ny (browser)fane",
 * once, as its own words. The rest of the message must still be a plain open, and Decision still chooses whether to open it.
 */
const newTabPhrase = /(?<=\s)(?:in\s+(?:a\s+)?new\s+(?:(?:jarvis\s+)?(?:internal\s+)?browser\s+)?tab|i\s+en\s+ny\s+(?:browser)?fane)(?=[\s.!?]|$)/giu;

/** Longer than any plain request to open one site; a longer message is left to PI. */
const maxMessageLength = 200;

/**
 * The shape of a whole message that only asks to open one site, in English or Danish: an optional "Jarvis" and polite
 * lead, one open verb, the site (optionally "the"), an optional "page/site" noun, an optional "in the (internal) browser"
 * and an optional polite tail. Anything else in the message (a second clause, a time, a negation, a question about the
 * site, another browser or an app) does not fit, so the message is left to PI whole. This is the strict explicit
 * navigation structure (`explicitNavigationAddress`) widened only by politeness, never by other requests.
 */
const openRequestPattern = new RegExp([
  '^(?:(?:hey|hi|ok|okay)\\s+)?(?:jarvis\\s+)?(?:please\\s+)?',
  '(?:(?<ask>could|can|would|will)\\s+you\\s+(?:please\\s+)?|(?<askDa>kan|vil|gider|kunne)\\s+du\\s+(?:lige\\s+|venligst\\s+)?|venligst\\s+)?',
  '(?:open(?:\\s+up)?|go\\s+to|navigate\\s+to|visit|load|pull\\s+up|bring\\s+up|take\\s+me\\s+to|head\\s+to|',
  'åbn|åbne|gå\\s+til|gå\\s+ind\\s+på|naviger\\s+til|navigere\\s+til|besøg|besøge|indlæs|indlæse|hent|hente)\\s+',
  '(?:the\\s+)?(?<site>.+?)',
  '(?:\\s+(?:page|site|website|webpage|homepage|home\\s+page|side|siden|hjemmeside|hjemmesiden|webside|websiden))?',
  '(?:\\s+(?:in|i)\\s+(?:the\\s+|your\\s+|my\\s+)?(?:jarvis\\s+)?(?:internal\\s+)?(?:browser|browseren))?',
  '(?:\\s+(?:for\\s+me|for\\s+mig|please|venligst|now|nu|tak|lige))*$',
].join(''), 'u');

function normalized(text: string): string {
  return text.toLowerCase().normalize('NFKC').replace(/[\s,]+/gu, ' ').trim();
}

function trustedSite(site: string): TrustedWebDestination | undefined {
  const host = site.replace(/\/$/u, '');
  return trustedWebDestinations.find(({ names, hosts }) => names.includes(site) || hosts.includes(host));
}

/**
 * The one web destination a message asks Jarvis to open, and nothing else, or nothing. An address Dan wrote with
 * `https://`, `http://` or `www.` counts only in a plain open (`explicitNavigationAddress`) and is kept as written.
 * Otherwise the whole message must be a request to open exactly one trusted site, by name or bare address, in the shape
 * of `openRequestPattern`, such as "Open YouTube", "go to orca.dev" or "Could you pull up you tube for me?". A question
 * mark is allowed only after a polite "could you"/"kan du" lead. Decision still has to choose to open it and judge that
 * it is the whole request; this only decides whether the choice is offered at all.
 */
export function webOpenRequest(text: string): WebDestination | undefined {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > maxMessageLength || /[\r\n]/u.test(trimmed)) return undefined;
  const newTabMentions = trimmed.match(newTabPhrase)?.length ?? 0;
  if (newTabMentions > 1) return undefined;
  if (newTabMentions === 1) {
    const rest = webOpenRequest(trimmed.replace(newTabPhrase, ' ').replace(/\s+/gu, ' ').replace(/\s+(?=[.!?]$)/u, ''));
    return rest ? { ...rest, newTab: true } : undefined;
  }
  const explicit = explicitNavigationAddress(trimmed);
  if (explicit) {
    const host = new URL(explicit).hostname;
    const known = trustedWebDestinations.find(({ hosts }) => hosts.includes(host));
    return { name: known?.name ?? host.replace(/^www\./u, ''), url: explicit };
  }
  if (/["“”'‘’`<>@]|:\/\//u.test(trimmed)) return undefined;
  const question = /\?$/u.test(trimmed);
  const message = normalized(trimmed.replace(/(?<![.!?])[.!?]$/u, ''));
  const match = openRequestPattern.exec(message);
  if (!match?.groups) return undefined;
  if (question && !match.groups.ask && !match.groups.askDa) return undefined;
  const destination = trustedSite(match.groups.site!);
  return destination ? { name: destination.name, url: destination.url } : undefined;
}

/**
 * Whether a message names a trusted site anywhere, by name or address. Such a message is never handed to a PC app opener
 * instead (unless it explicitly asks for an app), so an ineligible request about the site cannot open something else.
 */
export function namesTrustedWebDestination(text: string): boolean {
  const spoken = ` ${normalized(text).replace(/[^\p{L}\p{N}.]+/gu, ' ').replace(/\.(?=\s|$)/gu, '')} `;
  return trustedWebDestinations.some(({ names, hosts }) =>
    [...names, ...hosts].some((name) => spoken.includes(` ${name} `)));
}
