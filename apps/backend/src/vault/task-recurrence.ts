import { closingMarks, hardLineBreak, parseTodosWithContext } from '../proactive/todo-file.js';
import {
  encodeTaskMetadata,
  readTaskMetadata,
  taskLocalInstant,
  taskLocalParts,
  taskMetadataComment,
} from './task-metadata.js';
import { validTaskDate } from './task-writes.js';

export type RepeatRule =
  | { readonly kind: 'interval'; readonly unit: 'day' | 'week' | 'month' | 'year'; readonly interval: number; readonly whenDone: boolean }
  | { readonly kind: 'weekly-on'; readonly interval: number; readonly weekdayMonIndex: number; readonly whenDone: boolean }
  | { readonly kind: 'monthly-on'; readonly interval: number; readonly dayOfMonth: number; readonly whenDone: boolean };

export type RepeatLineResult =
  | { readonly ok: true; readonly nextLine: string; readonly completedLine: string }
  | { readonly ok: false; readonly message: string };

const WEEKDAY_MON_INDEX: Readonly<Record<string, number>> = {
  monday: 0,
  tuesday: 1,
  wednesday: 2,
  thursday: 3,
  friday: 4,
  saturday: 5,
  sunday: 6,
};

const REPEAT_TERMINATOR = /(?=[📅⏳🛫➕✅❌🔁🏁⏫🔼🔽⏬🔺🆔⛔🕒[]|<!--|\bdue:\s*\d{4}-\d{2}-\d{2}\b|\s+#\S|\s+\^[\w-]+(?=\s|$)|$)/iu;
const DUE_MARKER = /(📅\s*|\[due::\s*|\bdue:\s*)(\d{4}-\d{2}-\d{2})((?:(?:\s+|T)(?:[01]\d|2[0-3]):[0-5]\d)?\]?)/iu;
const CLOCK_MARKER = /🕒\s*([01]\d|2[0-3]):([0-5]\d)/u;
const SCHEDULED_MARKER = /(⏳\s*)(\d{4}-\d{2}-\d{2})/u;
const START_MARKER = /(🛫\s*)(\d{4}-\d{2}-\d{2})/u;
const CREATED_MARKER = /(➕\s*)(\d{4}-\d{2}-\d{2})/u;

export function hasRepeatMark(rawLine: string): boolean {
  return rawLine.replace(taskMetadataComment, '').includes('🔁');
}

function expectedOrdinalSuffix(day: number): string {
  const mod100 = day % 100;
  if (mod100 >= 11 && mod100 <= 13) return 'th';
  switch (day % 10) {
    case 1: return 'st';
    case 2: return 'nd';
    case 3: return 'rd';
    default: return 'th';
  }
}

export function extractRepeatPattern(rawLine: string): { readonly ok: true; readonly pattern: string } | { readonly ok: false; readonly message: string } {
  const cleaned = rawLine.replace(taskMetadataComment, '');
  const marks = [...cleaned.matchAll(/🔁/gu)];
  if (marks.length > 1) {
    return { ok: false, message: 'Only one repeat rule per task is supported. Nothing was changed.' };
  }
  const mark = marks[0];
  if (!mark || mark.index === undefined) {
    return { ok: false, message: 'The repeat mark has no pattern. Nothing was changed.' };
  }
  const after = cleaned.slice(mark.index + mark[0].length);
  const terminator = REPEAT_TERMINATOR.exec(after);
  const pattern = (terminator ? after.slice(0, terminator.index) : after).trim();
  if (!pattern) {
    return { ok: false, message: 'The repeat mark has no pattern. Nothing was changed.' };
  }
  return { ok: true, pattern };
}

export function parseRepeatPattern(rawPattern: string): { readonly ok: true; readonly rule: RepeatRule } | { readonly ok: false; readonly message: string } {
  const unsupported = { ok: false as const, message: `Unsupported repeat pattern "${rawPattern}". Nothing was changed.` };
  const normalized = rawPattern.replace(/\s+/gu, ' ').trim();
  const whenDoneMatch = /\s+when\s+done$/iu.exec(normalized);
  const whenDone = whenDoneMatch !== null;
  const core = (whenDoneMatch ? normalized.slice(0, whenDoneMatch.index) : normalized).trim();

  const intervalMatch = /^every(?:\s+(\d+))?\s+(day|days|week|weeks|month|months|year|years)$/iu.exec(core);
  if (intervalMatch) {
    const rawCount = intervalMatch[1];
    const unitRaw = intervalMatch[2]!.toLowerCase();
    const plural = unitRaw.endsWith('s');
    if (rawCount === undefined && plural) return unsupported;
    const interval = rawCount === undefined ? 1 : Number(rawCount);
    if (!Number.isInteger(interval) || interval < 1 || interval > 999) return unsupported;
    const unit = (plural ? unitRaw.slice(0, -1) : unitRaw) as 'day' | 'week' | 'month' | 'year';
    return { ok: true, rule: { kind: 'interval', unit, interval, whenDone } };
  }

  const weeklyOnMatch = /^every(?:\s+(\d+))?\s+(week|weeks)\s+on\s+([a-z]+)$/iu.exec(core);
  if (weeklyOnMatch) {
    const rawCount = weeklyOnMatch[1];
    const unitRaw = weeklyOnMatch[2]!.toLowerCase();
    if (rawCount === undefined && unitRaw === 'weeks') return unsupported;
    const interval = rawCount === undefined ? 1 : Number(rawCount);
    if (!Number.isInteger(interval) || interval < 1 || interval > 999) return unsupported;
    const weekdayMonIndex = WEEKDAY_MON_INDEX[weeklyOnMatch[3]!.toLowerCase()];
    if (weekdayMonIndex === undefined) return unsupported;
    return { ok: true, rule: { kind: 'weekly-on', interval, weekdayMonIndex, whenDone } };
  }

  const monthlyOnMatch = /^every(?:\s+(\d+))?\s+(month|months)\s+on\s+the\s+(\d{1,2})(st|nd|rd|th)$/iu.exec(core);
  if (monthlyOnMatch) {
    const rawCount = monthlyOnMatch[1];
    const unitRaw = monthlyOnMatch[2]!.toLowerCase();
    if (rawCount === undefined && unitRaw === 'months') return unsupported;
    const interval = rawCount === undefined ? 1 : Number(rawCount);
    if (!Number.isInteger(interval) || interval < 1 || interval > 999) return unsupported;
    const dayOfMonth = Number(monthlyOnMatch[3]);
    const suffix = monthlyOnMatch[4]!.toLowerCase();
    if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31 || suffix !== expectedOrdinalSuffix(dayOfMonth)) {
      return unsupported;
    }
    return { ok: true, rule: { kind: 'monthly-on', interval, dayOfMonth, whenDone } };
  }

  return unsupported;
}

function parseIsoDate(iso: string): { year: number; month: number; day: number } {
  return {
    year: Number(iso.slice(0, 4)),
    month: Number(iso.slice(5, 7)),
    day: Number(iso.slice(8, 10)),
  };
}

function formatIsoDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function dateOrdinal(iso: string): number {
  const { year, month, day } = parseIsoDate(iso);
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

function shiftIsoDate(iso: string, days: number): string {
  const { year, month, day } = parseIsoDate(iso);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function weekdayMonIndex(iso: string): number {
  const { year, month, day } = parseIsoDate(iso);
  return (new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7;
}

function addMonthsClamped(year: number, month: number, day: number, monthsToAdd: number): string {
  const totalMonths = (year * 12 + (month - 1)) + monthsToAdd;
  const nextYear = Math.floor(totalMonths / 12);
  const nextMonth = (totalMonths % 12) + 1;
  const clampedDay = Math.min(day, daysInMonth(nextYear, nextMonth));
  return formatIsoDate(nextYear, nextMonth, clampedDay);
}

export function advanceRepeatDate(baseDate: string, rule: RepeatRule, anchorDay?: number): string {
  const { year, month, day } = parseIsoDate(baseDate);
  if (rule.kind === 'interval') {
    const effectiveDay = anchorDay !== undefined && anchorDay > day && day === daysInMonth(year, month)
      ? anchorDay
      : day;
    switch (rule.unit) {
      case 'day': return shiftIsoDate(baseDate, rule.interval);
      case 'week': return shiftIsoDate(baseDate, rule.interval * 7);
      case 'month': return addMonthsClamped(year, month, effectiveDay, rule.interval);
      case 'year': return addMonthsClamped(year, month, effectiveDay, rule.interval * 12);
    }
  }
  if (rule.kind === 'weekly-on') {
    const baseDow = weekdayMonIndex(baseDate);
    const delta = rule.weekdayMonIndex > baseDow
      ? rule.weekdayMonIndex - baseDow
      : rule.interval * 7 + (rule.weekdayMonIndex - baseDow);
    return shiftIsoDate(baseDate, delta);
  }
  const sameMonthDay = Math.min(rule.dayOfMonth, daysInMonth(year, month));
  if (sameMonthDay > day) return formatIsoDate(year, month, sameMonthDay);
  return addMonthsClamped(year, month, rule.dayOfMonth, rule.interval);
}

/** Inserts ` addition` before any trailing jarvis-task comment, block ID, spacing and line break, all left as written. */
function appendBeforeTrailingMetadata(line: string, addition: string): string {
  const { index } = /(?:\s*<!-- jarvis-task:[A-Za-z0-9_-]{1,16000} -->|\s+\^[\w-]+)*\s*$/u.exec(line.replace(hardLineBreak, ''))!;
  return `${line.slice(0, index)} ${addition}${line.slice(index)}`;
}

/** Removes real done or cancelled fields, each with the one space before it, and nothing else. */
function removeClosingMarks(line: string, signifiers: string): string {
  return closingMarks(line).reduceRight((rest, { signifier, start, end }) => signifiers.includes(signifier)
    ? rest.slice(0, /[ \t]/u.test(rest.charAt(start - 1)) ? start - 1 : start) + rest.slice(end)
    : rest, line);
}

function updateMetadataDueAt(line: string, newDueDate: string, dueTimeFromLine?: string): string {
  const metadata = readTaskMetadata(line);
  if (!metadata.dueAt || !metadata.timeZone) return line;
  const time = dueTimeFromLine ?? taskLocalParts(new Date(metadata.dueAt), metadata.timeZone).time;
  let nextDueAt: string | undefined;
  try {
    nextDueAt = taskLocalInstant(newDueDate, time, metadata.timeZone);
  } catch {
    nextDueAt = undefined;
  }
  const updated = encodeTaskMetadata({ ...metadata, dueAt: nextDueAt });
  return line.replace(taskMetadataComment, updated);
}

function sameIntervalRule(a: RepeatRule, b: RepeatRule): boolean {
  return a.kind === 'interval' && b.kind === 'interval'
    && a.unit === b.unit && a.interval === b.interval && a.whenDone === b.whenDone;
}

/**
 * Infers the original day-of-month anchor from contiguous completed occurrences directly below
 * when a monthly or yearly interval task is currently clamped at month-end (e.g. Jan 31 -> Feb 28 -> Mar 31).
 */
export function inferRepeatAnchorDay(rawLine: string, followingLines: readonly string[]): number | undefined {
  const extracted = extractRepeatPattern(rawLine);
  if (!extracted.ok) return undefined;
  const parsed = parseRepeatPattern(extracted.pattern);
  if (!parsed.ok || parsed.rule.kind !== 'interval' || parsed.rule.whenDone) return undefined;
  if (parsed.rule.unit !== 'month' && parsed.rule.unit !== 'year') return undefined;

  const withoutMeta = rawLine.replace(taskMetadataComment, '');
  const dueMatch = DUE_MARKER.exec(withoutMeta);
  const scheduledMatch = SCHEDULED_MARKER.exec(withoutMeta);
  const primaryDate = dueMatch && validTaskDate(dueMatch[2])
    ? dueMatch[2]
    : scheduledMatch && validTaskDate(scheduledMatch[2]) ? scheduledMatch[2] : undefined;
  if (!primaryDate) return undefined;
  const base = parseIsoDate(primaryDate);
  if (base.day !== daysInMonth(base.year, base.month)) return undefined;

  const baseText = parseTodosWithContext(rawLine, 'task.md')[0]?.text;
  if (baseText === undefined) return undefined;

  let maxDay = base.day;
  const limit = Math.min(followingLines.length, 60);
  for (let i = 0; i < limit; i += 1) {
    const sibling = followingLines[i]!;
    if (!/^\s*[-*]\s+\[[xX]\]\s/u.test(sibling)) break;
    const siblingText = parseTodosWithContext(sibling, 'task.md')[0]?.text;
    if (siblingText !== baseText) break;
    const siblingExtracted = extractRepeatPattern(sibling);
    if (!siblingExtracted.ok) break;
    const siblingParsed = parseRepeatPattern(siblingExtracted.pattern);
    if (!siblingParsed.ok || !sameIntervalRule(parsed.rule, siblingParsed.rule)) break;
    const siblingWithoutMeta = sibling.replace(taskMetadataComment, '');
    const siblingDue = DUE_MARKER.exec(siblingWithoutMeta);
    const siblingScheduled = SCHEDULED_MARKER.exec(siblingWithoutMeta);
    const siblingDate = siblingDue && validTaskDate(siblingDue[2])
      ? siblingDue[2]
      : siblingScheduled && validTaskDate(siblingScheduled[2]) ? siblingScheduled[2] : undefined;
    if (!siblingDate || siblingDate >= primaryDate) break;
    const siblingParts = parseIsoDate(siblingDate);
    if (parsed.rule.unit === 'year' && siblingParts.month !== base.month) break;
    if (siblingParts.day > maxDay) maxDay = siblingParts.day;
  }
  return maxDay > base.day ? maxDay : undefined;
}

/** Ticks a checkbox line and records `today` as its done date. */
export function completeTaskLine(rawLine: string, today: string): string {
  const ticked = rawLine.replace(/^(\s*[-*]\s+\[)[ xX](\])/u, '$1x$2');
  const mark = closingMarks(ticked).filter(({ signifier }) => signifier === '✅').at(-1);
  return mark
    ? `${ticked.slice(0, mark.end - mark.date.length)}${today}${ticked.slice(mark.end)}`
    : appendBeforeTrailingMetadata(ticked, `✅ ${today}`);
}

/**
 * Completes a repeating Obsidian Tasks line: returns the new unticked occurrence
 * (placed directly above) and the ticked line with its done date.
 */
export function completeRepeatingTaskLine(
  rawLine: string,
  today: string,
  options: { readonly anchorDay?: number } = {},
): RepeatLineResult {
  const extracted = extractRepeatPattern(rawLine);
  if (!extracted.ok) return extracted;
  const parsed = parseRepeatPattern(extracted.pattern);
  if (!parsed.ok) return parsed;
  const { rule } = parsed;

  const withoutMeta = rawLine.replace(taskMetadataComment, '');
  const dueMatch = DUE_MARKER.exec(withoutMeta);
  const scheduledMatch = SCHEDULED_MARKER.exec(withoutMeta);
  const startMatch = START_MARKER.exec(withoutMeta);
  if (dueMatch && !validTaskDate(dueMatch[2])) {
    return { ok: false, message: `Invalid due date "${dueMatch[2]}". Nothing was changed.` };
  }
  if (scheduledMatch && !validTaskDate(scheduledMatch[2])) {
    return { ok: false, message: `Invalid scheduled date "${scheduledMatch[2]}". Nothing was changed.` };
  }
  if (startMatch && !validTaskDate(startMatch[2])) {
    return { ok: false, message: `Invalid start date "${startMatch[2]}". Nothing was changed.` };
  }
  const dueDate = dueMatch ? dueMatch[2] : undefined;
  const scheduledDate = scheduledMatch ? scheduledMatch[2] : undefined;
  const startDate = startMatch ? startMatch[2] : undefined;

  const primaryDate = dueDate ?? scheduledDate ?? today;
  const baseDate = rule.whenDone ? today : primaryDate;
  const nextDate = advanceRepeatDate(baseDate, rule, rule.whenDone ? undefined : options.anchorDay);

  const completedLine = completeTaskLine(rawLine, today);

  // Build next unticked occurrence line: preserve text, priority, tags, repeat mark, shift dates.
  // Strip done/cancelled dates, task IDs, and trailing block IDs (even before comments) only at their edit sites.
  let nextLine = removeClosingMarks(rawLine, '✅❌')
    .replace(/^(\s*[-*]\s+\[)[ xX](\])/u, '$1 $2')
    .replace(/[ \t]*🆔\s*[a-z\d-]+(?:\s*,\s*[a-z\d-]+)*/giu, '')
    .replace(/[ \t]+\^[\w-]+(?=(?:[ \t]*<!--[\s\S]*?-->)*[ \t]*$)/gu, '');

  let newDueDate: string | undefined;
  if (dueDate) {
    nextLine = nextLine.replace(DUE_MARKER, `$1${nextDate}$3`);
    newDueDate = nextDate;
    if (scheduledDate) {
      const nextScheduled = shiftIsoDate(nextDate, dateOrdinal(scheduledDate) - dateOrdinal(dueDate));
      nextLine = nextLine.replace(SCHEDULED_MARKER, `$1${nextScheduled}`);
    }
    if (startDate) {
      const nextStart = shiftIsoDate(nextDate, dateOrdinal(startDate) - dateOrdinal(dueDate));
      nextLine = nextLine.replace(START_MARKER, `$1${nextStart}`);
    }
  } else if (scheduledDate) {
    nextLine = nextLine.replace(SCHEDULED_MARKER, `$1${nextDate}`);
    if (startDate) {
      const nextStart = shiftIsoDate(nextDate, dateOrdinal(startDate) - dateOrdinal(scheduledDate));
      nextLine = nextLine.replace(START_MARKER, `$1${nextStart}`);
    }
  } else {
    if (startDate) {
      const nextStart = shiftIsoDate(startDate, dateOrdinal(nextDate) - dateOrdinal(today));
      nextLine = nextLine.replace(START_MARKER, `$1${nextStart}`);
    }
    nextLine = appendBeforeTrailingMetadata(nextLine, `📅 ${nextDate}`);
    newDueDate = nextDate;
  }

  if (CREATED_MARKER.test(nextLine.replace(taskMetadataComment, ''))) {
    nextLine = nextLine.replace(CREATED_MARKER, `$1${today}`);
  }

  if (newDueDate) {
    const dueTimeMatch = DUE_MARKER.exec(nextLine.replace(taskMetadataComment, ''));
    const clockMatch = CLOCK_MARKER.exec(nextLine.replace(taskMetadataComment, ''));
    const dueTimeFromLine = dueTimeMatch?.[3]?.match(/([01]\d|2[0-3]):[0-5]\d/u)?.[0]
      ?? (clockMatch ? `${clockMatch[1]}:${clockMatch[2]}` : undefined);
    nextLine = updateMetadataDueAt(nextLine, newDueDate, dueTimeFromLine);
  }

  return { ok: true, nextLine, completedLine };
}

/** Reopens a completed line without touching any adjacent occurrence line or unrelated spacing. */
export function reopenTaskLine(rawLine: string): string {
  return removeClosingMarks(rawLine, '✅').replace(/^(\s*[-*]\s+\[)[ xX](\])/u, '$1 $2');
}
