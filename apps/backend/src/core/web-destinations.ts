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
  // DR (Danmarks Radio); omit bare "dr" from names so ordinary "Dr." references never match.
  { name: 'DR', url: 'https://www.dr.dk/', names: ['danmarks radio'], hosts: ['dr.dk', 'www.dr.dk'] },
];

/** Public TLDs accepted only when Dan explicitly spells a domain with spoken "dot" / "punktum" (#2553). */
const spokenPublicTlds = new Set([
  'dk', 'se', 'no', 'de', 'uk', 'eu', 'nl', 'fr', 'es', 'it', 'ch', 'fi', 'is', 'ie', 'ca', 'au', 'jp', 'us',
  'com', 'org', 'net', 'edu', 'gov', 'dev', 'io', 'ai', 'app', 'co', 'info', 'news', 'tv',
]);

export interface WebDestination {
  /** What Dan calls it, for the reply: the site name, or the host of an address he wrote. */
  readonly name: string;
  readonly url: string;
  /** Dan asked for a new tab ("in a new tab", "open a new tab and go to ...", "i en ny fane"): fresh internal tab, unshared. */
  readonly newTab?: true;
}

/**
 * The suffix/inline new-tab phrase: "in a new (internal) (browser) tab" or Danish "i en ny (browser)fane",
 * once, as its own words. The rest of the message must still be a plain open, and Decision still chooses whether to open it.
 */
const newTabPhrase = /(?<=\s)(?:in\s+(?:a\s+)?new\s+(?:(?:jarvis\s+)?(?:internal\s+)?browser\s+)?tab|i\s+en\s+ny\s+(?:browser)?fane)(?=[\s.!?]|$)/giu;

/** Spoken hesitation fillers stripped only as standalone words, never next to URL punctuation. */
const hesitationFillerPattern = /(?<![\p{L}\p{N}./-])(?:uh+|um+|erm|eh+|øh+|øhm)(?![\p{L}\p{N}./-])/giu;

/** Brief conversational acknowledgement / continuation lead-ins ("Perfect. Now ...", "Great, ...", "Tak, nu ..."). */
const acknowledgementLeadPattern =
  /^(?:(?:perfect|great|awesome|nice|good|thanks|thank\s+you|alright|all\s+right|cool|ok|okay|sure|tak|fint|super|perfekt|godt)[.!,]*\s+)?(?:(?:now|then|nu|så)[,]*\s+)?/iu;

/** Prefix new-tab phrasing ("open a new tab and go to ...", "åbn en ny fane og gå til ..."). */
const prefixNewTabPattern = new RegExp([
  '^(?:(?:hey|hi|ok|okay)[,.]?\\s+)?(?:jarvis[,.]?\\s+)?(?:please\\s+)?',
  '(?:(?<ask>could|can|would|will)\\s+you\\s+(?:please\\s+)?|(?<askDa>kan|vil|gider|kunne)\\s+du\\s+(?:lige\\s+|venligst\\s+)?|venligst\\s+)?',
  '(?:open(?:\\s+up)?|start|åbn|åbne)\\s+',
  '(?:a\\s+new\\s+(?:(?:jarvis\\s+)?(?:internal\\s+)?browser\\s+)?tab|en\\s+ny\\s+(?:browser)?fane)',
  '\\s+(?:and|og)\\s+',
].join(''), 'iu');

/** Natural browser-open lead-in ("open the browser and go to ...", "åbn browseren og gå til ..."), never named external browsers. */
const browserOpenLeadPattern = new RegExp([
  '^(?:(?:hey|hi|ok|okay)[,.]?\\s+)?(?:jarvis[,.]?\\s+)?(?:please\\s+)?',
  '(?:(?<ask>could|can|would|will)\\s+you\\s+(?:please\\s+)?|(?<askDa>kan|vil|gider|kunne)\\s+du\\s+(?:lige\\s+|venligst\\s+)?|venligst\\s+)?',
  '(?:open(?:\\s+up)?|åbn|åbne)\\s+',
  '(?:(?:the|my|your)\\s+(?:jarvis\\s+)?(?:internal\\s+)?browser|(?:den\\s+interne\\s+)?browser(?:en)?)',
  '\\s+(?:and|og)\\s+',
].join(''), 'iu');

const secretPattern = /\b(?:pass(?:word|phrase|code)s?|one[- ]time (?:code|password)|verification code|security code|otp|(?:credit|debit)[ -]card(?: number)?|card(?: number)?|cvv|cvc)\b/iu;

const navigationOnlyGoalPattern =
  /^(?:(?:please|venligst)\s+)?(?:open(?:\s+up)?|go\s+to|navigate\s+to|visit|load|pull\s+up|bring\s+up|take\s+me\s+to|head\s+to|åbn|åbne|gå\s+til|gå\s+ind\s+på|naviger\s+til|navigere\s+til|besøg|besøge|indlæs|indlæse)\s+(\S+)(?:\s+(?:page|site|website|webpage|side|siden|hjemmeside|hjemmesiden))?(?:\s+(?:in|i)\s+(?:the\s+|your\s+|my\s+)?(?:jarvis\s+)?(?:internal\s+)?(?:browser|browseren))?$/iu;
const domainHostnamePattern =
  /^(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+(?:[\p{L}]{2,24}|xn--[a-z0-9]{2,59})$/iu;
const bareDomainTargetPattern =
  /^((?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+(?:[\p{L}]{2,24}|xn--[a-z0-9]{2,59}))(?::\d{1,5})?(?:\/[^\s"'`“”<>?]*)?$/iu;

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

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function safeHttpDestination(value: string): string | undefined {
  if (!value.trim() || value.length > 2_048 || hasControlChars(value)) return undefined;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

function isSingleUrlOrDomain(target: string): boolean {
  if (/^https?:\/\//iu.test(target)) {
    const valid = safeHttpDestination(target);
    if (!valid) return false;
    try {
      const host = new URL(valid).hostname;
      return domainHostnamePattern.test(host);
    } catch {
      return false;
    }
  }
  if (target.includes('://') || target.includes('@')) return false;
  const match = bareDomainTargetPattern.exec(target);
  if (!match) return false;
  return safeHttpDestination(`https://${target}`) !== undefined;
}

function stripHesitations(text: string): string {
  return text.replace(hesitationFillerPattern, ' ').replace(/\s+/gu, ' ').trim();
}

function stripSpokenNavigationWrappers(text: string): {
  readonly cleaned: string;
  readonly newTab: boolean;
  readonly politeQuestion: boolean;
  readonly valid: boolean;
} {
  let working = stripHesitations(text.replace(acknowledgementLeadPattern, ''));
  const suffixNewTabs = working.match(newTabPhrase)?.length ?? 0;
  if (suffixNewTabs > 1) return { cleaned: '', newTab: false, politeQuestion: false, valid: false };
  let newTab = false;
  let politeQuestion = false;
  if (suffixNewTabs === 1) {
    newTab = true;
    working = working.replace(newTabPhrase, ' ').replace(/\s+/gu, ' ').replace(/\s+(?=[.!?]$)/u, '').trim();
  }
  const prefixNewTab = prefixNewTabPattern.exec(working);
  if (prefixNewTab) {
    if (newTab) return { cleaned: '', newTab: false, politeQuestion: false, valid: false };
    newTab = true;
    politeQuestion = Boolean(prefixNewTab.groups?.ask || prefixNewTab.groups?.askDa);
    working = working.slice(prefixNewTab[0].length).trim();
  }
  const browserLead = browserOpenLeadPattern.exec(working);
  if (browserLead) {
    if (newTab) return { cleaned: '', newTab: false, politeQuestion: false, valid: false };
    politeQuestion = politeQuestion || Boolean(browserLead.groups?.ask || browserLead.groups?.askDa);
    working = working.slice(browserLead[0].length).trim();
  }
  return { cleaned: stripHesitations(working), newTab, politeQuestion, valid: true };
}

function normalized(text: string): string {
  return text.toLowerCase().normalize('NFKC').replace(/[\s,]+/gu, ' ').trim();
}

function trustedSite(site: string): TrustedWebDestination | undefined {
  const host = site.replace(/\/$/u, '');
  return trustedWebDestinations.find(({ names, hosts }) => names.includes(site) || hosts.includes(host));
}

/**
 * Normalizes an explicitly spelled public domain with spoken "dot" / "punktum" (for example "D R dot D K" -> "dr.dk").
 * Rejects file extensions, private/local TLDs, IP-like numbers and multi-word prose segments.
 */
function spokenPublicDomain(site: string): WebDestination | undefined {
  if (!/\s+(?:dot|punktum)\s+/u.test(site)) return undefined;
  const rawSegments = site.split(/\s+(?:dot|punktum)\s+/u).map((part) => part.trim());
  if (rawSegments.length < 2 || rawSegments.length > 3) return undefined;
  const labels: string[] = [];
  for (const segment of rawSegments) {
    if (!segment) return undefined;
    const tokens = segment.split(/\s+/u);
    if (tokens.length === 1) {
      const token = tokens[0]!;
      if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(token)) return undefined;
      labels.push(token);
    } else if (tokens.length <= 12 && tokens.every((token) => /^[a-z0-9]$/u.test(token))) {
      labels.push(tokens.join(''));
    } else {
      return undefined;
    }
  }
  const tld = labels[labels.length - 1]!;
  if (!spokenPublicTlds.has(tld)) return undefined;
  // Require at least one letter in the registrable domain label so numeric/IP-like spellings never pass.
  if (!/[a-z]/u.test(labels[labels.length - 2]!)) return undefined;
  const domain = labels.join('.');
  if (!domainHostnamePattern.test(domain) || domain === 'gmail.com' || domain.endsWith('.gmail.com') || domain === 'mail.google.com') {
    return undefined;
  }
  const known = trustedSite(domain);
  if (known) return { name: known.name, url: known.url };
  const url = safeHttpDestination(`https://${domain}/`);
  return url ? { name: domain.replace(/^www\./u, ''), url } : undefined;
}

/** The URL or domain a navigation-only goal names, as written. */
function navigationOnlyTarget(goal: string, allowSpokenWrappers = true): string | undefined {
  const trimmed = goal.trim();
  if (!trimmed || trimmed.length > 160) return undefined;
  if (trimmed.endsWith('?')) return undefined;
  if (secretPattern.test(trimmed)) return undefined;
  if (/["'`“”\r\n]/u.test(trimmed)) return undefined;
  const wrapped = allowSpokenWrappers
    ? stripSpokenNavigationWrappers(trimmed)
    : { cleaned: trimmed, newTab: false, politeQuestion: false, valid: true };
  if (!wrapped.valid || !wrapped.cleaned) return undefined;
  const withoutTerminalPunctuation = wrapped.cleaned.replace(/(?<![.!])[.!]$/u, '');
  const match = navigationOnlyGoalPattern.exec(withoutTerminalPunctuation);
  const target = match?.[1]?.trim() ?? '';
  return target && isSingleUrlOrDomain(target) ? target : undefined;
}

/**
 * Strict allowlist for single-intent navigation goals: an English or Danish open/go-to/visit verb
 * (with optional natural spoken acknowledgement, hesitation, browser-open lead, or new-tab phrase)
 * followed by a single HTTP(S) URL or domain, optionally followed by one generic noun
 * (page/site/side/siden), and nothing after it. Anything else goes through the planner and verifier.
 */
export function isNavigationOnlyGoal(goal: string): boolean {
  return navigationOnlyTarget(goal, true) !== undefined;
}

/**
 * The web address of a whole message that is only a navigation request (the same strict test as isNavigationOnlyGoal),
 * and only when it is written as a web address: with http:// or https://, or starting with www., and only when the
 * normalized `Open <url>` goal also passes isNavigationOnlyGoal (for example after percent-encoding or a trailing `?`).
 * A bare name such as youtube.com, report.pdf or Node.js is left out, because it cannot be told from a file name
 * without guessing; so is a message with more words, a question, a negation, a request to a named browser or a second
 * address.
 */
export function explicitNavigationAddress(text: string): string | undefined {
  const target = navigationOnlyTarget(text, false);
  if (!target) return undefined;
  let url: string | undefined;
  if (/^https?:\/\//iu.test(target)) {
    url = safeHttpDestination(target);
  } else if (/^www\./iu.test(target)) {
    const candidate = safeHttpDestination(`https://${target}`);
    if (candidate && new URL(candidate).hostname.split('.').length >= 3) url = candidate;
  }
  return url && isNavigationOnlyGoal(`Open ${url}`) ? url : undefined;
}

/**
 * The one web destination a message asks Jarvis to open, and nothing else, or nothing. An address Dan wrote with
 * `https://`, `http://` or `www.` counts only in a plain open (`explicitNavigationAddress`) and is kept as written.
 * Otherwise the whole message must be a request to open exactly one trusted site (by name or bare address) or an
 * explicitly spelled public domain ("D R dot D K") in the shape of `openRequestPattern`. Natural spoken acknowledgements
 * ("Perfect. Now ..."), standalone hesitation fillers ("uh"), browser-open leads ("open the browser and ...") and
 * prefix/suffix new-tab phrasing are accepted once without allowing compound requests. A question mark is allowed only
 * after a polite "could you"/"kan du" lead. Decision still has to choose to open it and judge that it is the whole
 * request; this only decides whether the choice is offered at all.
 */
export function webOpenRequest(text: string): WebDestination | undefined {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > maxMessageLength || /[\r\n]/u.test(trimmed)) return undefined;
  const wrapped = stripSpokenNavigationWrappers(trimmed);
  if (!wrapped.valid || !wrapped.cleaned) return undefined;
  const explicit = explicitNavigationAddress(wrapped.cleaned);
  if (explicit) {
    const host = new URL(explicit).hostname;
    const known = trustedWebDestinations.find(({ hosts }) => hosts.includes(host));
    return {
      name: known?.name ?? host.replace(/^www\./u, ''),
      url: explicit,
      ...(wrapped.newTab ? { newTab: true as const } : {}),
    };
  }
  if (/["“”'‘’`<>@]|:\/\//u.test(wrapped.cleaned)) return undefined;
  const question = /\?$/u.test(wrapped.cleaned);
  const message = normalized(wrapped.cleaned.replace(/(?<![.!?])[.!?]$/u, ''));
  const match = openRequestPattern.exec(message);
  if (!match?.groups) return undefined;
  if (question && !match.groups.ask && !match.groups.askDa && !wrapped.politeQuestion) return undefined;
  const site = match.groups.site!;
  const destination = trustedSite(site) ?? spokenPublicDomain(site);
  if (!destination) return undefined;
  return {
    name: destination.name,
    url: destination.url,
    ...(wrapped.newTab ? { newTab: true as const } : {}),
  };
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
