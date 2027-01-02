import { hasCredentialMarker } from '../../core/memory-policy.js';

/**
 * What an event is about, in a few plain words: the one text the priority scorer and the PI wake read besides the labels.
 * It lives in the event's `detail.content`, so it needs no column. It is the owner's own data: it stays in the event
 * row and goes to the model calls that already see such data, and it never reaches a log, a test fixture or a document.
 * A producer states only what its source really carries; it never states a judgement.
 */
export const EVENT_CONTENT_KEY = 'content';
/** UTF-8 bytes, so a burst of events cannot grow one scoring call past a known size whatever the language of the text. */
export const EVENT_CONTENT_MAX_BYTES = 400;
const SEPARATOR = ' | ';

function plain(value: string, maxChars: number): string {
  return Array.from(value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/gu, ' ').trim()).slice(0, maxChars).join('');
}

/** A value as one clipped plain line, for a part that has no label of its own. */
export function contentText(value: string | null | undefined, maxChars: number): string | undefined {
  const text = value ? plain(value, maxChars) : '';
  return text || undefined;
}

function clipBytes(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  let result = '';
  for (const character of value) {
    // Leave room for the three-byte ellipsis.
    if (Buffer.byteLength(result + character, 'utf8') > maxBytes - 3) break;
    result += character;
  }
  return `${result.trimEnd()}…`;
}

/** One labelled part of the summary, clipped on its own so a long subject cannot push out the rest. Empty when the value is. */
export function contentField(label: string, value: string | null | undefined, maxChars: number): string | undefined {
  const text = value ? plain(value, maxChars) : '';
  return text ? `${label}: ${text}` : undefined;
}

const dayOnly = /^\d{4}-\d{2}-\d{2}$/u;

/**
 * A calendar entry's time as content parts. Google's all-day end is the first day after the entry, so an all-day span is
 * named by the days it covers. Stored instants and dedupe keys keep the provider's values.
 */
export function calendarSpanContent(start: string | undefined, end: string | undefined): (string | undefined)[] {
  if (!start || !dayOnly.test(start)) return [start ? `Starts: ${start}` : undefined, end ? `Ends: ${end}` : undefined];
  const after = end && dayOnly.test(end) ? Date.parse(end) : Number.NaN;
  const last = Number.isFinite(after) ? new Date(after - 86_400_000).toISOString().slice(0, 10) : start;
  return [last > start ? `All day: ${start} through ${last} (last day included)` : `All day: ${start}`];
}

/**
 * Joins the parts into one bounded plain-text line. A part that looks like a credential is left out, never carried on.
 * Returns undefined when nothing is left, so an event with no content simply has none.
 */
export function eventContent(...parts: readonly (string | null | undefined)[]): string | undefined {
  const kept = parts.flatMap((part) => {
    const text = part ? plain(part, EVENT_CONTENT_MAX_BYTES) : '';
    return text && !hasCredentialMarker(text) ? [text] : [];
  });
  return kept.length > 0 ? clipBytes(kept.join(SEPARATOR), EVENT_CONTENT_MAX_BYTES) : undefined;
}

/** The content of a stored or incoming detail, re-bounded because the detail is also written by older code paths. */
export function contentOf(detail: Readonly<Record<string, unknown>> | undefined): string | null {
  const value = detail?.[EVENT_CONTENT_KEY];
  return typeof value === 'string' ? eventContent(value) ?? null : null;
}

/** The detail with its content made safe: a non-text or empty value is removed, a text value is cleaned and bounded. */
export function withSafeContent(detail: Record<string, unknown>): Record<string, unknown> {
  if (!(EVENT_CONTENT_KEY in detail)) return detail;
  const rest = { ...detail };
  delete rest[EVENT_CONTENT_KEY];
  const content = contentOf(detail);
  return content ? { ...rest, [EVENT_CONTENT_KEY]: content } : rest;
}
