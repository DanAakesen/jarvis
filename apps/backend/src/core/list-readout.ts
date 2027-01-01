/**
 * One way for a tool that returns a list to say, in plain words, what a successful read found when the model never wrote its answer.
 * The tool declares only what its items are called and which typed fields name one; the count, the bound, the omissions, the
 * difference between "none" and "could not see all of it" and both languages are the same for every tool, so a tool registered
 * tomorrow gets an honest answer without its own wording. The words come from the recorded result alone and are never sent to the
 * model, logged or stored apart from the reply Dan gets. A result that is not exactly a list gives nothing.
 */
import type { JarvisTool } from './tool-registry.js';
import { DEFAULT_OWNER_TIME_ZONE, localDateKey } from './windows-show-data-time.js';

export type ReadoutLanguage = 'da' | 'en';

const maxItems = 200;
const shownItems = 6;
const maxPart = 60;
const dayNumber = /^(\d{4})-(\d{2})-(\d{2})$/u;

interface Noun { readonly one: string; readonly many: string }

export interface ListReadoutSpec {
  /** The result key that holds the list. */
  readonly items: string;
  /** What the items are called in each language: `one` after the number 1, `many` after any other count. */
  readonly noun: Readonly<Record<ReadoutLanguage, Noun>>;
  /**
   * The short typed parts that name one item, such as a subject and a sender. Take them from named fields only, never from a body,
   * a snippet or the whole item. Each part is cleaned and kept short here; a blank part is dropped. Omit it for a list whose items
   * carry only content that must not be read out (a queue's messages): the items are then counted and not named. A list of plain
   * strings, such as queue names, is named by the strings themselves.
   */
  readonly describe?: (item: Record<string, unknown>, language: ReadoutLanguage) => readonly unknown[];
  /** The result key for the full count when the tool returns only a page of it. */
  readonly total?: string;
  /**
   * The result keys that say a page is not the whole list: `hasMore: true`, or a next-page cursor, token or offset that is not null.
   * Without a total, such a list is told as cut off, and an empty one is never "none". Without this option the key is `truncated`;
   * give `[]` when `truncated` covers more than the list (a clipped patch) and say that through `incomplete` instead.
   */
  readonly more?: readonly string[];
  /**
   * The most items one call returns without saying so, such as a `TOP (100)` in a query: a list that reaches it may have been cut
   * off. Declare it only for a tool that has no `more` or `truncated` signal of its own.
   */
  readonly bound?: number;
  /**
   * A tool's own typed sign that part of the source could not be read, beyond a `partial: true` flag in the result: an unavailable
   * source, a clipped page, a search that does not prove absence. It is told as "may be incomplete", and an empty list is then
   * never "none". Read typed fields only.
   */
  readonly incomplete?: (result: Record<string, unknown>) => boolean;
}

interface Wording {
  readonly noName: string;
  readonly found: (count: number, noun: string) => string;
  readonly none: (noun: string) => string;
  readonly noneUnknown: (noun: string) => string;
  readonly restNotListed: (shown: number, rest: number) => string;
  readonly cutOff: (count: number, noun: string) => string;
  readonly partial: string;
}

/** Said when a read, or what was shown of it, leaves something out. */
export const partialNote: Readonly<Record<ReadoutLanguage, string>> = {
  en: 'Some of it could not be read, so this may be incomplete.',
  da: 'Noget kunne ikke læses, så det kan være ufuldstændigt.',
};

/** Fixed words per language. Nothing from the tool, the model or the owner is put into them except the item parts themselves. */
const wording: Record<ReadoutLanguage, Wording> = {
  en: {
    noName: 'no title',
    found: (count, noun) => `I found ${count} ${noun}.`,
    none: noun => `I found no ${noun}.`,
    noneUnknown: noun => `I couldn't see all of them, so I can't say there are no ${noun}.`,
    restNotListed: (shown, rest) => `That is only the first ${shown}; ${rest} more ${rest === 1 ? 'is' : 'are'} not listed.`,
    cutOff: (count, noun) => `The list was cut off at ${count} ${noun}, so there may be more.`,
    partial: partialNote.en,
  },
  da: {
    noName: 'uden titel',
    found: (count, noun) => `Jeg fandt ${count} ${noun}.`,
    none: noun => `Jeg fandt ingen ${noun}.`,
    noneUnknown: noun => `Jeg kunne ikke se dem alle, så jeg kan ikke sige, at der ingen ${noun} er.`,
    restNotListed: (shown, rest) => `Det er kun de første ${shown}; der er ${rest === 1 ? 'én mere' : `${rest} flere`}, som ikke er nævnt.`,
    cutOff: (count, noun) => `Listen blev afkortet ved ${count} ${noun}, så der kan være flere.`,
    partial: partialNote.da,
  },
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * A text from another person or a note is data: drop control, formatting and markup characters and keep it short. A blank or
 * non-text value gives `fallback`.
 */
export function readoutText(value: unknown, fallback = '', max = maxPart): string {
  const text = typeof value === 'string'
    ? value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}[\]<>`]/gu, ' ').replace(/\s+/gu, ' ').trim()
    : '';
  if (!text) return fallback;
  const characters = Array.from(text);
  return characters.length > max ? `${characters.slice(0, max - 1).join('').trimEnd()}…` : text;
}

/** A whole date (`YYYY-MM-DD`) said as a weekday, day and month in the owner's language, or undefined when it is not one. */
export function spokenDay(value: unknown, language: ReadoutLanguage): string | undefined {
  const match = typeof value === 'string' ? dayNumber.exec(value) : null;
  if (!match) return undefined;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (date.getUTCFullYear() !== Number(match[1]) || date.getUTCMonth() !== Number(match[2]) - 1 || date.getUTCDate() !== Number(match[3])) {
    return undefined;
  }
  const parts = new Intl.DateTimeFormat(language === 'da' ? 'da-DK' : 'en-GB', {
    timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric',
  }).formatToParts(date);
  const part = (type: string) => parts.find(candidate => candidate.type === type)?.value ?? '';
  return language === 'da' ? `${part('weekday')} den ${part('day')}. ${part('month')}` : `${part('weekday')} ${part('day')} ${part('month')}`;
}

/**
 * The day an ISO instant falls on in the owner's default zone, said like `spokenDay`. A readout has no request, so it cannot see a
 * configured zone: the day can be off by one for an instant close to midnight when Dan has set another one.
 */
export function spokenInstantDay(value: unknown, language: ReadoutLanguage): string | undefined {
  const instant = typeof value === 'string' && value.length <= 40 ? new Date(value) : undefined;
  return instant && Number.isFinite(instant.getTime())
    ? spokenDay(localDateKey(instant, DEFAULT_OWNER_TIME_ZONE), language) : undefined;
}

const endsSentence = /[.!?…]$/u;

/** A next-page cursor, token or offset, or a `hasMore` flag, that says the page is not the whole list. */
const signalsMore = (value: unknown): boolean =>
  value === true || (typeof value === 'string' && value !== '') || typeof value === 'number' || (value !== null && typeof value === 'object');

/**
 * The readout of a tool whose successful result holds a list. It says how many were found (the full count when the tool returned
 * one page of it), names the first few, and says plainly what it leaves out: the rest are counted and marked as not listed, a list
 * the tool cut off may have more, and an empty list is "none" only when the tool did not stop early. A result with no list, a list of
 * anything but objects (or, without `describe`, plain strings) or an impossible count is not an answer, and gives undefined.
 */
export function listReadout(spec: ListReadoutSpec): NonNullable<JarvisTool['readout']> {
  return (result, _input, language = 'en') => {
    try {
      if (!isRecord(result)) return undefined;
      const list = result[spec.items];
      if (!Array.isArray(list) || list.length > maxItems) return undefined;
      if (!list.every(item => isRecord(item) || (spec.describe === undefined && typeof item === 'string'))) return undefined;
      let count = list.length;
      // A tool that reports the full count has said exactly how much it left out, so "there may be more" would be wrong.
      let exact = false;
      if (spec.total !== undefined && result[spec.total] !== undefined) {
        const total = result[spec.total];
        if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < list.length) return undefined;
        count = total;
        exact = true;
      }
      const lang: ReadoutLanguage = language === 'da' ? 'da' : 'en';
      const words = wording[lang];
      const noun = spec.noun[lang];
      const cutOff = !exact && (
        (spec.more === undefined ? result.truncated === true : spec.more.some(key => signalsMore(result[key]))) ||
        (spec.bound !== undefined && list.length >= spec.bound)
      );
      const unread = result.partial === true || spec.incomplete?.(result) === true;
      if (count === 0) return unread || cutOff ? words.noneUnknown(noun.many) : words.none(noun.many);
      const sentences = [words.found(count, count === 1 ? noun.one : noun.many)];
      const naming = spec.describe !== undefined || list.every(item => typeof item === 'string');
      const shown = naming ? Math.min(shownItems, list.length) : 0;
      for (const item of list.slice(0, shown)) {
        const parts = typeof item === 'string' ? [item] : spec.describe?.(item as Record<string, unknown>, lang) ?? [];
        const line = parts.map(part => readoutText(part)).filter(Boolean).join(', ') || words.noName;
        sentences.push(endsSentence.test(line) ? line : `${line}.`);
      }
      if (naming && count > shown) sentences.push(words.restNotListed(shown, count - shown));
      if (cutOff) sentences.push(words.cutOff(list.length, list.length === 1 ? noun.one : noun.many));
      if (unread) sentences.push(words.partial);
      return sentences.join(' ');
    } catch {
      return undefined;
    }
  };
}
