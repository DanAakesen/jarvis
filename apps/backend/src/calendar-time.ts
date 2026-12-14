export function calendarLocalTime(value: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone, day: '2-digit', month: 'long', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(value);
}

export function validDateParts(value: string): { year: number; month: number; day: number } | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(0, 0, 0, 0);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? { year, month, day }
    : undefined;
}

export interface LocalDateTimeOptions {
  /** Resolve ambiguous repeated wall-clock times (such as DST fall-back) to the first or last UTC instant. */
  disambiguation?: 'earlier' | 'later';
}

export function localDateTimeUtc(value: string, timeZone: string, options?: LocalDateTimeOptions): Date | undefined {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/u.exec(value);
  const dateParts = match ? validDateParts(match[1]!) : undefined;
  if (!match || !dateParts) return undefined;
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  const second = Number(match[4]);
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  const millisecond = Number((match[5] ?? '').padEnd(3, '0'));
  const targetDate = new Date(0);
  targetDate.setUTCFullYear(dateParts.year, dateParts.month - 1, dateParts.day);
  targetDate.setUTCHours(hour, minute, second, millisecond);
  const target = targetDate.getTime() - millisecond;
  let candidate = target;
  const format = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const represented = (instant: number) => {
    const parts = format.formatToParts(new Date(instant));
    const part = (type: string) => Number(parts.find((item) => item.type === type)?.value);
    const representedDate = new Date(0);
    representedDate.setUTCFullYear(part('year'), part('month') - 1, part('day'));
    representedDate.setUTCHours(part('hour'), part('minute'), part('second'), 0);
    return representedDate.getTime();
  };
  let lastAdjustment = 0;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    lastAdjustment = target - represented(candidate);
    candidate += lastAdjustment;
    if (lastAdjustment === 0) break;
  }
  if (options?.disambiguation && (lastAdjustment === 0 || represented(candidate) === target)) {
    const direction = options.disambiguation === 'earlier' ? -1 : 1;
    // Probe before/after the converged instant so any transition delta (30m, 45m, 1h, 2h, etc.) is discovered from Intl.
    for (const lookback of [3 * 3_600_000, 24 * 3_600_000]) {
      const probe = candidate + direction * lookback;
      const alternate = target - (represented(probe) - probe);
      if ((direction < 0 ? alternate < candidate : alternate > candidate) && represented(alternate) === target) {
        candidate = alternate;
      }
    }
  }
  return new Date(candidate + millisecond);
}
