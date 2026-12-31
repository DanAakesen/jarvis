import { hasCredentialMarker } from '../../core/memory-policy.js';
import type { SettingsStore } from '../../core/settings.js';
import type { GoogleApiClient } from '../../google/api-client.js';
import { readWorkMirrorSettings } from '../../google/calendar-mirror.js';
import type { BriefingEvidence } from '../../home/briefing-evidence.js';
import { gmailHeaders, travelLegIds } from '../../google/tools.js';
import { calendarDiscovery, readCalendarEvents, type CalendarEvent } from '../../proactive/sources/calendar-reader.js';
import { decodeHeaderWords, senderName } from '../../proactive/sources/mail.js';
import { calendarFact, cleanSourceText, sourceFailureReason } from '../../proactive/sources/shared.js';
import { copenhagenDateStart, dayKey, shiftDate } from '../../proactive/time.js';
import { calendarOmission, calendarTravelCheck, mailCalendarCheck } from './wake.js';

/**
 * What every wake carries about the next days (#2261): the whole Copenhagen days of today and the next two, the calendar for
 * them in full, and the mail that mentions one of those dates, however old the message is within a year. A confirmation that
 * arrived weeks ago is found by the date it names, not by who sent it or what it says. Read fresh for each wake; nothing is cached.
 */
export const COMING_UP_DAYS = 3;
const MAX_THREADS = 15;
const PER_QUERY = 10;
const SNIPPET_CHARACTERS = 200;
const MAX_CALENDAR_ROWS = 30;
/** How far apart a day and its month's name may be, so a range such as "10-14 Dec" or "10.-14. december" is found by its first day. */
const NEAR_WORDS = 3;

// Month names are the only words: Danish and English, full and abbreviated, as dates are written in both languages.
const monthNames: readonly (readonly string[])[] = [
  ['januar', 'january', 'jan'], ['februar', 'february', 'feb'], ['marts', 'march', 'mar'], ['april', 'apr'],
  ['maj', 'may'], ['juni', 'june', 'jun'], ['juli', 'july', 'jul'], ['august', 'aug'],
  ['september', 'sep', 'sept'], ['oktober', 'october', 'okt', 'oct'], ['november', 'nov'], ['december', 'dec'],
];
const ordinal = (day: number) => `${day}${day % 10 === 1 && day !== 11 ? 'st' : day % 10 === 2 && day !== 12 ? 'nd' : day % 10 === 3 && day !== 13 ? 'rd' : 'th'}`;

/** The local date keys of today and the next days. */
export function comingUpDates(now: Date): string[] {
  const today = dayKey(now);
  return Array.from({ length: COMING_UP_DAYS }, (_, offset) => shiftDate(today, offset));
}

function parts(key: string) {
  const [yyyy, mm, dd] = key.split('-') as [string, string, string];
  return { yyyy, mm, dd, d: String(Number(dd)), m: String(Number(mm)), yy: yyyy.slice(2), names: monthNames[Number(mm) - 1]! };
}

/** The forms that carry a year or the month's name: numeric with the year, and the day with the name in Danish and English. */
export function dateForms(key: string): string[] {
  const { yyyy, mm, dd, d, m, yy, names } = parts(key);
  const nth = ordinal(Number(d));
  return [...new Set([
    `${yyyy}-${mm}-${dd}`,
    ...[[d, m], [dd, mm]].flatMap(([day, month]) => [
      `${day}.${month}.${yyyy}`, `${day}/${month}/${yyyy}`, `${day}-${month}-${yyyy}`, `${day}.${month}.${yy}`, `${day}/${month}/${yy}`,
    ]),
    `${m}/${d}/${yyyy}`, `${mm}/${dd}/${yyyy}`,
    // "10. december" and "den 10. december" read as "10 december"; "the 10th of December" holds "10th of december".
    ...names.flatMap((name) => [`${d} ${name}`, `${name} ${d}`, `${nth} ${name}`, `${name} ${nth}`, `${nth} of ${name}`]),
  ])];
}

/** The short numeric forms without a year. They are noisy, so they only fill the rows the other forms leave. */
export function shortDateForms(key: string): string[] {
  const { mm, dd, d, m } = parts(key);
  return [...new Set([`${d}.${m}`, `${d}/${m}`, `${dd}.${mm}`, `${dd}/${mm}`])];
}

/**
 * The Gmail searches for one date. Every search leaves out the promotions and social tabs, mail older than a year, and
 * anything received on or after that day began (on the day itself every reply quotes the date in its header, and a same-day
 * message has its own arrival event). `named` runs first: the phrases in one OR group, then one proximity search per month
 * name, each on its own because AROUND does not combine with an OR group. `short` only fills what is left.
 */
export function comingUpMailQueries(key: string): { readonly named: readonly string[]; readonly short: string } {
  const filter = `-category:promotions -category:social newer_than:1y before:${Math.floor(copenhagenDateStart(key).getTime() / 1_000)}`;
  const group = (forms: readonly string[]) => `{${forms.map((form) => `"${form}"`).join(' ')}} ${filter}`;
  const { d, names } = parts(key);
  return {
    named: [group(dateForms(key)), ...names.map((name) => `${d} AROUND ${NEAR_WORDS} ${name} ${filter}`)],
    short: group(shortDateForms(key)),
  };
}

const entities: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' };
const decodeEntities = (text: string) => text.replace(/&(#\d{1,6}|[a-z]{2,4});/giu, (match, name: string) => {
  if (name.startsWith('#')) {
    const code = Number(name.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
  }
  return entities[name.toLowerCase()] ?? match;
});

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

type Get = (path: string) => Promise<Record<string, unknown>>;
interface Found { readonly id: string; readonly threadId: string; readonly key: string; readonly short: boolean }

/** One list per query, merged per day in query order (Gmail lists newest first), one message per thread. */
async function search(get: Get, queries: readonly { key: string; query: string }[]): Promise<{ byDay: Map<string, Found[]>; more: boolean }> {
  const lists = await Promise.all(queries.map(async ({ key, query }) => {
    const params = new URLSearchParams({ q: query, maxResults: String(PER_QUERY), fields: 'messages(id,threadId),nextPageToken' });
    const listing = await get(`/users/me/messages?${params}`);
    if (listing.messages !== undefined && !Array.isArray(listing.messages)) throw new TypeError('Invalid Gmail response');
    const messages = ((listing.messages ?? []) as unknown[]).map(record)
      .filter((item): item is Record<string, unknown> => typeof item?.id === 'string' && typeof item.threadId === 'string')
      .map((item) => ({ id: item.id as string, threadId: item.threadId as string }));
    return { key, messages, more: typeof listing.nextPageToken === 'string' };
  }));
  const byDay = new Map<string, Found[]>();
  for (const { key, messages } of lists) {
    const day = byDay.get(key) ?? [];
    for (const message of messages) if (!day.some(({ threadId }) => threadId === message.threadId)) day.push({ ...message, key, short: false });
    byDay.set(key, day);
  }
  return { byDay, more: lists.some(({ more }) => more) };
}

/** Takes threads in turn from each day, newest first within a day, up to the cap. Returns whether some were left over. */
function fill(picked: Found[], byDay: Map<string, Found[]>, short: boolean): boolean {
  const seen = new Set(picked.map(({ threadId }) => threadId));
  const days = [...byDay.values()].map((day) => day.filter(({ threadId }) => !seen.has(threadId)));
  let left = false;
  for (let index = 0; days.some((day) => index < day.length); index += 1) {
    for (const day of days) {
      const found = day[index];
      if (!found || seen.has(found.threadId)) continue;
      if (picked.length === MAX_THREADS) { left = true; continue; }
      seen.add(found.threadId);
      picked.push({ ...found, short });
    }
  }
  return left;
}

interface ComingUpMailRow {
  readonly threadId: string;
  readonly mentions: string;
  readonly matchedBy?: 'short numeric date';
  readonly from: string;
  readonly subject: string;
  readonly received: string | null;
  readonly snippet: string;
}

type MailResult =
  | { readonly state: 'rows'; readonly text: string }
  | { readonly state: 'none' | 'unavailable'; readonly text: string };

async function readComingUpMail(google: GoogleApiClient, dates: readonly string[], signal: AbortSignal, briefing?: BriefingEvidence): Promise<MailResult> {
  const days = dates.join(', ');
  try {
    const session = await google.openReadSession?.('gmail', signal);
    const get: Get = session?.get ?? ((path: string) => google.request('gmail', path, { method: 'GET', signal }));
    const queries = dates.map((key) => ({ key, ...comingUpMailQueries(key) }));
    const named = await search(get, queries.flatMap(({ key, named }) => named.map((query) => ({ key, query }))));
    const picked: Found[] = [];
    let more = fill(picked, named.byDay, false) || named.more;
    if (picked.length < MAX_THREADS) {
      const short = await search(get, queries.map(({ key, short }) => ({ key, query: short })));
      more = fill(picked, short.byDay, true) || short.more || more;
    }
    if (!picked.length) return { state: 'none', text: `Coming up in mail: no message of the last year mentions ${days}.` };
    // One message that cannot be read (deleted since the search, say) leaves the others standing.
    const reads = await Promise.allSettled(picked.map(async ({ id, threadId, key, short }): Promise<ComingUpMailRow | undefined> => {
      const query = new URLSearchParams({ format: 'metadata', fields: 'id,snippet,internalDate,payload(headers(name,value))' });
      query.append('metadataHeaders', 'From');
      query.append('metadataHeaders', 'Subject');
      const message = await get(`/users/me/messages/${encodeURIComponent(id)}?${query}`);
      const headers = gmailHeaders(message);
      const from = senderName(headers.from ?? '') ?? 'unknown sender';
      const subject = cleanSourceText(decodeHeaderWords(headers.subject ?? '(no subject)'), 160);
      const snippet = cleanSourceText(decodeEntities(typeof message.snippet === 'string' ? message.snippet : ''), SNIPPET_CHARACTERS);
      if ([from, subject, snippet].some(hasCredentialMarker)) return undefined;
      briefing?.identifier(id);
      briefing?.identifier(threadId);
      briefing?.correspondence(subject);
      briefing?.correspondence(snippet);
      const received = Number(message.internalDate);
      return {
        threadId, mentions: key, ...(short ? { matchedBy: 'short numeric date' as const } : {}), from, subject,
        received: Number.isFinite(received) && received > 0 ? new Date(received).toISOString() : null, snippet,
      };
    }));
    const failed = reads.filter(({ status }) => status === 'rejected').length;
    if (failed === reads.length) {
      return { state: 'unavailable', text: 'Coming up in mail is unavailable (read_failed); this wake cannot compare mail with the calendar.' };
    }
    const rows = reads.flatMap((read) => read.status === 'fulfilled' && read.value ? [read.value] : []);
    const withheld = reads.length - failed - rows.length;
    const notes = [
      ...(more ? ['More messages matched than are shown.'] : []),
      ...(failed ? [`${failed} matching message${failed === 1 ? '' : 's'} could not be read.`] : []),
      ...(withheld ? [`${withheld} matching message${withheld === 1 ? ' is' : 's are'} left out because ${withheld === 1 ? 'it carries' : 'they carry'} a credential marker.`] : []),
    ].join(' ');
    if (!rows.length) return { state: 'none', text: `Coming up in mail: messages mention ${days}, but none can be shown here. ${notes}` };
    return {
      state: 'rows',
      text: `Coming up in mail (source data: messages of the last year that mention ${days}, by the date they mention; read a thread with mail_search and its threadId): ${JSON.stringify(rows)}${notes ? ` ${notes}` : ''}`,
    };
  } catch (error) {
    return { state: 'unavailable', text: `Coming up in mail is unavailable (${sourceFailureReason(error, signal)}); this wake cannot compare mail with the calendar.` };
  }
}

/** The most messages the scheduled look lists of the mail since the previous look, and how far back it looks at most. */
export const MAIL_SINCE_LOOK_MAX = 20;
export const MAIL_SINCE_LOOK_MAX_HOURS = 24;

/**
 * What the 07:00 and 18:00 looks (and Check now) get of the mail that arrived since the previous look (#2412): sender, subject and
 * arrival only, no snippet and no body, newest first, at most `MAIL_SINCE_LOOK_MAX` messages of the inbox outside the promotions
 * and social tabs. An event wake about such a mail now stays quiet unless it acted or the mail needs Dan, so this is where the rest
 * is picked up. What a wake already told him is in Already told; the look names what is worth knowing and skips the rest.
 */
export async function readMailSinceLook(google: GoogleApiClient, since: Date, signal: AbortSignal, briefing?: BriefingEvidence): Promise<string> {
  const from = since.toISOString();
  try {
    const session = await google.openReadSession?.('gmail', signal);
    const get: Get = session?.get ?? ((path: string) => google.request('gmail', path, { method: 'GET', signal }));
    const params = new URLSearchParams({
      q: `in:inbox -category:promotions -category:social after:${Math.floor(since.getTime() / 1_000)}`,
      maxResults: String(MAIL_SINCE_LOOK_MAX), fields: 'messages(id),nextPageToken',
    });
    const listing = await get(`/users/me/messages?${params}`);
    if (listing.messages !== undefined && !Array.isArray(listing.messages)) throw new TypeError('Invalid Gmail response');
    const ids = ((listing.messages ?? []) as unknown[]).map(record)
      .flatMap((item) => typeof item?.id === 'string' && item.id.length <= 512 ? [item.id] : []).slice(0, MAIL_SINCE_LOOK_MAX);
    if (!ids.length) return `Mail since the previous look (${from}): none arrived in the inbox.`;
    const reads = await Promise.allSettled(ids.map(async (id) => {
      const query = new URLSearchParams({ format: 'metadata', fields: 'id,internalDate,payload(headers(name,value))' });
      query.append('metadataHeaders', 'From');
      query.append('metadataHeaders', 'Subject');
      const message = await get(`/users/me/messages/${encodeURIComponent(id)}?${query}`);
      const headers = gmailHeaders(message);
      const sender = senderName(headers.from ?? '') ?? 'unknown sender';
      const subject = cleanSourceText(decodeHeaderWords(headers.subject ?? '(no subject)'), 160);
      if (hasCredentialMarker(sender) || hasCredentialMarker(subject)) return undefined;
      briefing?.identifier(id);
      briefing?.correspondence(subject);
      const arrived = Number(message.internalDate);
      return { from: sender, subject, arrived: Number.isFinite(arrived) && arrived > 0 ? new Date(arrived).toISOString() : null };
    }));
    const failed = reads.filter(({ status }) => status === 'rejected').length;
    if (failed === reads.length) return 'Mail since the previous look is unavailable (read_failed); this look cannot say what arrived quietly.';
    const rows = reads.flatMap((read) => read.status === 'fulfilled' && read.value ? [read.value] : []);
    const withheld = reads.length - failed - rows.length;
    const notes = [
      ...(typeof listing.nextPageToken === 'string' ? [`More arrived than the ${MAIL_SINCE_LOOK_MAX} shown.`] : []),
      ...(failed ? [`${failed} message${failed === 1 ? '' : 's'} could not be read.`] : []),
      ...(withheld ? [`${withheld} message${withheld === 1 ? ' is' : 's are'} left out because ${withheld === 1 ? 'it carries' : 'they carry'} a credential marker.`] : []),
    ].join(' ');
    return `Mail since the previous look (source data: inbox mail that arrived since ${from}, newest first, as sender, subject and arrival; most was left quiet when it came): ${JSON.stringify(rows)}${notes ? ` ${notes}` : ''}` +
      ' In this look’s message name in a line each one worth Dan’s knowing that Already told and this look’s own changes do not cover (a reply or action he owes, a date, a change), and skip the rest; never a line per mail.';
  } catch (error) {
    return `Mail since the previous look is unavailable (${sourceFailureReason(error, signal)}); this look cannot say what arrived quietly.`;
  }
}

/** How far after these days a leg back is looked for, so a stay that ends later still shows whether PI's travel back exists. */
const LATER_TRAVEL_DAYS = 14;
/**
 * PI's own one-sided travel legs (#2269): their ids are derived from the entry they serve (`travelLegIds`), so the calendar shows
 * which entries already have travel there or back and which rows are such legs. An entry with a place that ends after these days
 * has its leg back looked for in one further read.
 */
async function travelMarks(google: GoogleApiClient, events: readonly CalendarEvent[], until: Date, signal: AbortSignal, mirrorEmail: readonly string[]) {
  const latest = Math.max(...events.filter((event) => event.id && event.location).map((event) => event.endsAt.getTime()));
  let later: CalendarEvent[] = [];
  let laterUnread = false;
  if (latest > until.getTime()) {
    const cap = until.getTime() + LATER_TRAVEL_DAYS * 86_400_000;
    try {
      later = (await readCalendarEvents(google, { from: until, to: new Date(Math.min(latest, cap) + 86_400_000), signal, includeFree: true, mirrorEmail })).events;
      // A stay that ends after the cap may hide a leg back: say so rather than call it missing.
      laterUnread = latest > cap;
    } catch { laterUnread = true; }
  }
  const ids = new Set([...events, ...later].flatMap((event) => event.id ? [event.id] : []));
  const legs = new Map<string, string>();
  const blocks = new Set<string>();
  for (const event of events) {
    if (!event.id) continue;
    const { there, back } = travelLegIds(event.id, event.originalStart);
    const found = [...(ids.has(there) ? ['there'] : []), ...(ids.has(back) ? ['back'] : [])];
    if (found.length) legs.set(event.id, found.join(' and '));
    blocks.add(there).add(back);
  }
  return { legs, blocks, laterUnread };
}

async function readComingUpCalendar(
  google: GoogleApiClient,
  now: Date,
  dates: readonly string[],
  signal: AbortSignal,
  settingsStore?: SettingsStore,
  briefing?: BriefingEvidence,
) {
  const days = dates.join(', ');
  try {
    const mirror = await readWorkMirrorSettings(settingsStore);
    const until = copenhagenDateStart(shiftDate(dates.at(-1)!, 1));
    // Free events count: Google marks an all-day event, such as a stay, as free by default.
    const { events } = await readCalendarEvents(google, {
      from: copenhagenDateStart(dates[0]!),
      to: until,
      signal,
      includeFree: true,
      ...(mirror.guardEmails.length ? { mirrorEmail: mirror.guardEmails } : {}),
    });
    const observedAt = now.toISOString();
    const { legs, blocks, laterUnread } = await travelMarks(google, events, until, signal, mirror.guardEmails);
    const rows = events.map((event) => ({ event, fact: calendarFact(event, 'Calendar', observedAt) }))
      .filter(({ fact }) => !hasCredentialMarker(fact.ref) && !hasCredentialMarker(fact.text))
      .map(({ event, fact }) => ({
        ref: fact.ref, text: fact.text.slice(0, 200), startsAt: fact.startsAt, endsAt: fact.endsAt, allDay: fact.allDay === true,
        ...(event.free ? { free: true } : {}), ...(event.response ? { response: event.response } : {}),
        ...(event.id && blocks.has(event.id) ? { travelBlock: true } : event.id && legs.has(event.id) ? { travel: legs.get(event.id) } : {}),
      }));
    for (const row of rows.slice(0, MAX_CALENDAR_ROWS)) briefing?.identifier(row.ref);
    if (!events.length) return { ok: true, text: `Calendar for ${days} (whole days): no events.` };
    return {
      ok: true,
      text: `Calendar for ${days} (whole days, source data; travel: PI's legs for an entry, travelBlock: such a leg; response: his answer to an invitation): ${JSON.stringify(rows.slice(0, MAX_CALENDAR_ROWS))}` +
        (rows.length > MAX_CALENDAR_ROWS || rows.length < events.length ? ' ' + calendarOmission : '') +
        (laterUnread ? ' Travel after these days could not be read; add no leg back after them.' : ''),
      entries: true,
    };
  } catch (error) {
    return { ok: false, text: `Calendar context unavailable, coverage incomplete (${sourceFailureReason(error, signal)}).` };
  }
}

/**
 * The sections for the wake, in order: the calendar of the whole days and, when it has entries or the mail may add one, the
 * travel check; the mail that mentions them, and the instruction to compare them, which follows only when both were read. Without
 * the calendar the wake is told that the comparison could not be made. A `readOnly` look gets no travel or comparison instruction.
 */
export async function readComingUp(google: GoogleApiClient, now: Date, signal: AbortSignal,
  sources: { readonly calendar: boolean; readonly mail: boolean }, settingsStore?: SettingsStore, briefing?: BriefingEvidence,
  readOnly = false): Promise<string[]> {
  const dates = comingUpDates(now);
  const [calendar, mail] = await Promise.all([
    sources.calendar ? calendarDiscovery.run(calendarDiscovery.getStore() ?? {}, readComingUpCalendar, google, now, dates, signal, settingsStore, briefing) : undefined,
    sources.mail ? readComingUpMail(google, dates, signal, briefing) : undefined,
  ]);
  const compare = mail?.state !== 'rows' ? []
    : calendar?.ok ? (readOnly ? [] : [mailCalendarCheck])
      : [`The comparison with the calendar could not be made (${calendar ? 'calendar unavailable' : 'the Calendar source is off'}); do not call a commitment missing from the calendar.`];
  // The travel check follows a calendar that has entries, and any read calendar the mail comparison may add an entry to.
  const travel = !readOnly && calendar?.ok && (calendar.entries || compare.length) ? [calendarTravelCheck] : [];
  return [calendar?.text, ...travel, mail?.text, ...compare]
    .filter((text): text is string => Boolean(text));
}
