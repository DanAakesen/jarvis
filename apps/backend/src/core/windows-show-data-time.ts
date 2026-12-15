export const DEFAULT_OWNER_TIME_ZONE = 'Europe/Copenhagen';

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/u;
const IANA_TIME_ZONE_PATTERN = /^[A-Za-z][A-Za-z0-9_+-]{0,63}(?:\/[A-Za-z0-9_+-]{1,64})*$/u;

export interface InclusiveDateRange {
  readonly startDate: string;
  readonly endDate: string;
}

export function assertValidTimeZone(timeZone: string): string {
  if (
    typeof timeZone !== 'string' ||
    timeZone.length < 1 ||
    timeZone.length > 64 ||
    !IANA_TIME_ZONE_PATTERN.test(timeZone)
  ) {
    throw new RangeError('Invalid IANA time zone.');
  }
  // Throws RangeError on unsupported time zones.
  new Intl.DateTimeFormat('en-GB', { timeZone });
  return timeZone;
}

function formatParts(date: Date, timeZone: string): Record<string, string> {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  return Object.fromEntries(
    formatter.formatToParts(date)
      .filter(({ type }) => type !== 'literal')
      .map(({ type, value }) => [type, value]),
  );
}

export function isValidDateKey(value: string): boolean {
  const match = ISO_DATE_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.toISOString().slice(0, 10) === value;
}

export function localDateKey(date: Date, timeZone: string): string {
  const parts = formatParts(date, timeZone);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function shiftDateKey(dateKey: string, deltaDays: number): string {
  if (!isValidDateKey(dateKey) || !Number.isInteger(deltaDays)) {
    throw new RangeError('Invalid date key or day offset.');
  }
  const [year, month, day] = dateKey.split('-').map(Number) as [number, number, number];
  const shifted = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return shifted.toISOString().slice(0, 10);
}

/**
 * Resolves the exact UTC instant for local midnight (`00:00:00`) on `dateKey` in `timeZone`,
 * converging cleanly across DST spring-forward and fall-back transitions.
 */
export function localDayStart(dateKey: string, timeZone: string): Date {
  if (!isValidDateKey(dateKey)) {
    throw new RangeError('Invalid date key.');
  }
  const [year, month, day] = dateKey.split('-').map(Number) as [number, number, number];
  const targetUtc = Date.UTC(year, month - 1, day, 0, 0, 0);
  let candidate = targetUtc;
  for (let iteration = 0; iteration < 5; iteration += 1) {
    const observed = formatParts(new Date(candidate), timeZone);
    const observedUtc = Date.UTC(
      Number(observed.year),
      Number(observed.month) - 1,
      Number(observed.day),
      Number(observed.hour),
      Number(observed.minute),
      Number(observed.second),
    );
    const diff = targetUtc - observedUtc;
    if (diff === 0) break;
    candidate += diff;
  }
  return new Date(candidate);
}

export function weekStartDateKey(dateKey: string): string {
  if (!isValidDateKey(dateKey)) {
    throw new RangeError('Invalid date key.');
  }
  const [year, month, day] = dateKey.split('-').map(Number) as [number, number, number];
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  // Monday-start ISO week, matching apps/windows home-data.mjs:17 and DesktopCalendar.tsx:45-48.
  return shiftDateKey(dateKey, -((dow + 6) % 7));
}

export function calendarMonthRange(dateKey: string): InclusiveDateRange {
  if (!isValidDateKey(dateKey)) {
    throw new RangeError('Invalid date key.');
  }
  const [year, month] = dateKey.split('-').map(Number) as [number, number, number];
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const monthKey = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
  return {
    startDate: `${monthKey}-01`,
    endDate: `${monthKey}-${String(lastDay).padStart(2, '0')}`,
  };
}

export function previousCalendarMonth(todayKey: string): InclusiveDateRange & { readonly monthKey: string } {
  if (!isValidDateKey(todayKey)) {
    throw new RangeError('Invalid date key.');
  }
  const [year, month] = todayKey.split('-').map(Number) as [number, number, number];
  const prevYear = month === 1 ? year - 1 : year;
  const prevMonth = month === 1 ? 12 : month - 1;
  const lastDay = new Date(Date.UTC(prevYear, prevMonth, 0)).getUTCDate();
  const monthStr = String(prevMonth).padStart(2, '0');
  const monthKey = `${prevYear}-${monthStr}`;
  return {
    monthKey,
    startDate: `${monthKey}-01`,
    endDate: `${monthKey}-${String(lastDay).padStart(2, '0')}`,
  };
}

export function resolveHistoricalDateRange(
  todayKey: string,
  period: 'today' | 'week' | 'month' | 'last_month',
): InclusiveDateRange {
  switch (period) {
    case 'today':
      return { startDate: todayKey, endDate: todayKey };
    case 'week':
      return { startDate: shiftDateKey(todayKey, -6), endDate: todayKey };
    case 'month':
      return { startDate: shiftDateKey(todayKey, -29), endDate: todayKey };
    case 'last_month': {
      const prev = previousCalendarMonth(todayKey);
      return { startDate: prev.startDate, endDate: prev.endDate };
    }
  }
}

export function resolveCalendarDateRange(
  todayKey: string,
  period: 'today' | 'tomorrow' | 'week' | 'month' | 'last_month',
): InclusiveDateRange {
  switch (period) {
    case 'today':
      return { startDate: todayKey, endDate: todayKey };
    case 'tomorrow': {
      const tomorrow = shiftDateKey(todayKey, 1);
      return { startDate: tomorrow, endDate: tomorrow };
    }
    case 'week': {
      const monday = weekStartDateKey(todayKey);
      return { startDate: monday, endDate: shiftDateKey(monday, 6) };
    }
    case 'month':
      return calendarMonthRange(todayKey);
    case 'last_month': {
      const prev = previousCalendarMonth(todayKey);
      return { startDate: prev.startDate, endDate: prev.endDate };
    }
  }
}

export function formatLocalTime(date: Date, timeZone: string): string {
  const parts = formatParts(date, timeZone);
  return `${parts.hour}:${parts.minute}`;
}
