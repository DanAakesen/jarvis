import { isProactiveBriefingTimes, isProactiveDigestTimes, proactiveScheduleDefaults } from '@jarvis/contracts';
import type { ProactiveSchedule } from './types.js';

const timeZone = 'Europe/Copenhagen';
const formatter = new Intl.DateTimeFormat('en-GB', {
  timeZone,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export type SlotTime = '07:00' | '18:00';
export type BriefingSlotId = 'morning' | 'evening';
export interface ProactiveSlot {
  key: string;
  slotId: BriefingSlotId;
  localDate: string;
  scheduledTime: string;
  at: Date;
}

export function defaultProactiveSchedule(): ProactiveSchedule {
  return {
    briefingTimes: {
      morning: proactiveScheduleDefaults.briefingTimes.morning,
      evening: proactiveScheduleDefaults.briefingTimes.evening,
    },
    digestTimes: [...proactiveScheduleDefaults.digestTimes],
  };
}

export function isDefaultProactiveSchedule(schedule: ProactiveSchedule | undefined): boolean {
  if (!schedule) return true;
  const defaults = proactiveScheduleDefaults;
  return schedule.briefingTimes.morning === defaults.briefingTimes.morning &&
    schedule.briefingTimes.evening === defaults.briefingTimes.evening &&
    schedule.digestTimes.length === defaults.digestTimes.length &&
    schedule.digestTimes.every((time, index) => time === defaults.digestTimes[index]);
}

export function effectiveProactiveSchedule(schedule: ProactiveSchedule | undefined): ProactiveSchedule {
  if (!schedule) return defaultProactiveSchedule();
  const defaults = defaultProactiveSchedule();
  return {
    briefingTimes: isProactiveBriefingTimes(schedule.briefingTimes)
      ? { morning: schedule.briefingTimes.morning, evening: schedule.briefingTimes.evening }
      : defaults.briefingTimes,
    digestTimes: isProactiveDigestTimes(schedule.digestTimes)
      ? [...schedule.digestTimes]
      : defaults.digestTimes,
  };
}

export function parseProactiveScheduleJson(raw: string | null | undefined): ProactiveSchedule | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const candidate = parsed as { briefingTimes?: unknown; digestTimes?: unknown };
    const defaults = defaultProactiveSchedule();
    const briefingTimes = isProactiveBriefingTimes(candidate.briefingTimes)
      ? { morning: candidate.briefingTimes.morning, evening: candidate.briefingTimes.evening }
      : defaults.briefingTimes;
    const digestTimes = isProactiveDigestTimes(candidate.digestTimes)
      ? [...candidate.digestTimes]
      : defaults.digestTimes;
    const result: ProactiveSchedule = { briefingTimes, digestTimes };
    return isDefaultProactiveSchedule(result) ? undefined : result;
  } catch {
    return undefined;
  }
}

export function isMorningSlotKey(slotKeyValue: string | null | undefined): boolean {
  return Boolean(slotKeyValue && (slotKeyValue.endsWith('T07:00') || slotKeyValue.endsWith('#morn')));
}

export function canonicalBriefingSlotIdentity(slotKeyValue: string | null | undefined): string | null {
  if (!slotKeyValue) return null;
  const match = /^(\d{4}-\d{2}-\d{2})(T07:00|T18:00|#morn|#even)$/u.exec(slotKeyValue);
  if (!match) return null;
  const slotId: BriefingSlotId = match[2] === 'T07:00' || match[2] === '#morn' ? 'morning' : 'evening';
  return `${match[1]}#${slotId}`;
}

export function briefingSlotAliases(slotKeyValue: string): string[] {
  const match = /^(\d{4}-\d{2}-\d{2})(T07:00|T18:00|#morn|#even)$/u.exec(slotKeyValue);
  if (!match) return [slotKeyValue];
  const date = match[1]!;
  if (match[2] === 'T07:00' || match[2] === '#morn') return [`${date}T07:00`, `${date}#morn`];
  return [`${date}T18:00`, `${date}#even`];
}

export function briefingSlotKey(date: string, slotId: BriefingSlotId, time: string): string {
  if (slotId === 'morning') return time === '07:00' ? `${date}T07:00` : `${date}#morn`;
  return time === '18:00' ? `${date}T18:00` : `${date}#even`;
}

function parts(date: Date): Record<string, string> {
  const result = Object.fromEntries(formatter.formatToParts(date)
    .filter(({ type }) => type !== 'literal')
    .map(({ type, value }) => [type, value]));
  return result as Record<string, string>;
}

function localDate(date: Date): string {
  const value = parts(date);
  return `${value.year}-${value.month}-${value.day}`;
}

function dateParts(key: string): [number, number, number] {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(key)) throw new RangeError('Invalid Copenhagen date');
  const [year, month, day] = key.split('-').map(Number);
  const candidate = new Date(Date.UTC(year!, month! - 1, day!));
  if (candidate.toISOString().slice(0, 10) !== key) throw new RangeError('Invalid Copenhagen date');
  return [year!, month!, day!];
}

export function dayKey(date: Date): string {
  return localDate(date);
}

export function copenhagenDayStart(date: Date): Date {
  const target = Date.parse(`${localDate(date)}T00:00:00Z`);
  let candidate = target;
  for (let iteration = 0; iteration < 4; iteration++) {
    const value = parts(new Date(candidate));
    const observed = Date.UTC(
      Number(value.year), Number(value.month) - 1, Number(value.day),
      Number(value.hour), Number(value.minute),
    );
    candidate += target - observed;
  }
  return new Date(candidate);
}

export function copenhagenDateStart(value: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) throw new RangeError('Invalid Copenhagen date');
  const [year, month, day] = value.split('-').map(Number);
  const targetDate = new Date(0);
  targetDate.setUTCFullYear(year!, month! - 1, day!);
  targetDate.setUTCHours(0, 0, 0, 0);
  if (targetDate.toISOString().slice(0, 10) !== value) throw new RangeError('Invalid Copenhagen date');
  const target = targetDate.getTime();
  let candidate = target;
  for (let iteration = 0; iteration < 4; iteration++) {
    const represented = parts(new Date(candidate));
    const local = Date.UTC(
      Number(represented.year), Number(represented.month) - 1, Number(represented.day),
      Number(represented.hour), Number(represented.minute),
    );
    const adjustment = target - local;
    candidate += adjustment;
    if (adjustment === 0) break;
  }
  const instant = new Date(candidate);
  if (`${localDate(instant)}T${localTimeLabel(instant)}` !== `${value}T00:00`) {
    throw new RangeError('Copenhagen midnight does not exist');
  }
  return instant;
}

export function localTimeLabel(date: Date): string {
  const value = parts(date);
  return `${value.hour}:${value.minute}`;
}

export function slotKey(date: Date, time: SlotTime): string {
  if (time !== '07:00' && time !== '18:00') throw new RangeError('Invalid proactive slot');
  return `${localDate(date)}T${time}`;
}

export function localSlotInstant(key: string): Date {
  const match = /^(\d{4}-\d{2}-\d{2})T(07:00|18:00)$/u.exec(key);
  if (!match) throw new RangeError('Invalid proactive slot key');
  const [year, month, day] = dateParts(match[1]!);
  const [hour, minute] = match[2]!.split(':').map(Number);
  const target = Date.UTC(year, month - 1, day, hour, minute);
  let candidate = target;
  for (let iteration = 0; iteration < 4; iteration++) {
    const value = parts(new Date(candidate));
    const observed = Date.UTC(
      Number(value.year), Number(value.month) - 1, Number(value.day),
      Number(value.hour), Number(value.minute),
    );
    const difference = target - observed;
    if (difference === 0) break;
    candidate += difference;
  }
  const instant = new Date(candidate);
  if (`${localDate(instant)}T${localTimeLabel(instant)}` !== key) {
    throw new RangeError('Proactive slot does not exist in Copenhagen time');
  }
  return instant;
}

export function localDateTimeInstant(date: string, time: string): Date {
  if (!/^\d{2}:\d{2}$/u.test(time)) throw new RangeError('Invalid Copenhagen time');
  const [year, month, day] = dateParts(date);
  const [hour, minute] = time.split(':').map(Number);
  if (hour! > 23 || minute! > 59) throw new RangeError('Invalid Copenhagen time');
  const key = `${date}T${time}`;
  const target = Date.UTC(year, month - 1, day, hour, minute);
  let candidate = target;
  for (let iteration = 0; iteration < 4; iteration += 1) {
    const value = parts(new Date(candidate));
    const observed = Date.UTC(
      Number(value.year), Number(value.month) - 1, Number(value.day),
      Number(value.hour), Number(value.minute),
    );
    const difference = target - observed;
    if (difference === 0) break;
    candidate += difference;
  }
  const instant = new Date(candidate);
  if (`${localDate(instant)}T${localTimeLabel(instant)}` !== key) {
    throw new RangeError('Copenhagen time does not exist');
  }
  return instant;
}

export function resolveCopenhagenLocalInstant(date: string, time: string): Date {
  if (!/^\d{2}:\d{2}$/u.test(time)) throw new RangeError('Invalid Copenhagen time');
  const [year, month, day] = dateParts(date);
  const [hour, minute] = time.split(':').map(Number);
  if (hour! > 23 || minute! > 59) throw new RangeError('Invalid Copenhagen time');
  const key = `${date}T${time}`;
  const target = Date.UTC(year, month - 1, day, hour, minute);
  let candidate = target;
  for (let iteration = 0; iteration < 4; iteration += 1) {
    const value = parts(new Date(candidate));
    const observed = Date.UTC(
      Number(value.year), Number(value.month) - 1, Number(value.day),
      Number(value.hour), Number(value.minute),
    );
    const difference = target - observed;
    if (difference === 0) break;
    candidate += difference;
  }
  const instant = new Date(candidate);
  if (`${localDate(instant)}T${localTimeLabel(instant)}` === key) {
    // On fall-back folds the wall clock happens twice; pick the earlier instant so a slot fires once.
    const earlier = new Date(instant.getTime() - 3_600_000);
    if (`${localDate(earlier)}T${localTimeLabel(earlier)}` === key) return earlier;
    return instant;
  }
  // On spring-forward gaps the nominal wall time does not exist; advance to the first valid local instant after the jump.
  const searchStart = target - 2 * 3_600_000;
  for (let offsetMinute = 0; offsetMinute <= 240; offsetMinute += 1) {
    const probe = new Date(searchStart + offsetMinute * 60_000);
    if (`${localDate(probe)}T${localTimeLabel(probe)}` >= key) return probe;
  }
  throw new RangeError('Copenhagen time could not be resolved');
}

export function shiftDate(key: string, days: number): string {
  const [year, month, day] = dateParts(key);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

export function nextCopenhagenDayStart(date: Date): Date {
  return copenhagenDateStart(shiftDate(dayKey(date), 1));
}

export const tomorrowLocalTime = '07:00';

export function tomorrowMorningInstant(now: Date, sameDayBefore?: string, schedule?: ProactiveSchedule): Date {
  const morningTime = effectiveProactiveSchedule(schedule).briefingTimes.morning;
  const days = sameDayBefore && localTimeLabel(now) < sameDayBefore ? 0 : 1;
  return resolveCopenhagenLocalInstant(shiftDate(dayKey(now), days), morningTime);
}

function briefingSlot(date: string, slotId: BriefingSlotId, time: string): ProactiveSlot {
  return {
    key: briefingSlotKey(date, slotId, time),
    slotId,
    localDate: date,
    scheduledTime: time,
    at: resolveCopenhagenLocalInstant(date, time),
  };
}

export function latestSlotAtOrBefore(now: Date, schedule?: ProactiveSchedule): ProactiveSlot {
  const { morning, evening } = effectiveProactiveSchedule(schedule).briefingTimes;
  const today = localDate(now);
  const todaySlots = [
    briefingSlot(today, 'morning', morning),
    briefingSlot(today, 'evening', evening),
  ];
  const available = todaySlots.filter(({ at }) => at.getTime() <= now.getTime());
  if (available.length) return available.at(-1)!;
  return briefingSlot(shiftDate(today, -1), 'evening', evening);
}

export function nextSlotAfter(now: Date, schedule?: ProactiveSchedule): ProactiveSlot {
  const { morning, evening } = effectiveProactiveSchedule(schedule).briefingTimes;
  const today = localDate(now);
  for (const [slotId, time] of [['morning', morning], ['evening', evening]] as const) {
    const candidate = briefingSlot(today, slotId, time);
    if (candidate.at.getTime() > now.getTime()) return candidate;
  }
  return briefingSlot(shiftDate(today, 1), 'morning', morning);
}

export function monthKey(date: Date): string {
  const { year, month } = parts(date);
  return `${year}-${month}`;
}

/** Copenhagen days left in the month of `at`, today included: the share of what is left that today may spend. */
export function daysLeftInMonth(at: Date): number {
  const [year, month, day] = dateParts(localDate(at));
  return new Date(Date.UTC(year, month, 0)).getUTCDate() - day + 1;
}
