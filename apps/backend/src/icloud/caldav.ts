import { createHash } from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';
import { CalendarError, type Account } from './credentials.js';

const cloudPrefix = 'icloud:';
export const isCloud = (id?: string) => id?.startsWith(cloudPrefix) === true;
export const cloudCalendarPattern = 'icloud:[A-Za-z0-9_-]{16}';
// The app carries an iCloud calendar hash. PI qualifies the same resource suffix itself.
export const isCloudEvent = (id: string) => id.startsWith('icloud_');
export function resourceParts(id: string) {
  const match = /^([0-9TZ]{8,16})?_([A-Za-z0-9_-]{1,59})$/u.exec(id);
  if (!match) throw new CalendarError(400, 'Invalid iCloud event ID.');
  return { occurrence: match[1], file: match[2]! };
}
export function eventKey(calendarId: string, file: string, occurrence = '') {
  return ['icloud', calendarId.slice(cloudPrefix.length), occurrence, file].join('_');
}
export function eventParts(id: string) {
  const match = /^icloud_([A-Za-z0-9_-]{16})_(.+)$/u.exec(id);
  if (!match) throw new CalendarError(400, 'Invalid iCloud event ID.');
  return { calendarId: cloudPrefix + match[1], ...resourceParts(match[2]!) };
}
export const strongTag = /^"[\x21\x23-\x7e]{1,180}"$/u;
export interface Collection {
  url: URL;
  id: string;
  name: string;
  colour?: string;
  readOnly: boolean;
}

const base = new URL('https://caldav.icloud.com/');
const namespaces = 'xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="http://apple.com/ns/ical/"';
const xml = new XMLParser({
  removeNSPrefix: true, ignoreAttributes: (name) => name !== 'name', parseTagValue: false, trimValues: false,
  isArray: (name) => ['response', 'propstat', 'privilege', 'comp'].includes(name),
});

interface Properties {
  owner?: { href: string };
  'current-user-principal'?: { href: string };
  'calendar-home-set'?: { href: string };
  'supported-calendar-component-set'?: { comp?: { '@_name': string }[] };
  'current-user-privilege-set'?: { privilege?: Record<string, unknown>[] };
  resourcetype?: Record<string, unknown>;
  displayname?: string;
  'calendar-color'?: string;
  getetag?: string;
  'calendar-data'?: string;
}
interface DavRow { href: string; propstat?: { status: string; prop: Properties }[] }

function props(row: DavRow): Properties {
  const valid = row.propstat?.filter((p) => /^HTTP\/\S+ 200\b/u.test(p.status));
  if (!valid?.length) throw unavailable();
  return Object.assign({}, ...valid.map((p) => p.prop));
}

export function unavailable(appleStatus?: number) {
  return new CalendarError(503, 'iCloud Calendar is unavailable. Refresh before retrying.', 'unavailable', appleStatus);
}

// Only Apple discovery may choose a shard. Never follow a redirect with Basic credentials.
function trusted(href: unknown, parent: URL) {
  if (typeof href !== 'string' || !href) throw unavailable();
  const url = new URL(href, parent);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash ||
      !/^(?:p\d+-)?caldav\.icloud\.com$/u.test(url.hostname)) throw unavailable();
  return url;
}

async function boundedText(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw unavailable();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
      if ((size += value.length) > 4 * 1024 * 1024) throw unavailable();
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => undefined); }
}

export class CalDav {
  constructor(private readonly account: Account, private readonly fetcher: typeof fetch) {}

  matches(address: string) {
    return this.account.account.toLowerCase() === address.toLowerCase();
  }

  uses(account: Account) {
    return this.account.account === account.account && this.account.appPassword === account.appPassword;
  }

  private async request(url: URL, method: string, signal: AbortSignal, headers: Record<string, string>, body?: string) {
    const { account, appPassword } = this.account;
    const response = await this.fetcher(url, {
      method, signal, redirect: 'error',
      headers: { ...headers, Authorization: 'Basic ' + Buffer.from(`${account}:${appPassword}`).toString('base64') },
      ...(body === undefined ? {} : { body }),
    });
    if (response.ok) return response;
    await response.body?.cancel();
    switch (response.status) {
      case 401: throw new CalendarError(403, 'Sign in to iCloud again with an app-specific password.', 'needs_sign_in', response.status);
      case 403: throw new CalendarError(403, 'iCloud denied access to this calendar.', 'unavailable', response.status);
      case 404: case 410: throw new CalendarError(404, 'iCloud calendar or event no longer exists.', 'unavailable', response.status);
      case 409: case 412: throw new CalendarError(409, 'Refresh the calendar to see the current event.', 'unavailable', response.status);
      default: throw unavailable(response.status);
    }
  }

  private async rows(url: URL, signal: AbortSignal, depth: number, properties: string, filter?: string): Promise<DavRow[]> {
    const root = filter ? 'c:calendar-query' : 'd:propfind';
    const response = await this.request(url, filter ? 'REPORT' : 'PROPFIND', signal,
      { Depth: String(depth), 'Content-Type': 'application/xml; charset=utf-8' },
      `<${root} ${namespaces}><d:prop>${properties}</d:prop>${filter ?? ''}</${root}>`);
    const text = await boundedText(response);
    if (response.status !== 207 || /<!DOCTYPE/iu.test(text)) throw unavailable(response.status);
    const result = xml.parse(text, true).multistatus;
    if (result === undefined || result.response?.length > 1000) throw unavailable();
    return result.response ?? [];
  }

  async discover(signal: AbortSignal): Promise<Collection[]> {
    const [root] = await this.rows(base, signal, 0, '<d:current-user-principal/>');
    const principal = trusted(root && props(root)['current-user-principal']?.href, base);
    const [user] = await this.rows(principal, signal, 0, '<c:calendar-home-set/>');
    const home = trusted(user && props(user)['calendar-home-set']?.href, principal);
    const rows = await this.rows(home, signal, 1, '<d:resourcetype/><d:displayname/><a:calendar-color/>' +
      '<d:owner/><d:current-user-privilege-set/><c:supported-calendar-component-set/>');
    const seen = new Set<string>();
    return rows.flatMap((row) => {
      const p = props(row);
      const types = p.resourcetype;
      if (!types || types.calendar === undefined || types.subscribed !== undefined) return [];
      // The principal can be on a different Apple shard. A writable share alone proves nothing.
      if (!p.owner?.href || trusted(p.owner.href, home).pathname.replace(/\/$/u, '') !== principal.pathname.replace(/\/$/u, '')) return [];
      const supported = p['supported-calendar-component-set']?.comp;
      if (supported && !supported.some((item) => item['@_name'] === 'VEVENT')) return [];
      const url = trusted(row.href, home);
      if (!url.pathname.endsWith('/')) url.pathname += '/';
      if (seen.has(url.pathname)) return [];
      seen.add(url.pathname);
      const rights = p['current-user-privilege-set']?.privilege ?? [];
      const has = (key: string) => rights.some((value) => Object.hasOwn(value, key));
      const readOnly = !(has('all') || has('write') ||
        (has('write-content') && has('bind') && has('unbind')));
      const colour = /^#[\da-f]{6}(?:[\da-f]{2})?$/iu.test(p['calendar-color'] ?? '') ? p['calendar-color']!.slice(0, 7) : undefined;
      const hash = createHash('sha256').update(this.account.account.toLowerCase() + '\0' + url.pathname).digest('base64url');
      return [{ url, id: cloudPrefix + hash.slice(0, 16), name: p.displayname || 'iCloud', readOnly, ...(colour ? { colour } : {}) }];
    });
  }

  async query(calendar: Collection, from: Date, to: Date, signal: AbortSignal) {
    const stamp = (date: Date) => date.toISOString().replace(/[-:]|\.\d{3}/gu, '');
    const filter = '<c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">' +
      `<c:time-range start="${stamp(from)}" end="${stamp(to)}"/></c:comp-filter></c:comp-filter></c:filter>`;
    const rows = await this.rows(calendar.url, signal, 1, '<d:getetag/><c:calendar-data/>', filter);
    return rows.map((row) => {
      try {
        const url = trusted(row.href, calendar.url);
        const file = url.pathname.slice(calendar.url.pathname.length);
        const { 'calendar-data': text, getetag: etag } = props(row);
        if (new URL('.', url).href !== calendar.url.href || !/^[A-Za-z0-9_-]{1,59}\.ics$/u.test(file) || !text) return undefined;
        return { file: file.slice(0, -4), text, etag };
      } catch { return undefined; }
    });
  }

  async get(url: URL, signal: AbortSignal) {
    const response = await this.request(url, 'GET', signal, {});
    return { text: await boundedText(response), etag: response.headers.get('etag') ?? undefined };
  }

  async write(url: URL, text: string | undefined, tag: string | undefined, signal: AbortSignal) {
    const response = await this.request(url, text === undefined ? 'DELETE' : 'PUT', signal, {
      ...(tag === undefined ? { 'If-None-Match': '*' } : { 'If-Match': tag }),
      'Content-Type': 'text/calendar; charset=utf-8',
    }, text);
    await response.body?.cancel();
    if (![200, 201, 204].includes(response.status)) throw unavailable(response.status);
  }
}
