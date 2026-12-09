import { hasCredentialMarker } from '../../core/memory-policy.js';
import type { GoogleApiClient } from '../../google/api-client.js';
import { gmailHeaders } from '../../google/tools.js';
import { readCalendarEvents } from '../../proactive/sources/calendar-reader.js';
import { decodeHeaderWords, senderName } from '../../proactive/sources/mail.js';
import { calendarFact, cleanSourceText, sourceFailureReason } from '../../proactive/sources/shared.js';
import { copenhagenDateStart, dayKey, shiftDate } from '../../proactive/time.js';
import { mailCalendarCheck } from './wake.js';

/**
 * What every wake carries about the next days (#2261): the whole Copenhagen days of today and the next two, the calendar for
 * them in full, and the mail that mentions one of those dates, however old the message is. A confirmation that arrived weeks
 * ago is found by the date it names, not by who sent it or what it says. Read fresh for each wake; nothing is cached.
 */
export const COMING_UP_DAYS = 3;
const MAX_THREADS = 8;
const PER_DAY = 8;
const SNIPPET_CHARACTERS = 200;
const MAX_CALENDAR_ROWS = 30;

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

/** The ways a date is written: numeric with and without the year, and with the month's name in Danish and English. */
export function dateForms(key: string): string[] {
  const [yyyy, mm, dd] = key.split('-') as [string, string, string];
  const d = String(Number(dd));
  const m = String(Number(mm));
  const yy = yyyy.slice(2);
  const forms = [
    `${yyyy}-${mm}-${dd}`,
    ...[[d, m], [dd, mm]].flatMap(([day, month]) => [
      `${day}.${month}.${yyyy}`, `${day}/${month}/${yyyy}`, `${day}-${month}-${yyyy}`, `${day}.${month}.${yy}`, `${day}/${month}/${yy}`,
      `${day}.${month}`, `${day}/${month}`,
    ]),
    `${m}/${d}/${yyyy}`, `${mm}/${dd}/${yyyy}`,
    ...monthNames[Number(mm) - 1]!.flatMap((name) => [`${d} ${name}`, `${name} ${d}`, `${ordinal(Number(d))} ${name}`, `${name} ${ordinal(Number(d))}`]),
  ];
  return [...new Set(forms)];
}

/**
 * The Gmail search for one date: any of its written forms, outside the promotions and social tabs, received before that day
 * began (on the day itself every reply quotes the date in its header, and the arrival event carries a same-day message).
 */
export function comingUpMailQuery(key: string): string {
  const before = Math.floor(copenhagenDateStart(key).getTime() / 1_000);
  return `{${dateForms(key).map((form) => `"${form}"`).join(' ')}} -category:promotions -category:social before:${before}`;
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

interface ComingUpMailRow {
  readonly threadId: string;
  readonly mentions: string;
  readonly from: string;
  readonly subject: string;
  readonly received: string | null;
  readonly snippet: string;
}

/** The mail section: one search per day, threads taken in turn from each day, then one metadata read per thread. */
export async function readComingUpMail(google: GoogleApiClient, now: Date, signal: AbortSignal): Promise<string> {
  const dates = comingUpDates(now);
  try {
    const session = await google.openReadSession?.('gmail', signal);
    const get = session?.get ?? ((path: string) => google.request('gmail', path, { method: 'GET', signal }));
    const found = await Promise.all(dates.map(async (key) => {
      const query = new URLSearchParams({ q: comingUpMailQuery(key), maxResults: String(PER_DAY), fields: 'messages(id,threadId),nextPageToken' });
      const listing = await get(`/users/me/messages?${query}`);
      if (listing.messages !== undefined && !Array.isArray(listing.messages)) throw new TypeError('Invalid Gmail response');
      const messages = ((listing.messages ?? []) as unknown[]).map(record)
        .filter((item): item is Record<string, unknown> => typeof item?.id === 'string' && typeof item.threadId === 'string');
      return { key, messages: messages.map((item) => ({ id: item.id as string, threadId: item.threadId as string })), more: typeof listing.nextPageToken === 'string' };
    }));
    // In turn from each day, newest first within a day, one message per thread.
    const picked: { id: string; threadId: string; key: string }[] = [];
    const threads = new Set<string>();
    let more = found.some((day) => day.more);
    for (let index = 0; index < PER_DAY; index += 1) {
      for (const day of found) {
        const message = day.messages[index];
        if (!message || threads.has(message.threadId)) continue;
        if (picked.length === MAX_THREADS) { more = true; continue; }
        threads.add(message.threadId);
        picked.push({ ...message, key: day.key });
      }
    }
    const rows = await Promise.all(picked.map(async ({ id, threadId, key }): Promise<ComingUpMailRow | undefined> => {
      const query = new URLSearchParams({ format: 'metadata', fields: 'id,snippet,internalDate,payload(headers(name,value))' });
      query.append('metadataHeaders', 'From');
      query.append('metadataHeaders', 'Subject');
      const message = await get(`/users/me/messages/${encodeURIComponent(id)}?${query}`);
      const headers = gmailHeaders(message);
      const subject = cleanSourceText(decodeHeaderWords(headers.subject ?? '(no subject)'), 160);
      const snippet = cleanSourceText(decodeEntities(typeof message.snippet === 'string' ? message.snippet : ''), SNIPPET_CHARACTERS);
      if (hasCredentialMarker(subject) || hasCredentialMarker(snippet)) return undefined;
      const received = Number(message.internalDate);
      return {
        threadId, mentions: key, from: senderName(headers.from ?? '') ?? 'unknown sender', subject,
        received: Number.isFinite(received) && received > 0 ? new Date(received).toISOString() : null, snippet,
      };
    }));
    const shown = rows.filter((row): row is ComingUpMailRow => row !== undefined);
    const days = dates.join(', ');
    if (!shown.length) return `Coming up in mail: no message mentions ${days}.`;
    return [
      `Coming up in mail (source data: messages of any age that mention ${days}, by the date they mention; read a thread with mail_search and its threadId): ${JSON.stringify(shown)}${more ? ' More messages matched than are shown.' : ''}`,
      mailCalendarCheck,
    ].join('\n');
  } catch (error) {
    return `Coming up in mail is unavailable (${sourceFailureReason(error, signal)}); this wake cannot compare mail with the calendar.`;
  }
}

/** The calendar of the same whole days, so the comparison can be made from the wake alone. */
export async function readComingUpCalendar(google: GoogleApiClient, now: Date, signal: AbortSignal): Promise<string> {
  const dates = comingUpDates(now);
  const days = dates.join(', ');
  try {
    const events = await readCalendarEvents(google, {
      from: copenhagenDateStart(dates[0]!), to: copenhagenDateStart(shiftDate(dates.at(-1)!, 1)), signal,
    });
    const observedAt = now.toISOString();
    const rows = events.map((event) => calendarFact(event, 'Calendar', observedAt))
      .filter((fact) => !hasCredentialMarker(fact.ref) && !hasCredentialMarker(fact.text))
      .map((fact) => ({ ref: fact.ref, text: fact.text.slice(0, 200), startsAt: fact.startsAt, endsAt: fact.endsAt, allDay: fact.allDay === true }));
    if (!rows.length) return `Calendar for ${days} (whole days): no events.`;
    return `Calendar for ${days} (whole days, source data): ${JSON.stringify(rows.slice(0, MAX_CALENDAR_ROWS))}` +
      (rows.length > MAX_CALENDAR_ROWS ? ` ${rows.length - MAX_CALENDAR_ROWS} later events are not shown.` : '');
  } catch (error) {
    return `Calendar context unavailable (${sourceFailureReason(error, signal)}).`;
  }
}
